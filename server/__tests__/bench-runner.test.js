/**
 * Behavioral regression tests for standalone Sparky UDS runner (`server/benchRunner.js` +
 * `server/benchRunnerServer.js`): config/upstream pinning, unique UDS ownership before manager
 * recovery, owned 0700 dir / 0600 stale socket / rebind-safe close, isolation, and UDS execution.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBenchRunnerServer, parseRunnerConfig, pinRunnerUpstream } from "../benchRunnerServer.js";
import { SCORING_VERSION, SUITE_VERSION } from "../collectors/qualitySuite.js";
import { DS41_PRIMARY, ds41Models, ds41V0150Metrics } from "../collectors/__tests__/fixtures/ds41.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function sampleQualityRun({ benchId, sparkId, port = 18000, status = "completed", host = undefined }) {
  return {
    benchId, sparkId, status, startedAt: 1000, completedAt: status === "running" ? null : 2000,
    error: status === "failed" ? "Interrupted" : null,
    config: {
      port, modelId: DS41_PRIMARY, contextLength: 1048576, suiteVersion: SUITE_VERSION,
      scoringVersion: SCORING_VERSION, profile: "full", categories: ["tokenizer"],
      longSizes: [], longItems: 3, concurrency: 2, label: "imported-baseline", noiseFloor: false,
      ...(host ? { host } : {}),
    },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 1, total: 2, message: status === "completed" ? "Done" : "Interrupted" },
    results: {
      overallPct: 50, categories: {}, skippedLongSizes: [],
      items: [
        { id: "tok-fixed-11", category: "tokenizer", ok: false, finishReason: "stop", error: null },
        { id: "tok-fixed-12", category: "tokenizer", ok: true, finishReason: "stop", error: null },
      ],
    },
    engine: { record: { backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 }, capabilities: null, modelsReachable: true, probedAt: 1000 },
  };
}

function udsRequest(socketPath, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Accept: "application/json", ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}) };
    const req = http.request({ socketPath, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = text; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 15_000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function createFakeLlm() {
  const requests = [];
  let holdChat = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, body });
      const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/v1/models") return json(ds41Models([DS41_PRIMARY], "ds41"));
      if (req.url === "/metrics") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end(ds41V0150Metrics()); }
      if (req.url === "/health") return json({ status: "ok", ready: true });
      if (req.url === "/v1/completions") {
        const n = Math.max(2, Math.min(20, Math.floor(String(body?.prompt || "").length / 500) || 4));
        const ids = Array.from({ length: n }, (_, i) => 1000 + i);
        const rows = [null, ...ids.slice(1).map((id) => ({ 5: { logprob: -0.1, rank: 1 }, 6: { logprob: -3.0, rank: 2 }, [String(id)]: { logprob: -1.5, rank: 9 } }))];
        return json({ choices: [{ text: "a", prompt_logprobs: rows, ...(body?.prompt_logprobs === 1 ? {} : { prompt_token_ids: ids }) }], usage: { prompt_tokens: n } });
      }
      if (req.url === "/v1/chat/completions") {
        if (holdChat) await holdChat.promise;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: DS41_PRIMARY, choices: [{ delta: { content: "dlof" }, finish_reason: null }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 5));
        res.write(`data: ${JSON.stringify({ model: DS41_PRIMARY, choices: [{ delta: { content: "rosnet" }, finish_reason: "stop" }], usage: { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 } })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      res.writeHead(404);
      res.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    requests,
    pauseChats() { let release; holdChat = { promise: new Promise((r) => (release = r)), release }; },
    resumeChats() { holdChat?.release(); holdChat = null; },
    close: () => new Promise((r) => server.close(r)),
  };
}

test("parseRunnerConfig validates required fields and pinRunnerUpstream blocks foreign origins and redirects", async () => {
  assert.throws(() => parseRunnerConfig({}), /SPARKDASH_RUNNER_SOCKET/);
  assert.throws(
    () => parseRunnerConfig({ SPARKDASH_RUNNER_SOCKET: "/tmp/r.sock", SPARKDASH_RUNNER_DIR: "/tmp/d", SPARKDASH_RUNNER_ID: "sparky", SPARKDASH_RUNNER_HOST: "http://192.168.1.214", SPARKDASH_RUNNER_PORT: "8000" }),
    /bare host/
  );
  assert.deepEqual(
    parseRunnerConfig({ SPARKDASH_RUNNER_SOCKET: "/tmp/r.sock", SPARKDASH_RUNNER_DIR: "/tmp/d", SPARKDASH_RUNNER_ID: "sparky", SPARKDASH_RUNNER_HOST: "192.168.1.214", SPARKDASH_RUNNER_PORT: "8000", SPARKDASH_RUNNER_DISPLAY_PORT: "18000" }),
    { socketPath: "/tmp/r.sock", dataDir: "/tmp/d", runnerId: "sparky", targetHost: "192.168.1.214", targetPort: 8000, displayPort: 18000 }
  );

  const seen = [];
  const fakeAgent = {
    dispatch(opts, handler) {
      seen.push(opts.origin);
      let aborted = null;
      handler?.onResponseStart?.({ abort: (e) => { aborted = e; } }, opts.mockStatus ?? 200, [], "OK");
      return aborted;
    },
  };
  const fakeFetchObj = { fetch: async (url, init) => ({ url, redirect: init.redirect }) };
  const guard = pinRunnerUpstream("192.168.1.214", 8000, { agent: fakeAgent, fetchObj: fakeFetchObj });
  try {
    assert.throws(() => fakeAgent.dispatch({ origin: "http://127.0.0.1:8000" }, {}), /non-pinned/);
    assert.equal(fakeAgent.dispatch({ origin: "http://192.168.1.214:8000", mockStatus: 200 }, { onResponseStart() {} }), null);
    assert.match(fakeAgent.dispatch({ origin: "http://192.168.1.214:8000", mockStatus: 302 }, { onResponseStart() {} })?.message || "", /Blocked HTTP 302 redirect/);
    assert.throws(() => fakeFetchObj.fetch("http://evil.test/v1/models"), /non-pinned/);
    assert.equal((await fakeFetchObj.fetch("http://192.168.1.214:8000/metrics")).redirect, "error");
    assert.deepEqual(seen, ["http://192.168.1.214:8000", "http://192.168.1.214:8000"]);
  } finally {
    guard.restore();
  }
});

test("runner acquires unique UDS before manager recovery, enforces owned 0700 dir & 0600 stale sockets, and avoids unlink after rebind", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rbu-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sockDir = path.join(tmp, "s");
  const sockPath = path.join(sockDir, "r.sock");
  const dataDir = path.join(tmp, "d");
  const baseCfg = { runnerId: "sparky", dataDir, targetHost: "192.168.1.214", targetPort: 8000, displayPort: 18000 };

  // Preexisting non-0700 dir is rejected and NEVER chmodded; symlink dir is rejected
  const openDir = path.join(tmp, "open");
  await mkdir(openDir, { mode: 0o755 });
  await chmod(openDir, 0o755);
  const badDirRunner = createBenchRunnerServer(baseCfg);
  await assert.rejects(() => badDirRunner.listen(path.join(openDir, "r.sock")), /insecure socket directory/);
  assert.equal((await stat(openDir)).mode & 0o777, 0o755);
  assert.equal(badDirRunner.decode, null);

  const linkDir = path.join(tmp, "link");
  await symlink(tmp, linkDir);
  await assert.rejects(() => createBenchRunnerServer(baseCfg).listen(path.join(linkDir, "r.sock")), /real directory/);

  // Primary runner binds 0600 UDS in 0700 dir; second runner must NOT recover active file or unlink socket
  const runner1 = createBenchRunnerServer(baseCfg);
  t.after(() => runner1.close());
  await runner1.listen(sockPath);
  assert.equal((await stat(sockDir)).mode & 0o777, 0o700);
  assert.equal((await stat(sockPath)).mode & 0o777, 0o600);

  const activeFile = path.join(dataDir, "bench-active.json");
  const activeSnapshot = JSON.stringify({ jobs: [{ benchId: "live-1", sparkId: "sparky", status: "running", startedAt: 1000, config: { port: 18000 }, progress: {} }] });
  await writeFile(activeFile, activeSnapshot, { mode: 0o600 });

  const runner2 = createBenchRunnerServer(baseCfg);
  await assert.rejects(() => runner2.listen(sockPath), /Another runner is already listening/);
  assert.equal(runner2.decode, null);
  assert.equal(await readFile(activeFile, "utf8"), activeSnapshot);
  await assert.rejects(() => stat(path.join(dataDir, "bench-history.json")), { code: "ENOENT" });
  await runner2.close();
  assert.equal((await lstat(sockPath)).isSocket(), true);

  // If another server rebinds sockPath right as runner1's pipe closes, runner1.close() must not unlink the new inode
  const replacement = net.createServer();
  let replIno = null;
  const rebound = new Promise((resolve, reject) => {
    runner1.server.once("close", () => {
      replacement.once("error", reject);
      replacement.listen(sockPath, async () => { replIno = (await lstat(sockPath)).ino; resolve(); });
    });
  });
  await runner1.close();
  await rebound;
  assert.equal((await lstat(sockPath)).ino, replIno);
  await new Promise((r) => replacement.close(r));

  // Refuses non-socket regular file and non-0600 stale socket without unlinking either
  const regularFile = path.join(sockDir, "not-a-sock");
  await writeFile(regularFile, "keep");
  await assert.rejects(() => createBenchRunnerServer(baseCfg).listen(regularFile), /non-socket/);
  assert.equal(await readFile(regularFile, "utf8"), "keep");

  const wideSock = path.join(sockDir, "wide.sock");
  const dummy = net.createServer();
  await new Promise((resolve, reject) => { dummy.once("error", reject); dummy.listen(wideSock, resolve); });
  await chmod(wideSock, 0o644);
  await assert.rejects(() => createBenchRunnerServer(baseCfg).listen(wideSock), /mode 644/);
  assert.equal((await lstat(wideSock)).isSocket(), true);
  await new Promise((r) => dummy.close(r));
});

test("runner enforces unit isolation, rejects forbidden fields/auth headers, and guards foreign-port resume", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rbi-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, "d");
  await mkdir(path.join(dataDir, "quality-fidelity"), { recursive: true });
  await writeFile(path.join(dataDir, "quality-bench-history.json"), JSON.stringify({
    sparky: [
      sampleQualityRun({ benchId: "q-prior", sparkId: "sparky", port: 18000 }),
      sampleQualityRun({ benchId: "q-old-port", sparkId: "sparky", port: 8888, status: "failed" }),
      sampleQualityRun({ benchId: "q-old-host", sparkId: "sparky", port: 18000, status: "failed", host: "other.local" }),
    ],
    beta: [sampleQualityRun({ benchId: "q-other-unit", sparkId: "beta", port: 18000 })],
  }));

  const runner = createBenchRunnerServer({ runnerId: "sparky", dataDir, targetHost: "192.168.1.214", targetPort: 8000, displayPort: 18000 });
  t.after(() => runner.close());

  assert.deepEqual((await runner.dispatch("GET", "/v1/quality?historyPort=all")).json.history.map((h) => h.benchId), ["q-prior", "q-old-port", "q-old-host"]);
  assert.equal((await runner.dispatch("GET", "/v1/health")).json.capabilities?.requireCalculator, true);
  assert.equal((await runner.dispatch("GET", "/v1/state")).json.capabilities?.requireCalculator, true);
  assert.equal((await runner.dispatch("POST", "/v1/quality", { port: 18000, retryOf: "q-prior", retryItemIds: ["tok-fixed-11"], boundedThinking: true, requireCalculator: true })).status, 400);
  assert.equal((await runner.dispatch("GET", "/v1/quality/q-other-unit")).status, 404);
  assert.equal((await runner.dispatch("GET", "/v1/health", null, { authorization: "Bearer leak" })).status, 400);

  for (const [p, body] of [
    ["/v1/decode", { port: 18000, concurrencies: [1], host: "evil.test" }],
    ["/v1/decode", { port: 18000, concurrencies: [1], tls: true }],
    ["/v1/decode", { port: 18000, concurrencies: [1], apiKey: "secret-key" }],
    ["/v1/decode", { port: 8000, concurrencies: [1] }],
    ["/v1/prefill", { port: 18000, contextSizes: [1024], url: "http://127.0.0.1:9999" }],
    ["/v1/quality", { port: 18000, categories: ["tokenizer"], lanIp: "10.0.0.1" }],
  ]) assert.equal((await runner.dispatch("POST", p, body)).status, 400, p);

  assert.equal((await runner.dispatch("POST", "/v1/quality/q-old-port/resume", {})).status, 409);
  assert.equal((await runner.dispatch("POST", "/v1/quality/q-old-host/resume", {})).status, 409);
});

test("benchRunner UDS subprocess recovers stale 0600 socket and executes decode/prefill/quality/fidelity/retry", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "br-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sockDir = path.join(tmp, "s");
  const sockPath = path.join(sockDir, "r.sock");
  const dataDir = path.join(tmp, "data");
  await mkdir(sockDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(dataDir, "quality-fidelity"), { recursive: true, mode: 0o700 });

  // Seed a stale owned 0600 socket (simulating SIGKILL) so startup exercises safe stale-socket cleanup.
  const staleOwner = spawn(process.execPath, [
    "-e",
    `const n=require("node:net"),f=require("node:fs");n.createServer().listen(${JSON.stringify(sockPath)},()=>{f.chmodSync(${JSON.stringify(sockPath)},0o600);console.log("R");});`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let staleOut = "";
  staleOwner.stdout.on("data", (c) => (staleOut += c));
  await waitFor(() => staleOut.includes("R"), 5_000);
  staleOwner.kill("SIGKILL");
  await once(staleOwner, "exit");

  await writeFile(path.join(dataDir, "quality-bench-history.json"), JSON.stringify({ sparky: [sampleQualityRun({ benchId: "prior-sparky-1", sparkId: "sparky", port: 18000 })] }));
  const llm = await createFakeLlm();
  t.after(() => llm.close());

  const child = spawn(process.execPath, ["server/benchRunner.js"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env, HOME: tmp, SPARKDASH_RUNNER_SOCKET: sockPath, SPARKDASH_RUNNER_DIR: dataDir,
      SPARKDASH_RUNNER_ID: "sparky", SPARKDASH_RUNNER_HOST: "127.0.0.1",
      SPARKDASH_RUNNER_PORT: String(llm.port), SPARKDASH_RUNNER_DISPLAY_PORT: "18000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (c) => (logs += c));
  child.stderr.on("data", (c) => (logs += c));
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });

  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`benchRunner exited ${child.exitCode}:\n${logs}`);
    try { const h = await udsRequest(sockPath, "GET", "/v1/health"); return h.status === 200 ? h : null; } catch { return null; }
  }, 5_000).catch((err) => { throw new Error(`${err.message}\nrunner logs:\n${logs}`); });

  assert.equal((await stat(sockPath)).mode & 0o777, 0o600);
  assert.equal((await stat(sockDir)).mode & 0o777, 0o700);
  const health = (await udsRequest(sockPath, "GET", "/v1/health")).json;
  assert.equal(health.ok, true);
  assert.equal(health.runnerId, "sparky");
  assert.equal(health.displayPort, 18000);

  const waitDone = (route) => waitFor(async () => {
    const r = await udsRequest(sockPath, "GET", route);
    return r.json?.status !== "running" ? r.json : null;
  }, 20_000);

  // Decode + mutual exclusion + displayPort 18000 + zero auth leakage
  llm.pauseChats();
  const decStart = await udsRequest(sockPath, "POST", "/v1/decode", { port: 18000, concurrencies: [1], maxTokens: 64, modelId: DS41_PRIMARY });
  assert.equal(decStart.status, 202, JSON.stringify(decStart.json));
  assert.equal(decStart.json.config.port, 18000);
  assert.equal((await udsRequest(sockPath, "POST", "/v1/prefill", { port: 18000, contextSizes: [1024] })).status, 409);
  assert.equal((await udsRequest(sockPath, "POST", "/v1/quality", { port: 18000, categories: ["tokenizer"] })).status, 409);
  llm.resumeChats();
  assert.equal((await waitDone(`/v1/decode/${decStart.json.benchId}`)).status, "completed");
  assert.ok(llm.requests.every((r) => r.auth === null), "no Authorization header may leak");

  // Prefill completes with logical displayPort 18000
  const preStart = await udsRequest(sockPath, "POST", "/v1/prefill", { port: 18000, contextSizes: [1024], modelId: DS41_PRIMARY });
  assert.equal(preStart.status, 202);
  const preDone = await waitDone(`/v1/prefill/${preStart.json.benchId}`);
  assert.equal(preDone.status, "completed");
  assert.equal(preDone.config.port, 18000);

  // Quality Fidelity + same-unit compare + side file + failed-item retry + delete
  const fidStart = await udsRequest(sockPath, "POST", "/v1/quality", { port: 18000, categories: ["fidelity"], modelId: DS41_PRIMARY, backend: "ds41-fast" });
  assert.equal(fidStart.status, 202);
  const fidDone = await waitDone(`/v1/quality/${fidStart.json.benchId}`);
  assert.equal(fidDone.status, "completed");
  assert.equal(fidDone.results.fidelity?.sideFile, true);
  assert.equal((await udsRequest(sockPath, "GET", `/v1/quality/${fidDone.benchId}/fidelity-compare?with=${fidDone.benchId}`)).json.comparable, true);
  assert.equal((await udsRequest(sockPath, "GET", `/v1/quality/${fidDone.benchId}/fidelity-side`)).json.benchId, fidDone.benchId);

  const retryStart = await udsRequest(sockPath, "POST", "/v1/quality", {
    port: 18000, retryOf: "prior-sparky-1", retryItemIds: ["tok-fixed-11"], boundedThinking: true,
    modelId: DS41_PRIMARY, liveModelId: DS41_PRIMARY, backend: "ds41-fast", contextLength: 1048576,
  });
  assert.equal(retryStart.status, 202, JSON.stringify(retryStart.json));
  const retryDone = await waitDone(`/v1/quality/${retryStart.json.benchId}`);
  assert.equal(retryDone.status, "completed");
  assert.equal(retryDone.results.items[0].ok, true);
  assert.equal((await udsRequest(sockPath, "DELETE", `/v1/quality/history/${retryDone.benchId}`)).status, 200);
  assert.equal((await udsRequest(sockPath, "GET", `/v1/quality/${retryDone.benchId}`)).status, 404);

  // Clean SIGTERM shuts down and removes socket
  child.kill("SIGTERM");
  const [code] = await once(child, "exit");
  assert.equal(code, 0, `expected exit 0, logs:\n${logs}`);
  await assert.rejects(() => lstat(sockPath), { code: "ENOENT" });
});
