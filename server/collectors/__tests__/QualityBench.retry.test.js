/**
 * Targeted quality-bench retry: pre-network validation, exact canonical subset execution,
 * boundedThinking 28672+4096 / 384+128 budgets, skipped Fidelity probe, history isolation,
 * long-item source retention, and safe resume without widening.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import http from "http";
import os from "os";
import path from "path";
import fs from "fs";
import { QualityBenchManager, isResumable, normalizeQualityOptions } from "../QualityBench.js";
import { generateSuite, SCORING_VERSION, SUITE_VERSION } from "../qualitySuite.js";
import { DS41_PRIMARY } from "./fixtures/ds41.js";

function tmpMgr(history = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-retry-"));
  const hist = path.join(dir, "hist.json");
  if (history) fs.writeFileSync(hist, JSON.stringify(history));
  return new QualityBenchManager(hist, path.join(dir, "active.json"), path.join(dir, "fid"), path.join(dir, "refs.json"));
}

async function until(pred, ms = 10000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeSource({ benchId = "src-1", sparkId = "s1", port = 18000, modelId = DS41_PRIMARY, backend = "ds41-fast", contextLength = 1048576, status = "completed", suiteVersion = SUITE_VERSION, scoringVersion = SCORING_VERSION, longSizes = [8192, 32768], longItems = 5 } = {}) {
  const items = [
    ...generateSuite({ categories: ["tokenizer"] }).slice(0, 10).map((it) => ({ id: it.id, category: "tokenizer", ok: false, finishReason: "stop", error: null })),
    { id: "tok-bin-10", category: "tokenizer", ok: true, finishReason: "stop", error: null },
    ...generateSuite({ categories: ["mmlupro"] }).slice(0, 3).map((it) => ({ id: it.id, category: "mmlupro", ok: false, finishReason: "length", error: null })),
    { id: generateSuite({ categories: ["math500"] })[0].id, category: "math500", ok: false, finishReason: "length", error: null },
    { id: "qa-fixed-01", category: "qa", ok: true, finishReason: "length", error: null },
    { id: "qa-fixed-02", category: "qa", ok: false, finishReason: null, error: "Timed out after 120s" },
    { id: "gsm8k-0952", category: "gsm8k", ok: false, finishReason: "stop", error: null, disputed: true },
    { id: "long-8k-5", category: "long", size: 8192, ok: false, finishReason: "stop", error: null },
    { id: "fid-01", category: "fidelity", ok: false, error: "err" },
    { id: "div-01", category: "divergence", ok: false, error: null },
  ];
  return {
    benchId, sparkId, status, startedAt: 1000, completedAt: 2000, error: null,
    config: { port, modelId, contextLength, suiteVersion, scoringVersion, profile: "full", categories: ["qa", "gsm8k", "mmlupro", "math500", "long", "tokenizer", "fidelity", "divergence"], longSizes, longItems, concurrency: 4, label: "full", noiseFloor: false },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" },
    results: { items, categories: {}, overallPct: 91.2, skippedLongSizes: [] },
    engine: { record: { backend, modelId, contextLength }, capabilities: null, modelsReachable: true, probedAt: 1000 },
  };
}

function mockLlmServer(onChat, { modelId = DS41_PRIMARY, contextLength = 1048576 } = {}) {
  const seen = { completions: 0, tokenize: 0, chats: [] };
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url === "/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: modelId, owned_by: "ds41", max_model_len: contextLength, context_length: contextLength }] })); }
      if (req.url === "/v1/completions") { seen.completions += 1; res.writeHead(404); return res.end("{}"); }
      if (req.url === "/tokenize") { seen.tokenize += 1; res.writeHead(404); return res.end("{}"); }
      const body = raw ? JSON.parse(raw) : {};
      seen.chats.push(body);
      onChat(req, res, body, seen.chats.length);
    });
  });
  srv.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({
    port: srv.address().port, seen, close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => srv.close(r)); },
  })));
}

test("retry validation: double normalizeQualityOptions, malformed/mismatched inputs rejected pre-network, history isolated", () => {
  const ordinary = normalizeQualityOptions({ categories: ["qa"], noiseFloor: true });
  assert.equal("retryOf" in ordinary, false);
  assert.equal("retryItemIds" in ordinary, false);
  const retryOnce = normalizeQualityOptions({ retryOf: "src-1", retryItemIds: ["tok-fixed-11"], noiseFloor: true, boundedThinking: true, categories: ["qa", "fidelity"] });
  assert.deepEqual(normalizeQualityOptions(retryOnce), retryOnce);
  assert.equal(retryOnce.noiseFloor, false);
  for (const bad of [{ retryOf: "" }, { retryOf: null }, { retryOf: "src-1" }, { retryItemIds: ["qa-fixed-02"] }, { retryOf: "src-1", retryItemIds: [] }, { retryOf: "src-1", retryItemIds: "qa-fixed-02" }, { retryOf: "src-1", retryItemIds: [" qa-fixed-02 "] }, { retryOf: "src-1", retryItemIds: ["qa-fixed-02", "qa-fixed-02"] }]) {
    assert.throws(() => normalizeQualityOptions(bad), (e) => e.status === 400);
  }
  const src = makeSource();
  const prevRetry = { ...src, benchId: "src-retry", config: { ...src.config, retryOf: "src-1", retryItemIds: ["qa-fixed-02"], profile: "custom" } };
  const mgr = tmpMgr({ s1: [prevRetry, src, makeSource({ benchId: "src-fail", status: "failed" }), makeSource({ benchId: "src-old", suiteVersion: 1 }), makeSource({ benchId: "src-score", scoringVersion: 6 })], s2: [makeSource({ benchId: "src-other", sparkId: "s2" })] });
  let resolved = 0;
  const base = { sparkId: "s1", lanIp: "127.0.0.1", port: 18000, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: ["qa-fixed-02"], resolveTarget: () => { resolved += 1; } };
  for (const [override, status] of [
    [{ retryOf: "missing" }, 404], [{ retryOf: "src-other" }, 404], [{ retryOf: "src-fail" }, 409],
    [{ retryOf: "src-retry" }, 400], [{ retryOf: "src-old" }, 400], [{ retryOf: "src-score" }, 400],
    [{ port: 18001 }, 400], [{ host: "remote.lan" }, 400], [{ modelId: "Other" }, 400], [{ modelId: null }, 400],
    [{ liveModelId: "Other" }, 400], [{ backend: "vllm" }, 400], [{ backend: null }, 400], [{ contextLength: 65536 }, 400],
    [{ retryItemIds: ["unknown"] }, 400], [{ retryItemIds: ["tok-bin-10"] }, 400], [{ retryItemIds: ["qa-fixed-01"] }, 400],
    [{ retryItemIds: ["gsm8k-0952"] }, 400], [{ retryItemIds: ["fid-01"] }, 400], [{ retryItemIds: ["div-01"] }, 400],
  ]) assert.throws(() => mgr.start({ ...base, ...override }), (e) => e.status === status, JSON.stringify(override));
  assert.equal(resolved, 0);
  assert.equal(mgr.activeCount(), 0);
  assert.equal(mgr.getLast("s1", 18000).benchId, "src-1");
  assert.equal(mgr.getFleetSummaries().some((j) => j.benchId === "src-retry"), false);
  assert.deepEqual(mgr.setReference("s1", "src-retry"), { ok: false, reason: "retry" });
  assert.equal(isResumable({ status: "failed", config: { suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, retryOf: "src-1" }, progress: { done: 1, total: 2 }, results: { items: [{}] } }), false);
});

test("exact 14-item ds41-fast retry: 28672+4096 & 384+128 boundedThinking, skips /v1/completions, retains long sizes/count", async () => {
  const tokItems = generateSuite({ categories: ["tokenizer"] }).slice(0, 10);
  const mmluItems = generateSuite({ categories: ["mmlupro"] }).slice(0, 3);
  const mathItem = generateSuite({ categories: ["math500"] })[0];
  const byPrompt = new Map([...tokItems, ...mmluItems, mathItem].map((it) => [it.prompt, it]));
  const ids14 = [...tokItems, ...mmluItems, mathItem].map((it) => it.id);
  let mmluStep = 0, tokStep = 0;
  const srv = await mockLlmServer((req, res, body) => {
    const it = byPrompt.get(body.messages[0].content);
    const send = (delta, finishReason) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }], usage: { prompt_tokens: 40, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
    };
    if (it && (it.category === "mmlupro" || it.category === "math500") && body.chat_template_kwargs?.enable_thinking) {
      if (it.category === "math500" || mmluStep++ === 0) return send({ reasoning_content: "thought" }, "length");
      return send({ content: mmluStep === 2 ? `Answer: ${it.expected}` : "partial" }, mmluStep === 2 ? "stop" : "length");
    }
    if (it?.category === "tokenizer" && body.chat_template_kwargs?.enable_thinking && tokStep++ === 0) return send({ reasoning_content: "count" }, "length");
    send({ content: it?.category === "tokenizer" ? String(it.accept[0]) : it ? `Answer: ${it.expected}` : "ok" }, "stop");
  });
  try {
    const src = makeSource({ port: srv.port });
    const srcBefore = JSON.stringify(src);
    const mgr = tmpMgr({ s1: [src] });
    const job = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", boundedThinking: true, retryOf: "src-1", retryItemIds: ids14, noiseFloor: true, categories: ["qa", "fidelity"], concurrency: 1 });
    assert.deepEqual([job.progress.total, job.config.retryOf, job.config.noiseFloor, job.config.profile], [14, "src-1", false, "custom"]);
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getJob(job.benchId);
    assert.equal(done.status, "completed");
    assert.deepEqual([srv.seen.completions, srv.seen.tokenize, done.results.items.length, done.results.passes, done.results.overallPct, done.results.overallCi], [0, 0, 14, undefined, null, null]);
    assert.deepEqual(new Set(done.results.items.map((r) => r.id)), new Set(ids14));
    assert.equal(JSON.stringify(mgr.getJob("src-1").results), JSON.stringify(JSON.parse(srcBefore).results));
    const byCat = { tokenizer: [], mmlupro: [], math500: [] };
    for (const c of srv.seen.chats) byCat[byPrompt.get(c.messages[0].content).category].push([c.max_tokens, c.chat_template_kwargs?.enable_thinking]);
    assert.deepEqual(byCat.tokenizer.slice(0, 3), [[384, true], [128, false], [384, true]]);
    assert.deepEqual(byCat.mmlupro, [[28672, true], [4096, false], [28672, true], [28672, true]]);
    assert.deepEqual(byCat.math500, [[28672, true], [4096, false]]);
    assert.equal(done.results.items.find((r) => r.id === mathItem.id).answerReserve, 4096);

    const longJob = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: ["long-8k-5"], longSizes: [65536], longItems: 1, concurrency: 1 });
    assert.deepEqual([longJob.config.longSizes, longJob.config.longItems], [[8192, 32768], 5]);
    await until(() => !mgr.activeBySpark.has("s1"));
    assert.deepEqual(mgr.getJob(longJob.benchId).results.items.map((r) => r.id), ["long-8k-5"]);
  } finally { await srv.close(); }
});

test("safe retry resume preserves exact ID filter and live /v1/models mismatch aborts before chat", async () => {
  const tokIds = generateSuite({ categories: ["tokenizer"] }).slice(0, 4).map((it) => it.id);
  let open = false;
  const waiting = [];
  const reply = (res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); };
  const srv = await mockLlmServer((req, res, body, n) => { if (open || n <= 2) reply(res); else waiting.push(res); });
  const swapped = await mockLlmServer((req, res) => reply(res), { modelId: "Wrong-Live-Model" });
  try {
    const mgr = tmpMgr({ s1: [makeSource({ port: srv.port }), makeSource({ benchId: "src-swap", port: swapped.port })] });
    const job = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: tokIds, concurrency: 1 });
    await until(() => mgr.getJob(job.benchId).progress.done >= 2 && waiting.length === 1);
    mgr.interruptAll("Interrupted");
    const rec = mgr.getJob(job.benchId);
    assert.equal(rec.resumable, true);
    open = true;
    for (const res of waiting.splice(0)) reply(res);
    const chatsBefore = srv.seen.chats.length;
    mgr.resumeRun("s1", job.benchId, { lanIp: "127.0.0.1", backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 });
    await until(() => !mgr.activeBySpark.has("s1"));
    const done = mgr.getJob(job.benchId);
    assert.deepEqual([done.status, done.results.items.length, srv.seen.chats.length - chatsBefore, srv.seen.completions], ["completed", 4, 4 - rec.results.items.length, 0]);
    assert.deepEqual(new Set(done.results.items.map((r) => r.id)), new Set(tokIds));

    const badLive = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: swapped.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-swap", retryItemIds: [tokIds[0]], concurrency: 1 });
    await until(() => !mgr.activeBySpark.has("s1"));
    assert.equal(mgr.getJob(badLive.benchId).status, "failed");
    assert.equal(swapped.seen.chats.length, 0);
  } finally { await srv.close(); await swapped.close(); }
});
