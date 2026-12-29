/**
 * End-to-end integration test: Blade (`server/index.js`) with opt-in `SPARKDASH_BENCH_SOCKET` +
 * `SPARKDASH_BENCH_ID=sparky` connected through a controllable UDS relay to Sparky (`server/benchRunner.js`).
 * Verifies: conflict (409) & offline (503) checked before 3s start cooldown (never masked as 429),
 * showcase mutual exclusion, empty fresh restart returns 503, durable job survives disconnect + Blade
 * restart, cross-unit Fidelity compare, fleet/reference pinning, failed-item retry after cooldown,
 * local unit (`beta`) unaffected, and partial env config fails fast.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isolatedConfigEnv } from "./isolatedEnv.js";
import { writeFidelitySide } from "../collectors/qualityFidelity.js";
import { SCORING_VERSION, SUITE_VERSION } from "../collectors/qualitySuite.js";
import { DS41_PRIMARY, ds41Models, ds41V0150Metrics } from "../collectors/__tests__/fixtures/ds41.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function freePort() {
  const s = net.createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function waitFor(fn, timeoutMs = 15_000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Controllable UDS relay mimicking SSH StreamLocal forwarding (`bladeSock` -> `runnerSock`). */
async function startUdsRelay(bladeSock, runnerSock) {
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(runnerSock);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const drop = () => { sockets.delete(client); sockets.delete(upstream); client.destroy(); upstream.destroy(); };
    client.on("error", drop);
    upstream.on("error", drop);
    client.on("close", drop);
    upstream.on("close", drop);
  });
  await unlink(bladeSock).catch(() => {});
  server.listen(bladeSock);
  await once(server, "listening");
  return {
    async stop() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
      await unlink(bladeSock).catch(() => {});
    },
  };
}

async function createFakeLlm({ probeOnly = false } = {}) {
  const authHeaders = [];
  let gate = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      if (req.headers.authorization) authHeaders.push(req.headers.authorization);
      const body = raw ? JSON.parse(raw) : null;
      const json = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/v1/models") return json(ds41Models([DS41_PRIMARY], "ds41"));
      if (req.url === "/metrics") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end(ds41V0150Metrics()); }
      if (req.url === "/health") return json({ status: "ok", ready: true });
      if (!probeOnly && req.url === "/v1/completions") {
        if (gate) await gate.promise;
        const n = Math.max(2, Math.min(20, Math.floor(String(body?.prompt || "").length / 500) || 4));
        const ids = Array.from({ length: n }, (_, i) => 1000 + i);
        const rows = [null, ...ids.slice(1).map((id) => ({ 5: { logprob: -0.1, rank: 1 }, 6: { logprob: -3.0, rank: 2 }, [String(id)]: { logprob: -1.5, rank: 9 } }))];
        return json({ choices: [{ text: "a", prompt_logprobs: rows, ...(body?.prompt_logprobs === 1 ? {} : { prompt_token_ids: ids }) }], usage: { prompt_tokens: n } });
      }
      if (!probeOnly && req.url === "/v1/chat/completions") {
        if (gate) await gate.promise;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: DS41_PRIMARY, choices: [{ delta: { content: "dlof" }, finish_reason: null }] })}\n\n`);
        await new Promise((r) => setTimeout(r, 5));
        res.write(`data: ${JSON.stringify({ model: DS41_PRIMARY, choices: [{ delta: { content: "rosnet" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } })}\n\n`);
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
    authHeaders,
    hold() { let release; gate = { promise: new Promise((r) => (release = r)), release }; },
    release() { gate?.release(); gate = null; },
    close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); },
  };
}

function spawnBlade({ bladeTmp, port, benchSocket, benchId }) {
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env, ...isolatedConfigEnv(bladeTmp),
      BIND_HOST: "127.0.0.1", PORT: String(port), SPARKDASH_TOKEN: "", HOME: bladeTmp,
      SPARKDASH_BENCH_SOCKET: benchSocket, SPARKDASH_BENCH_ID: benchId,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  return { child, getLogs: () => out };
}

test("Blade fails fast when SPARKDASH_BENCH_SOCKET is set without SPARKDASH_BENCH_ID", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rb-cfg-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await writeFile(path.join(tmp, "sparks.json"), '{"sparks":[]}\n');
  const { child } = spawnBlade({ bladeTmp: tmp, port: await freePort(), benchSocket: path.join(tmp, "b.sock"), benchId: "" });
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 5_000);
  try { assert.notEqual((await once(child, "exit", { signal: ac.signal }).catch((e) => { if (ac.signal.aborted) assert.fail("Blade did not fail fast within 5s"); throw e; }))[0], 0); }
  finally {
    clearTimeout(timer);
    if (child.pid && child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); const kt = setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"), 1_000); try { await once(child, "exit"); } finally { clearTimeout(kt); } }
  }
});

test("Blade routes sparky benches to Sparky runner, enforces conflict/offline before cooldown, survives restart, and keeps beta local", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "rb-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const runnerDir = path.join(tmp, "r-data");
  const runnerSockDir = path.join(tmp, "rs");
  const runnerSock = path.join(runnerSockDir, "r.sock");
  const bladeSock = path.join(tmp, "b.sock");
  const bladeDir = path.join(tmp, "blade");
  await mkdir(runnerSockDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(runnerDir, "quality-fidelity"), { recursive: true });
  await mkdir(path.join(bladeDir, "quality_fidelity_dir"), { recursive: true });

  const llm = await createFakeLlm(), sparkyProbe = await createFakeLlm({ probeOnly: true });
  t.after(() => Promise.all([llm.close(), sparkyProbe.close()]));
  const logicalPort = sparkyProbe.port;

  const priorSparky = {
    benchId: "sparky-prior-1", sparkId: "sparky", status: "completed", startedAt: 1000, completedAt: 2000, error: null,
    config: {
      port: logicalPort, modelId: DS41_PRIMARY, contextLength: 1048576, suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION,
      profile: "full", categories: ["tokenizer"], longSizes: [], longItems: 3, concurrency: 2, label: "prior-sparky", noiseFloor: false,
    },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 2, total: 2, message: "Done" },
    results: {
      overallPct: 50, categories: {}, skippedLongSizes: [],
      items: [
        { id: "tok-fixed-11", category: "tokenizer", ok: false, finishReason: "stop", error: null },
        { id: "tok-fixed-12", category: "tokenizer", ok: true, finishReason: "stop", error: null, response: "ok ".repeat(600) },
      ],
    },
    engine: { record: { backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 }, capabilities: null, modelsReachable: true, probedAt: 1000 },
  };
  await writeFile(path.join(runnerDir, "quality-bench-history.json"), JSON.stringify({ sparky: [priorSparky] }));

  const betaRun = {
    ...priorSparky, benchId: "beta-fid-1", sparkId: "beta", startedAt: 1500,
    config: { ...priorSparky.config, port: llm.port, categories: ["fidelity"], profile: "fidelity" },
    results: { overallPct: null, categories: {}, skippedLongSizes: [], items: [], fidelity: { corpusVersion: 1, k: 20, docs: 1, sideFile: true } },
  };
  await writeFile(path.join(bladeDir, "quality_bench_history_path.json"), JSON.stringify({ beta: [betaRun] }));
  await writeFile(path.join(bladeDir, "sparks.json"), JSON.stringify({
    sparks: [
      { id: "sparky", name: "Sparky", lanIp: "127.0.0.1", isLocal: true, llmPorts: [logicalPort], ssh: { host: "127.0.0.1", user: os.userInfo().username, auth: "key" } },
      { id: "beta", name: "Beta", lanIp: "127.0.0.1", isLocal: true, llmPorts: [llm.port], ssh: { host: "127.0.0.1", user: os.userInfo().username, auth: "key" } },
    ],
  }));

  const runner = spawn(process.execPath, ["server/benchRunner.js"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env, HOME: tmp, SPARKDASH_RUNNER_SOCKET: runnerSock, SPARKDASH_RUNNER_DIR: runnerDir,
      SPARKDASH_RUNNER_ID: "sparky", SPARKDASH_RUNNER_HOST: "127.0.0.1",
      SPARKDASH_RUNNER_PORT: String(llm.port), SPARKDASH_RUNNER_DISPLAY_PORT: String(logicalPort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { if (runner.exitCode === null) runner.kill("SIGTERM"); });
  await waitFor(async () => {
    if (runner.exitCode !== null) throw new Error(`runner exited ${runner.exitCode}`);
    try { const s = net.connect(runnerSock); await once(s, "connect"); s.destroy(); return true; } catch { return false; }
  });

  let relay = await startUdsRelay(bladeSock, runnerSock);
  t.after(async () => { if (relay) await relay.stop(); });

  let bladePort = await freePort(); while (bladePort === logicalPort) bladePort = await freePort();
  let blade = spawnBlade({ bladeTmp: bladeDir, port: bladePort, benchSocket: bladeSock, benchId: "sparky" });
  t.after(() => { if (blade.child.exitCode === null) blade.child.kill("SIGTERM"); });
  await waitFor(() => blade.getLogs().includes("server listening"));

  const base = `http://127.0.0.1:${bladePort}`;
  const req = async (p, body = undefined, method = "GET") => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, json: await res.json() };
  };

  // 1. Reject custom host on remote-runner unit (400, no local fallback)
  assert.equal((await req("/api/sparks/sparky/llm/quality-bench", { port: logicalPort, host: "127.0.0.1", categories: ["tokenizer"] }, "POST")).status, 400);

  // 2. Start durable Fidelity job on sparky while holding completions (records 3s benchCooldown)
  llm.hold();
  const started = await req("/api/sparks/sparky/llm/quality-bench", { port: logicalPort, categories: ["fidelity"], modelId: DS41_PRIMARY }, "POST");
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const benchId = started.json.benchId;
  assert.equal(started.json.config.port, logicalPort);

  // 3. Immediately inside 3s cooldown: conflict (409) wins over 429; showcase also returns 409
  assert.equal((await req("/api/sparks/sparky/llm/bench", { port: logicalPort, concurrencies: [1] }, "POST")).status, 409);
  assert.equal((await req("/api/sparks/sparky/llm/showcase", { port: logicalPort, prompts: ["hello world"] }, "POST")).status, 409);

  // 4. Drop SSH relay mid-job inside cooldown: offline (503) wins over 429; list serves mirror; GET active returns 503
  await relay.stop();
  relay = null;
  const offlineStart = await req("/api/sparks/sparky/llm/bench", { port: logicalPort, concurrencies: [1] }, "POST");
  assert.equal(offlineStart.status, 503);
  assert.equal(offlineStart.json.code, "RUNNER_UNAVAILABLE");
  assert.equal((await req("/api/sparks/sparky/llm/showcase", { port: logicalPort, prompts: ["hello world"] }, "POST")).status, 503);

  const offlineList = await req(`/api/sparks/sparky/llm/quality-bench?port=${logicalPort}`);
  assert.equal(offlineList.status, 200);
  assert.equal(offlineList.headers.get("cache-control"), "no-store");
  assert.equal(offlineList.json.runner?.connected, false);
  assert.equal(offlineList.json.active?.benchId, benchId);
  const offlineDetail = await fetch(`${base}/api/sparks/sparky/llm/quality-bench/${benchId}`, {
    headers: { "Accept-Encoding": "gzip" },
  });
  await offlineDetail.text();
  assert.equal(offlineDetail.status, 503);
  assert.equal(offlineDetail.headers.get("content-encoding"), null);

  // 5. Restart Blade WHILE relay is still down: empty fresh restart MUST report 503 (never healthy 200)
  blade.child.kill("SIGTERM");
  await once(blade.child, "exit");
  blade = spawnBlade({ bladeTmp: bladeDir, port: bladePort, benchSocket: bladeSock, benchId: "sparky" });
  await waitFor(() => blade.getLogs().includes("server listening"));
  const coldOfflineList = await req(`/api/sparks/sparky/llm/quality-bench?port=${logicalPort}`);
  assert.equal(coldOfflineList.status, 503);
  assert.equal(coldOfflineList.json.code, "RUNNER_UNAVAILABLE");

  // 6. Let job finish on Sparky while Blade is offline, then restore relay -> reattach with results + fidelity side file
  llm.release();
  relay = await startUdsRelay(bladeSock, runnerSock);
  const finished = await waitFor(async () => {
    const r = await req(`/api/sparks/sparky/llm/quality-bench/${benchId}`);
    return r.status === 200 && r.json.status !== "running" ? r.json : null;
  }, 20_000);
  assert.equal(finished.status, "completed");
  assert.equal(finished.config.port, logicalPort);
  const poll = await req(`/api/sparks/sparky/llm/quality-bench?port=${logicalPort}&view=poll`);
  assert.equal(poll.json.last, null);
  assert.equal(poll.json.runner.connected, true);
  assert.equal(poll.json.history[0].benchId, benchId);
  const full = await req(`/api/sparks/sparky/llm/quality-bench?port=${logicalPort}`);
  assert.equal(full.json.last.benchId, benchId);
  assert.equal(finished.results.fidelity?.sideFile, true);
  assert.equal(llm.authHeaders.length, 0);
  const [remoteId, remoteGz] = await Promise.all([
    fetch(`${base}/api/sparks/sparky/llm/quality-bench/sparky-prior-1`, { headers: { "Accept-Encoding": "identity" } }),
    fetch(`${base}/api/sparks/sparky/llm/quality-bench/sparky-prior-1`, { headers: { "Accept-Encoding": "gzip" } }),
  ]);
  const [remoteIdText, remoteGzText] = await Promise.all([remoteId.text(), remoteGz.text()]);
  assert.equal(remoteId.status, 200);
  assert.equal(remoteId.headers.get("content-encoding"), null);
  assert.equal(remoteGz.status, 200);
  assert.equal(remoteGz.headers.get("content-encoding"), "gzip");
  assert.ok((remoteGz.headers.get("vary") || "").toLowerCase().includes("accept-encoding"));
  assert.equal(remoteGzText, remoteIdText);

  // 7. Cross-unit (both directions) & same-unit Fidelity compare, fleet merge, reference pin
  const sparkySideRes = await new Promise((resolve, reject) => {
    const r = http.request({ socketPath: runnerSock, method: "GET", path: `/v1/quality/${benchId}/fidelity-side` }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    r.on("error", reject);
    r.end();
  });
  writeFidelitySide("beta-fid-1", { ...sparkySideRes, benchId: "beta-fid-1", sparkId: "beta" }, path.join(bladeDir, "quality_fidelity_dir"));

  assert.equal((await req(`/api/sparks/sparky/llm/quality-bench/${benchId}/fidelity-compare?with=beta-fid-1&withSpark=beta`)).json.comparable, true);
  assert.equal((await req(`/api/sparks/beta/llm/quality-bench/beta-fid-1/fidelity-compare?with=${benchId}&withSpark=sparky`)).json.comparable, true);
  assert.equal((await req(`/api/sparks/sparky/llm/quality-bench/${benchId}/fidelity-compare?with=${benchId}`)).json.comparable, true);

  const fleetIds = (await req("/api/quality-bench/runs")).json.runs.map((r) => r.benchId);
  assert.ok(fleetIds.includes(benchId) && fleetIds.includes("sparky-prior-1") && fleetIds.includes("beta-fid-1"));
  assert.equal((await req("/api/quality-bench/reference", { sparkId: "sparky", benchId }, "PUT")).json.ok, true);

  // 8. Local unit beta runs Decode locally; immediate retry hits 3s cooldown (429), then succeeds after waiting >3s
  const betaDec = await req("/api/sparks/beta/llm/bench", { port: llm.port, concurrencies: [1], maxTokens: 64, modelId: DS41_PRIMARY }, "POST");
  assert.equal(betaDec.status, 202, JSON.stringify(betaDec.json));
  const betaDone = await waitFor(async () => {
    const r = await req(`/api/sparks/beta/llm/bench/${betaDec.json.benchId}`);
    return r.status === 200 && r.json.status !== "running" ? r.json : null;
  });
  assert.equal(betaDone.status, "completed");

  const retryBody = { port: logicalPort, retryOf: "sparky-prior-1", retryItemIds: ["tok-fixed-11"], modelId: DS41_PRIMARY };
  assert.equal((await req("/api/sparks/sparky/llm/quality-bench", retryBody, "POST")).status, 429, "cooldown must remain enforced");
  await new Promise((r) => setTimeout(r, 3_150));
  const retryStart = await req("/api/sparks/sparky/llm/quality-bench", retryBody, "POST");
  assert.equal(retryStart.status, 202, JSON.stringify(retryStart.json));
  const retryDone = await waitFor(async () => {
    const r = await req(`/api/sparks/sparky/llm/quality-bench/${retryStart.json.benchId}`);
    return r.status === 200 && r.json.status !== "running" ? r.json : null;
  });
  assert.equal(retryDone.status, "completed", retryDone.error || JSON.stringify(retryDone));
  assert.equal(retryDone.results.items[0].ok, true);
});
