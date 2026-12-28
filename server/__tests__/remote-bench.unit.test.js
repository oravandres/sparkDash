/**
 * Offline unit tests for `server/remoteBench.js` (self-contained, no dependency on runner server):
 * - config validation & disabled client
 * - cold-connect pending work & empty fresh restart returning 503 (never healthy empty)
 * - stale read response never clobbering activeCount or active mirror
 * - pending admission counted once (never 2) & uncertain active retained when SSH drops before 202
 * - reconnect mirror refresh after uncancellable accepted job + once-only finished event emission
 * - terminal vs active cache eviction on resumed benchId + quality history/retry preservation
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  RUNNER_PROTOCOL_VERSION,
  RUNNER_UNAVAILABLE_CODE,
  createDisabledRemoteBench,
  createRemoteBenchClient,
  parseRemoteBenchConfig,
} from "../remoteBench.js";

function makeJob({ benchId, sparkId = "sparky", port = 18000, status = "completed", startedAt = 1000, retryOf = undefined, extraConfig = undefined }) {
  return {
    benchId, sparkId, status, startedAt, completedAt: status === "running" ? null : startedAt + 500,
    config: { port, modelId: "GLM-5.3-Flash", ...(retryOf ? { retryOf } : {}), ...(extraConfig || {}) },
    progress: { done: 1, total: 1 },
    results: { overallPct: 100, items: [{ id: "tok-1", ok: true }] },
  };
}

function createFakeRunnerTransport({ runnerId = "sparky", displayPort = 18000, capabilities = undefined } = {}) {
  const state = {
    online: true,
    version: RUNNER_PROTOCOL_VERSION,
    runnerId,
    displayPort,
    capabilities,
    decode: { active: null, history: [] },
    prefill: { active: null, history: [] },
    quality: { active: null, history: [] },
    jobs: new Map(),
    calls: [],
    interceptor: null,
  };
  const activeInfo = () => {
    for (const k of ["decode", "prefill", "quality"]) if (state[k].active) return { kind: k, job: state[k].active };
    return { kind: null, job: null };
  };
  const transport = async (method, reqPath, body) => {
    state.calls.push({ method, reqPath, body });
    if (state.interceptor) {
      const override = await state.interceptor(method, reqPath, body);
      if (override !== undefined) return override;
    }
    if (!state.online) return { transportOk: false, error: "ECONNREFUSED" };
    const url = new URL(reqPath, "http://localhost");
    const p = url.pathname;
    if (method === "GET" && p === "/v1/health") {
      const act = activeInfo();
      return { transportOk: true, status: 200, json: { ok: true, version: state.version, runnerId: state.runnerId, displayPort: state.displayPort, ...(state.capabilities ? { capabilities: state.capabilities } : {}), activeKind: act.kind, activeBenchId: act.job?.benchId ?? null, activeCount: act.job ? 1 : 0 } };
    }
    if (method === "GET" && p === "/v1/state") {
      return {
        transportOk: true,
        status: 200,
        json: {
          version: state.version, runnerId: state.runnerId, displayPort: state.displayPort,
          ...(state.capabilities ? { capabilities: state.capabilities } : {}),
          decode: { active: state.decode.active, last: state.decode.history[0] ?? null, history: state.decode.history },
          prefill: { active: state.prefill.active, last: state.prefill.history[0] ?? null, history: state.prefill.history },
          quality: { active: state.quality.active, last: state.quality.history.find((j) => !j.config?.retryOf) ?? state.quality.history[0] ?? null, history: state.quality.history },
          liveDecodeTps: {},
        },
      };
    }
    if (method === "GET" && p === "/v1/quality") {
      const port = url.searchParams.get("port") ? Number(url.searchParams.get("port")) : null;
      const hp = url.searchParams.get("historyPort");
      const filterPort = hp === "all" ? null : hp ? Number(hp) : port;
      const history = state.quality.history.filter((j) => filterPort == null || j.config?.port === filterPort);
      const last = history.find((j) => !j.config?.retryOf) ?? history[0] ?? null;
      return { transportOk: true, status: 200, json: { active: state.quality.active, last, history, defaults: {} } };
    }
    if (method === "GET" && p === "/v1/quality/fleet") {
      return { transportOk: true, status: 200, json: { runs: state.quality.history.filter((j) => !j.config?.retryOf) } };
    }
    const qMatch = /^\/v1\/quality\/([^/]+)$/.exec(p);
    if (method === "GET" && qMatch) {
      const j = state.jobs.get(qMatch[1]) || state.quality.history.find((x) => x.benchId === qMatch[1]);
      return j ? { transportOk: true, status: 200, json: j } : { transportOk: true, status: 404, json: { error: "Benchmark not found" } };
    }
    const resumeMatch = /^\/v1\/quality\/([^/]+)\/resume$/.exec(p);
    if (method === "POST" && resumeMatch) {
      const resumed = makeJob({ benchId: resumeMatch[1], status: "running", startedAt: 5000 });
      state.quality.active = resumed;
      state.jobs.set(resumed.benchId, resumed);
      return { transportOk: true, status: 202, json: resumed };
    }
    if (method === "POST" && (p === "/v1/decode" || p === "/v1/quality")) {
      const kind = p === "/v1/decode" ? "decode" : "quality";
      const job = makeJob({ benchId: `${kind}-new`, status: "running", startedAt: 4000 });
      state[kind].active = job;
      state.jobs.set(job.benchId, job);
      return { transportOk: true, status: 202, json: job };
    }
    return { transportOk: true, status: 404, json: { error: "Not found" } };
  };
  return { state, transport };
}

test("parseRemoteBenchConfig fails closed on partial or invalid config and disabled client is inert", () => {
  assert.equal(parseRemoteBenchConfig({}), null);
  assert.throws(() => parseRemoteBenchConfig({ SPARKDASH_BENCH_SOCKET: "/tmp/b.sock" }), /must be set together/);
  assert.throws(() => parseRemoteBenchConfig({ SPARKDASH_BENCH_ID: "sparky" }), /must be set together/);
  assert.throws(() => parseRemoteBenchConfig({ SPARKDASH_BENCH_SOCKET: "/tmp/b.sock", SPARKDASH_BENCH_ID: "../bad" }), /Invalid/);
  assert.deepEqual(parseRemoteBenchConfig({ SPARKDASH_BENCH_SOCKET: "/tmp/b.sock", SPARKDASH_BENCH_ID: "sparky" }), { socketPath: "/tmp/b.sock", sparkId: "sparky" });

  const off = createDisabledRemoteBench();
  assert.equal(off.enabled, false);
  assert.equal(off.handles("sparky"), false);
  assert.equal(off.activeCount(), 0);
  assert.equal(off.hasKnownState(), true);
});

test("cold-connect empty fresh restart reports 503 unavailable (never healthy) and keeps activeCount fail-closed", async () => {
  const { state, transport } = createFakeRunnerTransport();
  state.online = false;
  const client = createRemoteBenchClient({ socketPath: "/unused", sparkId: "sparky", transport });

  // Before any verified sync, cold-connect reserves 1 slot conservatively and never resets on unreachable
  assert.equal(client.activeCount(), 1);
  assert.equal(client.isUnitBusy("sparky"), true);
  assert.equal(await client.sync(), false);
  assert.equal(client.activeCount(), 1);
  assert.equal(client.status().connected, false);
  assert.equal(client.status().stale, true);

  // Empty fresh restart MUST return 503 RUNNER_UNAVAILABLE on reads, never 200 empty
  for (const r of [await client.decodeList(18000), await client.prefillList(18000), await client.qualityList(18000, "all")]) {
    assert.equal(r.status, 503);
    assert.equal(r.json.code, RUNNER_UNAVAILABLE_CODE);
  }

  // Identity mismatch also fails closed
  state.online = true;
  state.runnerId = "wrong-unit";
  assert.equal(await client.sync(), false);
  assert.match(client.status().error, /mismatch/);
  assert.equal((await client.decodeStart({ port: 18000, concurrencies: [1] })).status, 503);
  assert.equal(client.activeCount(), 1);
});

test("stale sync response cannot reset activeCount, pending admission counts as 1, and lost-response start refreshes mirror on reconnect", async () => {
  const { state, transport } = createFakeRunnerTransport();
  const client = createRemoteBenchClient({ socketPath: "/unused", sparkId: "sparky", transport });
  assert.equal(await client.sync(), true);
  assert.equal(client.activeCount(), 0);

  // 1. Stale sync started while runner was idle resolves AFTER a decodeStart succeeds -> must NOT drop activeCount
  let releaseStaleSync;
  const staleGate = new Promise((r) => (releaseStaleSync = r));
  let holdSyncOnce = true;
  state.interceptor = async (method, reqPath) => {
    if (method === "GET" && reqPath === "/v1/state" && holdSyncOnce) {
      holdSyncOnce = false;
      const staleSnapshot = {
        version: RUNNER_PROTOCOL_VERSION, runnerId: "sparky", displayPort: 18000,
        decode: { active: null, last: null, history: [] },
        prefill: { active: null, last: null, history: [] },
        quality: { active: null, last: null, history: [] },
        liveDecodeTps: {},
      };
      await staleGate;
      return { transportOk: true, status: 200, json: staleSnapshot };
    }
    return undefined;
  };

  const staleSyncP = client.sync();
  const started = await client.decodeStart({ port: 18000, concurrencies: [1] });
  assert.equal(started.status, 202);
  assert.equal(client.activeCount(), 1);
  releaseStaleSync();
  await staleSyncP;
  assert.equal(client.activeCount(), 1, "stale sync must not clear active mirror");
  assert.equal(client.getActive("decode", "sparky")?.benchId, "decode-new");

  // Clear decode job and sync back to idle
  state.decode.active = null;
  state.interceptor = null;
  assert.equal(await client.sync(), true);
  assert.equal(client.activeCount(), 0);

  // 2. Pending admission is counted as 1 while POST is in flight; SSH drop after acceptance keeps activeCount=1 and refreshes mirror on reconnect
  let releasePost;
  const postGate = new Promise((r) => (releasePost = r));
  state.interceptor = async (method, reqPath) => {
    if (method === "POST" && reqPath === "/v1/quality") {
      // Sparky accepts and starts the job, but SSH drops before returning 202 to Blade!
      const accepted = makeJob({ benchId: "q-accepted-lost-resp", status: "running", startedAt: 9000 });
      state.quality.active = accepted;
      state.jobs.set(accepted.benchId, accepted);
      await postGate;
      state.online = false;
      return { transportOk: false, error: "socket hang up" };
    }
    return undefined;
  };

  const startP = client.qualityStart({ port: 18000, categories: ["tokenizer"] });
  assert.equal(client.activeCount(), 1, "pending admission must count as 1 immediately");
  releasePost();
  const lostRes = await startP;
  assert.equal(lostRes.status, 503);
  assert.equal(lostRes.json.code, RUNNER_UNAVAILABLE_CODE);
  assert.equal(client.activeCount(), 1, "uncertain accepted start must stay counted while disconnected");
  assert.equal(await client.sync(), false);
  assert.equal(client.activeCount(), 1, "unreachable sync must not falsely reset uncertain active count");

  // Reconnect: checkUnitIdle sees active job on Sparky (409) and mirror refreshes with the uncancellable accepted job
  state.interceptor = null;
  state.online = true;
  const idleCheck = await client.checkUnitIdle();
  assert.equal(idleCheck.ok, false);
  assert.equal(idleCheck.status, 409);
  await client.sync();
  assert.equal(client.getActive("quality", "sparky")?.benchId, "q-accepted-lost-resp");
  assert.equal(client.status().stale, false);
  assert.equal(client.activeCount(), 1);
});

test("disconnect serves mirrored quality history/retries, evicts terminal cache on resumed active job, and emits finished events once", async () => {
  const { state, transport } = createFakeRunnerTransport();
  const stdRun = makeJob({ benchId: "q-std", status: "failed", startedAt: 1000 });
  const retryRun = makeJob({ benchId: "q-retry", status: "completed", startedAt: 2000, retryOf: "q-std" });
  state.quality.history = [retryRun, stdRun];
  state.jobs.set(stdRun.benchId, stdRun);
  state.jobs.set(retryRun.benchId, retryRun);

  const events = [];
  const client = createRemoteBenchClient({
    socketPath: "/unused",
    sparkId: "sparky",
    onEvent: (kind, job) => events.push({ kind, benchId: job.benchId, status: job.status }),
    transport,
  });

  // Initial sync seeds existing history without emitting old events
  assert.equal(await client.sync(), true);
  assert.equal(events.length, 0);

  // Warm terminal cache with failed run q-std and check qualityList preserves both standard last and retry in history
  assert.equal((await client.qualityGet("q-std")).status, 200);
  const qList = await client.qualityList(18000, null);
  assert.equal(qList.status, 200);
  assert.equal(qList.json.last.benchId, "q-std", "standard run preferred over retry for last");
  assert.deepEqual(qList.json.history.map((h) => h.benchId), ["q-retry", "q-std"]);

  // Resume q-std (same benchId transitions terminal -> active!), then disconnect!
  const resumed = await client.qualityResume("q-std", {});
  assert.equal(resumed.status, 202);
  state.online = false;

  // Disconnected GET on resumed active benchId MUST return 503 (never stale cached failed copy!)
  const activeGet = await client.qualityGet("q-std");
  assert.equal(activeGet.status, 503);
  assert.equal(activeGet.json.code, RUNNER_UNAVAILABLE_CODE);

  // Disconnected list still serves mirrored active + history + connected:false, stale:true
  const offList = await client.qualityList(18000, "all");
  assert.equal(offList.status, 200);
  assert.equal(offList.json.runner.connected, false);
  assert.equal(offList.json.runner.stale, true);
  assert.equal(offList.json.active.benchId, "q-std");
  assert.deepEqual(offList.json.history.map((h) => h.benchId), ["q-retry", "q-std"]);

  // Job completes while offline -> reconnect emits finished event exactly once
  const doneJob = makeJob({ benchId: "q-std", status: "completed", startedAt: 5000 });
  state.quality.active = null;
  state.quality.history = [doneJob, retryRun];
  state.jobs.set("q-std", doneJob);
  state.online = true;
  assert.equal(await client.sync(), true);
  assert.equal(client.activeCount(), 0);
  assert.deepEqual(events, [{ kind: "quality", benchId: "q-std", status: "completed" }]);
  assert.equal(await client.sync(), true);
  assert.equal(events.length, 1);

  // Start lock blocks concurrent admission races
  let releaseFirst;
  const p1 = client.withStartLock(async () => { await new Promise((r) => (releaseFirst = r)); return { status: 202, json: { ok: true } }; });
  assert.equal((await client.withStartLock(async () => ({ status: 202, json: {} }))).status, 409);
  releaseFirst();
  assert.equal((await p1).status, 202);
});

test("old runner without requireCalculator capability is rejected pre-POST while optional assisted and upgraded runner succeed", async () => {
  const { state, transport } = createFakeRunnerTransport();
  const savedReq = makeJob({
    benchId: "q-req-fail", status: "failed", startedAt: 2000, retryOf: "q-src",
    extraConfig: { boundedThinking: true, assistedRetry: true, requireCalculator: true },
  });
  state.quality.history = [savedReq];
  state.jobs.set(savedReq.benchId, savedReq);
  const client = createRemoteBenchClient({ socketPath: "/unused", sparkId: "sparky", transport });
  assert.equal(await client.sync(), true);

  const reqBody = { port: 18000, retryOf: "q-src", retryItemIds: ["mmlupro-00001"], boundedThinking: true, assistedRetry: true, requireCalculator: true };
  const rejected = await client.qualityStart(reqBody);
  assert.equal(rejected.status, 400);
  assert.match(rejected.json.error, /requireCalculator/);
  assert.equal(state.calls.some((c) => c.method === "POST" && c.reqPath === "/v1/quality"), false);

  const resumeBlocked = await client.qualityResume("q-req-fail", {});
  assert.equal(resumeBlocked.status, 409);
  assert.equal(state.calls.some((c) => c.method === "POST" && c.reqPath.endsWith("/resume")), false);

  // Optional assistedRetry without requireCalculator still works against an old runner
  const optOk = await client.qualityStart({ port: 18000, retryOf: "q-src", retryItemIds: ["mmlupro-00001"], boundedThinking: true, assistedRetry: true });
  assert.equal(optOk.status, 202);
  state.quality.active = null;

  // Upgraded runner advertising capabilities.requireCalculator accepts start and forwards requireCalculator: true
  state.capabilities = { requireCalculator: true };
  const reqOk = await client.qualityStart(reqBody);
  assert.equal(reqOk.status, 202);
  const lastPost = [...state.calls].reverse().find((c) => c.method === "POST" && c.reqPath === "/v1/quality");
  assert.equal(lastPost?.body?.requireCalculator, true);
});
