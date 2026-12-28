/**
 * Lightweight Unix-domain-socket benchmark runner server for a single pinned unit.
 *
 * Acquires exclusive UDS ownership (real owned 0700 dir, 0600 socket) before instantiating
 * DecodeBenchManager, PrefillBenchManager and QualityBenchManager so a second process can
 * never interrupt or recover an active instance's files. Executes inference strictly against
 * `http://targetHost:targetPort` while recording `displayPort` as the visible logical port.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DECODE_BENCH_DEFAULTS, DecodeBenchManager, normalizeConcurrencies } from "./collectors/DecodeBench.js";
import { LLM_STREAM_AGENT } from "./collectors/LlmStreaming.js";
import { PREFILL_BENCH_DEFAULTS, PrefillBenchManager, normalizeContextSizes } from "./collectors/PrefillBench.js";
import { QUALITY_BENCH_DEFAULTS, QualityBenchManager, normalizeQualityOptions } from "./collectors/QualityBench.js";
import { isValidSparkId, validateDecodeBudget, validateDecodeContextBudget, validatePrefillBudget } from "./validate.js";
import { formatLlmBaseUrl } from "../src/shared/llmTarget.js";
import { formatContextSize, parseContextSize } from "../src/shared/prefillBench.js";
import { PREFILL_RESERVE_TOKENS, sizeFitsContext } from "../src/shared/contextFit.js";

export const RUNNER_PROTOCOL_VERSION = 1;
const RUNNER_CAPABILITIES = Object.freeze({ requireCalculator: true, verifyReasoning: true });
const MAX_REQUEST_BYTES = 256 * 1024;
const BENCH_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const FORBIDDEN_FIELDS = [
  "host", "apiKey", "lanIp", "baseUrl", "url", "resolveTarget", "headers", "authorization", "token", "sampleHardware",
];

const httpErr = (status, message) => Object.assign(new Error(message), { status });

function parsePort(raw, name) {
  const s = String(raw ?? "").trim();
  const n = /^\d+$/.test(s) ? Number.parseInt(s, 10) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} must be an integer from 1 to 65535`);
  return n;
}

export function parseRunnerConfig(env = process.env) {
  const get = (k) => String(env[k] || "").trim();
  const [socketPath, dataDir, runnerId, targetHost, displayRaw] = [
    "SPARKDASH_RUNNER_SOCKET", "SPARKDASH_RUNNER_DIR", "SPARKDASH_RUNNER_ID", "SPARKDASH_RUNNER_HOST", "SPARKDASH_RUNNER_DISPLAY_PORT",
  ].map(get);
  if (!socketPath) throw new Error("SPARKDASH_RUNNER_SOCKET is required");
  if (!dataDir) throw new Error("SPARKDASH_RUNNER_DIR is required");
  if (!isValidSparkId(runnerId)) throw new Error("SPARKDASH_RUNNER_ID must be a valid unit id");
  if (!targetHost || /[\s/@:?#]/.test(targetHost)) throw new Error("SPARKDASH_RUNNER_HOST must be a bare host or IP address");
  const targetPort = parsePort(env.SPARKDASH_RUNNER_PORT, "SPARKDASH_RUNNER_PORT");
  return { socketPath, dataDir, runnerId, targetHost, targetPort, displayPort: displayRaw ? parsePort(displayRaw, "SPARKDASH_RUNNER_DISPLAY_PORT") : targetPort };
}

/**
 * Pin runner-process HTTP clients (`LLM_STREAM_AGENT` and `globalThis.fetch`) to the single
 * configured upstream origin and refuse 3xx redirects. Called only by standalone `benchRunner.js`.
 */
export function pinRunnerUpstream(targetHost, targetPort, { agent = LLM_STREAM_AGENT, fetchObj = globalThis } = {}) {
  const pinnedOrigin = new URL(formatLlmBaseUrl({ host: targetHost, port: targetPort, tls: false })).origin;
  const assertPinned = (rawUrl) => {
    let origin;
    try { origin = new URL(String(rawUrl)).origin; } catch { throw new Error(`Blocked invalid upstream URL on runner: ${rawUrl}`); }
    if (origin !== pinnedOrigin) throw new Error(`Blocked non-pinned upstream origin ${origin} (pinned to ${pinnedOrigin})`);
  };
  const origDispatch = agent.dispatch.bind(agent);
  agent.dispatch = function pinnedDispatch(opts, handler) {
    assertPinned(opts?.origin);
    const guarded = handler && typeof handler === "object"
      ? new Proxy(handler, {
          get(target, prop) {
            if (prop === "onResponseStart" && typeof target.onResponseStart === "function") {
              return (controller, statusCode, headers, statusMessage) => {
                if (statusCode >= 300 && statusCode < 400) {
                  const err = new Error(`Blocked HTTP ${statusCode} redirect on pinned benchmark runner`);
                  if (typeof controller?.abort === "function") controller.abort(err);
                  else target.onResponseError?.(controller, err);
                  return;
                }
                return target.onResponseStart(controller, statusCode, headers, statusMessage);
              };
            }
            const val = target[prop];
            return typeof val === "function" ? val.bind(target) : val;
          },
        })
      : handler;
    return origDispatch(opts, guarded);
  };
  const origFetch = fetchObj?.fetch;
  if (typeof origFetch === "function") {
    fetchObj.fetch = function pinnedFetch(input, init = {}) {
      assertPinned(typeof input === "string" || input instanceof URL ? String(input) : input?.url);
      return origFetch.call(this, input, { ...init, redirect: "error" });
    };
  }
  return {
    pinnedOrigin,
    restore() {
      agent.dispatch = origDispatch;
      if (typeof origFetch === "function") fetchObj.fetch = origFetch;
    },
  };
}

function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

const isOwnedBySelf = (st) => typeof process.getuid !== "function" || st.uid === process.getuid();

/** Ensure a real owned directory exists without ever chmodding preexisting directories. */
function ensureDir(dirPath, { requireMode700 = false, label = "directory" } = {}) {
  let st = lstatOrNull(dirPath);
  if (!st) {
    const oldMask = process.umask(0o077);
    try { fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 }); } finally { process.umask(oldMask); }
    st = fs.lstatSync(dirPath);
  }
  if (!st.isDirectory()) throw new Error(`${label} must be a real directory: ${dirPath}`);
  if (!isOwnedBySelf(st)) throw new Error(`${label} must be owned by current user: ${dirPath}`);
  if (requireMode700 && (st.mode & 0o777) !== 0o700) {
    throw new Error(`Refusing insecure ${label} ${dirPath} (mode ${(st.mode & 0o777).toString(8)}, expected 700)`);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) { failed = true; reject(httpErr(413, "Request body too large")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(httpErr(400, "Request body must be a JSON object"));
        }
        resolve(parsed);
      } catch { reject(httpErr(400, "Invalid JSON request body")); }
    });
    req.on("error", () => { if (!failed) reject(httpErr(400, "Request stream failed")); });
  });
}

function assertNoForbiddenFields(body) {
  for (const field of FORBIDDEN_FIELDS) {
    if (body[field] !== undefined && body[field] !== null && body[field] !== "") {
      throw httpErr(400, `Field '${field}' is not permitted on the remote benchmark runner`);
    }
  }
  if (body.tls !== undefined && body.tls !== null && body.tls !== false) {
    throw httpErr(400, "Field 'tls' is not permitted on the remote benchmark runner");
  }
}

function parseQueryPort(raw) {
  if (raw == null || raw === "") return null;
  const n = Number.parseInt(String(raw), 10);
  return Number.isInteger(n) ? n : null;
}

function parseBenchId(raw) {
  let id;
  try { id = decodeURIComponent(raw || ""); } catch { throw httpErr(400, "Invalid benchmark id"); }
  if (!BENCH_ID_RE.test(id)) throw httpErr(400, "Invalid benchmark id");
  return id;
}

function assertOwnedStaleSocket(st, socketPath) {
  if (!st?.isSocket()) throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`);
  if (!isOwnedBySelf(st)) throw new Error(`Refusing to remove socket not owned by current user: ${socketPath}`);
  if ((st.mode & 0o777) !== 0o600) {
    throw new Error(`Refusing to remove socket with mode ${(st.mode & 0o777).toString(8)} (expected 600): ${socketPath}`);
  }
}

function probeSocketAlive(socketPath) {
  return new Promise((resolve) => {
    const conn = net.connect(socketPath);
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      resolve(alive);
    };
    conn.setTimeout(500, () => finish(true));
    conn.on("connect", () => finish(true));
    conn.on("error", (err) => finish(err?.code !== "ECONNREFUSED" && err?.code !== "ENOENT"));
  });
}

let bindMaskDepth = 0;
let savedBindMask = null;
const acquireBindMask = () => { if (bindMaskDepth++ === 0) savedBindMask = process.umask(0o177); };
const releaseBindMask = () => {
  if (--bindMaskDepth <= 0) {
    bindMaskDepth = 0;
    if (savedBindMask != null) { process.umask(savedBindMask); savedBindMask = null; }
  }
};

export function createBenchRunnerServer({ runnerId, dataDir, targetHost, targetPort, displayPort }) {
  const startedAt = Date.now();
  let decode = null;
  let prefill = null;
  let quality = null;

  const assertPeersFree = (exclude) => (sparkId) => {
    if (exclude !== "decode" && decode?.getActive(sparkId)) throw httpErr(409, "A decode benchmark is already running for this Spark");
    if (exclude !== "prefill" && prefill?.getActive(sparkId)) throw httpErr(409, "A prefill benchmark is already running for this Spark");
    if (exclude !== "quality" && quality?.getActive(sparkId)) throw httpErr(409, "A quality benchmark is already running for this Spark");
  };

  function initManagers() {
    if (decode) return;
    ensureDir(dataDir, { label: "Runner data directory" });
    const fidelityDir = path.join(dataDir, "quality-fidelity");
    ensureDir(fidelityDir, { label: "Runner fidelity directory" });
    decode = new DecodeBenchManager(path.join(dataDir, "bench-history.json"), path.join(dataDir, "bench-active.json"), {
      onlySparkId: runnerId, assertPeersFree: assertPeersFree("decode"),
    });
    prefill = new PrefillBenchManager(path.join(dataDir, "prefill-bench-history.json"), path.join(dataDir, "prefill-bench-active.json"), {
      onlySparkId: runnerId, assertPeersFree: assertPeersFree("prefill"),
    });
    quality = new QualityBenchManager(
      path.join(dataDir, "quality-bench-history.json"),
      path.join(dataDir, "quality-bench-active.json"),
      fidelityDir,
      path.join(dataDir, "quality-bench-references.json"),
      { onlySparkId: runnerId, assertPeersFree: assertPeersFree("quality") }
    );
  }

  const pinnedTarget = { apiKey: null, host: null, tls: false, resolveTarget: async () => ({ host: targetHost, port: targetPort, tls: false, via: "runner-local", close: () => {} }) };

  const requireDisplayPort = (rawPort) => {
    if (rawPort == null || rawPort === "") return displayPort;
    const p = Number(rawPort);
    if (!Number.isInteger(p) || p !== displayPort) throw httpErr(400, `Remote runner is pinned to logical port ${displayPort}`);
    return displayPort;
  };

  const activeInfo = () => {
    for (const [kind, mgr] of [["decode", decode], ["prefill", prefill], ["quality", quality]]) {
      const job = mgr?.getActive(runnerId);
      if (job) return { kind, job };
    }
    return { kind: null, job: null };
  };

  const simpleCollection = (mgr, defaults, method, url) => {
    const p = parseQueryPort(url.searchParams.get("port"));
    if (method === "GET") return [200, { active: mgr.getActive(runnerId), last: mgr.getLast(runnerId, p), history: mgr.getHistory(runnerId), defaults }];
    if (method === "DELETE") {
      if (mgr.getActive(runnerId)) throw httpErr(409, "Cannot clear history while a benchmark is running");
      mgr.clearHistory(runnerId, p);
      return [200, { success: true }];
    }
    return null;
  };

  const simpleItem = (mgr, method, rawId) => {
    const benchId = parseBenchId(rawId);
    if (method === "GET") {
      const job = mgr.getJob(benchId);
      if (!job || job.sparkId !== runnerId) throw httpErr(404, "Benchmark not found");
      return [200, job];
    }
    if (method === "DELETE") {
      const job = mgr.cancel(runnerId, benchId);
      if (!job) throw httpErr(404, "Benchmark not found");
      return [200, job];
    }
    return null;
  };

  const requireQualityJob = (rawId) => {
    const benchId = parseBenchId(rawId);
    const job = quality.getJob(benchId);
    if (!job || job.sparkId !== runnerId) throw httpErr(404, "Benchmark not found");
    return { benchId, job };
  };

  const unitArg = (body, fallback) =>
    body.unit && typeof body.unit === "object" && body.unit.name ? { id: runnerId, name: String(body.unit.name) } : fallback;

  async function handle(req, preParsedBody = undefined) {
    if (!decode) throw httpErr(503, "Runner is still initializing");
    if (req.headers?.authorization) throw httpErr(400, "Authorization headers are not permitted on the remote benchmark runner");
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();
    const readBody = async () => {
      if (preParsedBody === undefined) return readJsonBody(req);
      if (preParsedBody == null) return {};
      if (typeof preParsedBody !== "object" || Array.isArray(preParsedBody)) throw httpErr(400, "Request body must be a JSON object");
      return preParsedBody;
    };

    const readStartBody = async (requirePort = true) => {
      const body = await readBody();
      assertNoForbiddenFields(body);
      return { body, port: requirePort ? requireDisplayPort(body.port) : displayPort };
    };

    if (method === "GET" && pathname === "/v1/health") {
      const act = activeInfo();
      return [200, { ok: true, version: RUNNER_PROTOCOL_VERSION, runnerId, displayPort, capabilities: RUNNER_CAPABILITIES, activeKind: act.kind, activeBenchId: act.job?.benchId ?? null, activeCount: act.job ? 1 : 0, pid: process.pid, uptimeMs: Date.now() - startedAt }];
    }

    if (method === "GET" && pathname === "/v1/state") {
      const liveTps = decode.getLiveDecodeTps(runnerId, displayPort);
      const qHistory = quality.getHistorySummaries(runnerId, null);
      const qLastId = quality.getLast(runnerId, displayPort)?.benchId ?? null;
      return [200, {
        version: RUNNER_PROTOCOL_VERSION,
        runnerId,
        displayPort,
        capabilities: RUNNER_CAPABILITIES,
        decode: { active: decode.getActive(runnerId), last: decode.getLast(runnerId, displayPort), history: decode.getHistory(runnerId) },
        prefill: { active: prefill.getActive(runnerId), last: prefill.getLast(runnerId, displayPort), history: prefill.getHistory(runnerId) },
        quality: { active: quality.getActive(runnerId), last: qLastId ? qHistory.find((h) => h.benchId === qLastId) ?? null : null, history: qHistory },
        liveDecodeTps: liveTps != null ? { [displayPort]: liveTps } : {},
      }];
    }

    if (pathname === "/v1/decode") {
      if (method === "POST") {
        const { body, port } = await readStartBody();
        const concurrencies = normalizeConcurrencies(body.concurrencies);
        validateDecodeBudget(concurrencies, body.maxTokens ?? 400);
        const contextTokens = parseContextSize(body.contextTokens) || 0;
        if (contextTokens > 0) {
          validateDecodeContextBudget(concurrencies, contextTokens);
          const ctxLen = Number(body.contextLength) > 0 ? Number(body.contextLength) : null;
          const maxTokens = Number(body.maxTokens ?? 400);
          if (!sizeFitsContext(contextTokens, ctxLen, PREFILL_RESERVE_TOKENS + maxTokens, 1)) {
            throw httpErr(400, `${formatContextSize(contextTokens)} of context plus ${maxTokens} reply tokens does not fit the model context (${ctxLen.toLocaleString()} tokens)`);
          }
        }
        return [202, decode.start({
          sparkId: runnerId, lanIp: targetHost, port, modelId: body.modelId || null,
          backend: typeof body.backend === "string" ? body.backend : null,
          concurrencies: body.concurrencies, maxTokens: body.maxTokens, promptType: body.promptType,
          temperature: body.temperature, thinking: body.thinking, contextTokens: body.contextTokens,
          debug: Boolean(body.debug), sampleHardware: null, ...pinnedTarget,
        })];
      }
      const res = simpleCollection(decode, DECODE_BENCH_DEFAULTS, method, url);
      if (res) return res;
    }
    let m = /^\/v1\/decode\/([^/]+)$/.exec(pathname);
    if (m) { const res = simpleItem(decode, method, m[1]); if (res) return res; }

    if (pathname === "/v1/prefill") {
      if (method === "POST") {
        const { body, port } = await readStartBody();
        validatePrefillBudget(normalizeContextSizes(body.contextSizes));
        return [202, prefill.start({
          sparkId: runnerId, lanIp: targetHost, port, modelId: body.modelId || null,
          contextLength: body.contextLength ?? null, contextSizes: body.contextSizes, ...pinnedTarget,
        })];
      }
      const res = simpleCollection(prefill, PREFILL_BENCH_DEFAULTS, method, url);
      if (res) return res;
    }
    m = /^\/v1\/prefill\/([^/]+)$/.exec(pathname);
    if (m) { const res = simpleItem(prefill, method, m[1]); if (res) return res; }

    if (pathname === "/v1/quality") {
      if (method === "GET") {
        const p = parseQueryPort(url.searchParams.get("port"));
        const hpRaw = url.searchParams.get("historyPort");
        let historyPort = p;
        if (hpRaw === "all") historyPort = null;
        else if (hpRaw != null && hpRaw !== "") {
          const hp = Number.parseInt(hpRaw, 10);
          if (!Number.isInteger(hp)) throw httpErr(400, 'historyPort must be a port number or "all"');
          historyPort = hp;
        }
        return [200, { active: quality.getActive(runnerId), last: quality.getLast(runnerId, p), history: quality.getHistorySummaries(runnerId, historyPort), defaults: QUALITY_BENCH_DEFAULTS }];
      }
      if (method === "POST") {
        const { body, port } = await readStartBody();
        const options = normalizeQualityOptions(body);
        if (!options.retryOf && !options.categories.length) throw httpErr(400, "Select at least one category");
        const startArgs = {
          sparkId: runnerId, lanIp: targetHost, port, modelId: body.modelId || null, liveModelId: body.liveModelId || null,
          contextLength: body.contextLength ?? null, backend: typeof body.backend === "string" ? body.backend : null,
          unit: unitArg(body, { id: runnerId, name: runnerId }),
          cost: body.cost && typeof body.cost === "object" ? body.cost : null, ...options, ...pinnedTarget,
        };
        quality.validateStart(startArgs);
        return [202, quality.start(startArgs)];
      }
      if (method === "DELETE") return simpleCollection(quality, QUALITY_BENCH_DEFAULTS, method, url);
    }
    if (method === "GET" && pathname === "/v1/quality/fleet") return [200, { runs: quality.getFleetSummaries() }];

    m = /^\/v1\/quality\/history\/([^/]+)$/.exec(pathname);
    if (m && method === "DELETE") {
      const result = quality.deleteRun(runnerId, parseBenchId(m[1]));
      if (!result.ok && result.reason === "running") throw httpErr(409, "Cancel the run before deleting it");
      if (!result.ok) throw httpErr(404, "Benchmark not found");
      return [200, { success: true }];
    }

    m = /^\/v1\/quality\/([^/]+)\/pause$/.exec(pathname);
    if (m && method === "POST") {
      const { benchId, job } = requireQualityJob(m[1]);
      if (job.status !== "running") throw httpErr(409, "This run has already finished; nothing to pause");
      return [200, quality.pause(runnerId, benchId)];
    }

    m = /^\/v1\/quality\/([^/]+)\/resume$/.exec(pathname);
    if (m && method === "POST") {
      const { benchId, job } = requireQualityJob(m[1]);
      const { body } = await readStartBody(false);
      if (job.status === "running") return [200, quality.resume(runnerId, benchId)];
      if (!job.resumable) {
        throw httpErr(409, job.status === "completed" ? "This run finished; nothing to resume" : "This run cannot be continued from its saved rows");
      }
      if (job.config?.host || job.config?.tls || Number(job.config?.port) !== displayPort) {
        throw httpErr(409, `This run targeted port ${job.config?.port ?? "unknown"} and cannot be resumed on runner port ${displayPort}`);
      }
      return [202, quality.resumeRun(runnerId, benchId, {
        lanIp: targetHost, apiKey: null, resolveTarget: pinnedTarget.resolveTarget,
        backend: typeof body.backend === "string" ? body.backend : null, modelId: body.modelId || null,
        contextLength: body.contextLength ?? null, unit: unitArg(body, null),
        cost: body.cost && typeof body.cost === "object" ? body.cost : null,
      })];
    }

    m = /^\/v1\/quality\/([^/]+)\/fidelity-compare$/.exec(pathname);
    if (m && method === "GET") {
      const withId = url.searchParams.get("with") || "";
      if (!withId) throw httpErr(400, "Pass ?with=<benchId> naming the reference run");
      const out = quality.compareFidelityRuns(runnerId, parseBenchId(m[1]), parseBenchId(withId), runnerId);
      if (!out) throw httpErr(404, "Benchmark not found");
      return [200, out];
    }

    m = /^\/v1\/quality\/([^/]+)\/fidelity-side$/.exec(pathname);
    if (m && method === "GET") {
      const { benchId } = requireQualityJob(m[1]);
      return [200, quality.getFidelitySide(benchId)];
    }

    m = /^\/v1\/quality\/([^/]+)$/.exec(pathname);
    if (m) {
      const { benchId, job } = requireQualityJob(m[1]);
      if (method === "GET") return [200, job];
      if (method === "DELETE") {
        if (job.status !== "running") throw httpErr(409, "This run has already finished; delete it from the history instead");
        return [200, quality.cancel(runnerId, benchId)];
      }
    }

    throw httpErr(404, "Not found");
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      if (res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try { const [status, body] = await handle(req); send(status, body); }
    catch (err) { send(Number.isInteger(err?.status) ? err.status : 500, { error: err?.message || String(err) }); }
  });

  let boundSocket = null;
  let closed = false;

  const unlinkOwnSocket = () => {
    if (!boundSocket) return;
    try {
      const cur = lstatOrNull(boundSocket.path);
      if (cur && cur.isSocket() && cur.dev === boundSocket.dev && cur.ino === boundSocket.ino) {
        fs.unlinkSync(boundSocket.path);
      }
    } catch { /* ignore */ }
    boundSocket = null;
  };

  const bindOnce = (socketPath) => new Promise((resolve, reject) => {
    acquireBindMask();
    const onErr = (err) => { releaseBindMask(); reject(err); };
    server.once("error", onErr);
    server.listen(socketPath, () => { releaseBindMask(); server.removeListener("error", onErr); resolve(); });
  });

  async function listen(socketPath) {
    ensureDir(path.dirname(socketPath), { requireMode700: true, label: "socket directory" });
    try {
      await bindOnce(socketPath);
    } catch (err) {
      if (err?.code !== "EADDRINUSE") throw err;
      const st = lstatOrNull(socketPath);
      if (!st) throw err;
      assertOwnedStaleSocket(st, socketPath);
      if (await probeSocketAlive(socketPath)) throw new Error(`Another runner is already listening on ${socketPath}`);
      const st2 = lstatOrNull(socketPath);
      assertOwnedStaleSocket(st2, socketPath);
      if (st2.dev !== st.dev || st2.ino !== st.ino) {
        throw new Error(`Socket changed before stale cleanup: ${socketPath}`);
      }
      fs.unlinkSync(socketPath);
      try { await bindOnce(socketPath); }
      catch (retryErr) {
        if (retryErr?.code === "EADDRINUSE") throw new Error(`Another runner bound ${socketPath} concurrently`);
        throw retryErr;
      }
    }
    try {
      fs.chmodSync(socketPath, 0o600);
      const boundSt = fs.lstatSync(socketPath);
      if (!boundSt.isSocket()) throw new Error(`Bound path is not a socket: ${socketPath}`);
      boundSocket = { path: socketPath, dev: boundSt.dev, ino: boundSt.ino };
      initManagers();
    } catch (err) {
      if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
      unlinkOwnSocket();
      throw err;
    }
    return server;
  }

  async function close(reason = "Interrupted — benchmark runner shutting down") {
    if (closed) return;
    closed = true;
    try { decode?.interruptAll(reason); prefill?.interruptAll(reason); quality?.interruptAll(reason); } catch { /* ignore */ }
    if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
    unlinkOwnSocket();
  }

  async function dispatch(method, reqPath, body = null, headers = {}) {
    initManagers();
    try {
      const [status, json] = await handle({ method, url: reqPath, headers }, body);
      return { transportOk: true, status, json };
    } catch (err) {
      return { transportOk: true, status: Number.isInteger(err?.status) ? err.status : 500, json: { error: err?.message || String(err) } };
    }
  }

  return {
    server,
    get decode() { return decode; },
    get prefill() { return prefill; },
    get quality() { return quality; },
    listen,
    close,
    dispatch,
  };
}
