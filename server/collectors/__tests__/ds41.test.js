import { strict as assert } from "node:assert";
import { test } from "node:test";
import { LlmProbe } from "../LlmProbe.js";
import { generateSuite, scoreItem, followCheck, SCORING_VERSION } from "../qualitySuite.js";
import { probeEngine } from "../qualityEngine.js";

const primary = "DeepSeek-V4.1-Flash-1214";
const alias = "DeepSeek-V4.1-Flash-1017";

function polls(t, ids = [primary, alias]) {
  const probe = new LlmProbe({ id: "sparky", lanIp: "127.0.0.1" }, 18000);
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  return async (metrics) => {
    now += 5000;
    probe._fetch = async (url) => {
      switch (new URL(url).pathname) {
        case "/v1/models":
          return Response.json({ data: ids.map(id => ({ id, max_model_len: 1048576 })) });
        case "/metrics":
          return new Response(metrics, { status: metrics == null ? 503 : 200 });
        default:
          return new Response("", { status: 404 });
      }
    };
    return probe.probe();
  };
}

const sample = n => [
  "ds41_steps_total 100",
  "ds41_active_slots 4",
  "vllm:num_requests_running 4",
  "vllm:num_requests_waiting 0",
  "vllm:kv_cache_usage_perc 0.125",
  "ds41_emitted_tokens_total " + n,
  "vllm:generation_tokens_total " + n,
].join("\n");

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

test("ds41-fast gives the two long reasoning categories more output space", () => {
  const limits = (backend, contextLength = 65536) => {
    const suite = generateSuite({ categories: ["mmlupro", "math500", "gsm8k"], backend, contextLength });
    return Object.fromEntries(suite.map(i => [i.category, i.maxTokens]));
  };
  assert.deepEqual(limits("ds41-fast"), { mmlupro: 32768, math500: 32768, gsm8k: 8192 });
  assert.deepEqual(limits("vllm"), { mmlupro: 6144, math500: 8192, gsm8k: 8192 });
  assert.deepEqual(limits("ds41-fast", 32768), limits("vllm"));
  assert.deepEqual(limits("ds41-fast", null), limits("vllm"));
  assert.equal(SCORING_VERSION, 6);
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
