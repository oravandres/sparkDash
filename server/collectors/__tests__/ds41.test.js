import { strict as assert } from "node:assert";
import { test } from "node:test";
import { LlmProbe } from "../LlmProbe.js";
import { generateSuite, scoreItem, followCheck, SCORING_VERSION } from "../qualitySuite.js";
import { probeEngine } from "../qualityEngine.js";
import {
  DS41_PRIMARY as primary,
  DS41_ALIAS as alias,
  ds41Models,
  ds41OlderMetrics as sample,
  ds41V0150Metrics as nativeV0150,
} from "./fixtures/ds41.js";

function polls(t, ids = [primary, alias], { ownedBy, onRequest, probe: existingProbe } = {}) {
  const probe = existingProbe ?? new LlmProbe({ id: "sparky", lanIp: "127.0.0.1" }, 18000);
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  return async (metrics, { stepMs = 5000, modelsIds = ids, modelOwnedBy = ownedBy } = {}) => {
    now += stepMs;
    probe._fetch = async (url) => {
      const path = new URL(url).pathname;
      onRequest?.(path);
      switch (path) {
        case "/v1/models":
          return Response.json(ds41Models(modelsIds, modelOwnedBy));
        case "/metrics":
          return new Response(metrics, { status: metrics == null ? 503 : 200 });
        default:
          return new Response("", { status: 404 });
      }
    };
    return probe.probe();
  };
}

test("ds41-fast measures decode without implying prefill or a second model", async t => {
  const poll = polls(t);
  await poll(sample(10000));
  const live = await poll(sample(10500));
  assert.equal(live.backend, "ds41-fast");
  assert.equal(live.generationTps, 100);
  assert.equal(live.totalOutputTokens, 10500);
  assert.equal(live.requestsRunning, 4);
  assert.equal(live.prefillTps, null);
  assert.equal(live.totalPromptTokens, null);
  assert.deepEqual(live.models, [primary]);
  assert.equal(live.contextLength, 1048576);
  const quiet = await poll(sample(10500));
  assert.equal(quiet.measurementValid, true);
  assert.equal(quiet.generationTps, 0);
});

test("scrape loss and counter reset cannot leak stale rates or lifetime totals", async t => {
  const poll = polls(t, [alias, primary]);
  assert.equal((await poll(null)).measurementValid, false);
  assert.equal((await poll(sample(10000))).modelId, primary);
  await poll(sample(10500));
  for (const bad of [null, "ds41_steps_total 100", ""]) {
    assert.equal((await poll(bad)).measurementValid, false);
    const reseeded = await poll(sample(20000));
    assert.equal(reseeded.measurementValid, false);
    assert.equal(reseeded.generationTps, 0);
    assert.equal((await poll(sample(20500))).generationTps, 100);
  }
  const reset = await poll(sample(5));
  assert.equal(reset.measurementValid, false);
  assert.equal(reset.generationTps, 0);
  assert.equal((await poll(sample(15))).generationTps, 2);
});

test("legacy vLLM still reports prompt throughput and genuine model lists", async t => {
  const ids = [primary, "another-model"];
  const poll = polls(t, ids);
  await poll(sample(1000));
  const legacy = n => "vllm:prompt_tokens_total " + 2 * n + "\nvllm:generation_tokens_total " + n;
  await poll(legacy(2000));
  const live = await poll(legacy(2100));
  assert.equal(live.backend, "vllm");
  assert.deepEqual(live.models, ids);
  assert.equal(live.generationTps, 20);
  assert.equal(live.prefillTps, 40);
});

test("ds41-fast v0.15.0 with owned_by=ds41 maps native counters and distinguishes computed vs admitted/reused prefill", async t => {
  const requested = [];
  const poll = polls(t, [primary, alias], { ownedBy: "ds41", onRequest: p => requested.push(p) });

  const seed = await poll(nativeV0150());
  assert.equal(seed.backend, "ds41-fast");
  assert.equal(seed.modelId, primary);
  assert.deepEqual(seed.models, [primary]);
  assert.equal(seed.contextLength, 1048576);
  assert.equal(seed.measurementValid, false);
  assert.equal(seed.generationTps, 0);
  assert.equal(seed.prefillTps, null);
  assert.equal(seed.cachedPrefillTps, null);
  assert.equal(seed.uncachedPrefillTps, null);
  assert.equal(seed.totalOutputTokens, 54187);
  assert.equal(seed.totalPromptTokens, 4300814);
  assert.equal(seed.totalCachedTokens, 529535);
  assert.equal(seed.slotsActive, 0);
  assert.equal(seed.slotsTotal, 64);
  assert.deepEqual(seed.slots, { total: 64, running: 0, waiting: 0, prefilling: false, decoding: false, idle: true });
  assert.equal(seed.kvCacheUsage, 0);
  assert.equal(seed.kvCacheTokens, 8388608);
  assert.equal(seed.kvCacheTokensAvailable, 8388608);
  assert.equal(seed.kvCacheUsageBasis, "pool");
  assert.equal(seed.kvCacheMemoryBytes, null);
  // Lookup-level hits / (hits + misses) = 17 / (17 + 1553), distinct from reused/prompt tokens (12.31%).
  // prefixCacheHitsTotal/QueriesTotal are token-unit fields (src/api/types.ts), so request lookups stay null.
  assert.equal(seed.prefixCacheHitRate, 0.0108);
  assert.equal(seed.prefixCacheHitsTotal, null);
  assert.equal(seed.prefixCacheQueriesTotal, null);
  assert.equal(seed.mtpAcceptanceRate, 0.7495);
  assert.equal(seed.ttftP95Seconds, 0.45);
  assert.equal(seed.e2eP95Seconds, 11.024);
  assert.equal(seed.itlP95Seconds, null);
  assert.equal(seed.preemptionsTotal, null);
  assert.equal(seed.gpuMemoryUtilization, null);
  assert.equal(seed.engineVersion, null);
  assert.deepEqual(requested.filter(p => p === "/api/v0/models" || p === "/api/tags" || p === "/version"), []);

  // Mixed warm + cold prefill + 20 cancelled/admitted-only tokens over 5 s:
  // prefillTps must reflect actual computed prefills (500/5=100), not admitted prompt (10520/5=2104).
  const active = await poll(nativeV0150({
    emitted: 54437,
    activeSlots: 1,
    queueDepth: 2,
    kvUsed: 1048576,
    reused: 539535,
    prefilled: 3771759,
    prompt: 4311334,
    ttftSum: 652.935755,
    ttftCount: 1573,
  }));
  assert.equal(active.measurementValid, true);
  assert.equal(active.generationTps, 50);
  assert.equal(active.prefillTps, 100);
  assert.equal(active.uncachedPrefillTps, 100);
  assert.equal(active.cachedPrefillTps, 2000);
  assert.equal(active.totalPromptTokens, 4311334);
  assert.equal(active.totalCachedTokens, 539535);
  assert.equal(active.slotsActive, 1);
  assert.equal(active.slotsTotal, 64);
  assert.equal(active.requestsRunning, 1);
  assert.equal(active.requestsWaiting, 2);
  assert.equal(active.kvCacheUsage, 0.125);
  assert.equal(active.kvCacheTokensAvailable, 7340032);
  assert.equal(active.ttftSeconds, 0.8);
  assert.equal(active.decodeActive, true);
  assert.equal(active.prefillActive, false);

  // Pure warm-cache hit: admitted prompt + reused rise by 5000, actual prefill +0 -> prefillTps stays 0.
  const warmHit = await poll(nativeV0150({
    emitted: 54537,
    activeSlots: 1,
    queueDepth: 0,
    kvUsed: 1048576,
    reused: 544535,
    prefilled: 3771759,
    prompt: 4316334,
    ttftSum: 652.935755,
    ttftCount: 1573,
  }));
  assert.equal(warmHit.prefillTps, 0);
  assert.equal(warmHit.uncachedPrefillTps, 0);
  assert.equal(warmHit.cachedPrefillTps, 1000);

  // Stalled active slot (running > 0, no output or prefill progress) must not claim prefilling.
  const stalled = await poll(nativeV0150({
    emitted: 54537,
    activeSlots: 1,
    queueDepth: 0,
    kvUsed: 1048576,
    reused: 544535,
    prefilled: 3771759,
    prompt: 4316334,
    ttftSum: 652.935755,
    ttftCount: 1573,
  }));
  assert.equal(stalled.prefillActive, false);
  assert.equal(stalled.decodeActive, false);

  // Actual prefill progress with zero output yet sets prefillActive without fabricating decode.
  const prefilling = await poll(nativeV0150({
    emitted: 54537,
    activeSlots: 1,
    queueDepth: 0,
    kvUsed: 1048576,
    reused: 544535,
    prefilled: 3772259,
    prompt: 4316834,
    ttftSum: 652.935755,
    ttftCount: 1573,
  }));
  assert.equal(prefilling.prefillActive, true);
  assert.equal(prefilling.prefillTps, 100);
  assert.equal(prefilling.decodeActive, false);

  // Re-detect after 60 s still skips /slots, /api/v0/models, /api/tags and /version.
  const beforeRedetect = requested.length;
  await poll(nativeV0150({ emitted: 54537, reused: 544535, prefilled: 3772259, prompt: 4316834 }), { stepMs: 65000 });
  const redetectPaths = requested.slice(beforeRedetect);
  assert.deepEqual(redetectPaths.filter(p => p === "/slots" || p === "/api/v0/models" || p === "/api/tags" || p === "/version"), []);
});

test("stale sticky ds4 classification recovers to ds41-fast via owned_by or native /metrics", async t => {
  for (const modelOwnedBy of ["ds41", undefined]) {
    const probe = new LlmProbe({ id: "sparky", lanIp: "127.0.0.1" }, 18000);
    probe.serverIsOpenAI = true;
    probe.backendType = "ds4";
    probe.authOpen = true;
    probe._lastDetectAt = 10000;
    const poll = polls(t, [primary, alias], { ownedBy: modelOwnedBy, probe });
    const first = await poll(nativeV0150());
    assert.equal(first.backend, "ds41-fast");
    assert.equal(first.totalOutputTokens, 54187);
    assert.equal(first.slotsTotal, 64);
    const second = await poll(nativeV0150({ emitted: 54287, prefilled: 3771759, reused: 529535, prompt: 4301314 }));
    assert.equal(second.backend, "ds41-fast");
    assert.equal(second.measurementValid, true);
    assert.equal(second.generationTps, 20);
    assert.equal(second.prefillTps, 100);
  }
});

test("ds41-fast v0.15.0 scrape loss and prefill counter reset clear stale telemetry and re-seed cleanly", async t => {
  const poll = polls(t, [primary, alias], { ownedBy: "ds41" });
  await poll(nativeV0150());
  const ok = await poll(nativeV0150({ emitted: 54287, prefilled: 3771759, reused: 530035, prompt: 4301814 }));
  assert.equal(ok.measurementValid, true);
  assert.equal(ok.prefillTps, 100);

  for (const bad of [null, "ds41_steps_total 100", ""]) {
    const lost = await poll(bad);
    assert.equal(lost.backend, "ds41-fast");
    assert.equal(lost.measurementValid, false);
    assert.equal(lost.prefillTps, null);
    assert.equal(lost.cachedPrefillTps, null);
    assert.equal(lost.uncachedPrefillTps, null);
    assert.equal(lost.totalPromptTokens, null);
    assert.equal(lost.totalCachedTokens, null);
    assert.equal(lost.slotsTotal, 0);
    assert.equal(lost.kvCacheTokens, null);
    assert.equal(lost.kvCacheTokensAvailable, null);
    assert.equal(lost.ttftP95Seconds, null);
    assert.equal(lost.e2eP95Seconds, null);
    const reseeded = await poll(nativeV0150({ emitted: 55000, prefilled: 3780000, reused: 540000, prompt: 4320000 }));
    assert.equal(reseeded.measurementValid, false);
    assert.equal(reseeded.prefillTps, null);
    const resumed = await poll(nativeV0150({ emitted: 55100, prefilled: 3780500, reused: 540250, prompt: 4320750 }));
    assert.equal(resumed.measurementValid, true);
    assert.equal(resumed.generationTps, 20);
    assert.equal(resumed.prefillTps, 100);
    assert.equal(resumed.cachedPrefillTps, 50);
  }

  // Prefill/reused counter reset (even if emitted stays flat) marks unmeasured and re-seeds.
  const reset = await poll(nativeV0150({ emitted: 55100, prefilled: 100, reused: 0, prompt: 100 }));
  assert.equal(reset.measurementValid, false);
  assert.equal(reset.prefillTps, null);
  assert.equal(reset.cachedPrefillTps, null);
  const afterReset = await poll(nativeV0150({ emitted: 55150, prefilled: 600, reused: 250, prompt: 850 }));
  assert.equal(afterReset.measurementValid, true);
  assert.equal(afterReset.generationTps, 10);
  assert.equal(afterReset.prefillTps, 100);
  assert.equal(afterReset.cachedPrefillTps, 50);
});

test("prompt-only and older ds41-fast with owned_by=ds41 preserve unavailable prefill and unfabricated signals", async t => {
  // Prompt total without actual prefix prefill counter or lookup hits/misses keeps prefillTps and prefixCacheHitRate null.
  const promptOnly = polls(t, [primary, alias], { ownedBy: "ds41" });
  await promptOnly(nativeV0150({ includePrefix: false, includePrefixLookups: false, prompt: 1000 }));
  const measured = await promptOnly(nativeV0150({ includePrefix: false, includePrefixLookups: false, emitted: 54287, prompt: 6000 }));
  assert.equal(measured.backend, "ds41-fast");
  assert.equal(measured.measurementValid, true);
  assert.equal(measured.generationTps, 20);
  assert.equal(measured.totalPromptTokens, 6000);
  assert.equal(measured.totalCachedTokens, null);
  assert.equal(measured.prefillTps, null);
  assert.equal(measured.cachedPrefillTps, null);
  assert.equal(measured.uncachedPrefillTps, null);
  assert.equal(measured.prefixCacheHitRate, null);
  assert.equal(measured.prefixCacheHitsTotal, null);
  assert.equal(measured.prefixCacheQueriesTotal, null);

  // Older ds41-fast carrying owned_by=ds41 stays ds41-fast with unavailable fields kept null.
  const older = polls(t, [primary, alias], { ownedBy: "ds41" });
  await older(sample(10000));
  const olderLive = await older(sample(10500));
  assert.equal(olderLive.backend, "ds41-fast");
  assert.equal(olderLive.generationTps, 100);
  assert.equal(olderLive.prefillTps, null);
  assert.equal(olderLive.totalPromptTokens, null);
  assert.equal(olderLive.totalCachedTokens, null);
  assert.equal(olderLive.slots.total, null);
  assert.equal(olderLive.kvCacheUsage, 0.125);
  assert.equal(olderLive.kvCacheTokens, null);
  assert.equal(olderLive.kvCacheTokensAvailable, null);
  assert.equal(olderLive.ttftP95Seconds, null);
  assert.equal(olderLive.e2eP95Seconds, null);
  assert.equal(olderLive.mtpAcceptanceRate, null);
});

test("controls: real ds4 stays ds4 (never reclassified) and Ollama namespace containing ds41 stays ollama", async t => {
  // Real ds4 with gauge-only fallback (no ds4_tokens_decoded_total) stays ds4.
  const ds4 = new LlmProbe({ id: "spark1", lanIp: "127.0.0.1" }, 8888);
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  ds4._fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v1/models") return Response.json({ data: [{ id: "deepseek-v4", owned_by: "ds4.c", context_length: 131072 }] });
    if (path === "/metrics") return new Response("ds4_requests_inflight 1\nds4_decode_tok_s 14.5\n", { status: 200 });
    return new Response("", { status: 404 });
  };
  now += 5000;
  const ds4Snap = await ds4.probe();
  assert.equal(ds4Snap.backend, "ds4");
  assert.equal(ds4Snap.generationTps, 14.5);

  // Ollama model whose namespace includes "ds41" must stay ollama across probe() self-heal.
  const ollama = new LlmProbe({ id: "spark1", lanIp: "127.0.0.1" }, 11434);
  ollama._fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v1/models") return Response.json({ data: [{ id: "ds41user/model:latest", owned_by: "ds41user" }] });
    if (path === "/api/tags") return Response.json({ models: [{ name: "ds41user/model:latest" }] });
    return new Response("", { status: 404 });
  };
  now += 5000;
  const ollamaSnap = await ollama.probe();
  assert.equal(ollamaSnap.backend, "ollama");

  // Unrelated owner containing "ds41" substring serving vLLM /metrics must not misclassify as ds41-fast or ds4.
  const router = new LlmProbe({ id: "spark1", lanIp: "127.0.0.1" }, 8000);
  router._fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/v1/models") return Response.json({ data: [{ id: "model", owned_by: "my-ds41-router" }] });
    if (path === "/metrics") return new Response("vllm:prompt_tokens_total 100\nvllm:generation_tokens_total 50\n", { status: 200 });
    return new Response("", { status: 404 });
  };
  now += 5000;
  const routerSnap = await router.probe();
  assert.equal(routerSnap.backend, "vllm");
});

test("ds41-fast gives the two long reasoning categories more output space", () => {
  const limits = (backend, contextLength = 65536) => {
    const suite = generateSuite({ categories: ["mmlupro", "math500", "gsm8k"], backend, contextLength });
    return Object.fromEntries(suite.map(i => [i.category, i.maxTokens]));
  };
  assert.deepEqual(limits("ds41-fast"), { mmlupro: 32768, math500: 32768, gsm8k: 8192 });
  assert.deepEqual(limits("vllm"), { mmlupro: 6144, math500: 8192, gsm8k: 8192 });
  assert.deepEqual(limits("ds41-fast", 32768), limits("vllm"));
  assert.deepEqual(limits("ds41-fast", null), limits("vllm"));
  assert.equal(SCORING_VERSION, 7);
});

test("math takes the full last answer, including intervals, coordinates and TeX", () => {
  for (const [expected, got, wrong] of [
    ["x \\in [-2,7]", "\\([-2, 7]\\)", "\\((-2,7]\\)"],
    ["(-1, 2)", "\\left(-1,2\\right)", "(2,-1)"],
    ["3\\sqrt5", "\\(3\\sqrt{5}\\)", "3\\sqrt{6}"],
    ["\\frac 34", "\\frac{3}{4}", "34"],
    ["\\frac9{19}", "\\frac{9}{19}", "9/18"],
    ["1\\frac{4}{5}", "\\(1\\frac{4}{5}\\)", "14/5"],
    ["\\$18.90", "18.9", "1890"],
    ["864 \\mbox{ inches}^2", "864", "864 \\text{ feet}^2"],
    [".0000672", "0.0000672", "0.000672"],
    ["11,\\! 111,\\! 111,\\! 100", "11111111100", "11111111101"],
    ["1/23", "\\frac{1}{23}", "\\frac123"],
    ["1200", "1,200", "1, 200"],
    ["204_{5}", "204_5", "204_6"],
    ["\\begin{pmatrix} 1/5 \\\\ -18/5 \\end{pmatrix}", "(\\frac{1}{5},-\\frac{18}{5})", "(-18/5,1/5)"],
    ["\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}", "\\(\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}\\)", "(1,0,0,1)"],
    ["6+9i", "\\(6+9i\\)", "\\(6+9i\\) or 8"],
  ]) {
    const check = answer => scoreItem({ category: "math500", expected }, "Answer: 99\nAnswer: " + answer).ok;
    assert.equal(check(got), true, got);
    assert.equal(check(wrong), false, wrong);
  }
});

test("only unordered roots and sets allow reordering or expansion", () => {
  const roots = { category: "math500", prompt: "Find the real roots of the equation.", expected: "1 \\pm \\sqrt{19}" };
  assert.ok(scoreItem(roots, "Answer: \\(1-\\sqrt{19},\\,1+\\sqrt{19}\\)").ok);
  assert.ok(!scoreItem(roots, "Answer: 1-\\sqrt{19}").ok);
  assert.ok(!scoreItem(roots, "Answer: 1-\\sqrt{19},1+\\sqrt{19},0").ok);
  assert.ok(!scoreItem({ ...roots, prompt: "Enter roots in ascending order.", expected: "1,2" }, "Answer: 2,1").ok);
  assert.ok(!scoreItem({ ...roots, prompt: "Enter the coordinates.", expected: "1,2" }, "Answer: 2,1").ok);
});

test("all solutions accepts both expanded radical terms and rejects a different solution set", () => {
  const item = { category: "math500", prompt: "Enter all the solutions, separated by commas.", expected: "3 \\pm 2 \\sqrt{2}" };
  const pair = "3-2\\sqrt2, 3+2\\sqrt2";
  assert.ok(scoreItem(item, "Answer: " + pair).ok);
  assert.ok(scoreItem(item, "Answer: 3 ± 2\\sqrt2").ok);
  assert.ok(!scoreItem(item, "Answer: -3-2\\sqrt2, -3+2\\sqrt2, " + pair).ok);
  assert.ok(!scoreItem(item, "Answer: 3-\\sqrt2, 3+\\sqrt2").ok);
});

test("ordinal grade labels only qualify answers to grade questions", () => {
  const item = { category: "math500", expected: "11", prompt: "Which grade has most students?" };
  const reply = "Answer: \\(11^{\\mathrm{th}}\\) grade";
  assert.ok(scoreItem(item, reply).ok);
  assert.ok(!scoreItem({ ...item, prompt: "How many students?" }, reply).ok);
});

test("shop pairs allow dollars without admitting other guesses or swapping values", () => {
  const item = { category: "reason", shape: "shop", expected: { first: 109, second: 31 } };
  const valid = "Answer: 109 dollars, 31 dollars";
  assert.ok(scoreItem(item, valid).ok);
  assert.ok(!scoreItem({ ...item, shape: "ages" }, valid).ok);
  assert.ok(!scoreItem(item, valid + " or 30").ok);
  assert.ok(!scoreItem(item, "Answer: 31 dollars, 109 dollars").ok);
});

test("a closing inline postscript must have content and start at a boundary", () => {
  const ok = text => followCheck({ kind: "postscript" }, text);
  assert.ok(ok('"A short note. P.S. Bring water."'));
  assert.ok(ok("A note\nP.S. Bring water."));
  assert.ok(!ok("My friend uses P.S. in letters."));
  assert.ok(!ok("A note. P.S."));
  assert.ok(!ok("A note. P.S. Extra.\n\nBack to the body."));
});

test("explain the absent ds41-fast Fidelity route without hiding other errors", async () => {
  async function reason(backend, status, models = true) {
    const { capabilities } = await probeEngine("http://localhost", {
      backend, modelId: primary, fetchImpl: async url =>
        models && url.endsWith("/v1/models") ? Response.json({ data: [{ id: primary }] }) :
          new Response("status", { status }),
    });
    assert.equal(capabilities.promptLogprobs, false);
    return capabilities.reason;
  }
  assert.match(await reason("ds41-fast", 404), /ds41-fast.*prompt.*probabilit/i);
  assert.match(await reason("ds41-fast", 503), /HTTP 503/);
  assert.match(await reason("ds41-fast", 404, false), /HTTP 404/);
  assert.match(await reason("vllm", 404), /HTTP 404/);
});
