/**
 * Opt-in Blade-side UDS client and read-only mirror for a remote Sparky benchmark runner.
 *
 * Enabled only when both SPARKDASH_BENCH_SOCKET and SPARKDASH_BENCH_ID are set.
 * Mutations fail closed (503 RUNNER_UNAVAILABLE) on disconnect; reads return 503 on an empty
 * fresh restart (never healthy empty) and return the last mirrored snapshot annotated with
 * `runner: { mode: "remote", connected: false, stale: true }` once a snapshot has been mirrored.
 */
import http from "node:http";
import { DECODE_BENCH_DEFAULTS } from "./collectors/DecodeBench.js";
import { PREFILL_BENCH_DEFAULTS } from "./collectors/PrefillBench.js";
import { QUALITY_BENCH_DEFAULTS } from "./collectors/QualityBench.js";
import { isValidSparkId } from "./validate.js";

export const RUNNER_PROTOCOL_VERSION = 1;
export const RUNNER_UNAVAILABLE_CODE = "RUNNER_UNAVAILABLE";
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const FIDELITY_TIMEOUT_MS = 30_000;
const SYNC_ACTIVE_MS = 2_000;
const SYNC_DISCONNECTED_MS = 5_000;
const SYNC_IDLE_MS = 15_000;
const MAX_CACHED_JOBS = 30;

export function parseRemoteBenchConfig(env = process.env) {
  const socketPath = String(env.SPARKDASH_BENCH_SOCKET || "").trim();
  const sparkId = String(env.SPARKDASH_BENCH_ID || "").trim();
  if (!socketPath && !sparkId) return null;
  if (!socketPath || !sparkId) throw new Error("Both SPARKDASH_BENCH_SOCKET and SPARKDASH_BENCH_ID must be set together");
  if (!isValidSparkId(sparkId)) throw new Error(`Invalid SPARKDASH_BENCH_ID: ${sparkId}`);
  return { socketPath, sparkId };
}

export function createUdsTransport(socketPath) {
  return function udsRequest(method, reqPath, body = null, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
      // Strictly minimal headers: never forward Authorization, Cookie, or client credentials.
      const headers = { Accept: "application/json", ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}) };
      const req = http.request({ socketPath, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) { req.destroy(); done({ transportOk: false, error: "runner response too large" }); return; }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8");
            done({ transportOk: true, status: res.statusCode || 0, json: text ? JSON.parse(text) : null });
          } catch { done({ transportOk: false, error: "runner sent invalid JSON" }); }
        });
        res.on("error", (err) => done({ transportOk: false, error: err?.message || "runner connection failed" }));
      });
      req.setTimeout(timeoutMs, () => { req.destroy(); done({ transportOk: false, error: "runner timed out" }); });
      req.on("error", (err) => done({ transportOk: false, error: err?.code || err?.message || "runner unavailable" }));
      if (payload) req.write(payload);
      req.end();
    });
  };
}

function pickLastByPort(history, port, preferStandard = false) {
  if (!Array.isArray(history) || !history.length) return null;
  const pick = (list) => {
    if (port == null || !Number.isInteger(port)) return list[0] || null;
    return (
      list.find((j) => j.config?.port === port && (j.results?.items?.length > 0 || (Array.isArray(j.results) && j.results.length > 0))) ||
      list.find((j) => j.config?.port === port) ||
      null
    );
  };
  if (preferStandard) {
    const standard = history.filter((j) => !j.config?.retryOf && !j.config?.assistedRetry && !j.config?.requireCalculator && !j.config?.verifyReasoning);
    return pick(standard) || pick(history) || standard[0] || history[0] || null;
  }
  return pick(history) || history[0] || null;
}

function buildQuery(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function unavailableResult(sparkId, detail = null) {
  return {
    status: 503,
    json: {
      error: detail
        ? `Remote benchmark runner for ${sparkId} is unavailable (${detail})`
        : `Remote benchmark runner for ${sparkId} is unavailable; active jobs continue running on the host`,
      code: RUNNER_UNAVAILABLE_CODE,
    },
  };
}

export function createDisabledRemoteBench() {
  return {
    enabled: false, sparkId: null, handles: () => false, start: () => {}, stop: () => {},
    hasKnownState: () => true, awaitInitialSync: async () => true,
    status: () => null, activeCount: () => 0, hasActive: () => false, getActive: () => null,
    isUnitBusy: () => false, getLiveDecodeTps: () => null, getLastDecode: () => null, getQualityFleetSummaries: () => [],
  };
}

export function createRemoteBenchClient({ socketPath, sparkId, onEvent = null, transport = null, syncIntervals = {} }) {
  const send = typeof transport === "function" ? transport : createUdsTransport(socketPath);
  const intervals = {
    active: syncIntervals.active ?? SYNC_ACTIVE_MS,
    disconnected: syncIntervals.disconnected ?? SYNC_DISCONNECTED_MS,
    idle: syncIntervals.idle ?? SYNC_IDLE_MS,
  };

  let connected = false;
  let verified = false;
  let knownState = false;
  let healthActive = false;
  let pendingStart = false;
  let uncertainActive = false;
  let lastSyncAt = null;
  let lastError = null;
  let displayPort = null;
  let runnerCapabilities = null;
  let seededEvents = false;
  let started = false;
  let timer = null;
  let syncInFlight = null;
  let startLock = false;
  let mutationEpoch = 0;

  const seenFinished = new Set();
  const jobCache = new Map();
  const mirror = {
    decode: { active: null, last: null, history: [], hasData: false },
    prefill: { active: null, last: null, history: [], hasData: false },
    quality: { active: null, last: null, lastFull: null, history: [], hasData: false },
    liveDecodeTps: {},
  };

  function cacheJob(job) {
    if (!job?.benchId || job.status === "running") return;
    jobCache.delete(job.benchId);
    jobCache.set(job.benchId, job);
    while (jobCache.size > MAX_CACHED_JOBS) jobCache.delete(jobCache.keys().next().value);
  }

  function setMirrorActive(kind, job) {
    mirror[kind].active = job ?? null;
    if (job?.benchId) jobCache.delete(job.benchId);
  }

  function noteFinishedJobs(kind, history) {
    if (!Array.isArray(history)) return;
    for (const j of history) {
      if (!j?.benchId || j.status === "running") continue;
      const key = `${kind}:${j.benchId}:${j.status}:${j.completedAt ?? ""}`;
      if (seenFinished.has(key)) continue;
      seenFinished.add(key);
      if (seededEvents && typeof onEvent === "function") {
        try { onEvent(kind, j); } catch { /* ignore */ }
      }
    }
  }

  const hasActiveMirror = () => Boolean(mirror.decode.active || mirror.prefill.active || mirror.quality.active);
  const isBusyState = () => hasActiveMirror() || pendingStart || uncertainActive || healthActive || !knownState;

  function markDisconnected(reason) {
    connected = false;
    verified = false;
    runnerCapabilities = null;
    lastError = reason || "runner unavailable";
    mirror.liveDecodeTps = {};
    reschedule();
  }

  function markConnected() {
    connected = true;
    lastError = null;
  }

  function verifyIdentity(payload) {
    if (!payload || typeof payload !== "object") return "invalid runner handshake payload";
    if (payload.version !== RUNNER_PROTOCOL_VERSION) return `protocol version mismatch (expected ${RUNNER_PROTOCOL_VERSION}, got ${payload.version})`;
    if (payload.runnerId !== sparkId) return `runner id mismatch (expected ${sparkId}, got ${payload.runnerId})`;
    if (Number.isInteger(payload.displayPort)) displayPort = payload.displayPort;
    runnerCapabilities = payload.capabilities && typeof payload.capabilities === "object" ? { ...payload.capabilities } : {};
    verified = true;
    return null;
  }

  const status = () => ({
    mode: "remote",
    id: sparkId,
    connected,
    stale: !connected || lastSyncAt === null || uncertainActive,
    error: lastError,
    lastSyncAt,
    ...(displayPort != null ? { displayPort } : {}),
  });

  function reschedule() {
    if (!started) return;
    if (timer) clearTimeout(timer);
    const delay = !connected || uncertainActive ? intervals.disconnected : hasActiveMirror() || healthActive ? intervals.active : intervals.idle;
    timer = setTimeout(() => { timer = null; void sync(); }, delay);
    timer.unref?.();
  }

  function applyHealthSnapshot(health, reqEpoch) {
    if (reqEpoch !== mutationEpoch) return;
    knownState = true;
    const active = Boolean(health?.activeKind || (Number(health?.activeCount) > 0));
    healthActive = active;
    if (active && (!hasActiveMirror() || uncertainActive)) void sync();
    else if (!active && (uncertainActive || hasActiveMirror())) { uncertainActive = false; void sync(); }
  }

  async function ensureVerified({ force = false } = {}) {
    if (!force && verified && connected) return { ok: true };
    const reqEpoch = mutationEpoch;
    const r = await send("GET", "/v1/health", null, { timeoutMs: DEFAULT_TIMEOUT_MS });
    if (!r.transportOk || r.status !== 200) {
      const msg = r.transportOk ? r.json?.error || `HTTP ${r.status}` : r.error;
      markDisconnected(msg);
      return { ok: false, error: msg };
    }
    const mismatch = verifyIdentity(r.json);
    if (mismatch) { markDisconnected(mismatch); return { ok: false, error: mismatch }; }
    markConnected();
    applyHealthSnapshot(r.json, reqEpoch);
    return { ok: true, health: r.json };
  }

  async function sync() {
    if (syncInFlight) return syncInFlight;
    const reqEpoch = mutationEpoch;
    syncInFlight = (async () => {
      try {
        const r = await send("GET", "/v1/state", null, { timeoutMs: DEFAULT_TIMEOUT_MS });
        if (!r.transportOk || r.status !== 200) {
          markDisconnected(r.transportOk ? r.json?.error || `HTTP ${r.status}` : r.error);
          return false;
        }
        const mismatch = verifyIdentity(r.json);
        if (mismatch) { markDisconnected(mismatch); return false; }
        markConnected();
        // Never let a stale sync that started before a mutation overwrite newer active/pending state.
        if (reqEpoch !== mutationEpoch || pendingStart) return true;
        const st = r.json;
        lastSyncAt = Date.now();
        knownState = true;
        uncertainActive = false;
        for (const kind of ["decode", "prefill", "quality"]) {
          setMirrorActive(kind, st[kind]?.active ?? null);
          mirror[kind].last = st[kind]?.last ?? null;
          mirror[kind].history = Array.isArray(st[kind]?.history) ? st[kind].history : [];
          mirror[kind].hasData = true;
          noteFinishedJobs(kind, mirror[kind].history);
        }
        if (mirror.quality.lastFull && mirror.quality.last?.benchId !== mirror.quality.lastFull.benchId) {
          mirror.quality.lastFull = jobCache.get(mirror.quality.last?.benchId) ?? null;
        }
        healthActive = hasActiveMirror();
        mirror.liveDecodeTps = st.liveDecodeTps && typeof st.liveDecodeTps === "object" ? st.liveDecodeTps : {};
        seededEvents = true;
        return true;
      } finally {
        syncInFlight = null;
        reschedule();
      }
    })();
    return syncInFlight;
  }

  async function requireCapability(cap, statusCode, message) {
    const v = await ensureVerified({ force: true });
    if (!v.ok) return unavailableResult(sparkId, v.error);
    return runnerCapabilities?.[cap] === true ? null : { status: statusCode, json: { error: message } };
  }

  async function callRpc(method, reqPath, body = null, { timeoutMs = DEFAULT_TIMEOUT_MS, requireVerify = false } = {}) {
    if (requireVerify || !verified) {
      const v = await ensureVerified();
      if (!v.ok) return { transportOk: false, preSendFailure: true, ...unavailableResult(sparkId, v.error) };
    }
    const r = await send(method, reqPath, body, { timeoutMs });
    if (!r.transportOk) { markDisconnected(r.error); return { transportOk: false, preSendFailure: false, ...unavailableResult(sparkId, r.error) }; }
    markConnected();
    return { transportOk: true, status: r.status, json: r.json };
  }

  async function withStartLock(fn) {
    if (startLock) return { status: 409, json: { error: "A benchmark start is already in progress for this Spark" } };
    startLock = true;
    try { return await fn(); } finally { startLock = false; }
  }

  /** Run a start/relaunch POST while holding one pending admission slot and handling uncertain disconnects. */
  async function runStartRpc(kind, reqPath, body, { accept200 = false } = {}) {
    mutationEpoch += 1;
    pendingStart = true;
    try {
      const r = await callRpc("POST", reqPath, body, { requireVerify: true });
      if (!r.transportOk) {
        if (!r.preSendFailure) {
          // SSH dropped after POST was transmitted: Sparky may have accepted the uncancellable job.
          uncertainActive = true;
          reschedule();
        }
        return { status: r.status, json: r.json };
      }
      if ((r.status === 202 || (accept200 && r.status === 200)) && r.json) {
        knownState = true;
        uncertainActive = false;
        healthActive = true;
        setMirrorActive(kind, r.json);
        reschedule();
      } else if (r.status === 409) {
        void sync();
      }
      return { status: r.status, json: r.json };
    } finally {
      pendingStart = false;
    }
  }

  function updateAfterJobRead(kind, benchId, res, reqEpoch) {
    if (!res.transportOk || reqEpoch !== mutationEpoch) return;
    if (res.status === 404 && mirror[kind].active?.benchId === benchId) { void sync(); return; }
    if (res.status !== 200 || !res.json) return;
    const job = res.json;
    if (job.status === "running") {
      setMirrorActive(kind, job);
      healthActive = true;
      if (kind === "decode" && job.config?.port != null) {
        mirror.liveDecodeTps = { [job.config.port]: Number.isFinite(job.progress?.liveTps) ? Math.max(0, job.progress.liveTps) : 0 };
      }
      reschedule();
    } else {
      cacheJob(job);
      if (mirror[kind].active?.benchId === job.benchId) {
        mirror[kind].active = null;
        healthActive = hasActiveMirror();
        if (kind === "decode") mirror.liveDecodeTps = {};
        void sync();
      }
    }
  }

  function offlineGetFallback(kind, benchId, r, allowHistory) {
    // Active/uncertain jobs must never serve stale cached terminal records on disconnect.
    if (mirror[kind].active?.benchId === benchId || uncertainActive) return { status: r.status, json: r.json };
    const cached = jobCache.get(benchId) || (allowHistory ? mirror[kind].history.find((j) => j.benchId === benchId) : null);
    if (cached && cached.status !== "running") return { status: 200, json: cached };
    return { status: r.status, json: r.json };
  }

  function simpleOps(kind, defaults) {
    const base = `/v1/${kind}`;
    return {
      async list(port) {
        const reqEpoch = mutationEpoch;
        const r = await callRpc("GET", `${base}${buildQuery({ port })}`);
        if (r.transportOk && r.status === 200 && r.json) {
          if (reqEpoch === mutationEpoch && !pendingStart) {
            setMirrorActive(kind, r.json.active ?? null);
            mirror[kind].last = r.json.last ?? null;
            mirror[kind].history = Array.isArray(r.json.history) ? r.json.history : [];
            mirror[kind].hasData = true;
            if (uncertainActive) void sync();
          }
          return { status: 200, json: { ...r.json, runner: status() } };
        }
        if (!r.transportOk) {
          if (!mirror[kind].hasData) return { status: r.status, json: r.json };
          return { status: 200, json: { active: mirror[kind].active, last: pickLastByPort(mirror[kind].history, port, false) || mirror[kind].last, history: mirror[kind].history, defaults, runner: status() } };
        }
        return { status: r.status, json: r.json };
      },
      start: (body) => runStartRpc(kind, base, body),
      async clear(port) {
        mutationEpoch += 1;
        const r = await callRpc("DELETE", `${base}${buildQuery({ port })}`, null, { requireVerify: true });
        if (r.transportOk && r.status === 200) {
          mirror[kind].history = port != null ? mirror[kind].history.filter((j) => j.config?.port !== port) : [];
          mirror[kind].last = pickLastByPort(mirror[kind].history, port, false);
        }
        return { status: r.status, json: r.json };
      },
      async get(benchId) {
        const reqEpoch = mutationEpoch;
        const r = await callRpc("GET", `${base}/${encodeURIComponent(benchId)}`);
        if (r.transportOk) { updateAfterJobRead(kind, benchId, r, reqEpoch); return { status: r.status, json: r.json }; }
        return offlineGetFallback(kind, benchId, r, true);
      },
      async cancel(benchId) {
        mutationEpoch += 1;
        const r = await callRpc("DELETE", `${base}/${encodeURIComponent(benchId)}`, null, { requireVerify: true });
        if (r.transportOk && r.status === 200) void sync();
        return { status: r.status, json: r.json };
      },
    };
  }

  const dec = simpleOps("decode", DECODE_BENCH_DEFAULTS);
  const pre = simpleOps("prefill", PREFILL_BENCH_DEFAULTS);

  return {
    enabled: true,
    sparkId,
    handles: (id) => id === sparkId,
    status,
    sync,
    hasKnownState: () => knownState,
    async awaitInitialSync(timeoutMs = 2_000) {
      if (knownState) return true;
      const p = sync();
      let timerId;
      try {
        return await Promise.race([p, new Promise((resolve) => { timerId = setTimeout(() => resolve(false), timeoutMs); })]);
      } finally { clearTimeout(timerId); }
    },
    withStartLock,
    start() { if (!started) { started = true; void sync(); } },
    stop() { started = false; if (timer) { clearTimeout(timer); timer = null; } },
    activeCount: () => (isBusyState() ? 1 : 0),
    hasActive: (id) => id === sparkId && (hasActiveMirror() || uncertainActive || healthActive),
    getActive: (kind, id) => (id === sparkId ? mirror[kind]?.active ?? null : null),
    isUnitBusy: (id) => id === sparkId && isBusyState(),
    getLiveDecodeTps(id, port) {
      if (id !== sparkId || !connected || !mirror.decode.active || mirror.decode.active.config?.port !== port) return null;
      const v = mirror.liveDecodeTps[port] ?? mirror.decode.active.progress?.liveTps;
      return Number.isFinite(v) ? Math.max(0, v) : 0;
    },
    getLastDecode: (id, port = null) => (id === sparkId ? pickLastByPort(mirror.decode.history, port, false) : null),
    getQualityFleetSummaries: () => mirror.quality.history.filter((j) => !j.config?.retryOf && !j.config?.assistedRetry && !j.config?.requireCalculator && !j.config?.verifyReasoning).map((j) => ({ ...j, sparkId })),
    async getQualityFleetSummariesLive() {
      const r = await callRpc("GET", "/v1/quality/fleet");
      if (r.transportOk && r.status === 200 && Array.isArray(r.json?.runs)) return r.json.runs.map((j) => ({ ...j, sparkId }));
      return mirror.quality.history.filter((j) => !j.config?.retryOf && !j.config?.assistedRetry && !j.config?.requireCalculator && !j.config?.verifyReasoning).map((j) => ({ ...j, sparkId }));
    },
    async checkUnitIdle() {
      const reqEpoch = mutationEpoch;
      const r = await send("GET", "/v1/health", null, { timeoutMs: DEFAULT_TIMEOUT_MS });
      if (!r.transportOk || r.status !== 200) {
        const msg = r.transportOk ? r.json?.error || `HTTP ${r.status}` : r.error;
        markDisconnected(msg);
        return { ok: false, status: 503, code: RUNNER_UNAVAILABLE_CODE, error: `Remote benchmark runner for ${sparkId} is unavailable; cannot verify unit is idle` };
      }
      const mismatch = verifyIdentity(r.json);
      if (mismatch) {
        markDisconnected(mismatch);
        return { ok: false, status: 503, code: RUNNER_UNAVAILABLE_CODE, error: `Remote benchmark runner for ${sparkId} is unavailable (${mismatch})` };
      }
      markConnected();
      applyHealthSnapshot(r.json, reqEpoch);
      if (r.json?.activeKind || Number(r.json?.activeCount) > 0) {
        return { ok: false, status: 409, error: `A ${r.json.activeKind || "remote"} benchmark is already running for this Spark` };
      }
      return { ok: true };
    },
    decodeList: dec.list, decodeStart: dec.start, decodeClear: dec.clear, decodeGet: dec.get, decodeCancel: dec.cancel,
    prefillList: pre.list, prefillStart: pre.start, prefillClear: pre.clear, prefillGet: pre.get, prefillCancel: pre.cancel,
    async qualityList(port, historyPortRaw) {
      const reqEpoch = mutationEpoch;
      const r = await callRpc("GET", `/v1/quality${buildQuery({ port, historyPort: historyPortRaw })}`);
      if (r.transportOk && r.status === 200 && r.json) {
        if (reqEpoch === mutationEpoch && !pendingStart) {
          setMirrorActive("quality", r.json.active ?? null);
          mirror.quality.last = r.json.last ?? null;
          if (r.json.last) { mirror.quality.lastFull = r.json.last; cacheJob(r.json.last); }
          else if (port == null || mirror.quality.lastFull?.config?.port === port) mirror.quality.lastFull = null;
          if (Array.isArray(r.json.history)) {
            if (historyPortRaw === "all" || (historyPortRaw == null && port == null)) {
              mirror.quality.history = r.json.history;
            } else {
              const targetPort = historyPortRaw != null && historyPortRaw !== "" ? Number.parseInt(String(historyPortRaw), 10) : port;
              const others = mirror.quality.history.filter((j) => j.config?.port !== targetPort);
              mirror.quality.history = [...r.json.history, ...others].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
            }
          }
          mirror.quality.hasData = true;
          if (uncertainActive) void sync();
        }
        return { status: 200, json: { ...r.json, runner: status() } };
      }
      if (!r.transportOk) {
        if (!mirror.quality.hasData) return { status: r.status, json: r.json };
        const hp = historyPortRaw === "all" ? null : historyPortRaw != null && historyPortRaw !== "" ? Number.parseInt(String(historyPortRaw), 10) : port;
        const filtered = mirror.quality.history.filter((j) => hp == null || !Number.isInteger(hp) || j.config?.port === hp);
        const picked = pickLastByPort(mirror.quality.history, port, true) || mirror.quality.last;
        const last = (picked && jobCache.get(picked.benchId)) || (picked && mirror.quality.lastFull?.benchId === picked.benchId ? mirror.quality.lastFull : picked);
        return { status: 200, json: { active: mirror.quality.active, last, history: filtered, defaults: QUALITY_BENCH_DEFAULTS, runner: status() } };
      }
      return { status: r.status, json: r.json };
    },
    async qualityStart(body) {
      if (body?.requireCalculator) {
        const blocked = await requireCapability("requireCalculator", 400, `Remote benchmark runner for ${sparkId} does not support requireCalculator; update the runner first`);
        if (blocked) return blocked;
      }
      if (body?.verifyReasoning) {
        const blocked = await requireCapability("verifyReasoning", 400, `Remote benchmark runner for ${sparkId} does not support verifyReasoning; update the runner first`);
        if (blocked) return blocked;
      }
      return runStartRpc("quality", "/v1/quality", body);
    },
    async qualityClear(port) {
      mutationEpoch += 1;
      const r = await callRpc("DELETE", `/v1/quality${buildQuery({ port })}`, null, { requireVerify: true });
      if (r.transportOk && r.status === 200) {
        mirror.quality.history = port != null ? mirror.quality.history.filter((j) => j.config?.port !== port) : [];
        if (port == null || mirror.quality.lastFull?.config?.port === port) mirror.quality.lastFull = null;
        if (port == null || mirror.quality.last?.config?.port === port) mirror.quality.last = pickLastByPort(mirror.quality.history, port, true);
        for (const [id, j] of jobCache.entries()) if (j.sparkId === sparkId && (port == null || j.config?.port === port)) jobCache.delete(id);
      }
      return { status: r.status, json: r.json };
    },
    async qualityDeleteRun(benchId) {
      mutationEpoch += 1;
      const r = await callRpc("DELETE", `/v1/quality/history/${encodeURIComponent(benchId)}`, null, { requireVerify: true });
      if (r.transportOk && r.status === 200) {
        mirror.quality.history = mirror.quality.history.filter((j) => j.benchId !== benchId);
        if (mirror.quality.lastFull?.benchId === benchId) mirror.quality.lastFull = null;
        if (mirror.quality.last?.benchId === benchId) mirror.quality.last = pickLastByPort(mirror.quality.history, null, true);
        jobCache.delete(benchId);
      }
      return { status: r.status, json: r.json };
    },
    async qualityGet(benchId) {
      const reqEpoch = mutationEpoch;
      const r = await callRpc("GET", `/v1/quality/${encodeURIComponent(benchId)}`);
      if (r.transportOk) { updateAfterJobRead("quality", benchId, r, reqEpoch); return { status: r.status, json: r.json }; }
      return offlineGetFallback("quality", benchId, r, false);
    },
    async qualityCancel(benchId) {
      mutationEpoch += 1;
      const r = await callRpc("DELETE", `/v1/quality/${encodeURIComponent(benchId)}`, null, { requireVerify: true });
      if (r.transportOk && r.status === 200) void sync();
      return { status: r.status, json: r.json };
    },
    async qualityPause(benchId) {
      mutationEpoch += 1;
      const r = await callRpc("POST", `/v1/quality/${encodeURIComponent(benchId)}/pause`, {}, { requireVerify: true });
      if (r.transportOk && r.status === 200 && r.json) setMirrorActive("quality", r.json);
      return { status: r.status, json: r.json };
    },
    async qualityResume(benchId, body = {}) {
      const saved = mirror.quality.active?.benchId === benchId ? null : (jobCache.get(benchId) || mirror.quality.history.find((j) => j.benchId === benchId));
      if (saved && saved.status !== "running" && saved.config?.requireCalculator) {
        const blocked = await requireCapability("requireCalculator", 409, `Remote benchmark runner for ${sparkId} does not support requireCalculator; update the runner before resuming`);
        if (blocked) return blocked;
      }
      if (saved && saved.status !== "running" && saved.config?.verifyReasoning) {
        const blocked = await requireCapability("verifyReasoning", 409, `Remote benchmark runner for ${sparkId} does not support verifyReasoning; update the runner before resuming`);
        if (blocked) return blocked;
      }
      return runStartRpc("quality", `/v1/quality/${encodeURIComponent(benchId)}/resume`, body, { accept200: true });
    },
    async qualityFidelityCompare(benchId, withId) {
      const r = await callRpc("GET", `/v1/quality/${encodeURIComponent(benchId)}/fidelity-compare${buildQuery({ with: withId })}`, null, { timeoutMs: FIDELITY_TIMEOUT_MS });
      return { status: r.status, json: r.json };
    },
    async qualityFidelitySide(benchId) {
      const r = await callRpc("GET", `/v1/quality/${encodeURIComponent(benchId)}/fidelity-side`, null, { timeoutMs: FIDELITY_TIMEOUT_MS });
      return { status: r.status, json: r.json };
    },
  };
}

export function createRemoteBenchFromEnv({ env = process.env, onEvent = null } = {}) {
  const cfg = parseRemoteBenchConfig(env);
  if (!cfg) return createDisabledRemoteBench();
  return createRemoteBenchClient({ ...cfg, onEvent });
}
