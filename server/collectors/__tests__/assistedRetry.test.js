/**
 * Opt-in bounded MMLU-Pro diagnostic retry (calculator-assisted, requireCalculator, verifyReasoning)
 * and smarter reserve regression tests: bounded arithmetic parser, prompt contracts, strict
 * validation/resume/history isolation, execution, ordinary default preservation, and remote runner gating.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  QualityBenchManager,
  VERIFY_REASONING_DIRECTIVE,
  buildVerifyReasoningPrompt,
  isResumable,
  normalizeQualityOptions,
  runQualityItem,
} from "../QualityBench.js";
import { generateSuite, SCORING_VERSION, SUITE_VERSION } from "../qualitySuite.js";
import {
  CALC_REQUIRED_DIRECTIVE,
  buildAssistedCalcReservePrompt,
  buildAssistedFirstPrompt,
  buildCalcDiagnostics,
  evaluateCalcExpression,
  extractCalcRequests,
  sanitizeCarryText,
} from "../assistedCalc.js";
import { createBenchRunnerServer } from "../../benchRunnerServer.js";
import { RUNNER_PROTOCOL_VERSION, createRemoteBenchClient } from "../../remoteBench.js";
import { DS41_PRIMARY } from "./fixtures/ds41.js";

const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tmpMgr = (history) => {
  const dir = tmpDir("quality-assisted-");
  const hist = path.join(dir, "hist.json");
  if (history) fs.writeFileSync(hist, JSON.stringify(history));
  return { dir, mgr: new QualityBenchManager(hist, path.join(dir, "active.json"), path.join(dir, "fid"), path.join(dir, "refs.json")) };
};
const until = async (pred, ms = 10000) => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 15)); }
};

const stemOf = (prompt) => prompt.replace(/\n\nThink it through, then end your reply with a line 'Answer: <letter>'\.$/, "");

function makeSource({ benchId = "src-1", sparkId = "s1", port = 18000, contextLength = 1048576, mmluFailed = 4 } = {}) {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, mmluFailed + 1);
  const items = [
    ...mmlu.slice(0, mmluFailed).map((it) => ({ id: it.id, category: "mmlupro", ok: false, finishReason: "stop", error: null })),
    { id: mmlu[mmluFailed].id, category: "mmlupro", ok: true, finishReason: "stop", error: null },
    { id: generateSuite({ categories: ["math500"] })[0].id, category: "math500", ok: false, finishReason: "length", error: null },
    { id: "tok-fixed-11", category: "tokenizer", ok: false, finishReason: "stop", error: null },
  ];
  return {
    benchId, sparkId, status: "completed", startedAt: 1000, completedAt: 2000, error: null,
    config: { port, modelId: DS41_PRIMARY, contextLength, suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, profile: "full", categories: ["mmlupro", "math500", "tokenizer"], longSizes: [], longItems: 3, concurrency: 2, label: "base", noiseFloor: false },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" },
    results: { items, categories: {}, overallPct: 80, skippedLongSizes: [] },
    engine: { record: { backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength }, capabilities: null, modelsReachable: true, probedAt: 1000 },
  };
}

function mockLlm(onChat, { contextLength = 1048576 } = {}) {
  const chats = [];
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: DS41_PRIMARY, owned_by: "ds41", max_model_len: contextLength, context_length: contextLength }] }));
      }
      const body = raw ? JSON.parse(raw) : {};
      chats.push(body);
      onChat(req, res, body, chats.length);
    });
  });
  srv.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.removeListener("error", reject);
      resolve({
        port: srv.address().port,
        chats,
        close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => srv.close(r)); },
      });
    });
  });
}

test("assistedCalc: safe bounded arithmetic, CALC extraction cap, and draft sanitization", () => {
  assert.equal(evaluateCalcExpression("-2^2").value, -4);
  assert.equal(evaluateCalcExpression("(-2)^2").value, 4);
  assert.equal(evaluateCalcExpression("2^-3").value, 0.125);
  assert.equal(evaluateCalcExpression("2^3^2").value, 512);
  assert.equal(evaluateCalcExpression("`0.1 + 0.2`").formatted, "0.3");
  assert.ok(Math.abs(evaluateCalcExpression("0.004 * 18^1.08 * 1000^0.9 * 0.625**(3 - 0.07*0.625)").value - 11.332528) < 1e-4);
  assert.ok(Math.abs(evaluateCalcExpression("(589.2945 / (589.593 - 588.996)) / 5.30e-5 * 1e-7").value - 1.86244) < 1e-4);
  for (const bad of ["", "process.exit(1)", "Math.sin(1)", "1;2", "1+2=3", "1/0", "(-2)^0.5", "1e309", "1e308*10", "2^1001", "1+".repeat(90) + "1", "(".repeat(20) + "1" + ")".repeat(20)]) {
    assert.equal(evaluateCalcExpression(bad), null, `expected reject: ${bad}`);
  }
  const ex = extractCalcRequests("note line\nCALC: 1+1\nCALC: 1/0\nCALC: 2*3\nCALC: 4^0.5\nCALC: 9+9\n");
  assert.deepEqual(ex.results.map((r) => r.formatted), ["2", "6", "2"]);
  assert.deepEqual([ex.seen, ex.rejected], [5, 2]);
  assert.equal(ex.notes, "note line");
  const malformed = extractCalcRequests("1. CALC: 2+2\n2) CALC: 3+3\n**CALC:** 4+4\n**CALC: 5+5**\n`CALC: 6+6`\n> CALC: 7+7\nCALC:\n");
  assert.deepEqual([malformed.results.length, malformed.seen, malformed.rejected], [0, 7, 7]);
  const prose = extractCalcRequests("Calculate: 2+2\nA. CALC: 2+2\nNote about CALC: in prose");
  assert.deepEqual([prose.results.length, prose.seen, prose.rejected], [0, 0, 0]);
  const mixed = extractCalcRequests("1. CALC: 2+3\nCALC: 1+1\nCALC: 2+2\nCALC: 3+3\nCALC: 4+4\nCALC: 5+5\n");
  assert.deepEqual(mixed.results.map((r) => r.formatted), ["2", "4", "6", "8"]);
  assert.deepEqual([mixed.seen, mixed.rejected, mixed.notes], [6, 2, ""]);
  const clean = sanitizeCarryText("<think>hi\u0000\u0007\u001b</think>" + "x".repeat(1500), 100);
  assert.equal(clean.length <= 100 && !/[\u0000-\u0008\u001b]|think/i.test(clean), true);
});

test("assistedCalc: first-turn prompt replaces contradictory suffix cleanly and diagnostics stay bounded", () => {
  const canonical = generateSuite({ categories: ["mmlupro"] })[0].prompt;
  const oldSuffix = "Think it through, then end your reply with a line 'Answer: <letter>'.";
  assert.equal(canonical.endsWith(`\n\n${oldSuffix}`), true);
  const assistedPrompt = buildAssistedFirstPrompt(canonical);
  assert.equal(assistedPrompt.includes(oldSuffix), false);
  assert.equal(assistedPrompt.startsWith(`${stemOf(canonical)}\n\n`), true);
  assert.match(assistedPrompt, /exclusive choices/i);
  assert.match(assistedPrompt, /up to 4 plain CALC:/);
  assert.match(assistedPrompt, /defer your answer/i);
  assert.match(assistedPrompt, /no option letters/i);
  assert.match(assistedPrompt, /Otherwise, answer directly/i);
  const promptSuffix = assistedPrompt.slice(stemOf(canonical).length + 2);
  const demoLines = promptSuffix.split("\n").filter((line) => /^CALC:/i.test(line));
  assert.equal(demoLines.length, 1, "prompt must include one standalone plain CALC example line");
  const demoEx = extractCalcRequests(demoLines[0]);
  assert.deepEqual([demoEx.results.length, demoEx.seen, demoEx.rejected], [1, 1, 0]);

  // Embedded suffix in question text is preserved; only the trailing MMLU-Pro suffix is replaced.
  const quoted = `A prompt states:\n\n${oldSuffix}\n\nWhat does it do?\nA. Asks\nB. Skips\n\n${oldSuffix}`;
  const replacedQuoted = buildAssistedFirstPrompt(quoted);
  assert.equal(replacedQuoted.split(oldSuffix).length - 1, 1);
  // Nonstandard mock prompts without the canonical suffix are preserved intact.
  const custom = "Custom mock question\nA. 1\nB. 2";
  assert.equal(buildAssistedFirstPrompt(custom).startsWith(`${custom}\n\n`), true);

  // Reasoning availability: unavailable omits reasoningSeen; available reports 0 or marker count.
  const noneNoReason = buildCalcDiagnostics({ usable: true, hasFinalAnswer: true, calc: extractCalcRequests("Answer: A") });
  assert.deepEqual(noneNoReason, { outcome: "none", seen: 0, rejected: 0 });
  assert.equal("reasoningSeen" in noneNoReason, false);
  assert.deepEqual(
    buildCalcDiagnostics({ usable: true, hasFinalAnswer: true, calc: extractCalcRequests("Answer: A"), reasoning: "plain thought" }),
    { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 0 }
  );
  assert.deepEqual(
    buildCalcDiagnostics({ usable: true, hasFinalAnswer: true, calc: extractCalcRequests("Answer: A"), rawAnswer: "<think>1. CALC: 2+2\nCALC: 3*4</think>\nAnswer: A" }),
    { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 2 }
  );
});

test("assistedRetry contract validation, double normalization, resumability, and history isolation", (t) => {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, 5);
  const mathId = generateSuite({ categories: ["math500"] })[0].id;
  assert.equal("assistedRetry" in normalizeQualityOptions({ categories: ["mmlupro"], assistedRetry: false }), false);
  const valid = normalizeQualityOptions({ retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true });
  assert.equal(valid.assistedRetry, true);
  assert.deepEqual(normalizeQualityOptions(valid), valid);
  for (const bad of [
    { categories: ["mmlupro"], assistedRetry: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], assistedRetry: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: false, assistedRetry: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: "true" },
  ]) assert.throws(() => normalizeQualityOptions(bad), (e) => e.status === 400);

  const src = makeSource();
  const prevAssisted = { ...src, benchId: "src-a", config: { ...src.config, categories: ["mmlupro"], retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true, profile: "custom" } };
  const { dir, mgr } = tmpMgr({ s1: [prevAssisted, src] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = { sparkId: "s1", lanIp: "127.0.0.1", port: 18000, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true };
  for (const ov of [{ retryItemIds: ["tok-fixed-11"] }, { retryItemIds: [mmlu[0].id, mathId] }, { retryItemIds: [mmlu[4].id] }, { backend: "vllm" }, { contextLength: 32768 }]) {
    assert.throws(() => mgr.start({ ...base, ...ov }), (e) => e.status === 400, JSON.stringify(ov));
  }
  assert.equal(mgr.getLast("s1", 18000).benchId, "src-1");
  assert.equal(mgr.getFleetSummaries().some((j) => j.benchId === "src-a"), false);
  assert.deepEqual(mgr.setReference("s1", "src-a"), { ok: false, reason: "retry" });
  assert.equal(isResumable({ status: "failed", config: { suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true, categories: ["tokenizer"] }, progress: { done: 1, total: 2 }, results: { items: [{}] } }), false);
});

test("assistedRetry 2-leg execution: valid-first preservation, CALC leg, cutoff draft carry, transport guard, ordinary default, resume", async (t) => {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, 4);
  const wrongOf = (k) => (k === "A" ? "B" : "A");
  const sse = (res, delta, finishReason) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }], usage: { prompt_tokens: 50, completion_tokens: 20, reasoning_tokens: delta.reasoning_content ? 15 : 0 } })}\n\ndata: [DONE]\n\n`);
  };
  let mode = "assisted";
  let pauseAfter = Infinity;
  const waiting = [];
  let srv = null, dir = null, mgr = null;
  t.after(async () => {
    try { mgr?.interruptAll("test cleanup"); } catch { /* ignore */ }
    for (const fn of waiting.splice(0)) { try { fn(); } catch { /* ignore */ } }
    if (srv) await srv.close().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  srv = await mockLlm((req, res, body) => {
    const prompt = body.messages[0].content;
    const idx = mmlu.findIndex((it) => prompt.includes(stemOf(it.prompt)));
    const it = mmlu[idx];
    const thinking = Boolean(body.chat_template_kwargs?.enable_thinking);
    if (mode === "ordinary") {
      if (thinking) return sse(res, { reasoning_content: "plain thought" }, "length");
      return sse(res, { content: `Answer: ${it.expected}` }, "stop");
    }
    if (mode === "resume-hold" && idx >= pauseAfter) { waiting.push(() => sse(res, { content: `Answer: ${it.expected}` }, "stop")); return; }
    if (mode === "resume-hold" || mode === "resume-go") return sse(res, { content: `Answer: ${it.expected}` }, "stop");
    if (idx === 0) return sse(res, { reasoning_content: "secret-trace", content: `CALC: 2+2\nAnswer: ${wrongOf(it.expected)}` }, "stop");
    if (idx === 1 && thinking) return sse(res, { content: "Checking chain\nCALC: 18^1.08\nCALC: 2+3" }, "stop");
    if (idx === 1) return sse(res, { content: `Answer: ${it.expected}` }, "stop");
    if (idx === 2 && thinking) return sse(res, { reasoning_content: "kept-tail\u0000\u0007<think>x</think> end" }, "length");
    if (idx === 2) return sse(res, { content: `Answer: ${wrongOf(it.expected)}` }, "stop");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"partial-no-finish"}}]}\n\n');
  });
  ({ dir, mgr } = tmpMgr({ s1: [makeSource({ port: srv.port })] }));
  const job = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: mmlu.map((x) => x.id), boundedThinking: true, assistedRetry: true, concurrency: 1 });
  await until(() => !mgr.activeBySpark.has("s1"));
  const done = mgr.getJob(job.benchId);
  assert.deepEqual([done.status, done.config.assistedRetry, done.results.overallPct, srv.chats.length], ["completed", true, null, 6]);
  const [r0, r1, r2, r3] = done.results.items;
  assert.deepEqual([r0.ok, r0.calculationCount, r0.answerFallback, r0.carriedDraft, r0.reasoning], [false, undefined, undefined, undefined, undefined]);
  assert.deepEqual([r1.ok, r1.calculationCount, r1.answerFallback, r1.carriedDraft, r1.answerReserve, r1.firstFinishReason], [true, 2, undefined, true, 4096, "stop"]);
  assert.deepEqual([r2.ok, r2.calculationCount, r2.answerFallback, r2.carriedDraft, r2.reasoning], [false, undefined, true, true, undefined]);
  assert.equal(Boolean(r3.error) && r3.calculationCount === undefined && r3.answerFallback === undefined, true);
  assert.deepEqual(r0.calcDiagnostics, { outcome: "final", seen: 1, rejected: 0, reasoningSeen: 0 });
  assert.deepEqual(r1.calcDiagnostics, { outcome: "executed", seen: 2, rejected: 0 });
  assert.equal("reasoningSeen" in r1.calcDiagnostics, false);
  assert.deepEqual(r2.calcDiagnostics, { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 0 });
  assert.deepEqual(r3.calcDiagnostics, { outcome: "blocked", seen: 0, rejected: 0 });
  assert.equal(srv.chats[0].messages[0].content.includes("Think it through, then end your reply with a line 'Answer: <letter>'."), false);
  const reloaded = new QualityBenchManager(path.join(dir, "hist.json"), path.join(dir, "active.json"), path.join(dir, "fid"), path.join(dir, "refs.json"));
  assert.deepEqual(reloaded.getJob(job.benchId).results.items.map((r) => r.calcDiagnostics), done.results.items.map((r) => r.calcDiagnostics));
  const calcLeg2 = srv.chats.find((c) => !c.chat_template_kwargs?.enable_thinking && c.messages[0].content.includes("Computed arithmetic results:"));
  assert.ok(calcLeg2 && calcLeg2.max_tokens === 4096 && calcLeg2.messages[0].content.includes("2+3 = 5") && calcLeg2.messages[0].content.includes("Checking chain"));
  const cutoffLeg2 = srv.chats.find((c) => !c.chat_template_kwargs?.enable_thinking && c.messages[0].content.includes("Brief tail of your prior draft notes"));
  assert.ok(cutoffLeg2 && cutoffLeg2.max_tokens === 4096 && cutoffLeg2.messages[0].content.includes("kept-tail") && !/[\u0000\u0007]|<think>/.test(cutoffLeg2.messages[0].content));
  assert.ok(srv.chats.every((c) => c.max_tokens === (c.chat_template_kwargs?.enable_thinking ? 28672 : 4096)));

  // Ordinary bounded retry stays untouched
  mode = "ordinary";
  const beforeOrd = srv.chats.length;
  const ord = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, concurrency: 1 });
  await until(() => !mgr.activeBySpark.has("s1"));
  const ordDone = mgr.getJob(ord.benchId);
  assert.deepEqual(["assistedRetry" in ordDone.config, ordDone.results.items[0].answerFallback, ordDone.results.items[0].carriedDraft, ordDone.results.items[0].calculationCount, "calcDiagnostics" in ordDone.results.items[0]], [false, true, undefined, undefined, false]);
  assert.equal(srv.chats[beforeOrd].messages[0].content, mmlu[0].prompt);
  assert.equal(srv.chats[beforeOrd + 1].messages[0].content, mmlu[0].prompt);

  // Interrupt + resume preserves assistedRetry and enforces capability
  mode = "resume-hold"; pauseAfter = 1;
  const rJob = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [mmlu[0].id, mmlu[1].id], boundedThinking: true, assistedRetry: true, concurrency: 1 });
  await until(() => mgr.getJob(rJob.benchId).progress.done >= 1);
  mgr.interruptAll("Interrupted");
  assert.equal(mgr.getJob(rJob.benchId).resumable, true);
  assert.throws(() => mgr.resumeRun("s1", rJob.benchId, { lanIp: "127.0.0.1", backend: "vllm", modelId: DS41_PRIMARY, contextLength: 1048576 }), (e) => e.status === 409);
  mode = "resume-go";
  for (const fn of waiting.splice(0)) fn();
  mgr.resumeRun("s1", rJob.benchId, { lanIp: "127.0.0.1", backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 });
  await until(() => !mgr.activeBySpark.has("s1"));
  const rDone = mgr.getJob(rJob.benchId);
  assert.deepEqual([rDone.status, rDone.config.assistedRetry, rDone.results.items.length], ["completed", true, 2]);
});

test("assistedRetry diagnostics: malformed/invalid, invalid+final, reasoning-only markers, over-limit, HTTP error", async (t) => {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, 6);
  const wrongOf = (k) => (k === "A" ? "B" : "A");
  const sse = (res, delta, finishReason) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`);
  };
  let srv = null, dir = null, mgr = null;
  t.after(async () => {
    try { mgr?.interruptAll("test cleanup"); } catch { /* ignore */ }
    if (srv) await srv.close().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  srv = await mockLlm((req, res, body) => {
    const prompt = body.messages[0].content;
    const idx = mmlu.findIndex((it) => prompt.includes(stemOf(it.prompt)));
    const it = mmlu[idx];
    const thinking = Boolean(body.chat_template_kwargs?.enable_thinking);
    if (idx === 0) return sse(res, { content: "1. CALC: 2+2\n**CALC:** 3*4\nCALC: x = 1" }, "stop");
    if (idx === 1) return sse(res, { content: `CALC: 1/0\nAnswer: ${wrongOf(it.expected)}` }, "stop");
    if (idx === 2) return sse(res, { reasoning_content: "secret-calc\nCALC: 2+2\n1. CALC: 3*3", content: `Answer: ${it.expected}` }, "stop");
    if (idx === 3) return sse(res, { content: `<think>CALC: 4*5</think>\nAnswer: ${it.expected}` }, "stop");
    if (idx === 4 && thinking) return sse(res, { content: "CALC: 1+1\nCALC: 1/0\n1. CALC: 2+2\nCALC: 3*3\nCALC: 4+4\nCALC: 5+5" }, "stop");
    if (idx === 4) return sse(res, { content: `Answer: ${it.expected}` }, "stop");
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("upstream error");
  });
  ({ dir, mgr } = tmpMgr({ s1: [makeSource({ port: srv.port, mmluFailed: 6 })] }));
  const job = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: mmlu.map((x) => x.id), boundedThinking: true, assistedRetry: true, concurrency: 1 });
  await until(() => !mgr.activeBySpark.has("s1"));
  const items = mgr.getJob(job.benchId).results.items;
  assert.equal(srv.chats.length, 7);
  assert.deepEqual(items[0].calcDiagnostics, { outcome: "invalid", seen: 3, rejected: 3 });
  assert.equal(items[0].calculationCount, undefined);
  assert.deepEqual(items[1].calcDiagnostics, { outcome: "invalid", seen: 1, rejected: 1 });
  assert.equal(items[1].calculationCount, undefined);
  assert.deepEqual(items[2].calcDiagnostics, { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 2 });
  assert.equal(items[2].calculationCount, undefined);
  assert.deepEqual(items[3].calcDiagnostics, { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 1 });
  assert.equal(items[3].calculationCount, undefined);
  assert.deepEqual(items[4].calcDiagnostics, { outcome: "executed", seen: 6, rejected: 3 });
  assert.equal(items[4].calculationCount, 3);
  const calcLeg2 = srv.chats.find((c) => !c.chat_template_kwargs?.enable_thinking && c.messages[0].content.includes("Computed arithmetic results:"));
  assert.ok(calcLeg2);
  const calcSection = calcLeg2.messages[0].content.split("\n\nComputed arithmetic results:\n")[1];
  assert.equal(calcSection.startsWith("- 1+1 = 2\n- 3*3 = 9\n- 4+4 = 8\n\nUsing the question"), true);
  assert.equal(calcSection.includes("5+5"), false);
  assert.equal(calcSection.includes("2+2"), false);
  assert.deepEqual(items[5].calcDiagnostics, { outcome: "blocked", seen: 0, rejected: 0 });
  assert.equal("reasoningSeen" in items[5].calcDiagnostics, false);
  for (const row of items) {
    assert.equal(JSON.stringify(row.calcDiagnostics).includes("secret-calc"), false);
    assert.equal(JSON.stringify(row.calcDiagnostics).includes("CALC"), false);
  }
});

test("remote runner normalizes assistedRetry, enforces mmlupro-only, and isolates fleet/last", async (t) => {
  const [mmlu0, mmlu1] = generateSuite({ categories: ["mmlupro"] }).slice(0, 2);
  let client = null, runner = null, srv = null, dir = null;
  t.after(async () => {
    try { client?.stop(); } catch { /* ignore */ }
    if (runner) await runner.close().catch(() => {});
    if (srv) await srv.close().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  srv = await mockLlm((req, res, body) => {
    const thinking = Boolean(body.chat_template_kwargs?.enable_thinking);
    const isSecond = body.messages[0].content.includes(stemOf(mmlu1.prompt));
    const content = isSecond ? `Answer: ${mmlu1.expected}` : thinking ? "CALC: 6*7" : `Answer: ${mmlu0.expected}`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  const tmpBase = path.join(os.tmpdir(), "ar-XXXXXX", "s", "r.sock").length > 96 ? "/tmp" : os.tmpdir();
  dir = fs.mkdtempSync(path.join(tmpBase, "ar-"));
  const sockDir = path.join(dir, "s");
  const sockPath = path.join(sockDir, "r.sock");
  const dataDir = path.join(dir, "d");
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sockDir, 0o700);
  fs.mkdirSync(path.join(dataDir, "quality-fidelity"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "quality-bench-history.json"), JSON.stringify({ sparky: [makeSource({ sparkId: "sparky", port: 18000 })] }));
  runner = createBenchRunnerServer({ dataDir, runnerId: "sparky", targetHost: "127.0.0.1", targetPort: srv.port, displayPort: 18000 });
  await runner.listen(sockPath);
  client = createRemoteBenchClient({ socketPath: sockPath, sparkId: "sparky" });

  assert.equal(await client.sync(), true);
  const bad = await client.qualityStart({ port: 18000, retryOf: "src-1", retryItemIds: ["tok-fixed-11"], boundedThinking: true, assistedRetry: true, backend: "ds41-fast", contextLength: 1048576, modelId: DS41_PRIMARY });
  assert.equal(bad.status, 400);
  const ok = await client.qualityStart({ port: 18000, retryOf: "src-1", retryItemIds: [mmlu0.id], boundedThinking: true, assistedRetry: true, backend: "ds41-fast", contextLength: 1048576, modelId: DS41_PRIMARY });
  assert.equal(ok.status, 202, JSON.stringify(ok.json));
  let done = null;
  for (let i = 0; i < 200; i++) {
    const r = await client.qualityGet(ok.json.benchId);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    done = r.json;
    if (done?.status !== "running") break;
    await new Promise((x) => setTimeout(x, 20));
  }
  assert.ok(done && done.status === "completed", JSON.stringify(done));
  assert.deepEqual([done.config.assistedRetry, done.results.overallPct, done.results.items[0].ok, done.results.items[0].calculationCount, done.results.items[0].answerFallback, done.results.items[0].carriedDraft], [true, null, true, 1, undefined, undefined]);
  assert.deepEqual(done.results.items[0].calcDiagnostics, { outcome: "executed", seen: 1, rejected: 0 });
  assert.equal(await client.sync(), true);
  const list = await client.qualityList(18000, "all");
  assert.equal(list.status, 200);
  assert.equal(list.json.last.benchId, "src-1");
  assert.equal(client.getQualityFleetSummaries().some((j) => j.benchId === done.benchId), false);
  assert.equal((await client.getQualityFleetSummariesLive()).some((j) => j.benchId === done.benchId), false);
  const reqOk = await client.qualityStart({ port: 18000, retryOf: "src-1", retryItemIds: [mmlu0.id, mmlu1.id], boundedThinking: true, assistedRetry: true, requireCalculator: true, backend: "ds41-fast", contextLength: 1048576, modelId: DS41_PRIMARY, concurrency: 1 });
  assert.equal(reqOk.status, 202, JSON.stringify(reqOk.json));
  let reqDone = null;
  for (let i = 0; i < 200; i++) {
    const r = await client.qualityGet(reqOk.json.benchId);
    reqDone = r.json;
    if (reqDone?.status !== "running") break;
    await new Promise((x) => setTimeout(x, 20));
  }
  assert.deepEqual([reqDone.status, reqDone.config.requireCalculator, reqDone.results.overallPct], ["completed", true, null]);
  assert.deepEqual([reqDone.results.items[0].ok, reqDone.results.items[0].calculationCount, reqDone.results.items[0].calculatorRequiredUnmet], [true, 1, undefined]);
  assert.deepEqual([reqDone.results.items[1].ok, reqDone.results.items[1].calculatorRequiredUnmet, reqDone.results.items[1].calcDiagnostics], [false, true, { outcome: "none", seen: 0, rejected: 0 }]);
  const savedHist = JSON.parse(fs.readFileSync(path.join(dataDir, "quality-bench-history.json"), "utf8")).sparky.find((j) => j.benchId === reqDone.benchId);
  assert.deepEqual([savedHist.config.requireCalculator, savedHist.results.items[1].calculatorRequiredUnmet], [true, true]);
});

test("requireCalculator: Experiment B prompt, validation/persistence/resume isolation, and strict protocol execution", async (t) => {
  const mmlu = generateSuite({ boundedThinking: true, backend: "ds41-fast", contextLength: 1048576, categories: ["mmlupro"] }).slice(0, 2);
  const item = mmlu[0];
  const wrong = item.expected === "A" ? "B" : "A";
  const optPrompt = buildAssistedFirstPrompt(item.prompt);
  const reqPrompt = buildAssistedFirstPrompt(item.prompt, { requireCalculator: true });
  assert.equal(buildAssistedFirstPrompt(item.prompt, { requireCalculator: false }), optPrompt);
  assert.equal(reqPrompt, `${optPrompt}\n\n${CALC_REQUIRED_DIRECTIVE}`);
  assert.match(CALC_REQUIRED_DIRECTIVE, /^REQUIRED FIRST-TURN PROTOCOL FOR THIS PROBLEM/);
  assert.equal(buildAssistedCalcReservePrompt(item.prompt, [evaluateCalcExpression("2+2")], "").includes(CALC_REQUIRED_DIRECTIVE), false);

  assert.equal("requireCalculator" in normalizeQualityOptions({ retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, requireCalculator: false }), false);
  const valid = normalizeQualityOptions({ retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, requireCalculator: true });
  assert.deepEqual([valid.assistedRetry, valid.requireCalculator], [true, true]);
  assert.deepEqual(normalizeQualityOptions(valid), valid);
  for (const bad of [
    { categories: ["mmlupro"], requireCalculator: true },
    { retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, requireCalculator: true },
    { retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: false, requireCalculator: true },
    { retryOf: "src-1", retryItemIds: [item.id], boundedThinking: false, assistedRetry: true, requireCalculator: true },
    { retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, requireCalculator: "true" },
  ]) assert.throws(() => normalizeQualityOptions(bad), (e) => e.status === 400);

  const src = makeSource();
  const prevReq = { ...src, benchId: "src-req", config: { ...src.config, categories: ["mmlupro"], retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, requireCalculator: true, profile: "custom" } };
  const { dir, mgr } = tmpMgr({ s1: [prevReq, src] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseStart = { sparkId: "s1", lanIp: "127.0.0.1", port: 18000, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, requireCalculator: true };
  for (const ov of [{ retryItemIds: ["tok-fixed-11"] }, { backend: "vllm" }, { contextLength: 32768 }]) {
    assert.throws(() => mgr.start({ ...baseStart, ...ov }), (e) => e.status === 400);
  }
  assert.equal(mgr.getLast("s1", 18000).benchId, "src-1");
  assert.equal(mgr.getFleetSummaries().some((j) => j.benchId === "src-req"), false);
  assert.deepEqual(mgr.setReference("s1", "src-req"), { ok: false, reason: "retry" });
  assert.equal(isResumable({ status: "failed", config: { suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, categories: ["mmlupro"], requireCalculator: true }, progress: { done: 1, total: 2 }, results: { items: [{}] } }), false);
  assert.equal(isResumable({ status: "failed", config: { suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, retryOf: "src-1", retryItemIds: [item.id], boundedThinking: true, assistedRetry: true, categories: ["mmlupro"], requireCalculator: true }, progress: { done: 1, total: 2 }, results: { items: [{}] } }), true);

  const runWith = async (replies, opts = {}) => {
    const seen = [];
    const row = await runQualityItem({
      baseUrl: "http://127.0.0.1:18000", modelId: DS41_PRIMARY, item, assistedRetry: true, requireCalculator: true, ...opts,
      streamRequest: async (_url, body) => {
        seen.push(body);
        const r = replies[seen.length - 1];
        return { answer: "", reasoning: "", finishReason: "stop", streamDone: true, completionTokens: 10, prefillTokens: 20, usage: { promptTokens: 20, completionTokens: 10, reasoningTokens: r.reasoning ? 5 : 0 }, error: null, ...r };
      },
    });
    return { row, seen };
  };

  // Happy path with 4-expression cap: leg 1 uses Experiment B prompt, leg 2 uses canonical base prompt + 4096 reserve
  const okRun = await runWith([
    { answer: "CALC: 1+1\nCALC: 2+2\nCALC: 3+3\nCALC: 4+4\nCALC: 5+5" },
    { answer: `Answer: ${item.expected}` },
  ]);
  assert.deepEqual([okRun.seen.length, okRun.seen[0].max_tokens, okRun.seen[1].max_tokens, okRun.row.ok, okRun.row.calculationCount, okRun.row.calculatorRequiredUnmet], [2, 28672, 4096, true, 4, undefined]);
  assert.equal(okRun.seen[0].messages[0].content, reqPrompt);
  assert.equal(okRun.seen[1].messages[0].content.includes(CALC_REQUIRED_DIRECTIVE), false);
  assert.equal(okRun.seen[1].messages[0].content.includes("5+5"), false);
  assert.deepEqual(okRun.row.calcDiagnostics, { outcome: "executed", seen: 5, rejected: 1 });

  // Protocol noncompliance: premature answer (with/without CALC), reasoning-only, malformed/invalid -> unmet:true, ok:false, 1 leg only
  for (const [reply, diag] of [
    [{ answer: `Answer: ${item.expected}` }, { outcome: "none", seen: 0, rejected: 0 }],
    [{ answer: `CALC: 2+2\nAnswer: ${item.expected}` }, { outcome: "final", seen: 1, rejected: 0 }],
    [{ reasoning: "secret\nCALC: 2+2", answer: `<think>CALC: 3*3</think>\nAnswer: ${item.expected}` }, { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 2 }],
    [{ answer: "1. CALC: 2+2\nCALC: 1/0" }, { outcome: "invalid", seen: 2, rejected: 2 }],
  ]) {
    const r = await runWith([reply]);
    assert.deepEqual([r.seen.length, r.row.ok, r.row.calculatorRequiredUnmet, r.row.error, r.row.calculationCount, r.row.reasoning], [1, false, true, null, undefined, undefined]);
    assert.deepEqual(r.row.calcDiagnostics, diag);
    assert.equal(JSON.stringify(r.row).includes("secret"), false);
  }

  // Cutoff (length) without valid CALC or after premature answer: no ordinary fallback, never passes, separate from calculatorRequiredUnmet
  const cutoff = await runWith([{ reasoning: "long thought", answer: "", finishReason: "length" }]);
  assert.deepEqual([cutoff.seen.length, cutoff.row.ok, cutoff.row.finishReason, cutoff.row.answerFallback, cutoff.row.calculatorRequiredUnmet], [1, false, "length", undefined, undefined]);
  assert.deepEqual(cutoff.row.calcDiagnostics, { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 0 });
  const prematureCutoff = await runWith([{ answer: `Answer: ${item.expected}`, finishReason: "length" }]);
  assert.deepEqual([prematureCutoff.seen.length, prematureCutoff.row.ok, prematureCutoff.row.finishReason, prematureCutoff.row.calculatorRequiredUnmet], [1, false, "length", undefined]);

  // Real errors (leg 1 HTTP / missing finishReason, leg 2 HTTP / truncation) stay errors/truncation, never calculatorRequiredUnmet
  const err1 = await runWith([{ error: "HTTP 500: upstream", finishReason: null }]);
  assert.deepEqual([err1.seen.length, Boolean(err1.row.error), err1.row.calculatorRequiredUnmet, err1.row.calcDiagnostics.outcome], [1, true, undefined, "blocked"]);
  const noFin1 = await runWith([{ answer: `Answer: ${item.expected}`, finishReason: null, streamDone: true }]);
  assert.deepEqual([noFin1.seen.length, noFin1.row.ok, Boolean(noFin1.row.error), noFin1.row.calculatorRequiredUnmet], [1, false, true, undefined]);
  const err2 = await runWith([{ answer: "CALC: 2+2" }, { error: "HTTP 502: bad gateway", finishReason: null }]);
  assert.deepEqual([err2.seen.length, Boolean(err2.row.error), err2.row.calculationCount, err2.row.calculatorRequiredUnmet], [2, true, 1, undefined]);
  const trunc2 = await runWith([{ answer: "CALC: 2+2" }, { answer: "", finishReason: "length" }]);
  assert.deepEqual([trunc2.seen.length, trunc2.row.ok, trunc2.row.finishReason, trunc2.row.calculationCount, trunc2.row.calculatorRequiredUnmet], [2, false, "length", 1, undefined]);
  const wrong2 = await runWith([{ answer: "CALC: 2+2" }, { answer: `Answer: ${wrong}` }]);
  assert.deepEqual([wrong2.seen.length, wrong2.row.ok, wrong2.row.calculationCount, wrong2.row.calculatorRequiredUnmet], [2, false, 1, undefined]);

  // Controls: optional assisted mode preserves direct answer & cutoff fallback; normal mode unchanged
  const optDirect = await runWith([{ answer: `Answer: ${item.expected}` }], { requireCalculator: false });
  assert.deepEqual([optDirect.seen.length, optDirect.row.ok, optDirect.row.calculatorRequiredUnmet], [1, true, undefined]);
  assert.equal(optDirect.seen[0].messages[0].content, optPrompt);
  const optCutoff = await runWith([{ reasoning: "draft", answer: "", finishReason: "length" }, { answer: `Answer: ${item.expected}` }], { requireCalculator: false });
  assert.deepEqual([optCutoff.seen.length, optCutoff.row.ok, optCutoff.row.answerFallback, optCutoff.row.calculatorRequiredUnmet], [2, true, true, undefined]);
});

const VERIFY_EXPECTED_DIRECTIVE =
  "Before choosing, check which facts are stated and which you assumed. " +
  "Match the scope of the question. " +
  "If several choices seem true, compare the strongest alternatives and choose the one that best answers the exact wording.";
const VERIFY_FINAL_SUFFIX = "Think it through, then end your reply with a line 'Answer: <letter>'.";

test("verifyReasoning prompt contract and runQualityItem single-call / unchanged fallback execution", async () => {
  assert.equal(VERIFY_REASONING_DIRECTIVE, VERIFY_EXPECTED_DIRECTIVE);
  const bounded = generateSuite({ boundedThinking: true, backend: "ds41-fast", contextLength: 1048576, categories: ["mmlupro"] })[0];
  const expectedPrompt = buildVerifyReasoningPrompt(bounded.prompt);
  assert.equal(expectedPrompt.endsWith(`\n\n${VERIFY_EXPECTED_DIRECTIVE}\n\n${VERIFY_FINAL_SUFFIX}`), true);
  assert.equal(expectedPrompt.replace(`\n\n${VERIFY_EXPECTED_DIRECTIVE}`, ""), bounded.prompt);

  // Only the trailing final answer instruction is matched if a question quotes the suffix text.
  const quoted = `A prompt ends with:\n\n${VERIFY_FINAL_SUFFIX}\n\nWhich is right?\nA. Yes\nB. No\n\n${VERIFY_FINAL_SUFFIX}`;
  const builtQuoted = buildVerifyReasoningPrompt(quoted);
  assert.equal(builtQuoted.split(VERIFY_FINAL_SUFFIX).length - 1, 2);
  assert.equal(builtQuoted.endsWith(`\n\n${VERIFY_EXPECTED_DIRECTIVE}\n\n${VERIFY_FINAL_SUFFIX}`), true);

  const runWith = async (item, replies, opts = {}) => {
    const seen = [];
    const row = await runQualityItem({
      baseUrl: "http://127.0.0.1:18000", modelId: DS41_PRIMARY, item, ...opts,
      streamRequest: async (_url, body) => {
        seen.push(body);
        const r = replies[seen.length - 1];
        return { answer: "", reasoning: "", finishReason: "stop", streamDone: true, completionTokens: 12, prefillTokens: 30, usage: { promptTokens: 30, completionTokens: 12, reasoningTokens: r.reasoning ? 5 : 0 }, error: null, ...r };
      },
    });
    return { row, seen };
  };

  // Single call with verifyReasoning: true, ignores CALC lines, keeps token budget and official scoring.
  const direct = await runWith(bounded, [{ reasoning: "check facts", answer: `CALC: 2+2\nAnswer: ${bounded.expected}` }], { verifyReasoning: true });
  assert.deepEqual([direct.seen.length, direct.seen[0].max_tokens, direct.row.ok, direct.row.calculationCount, direct.row.carriedDraft, direct.row.answerFallback], [1, 28672, true, undefined, undefined, undefined]);
  assert.equal(direct.seen[0].messages[0].content, expectedPrompt);
  assert.equal("calcDiagnostics" in direct.row, false);
  assert.equal("calculatorRequiredUnmet" in direct.row, false);

  // Unchanged cutoff fallback: triggers only on empty length cutoff, uses canonical basePrompt without carried thought.
  const cutoff = await runWith(
    bounded,
    [{ reasoning: "SECRET_THOUGHT_MUST_NOT_CARRY", answer: "", finishReason: "length" }, { answer: `Answer: ${bounded.expected}` }],
    { verifyReasoning: true }
  );
  assert.deepEqual([cutoff.seen.length, cutoff.seen[0].max_tokens, cutoff.seen[1].max_tokens, cutoff.row.ok, cutoff.row.answerFallback, cutoff.row.carriedDraft], [2, 28672, 4096, true, true, undefined]);
  assert.equal(cutoff.seen[0].messages[0].content, expectedPrompt);
  assert.equal(cutoff.seen[1].messages[0].content, bounded.prompt);
  assert.equal(cutoff.seen[1].messages[0].content.includes("SECRET_THOUGHT"), false);

  // Default (off) and ineligible items (unbounded / non-mmlupro) keep canonical prompt untouched.
  const off = await runWith(bounded, [{ answer: `Answer: ${bounded.expected}` }]);
  assert.equal(off.seen[0].messages[0].content, bounded.prompt);
  const unbounded = generateSuite({ categories: ["mmlupro"] })[0];
  const unboundedRun = await runWith(unbounded, [{ answer: `Answer: ${unbounded.expected}` }], { verifyReasoning: true });
  assert.equal(unboundedRun.seen[0].messages[0].content, unbounded.prompt);
  const mathItem = generateSuite({ boundedThinking: true, backend: "ds41-fast", contextLength: 1048576, categories: ["math500"] })[0];
  const mathRun = await runWith(mathItem, [{ answer: `Answer: ${mathItem.expected}` }], { verifyReasoning: true });
  assert.equal(mathRun.seen[0].messages[0].content, mathItem.prompt);

  // Direct invalid combinations and non-boolean values reject before any model request.
  for (const badOpts of [
    { assistedRetry: true, verifyReasoning: true },
    { requireCalculator: true, verifyReasoning: true },
    { verifyReasoning: "true" },
  ]) {
    let called = false;
    await assert.rejects(
      () => runQualityItem({ baseUrl: "http://127.0.0.1:18000", modelId: DS41_PRIMARY, item: bounded, ...badOpts, streamRequest: async () => { called = true; return {}; } }),
      (e) => e.status === 400
    );
    assert.equal(called, false);
  }
});

test("verifyReasoning validation, mutual exclusion, isolation, persistence, and resume", (t) => {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, 3);
  const mathId = generateSuite({ categories: ["math500"] })[0].id;
  assert.equal("verifyReasoning" in normalizeQualityOptions({ categories: ["mmlupro"], verifyReasoning: false }), false);
  const valid = normalizeQualityOptions({ retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, verifyReasoning: true });
  assert.equal(valid.verifyReasoning, true);
  assert.deepEqual(normalizeQualityOptions(valid), valid);

  for (const bad of [
    { categories: ["mmlupro"], verifyReasoning: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], verifyReasoning: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: false, verifyReasoning: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, verifyReasoning: "true" },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, verifyReasoning: 1 },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true, verifyReasoning: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, assistedRetry: true, requireCalculator: true, verifyReasoning: true },
    { retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, requireCalculator: true, verifyReasoning: true },
  ]) assert.throws(() => normalizeQualityOptions(bad), (e) => e.status === 400, JSON.stringify(bad));

  const src = makeSource({ mmluFailed: 2 });
  const prevVerify = { ...src, benchId: "src-v", config: { ...src.config, categories: ["mmlupro"], retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, verifyReasoning: true, profile: "custom" } };
  const { dir, mgr } = tmpMgr({ s1: [prevVerify, src] });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseStart = { sparkId: "s1", lanIp: "127.0.0.1", port: 18000, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [mmlu[0].id], boundedThinking: true, verifyReasoning: true };
  for (const ov of [{ retryItemIds: ["tok-fixed-11"] }, { retryItemIds: [mmlu[0].id, mathId] }, { retryItemIds: [mmlu[2].id] }, { backend: "vllm" }, { contextLength: 32768 }]) {
    assert.throws(() => mgr.start({ ...baseStart, ...ov }), (e) => e.status === 400, JSON.stringify(ov));
  }
  assert.equal(mgr.getLast("s1", 18000).benchId, "src-1");
  assert.equal(mgr.getFleetSummaries().some((j) => j.benchId === "src-v"), false);
  assert.deepEqual(mgr.setReference("s1", "src-v"), { ok: false, reason: "retry" });

  const mkRec = (extra) => ({ status: "failed", config: { suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, retryOf: "src-1", retryItemIds: [mmlu[0].id, mmlu[1].id], boundedThinking: true, categories: ["mmlupro"], ...extra }, progress: { done: 1, total: 2 }, results: { items: [{}] } });
  assert.equal(isResumable(mkRec({ verifyReasoning: true })), true);
  for (const bad of [
    { verifyReasoning: true, categories: ["tokenizer"] },
    { verifyReasoning: true, boundedThinking: false },
    { verifyReasoning: true, assistedRetry: true },
    { verifyReasoning: true, requireCalculator: true },
    { verifyReasoning: "true" },
  ]) assert.equal(isResumable(mkRec(bad)), false, JSON.stringify(bad));
});

test("verifyReasoning end-to-end manager execution, persistence, and resume preserve prompt and guard backend", async (t) => {
  const mmlu = generateSuite({ categories: ["mmlupro"] }).slice(0, 2);
  const finalSuffix = `\n\n${VERIFY_FINAL_SUFFIX}`;
  const directiveSuffix = `\n\n${VERIFY_EXPECTED_DIRECTIVE}`;
  const extractStem = (content) => {
    const withoutFinal = stemOf(content);
    return withoutFinal.endsWith(directiveSuffix) ? withoutFinal.slice(0, -directiveSuffix.length) : withoutFinal;
  };
  const itemByStem = new Map(mmlu.map((m) => [stemOf(m.prompt), m]));
  assert.equal(itemByStem.size, 2);
  const requestedItemId = (body) => itemByStem.get(extractStem(body.messages[0].content))?.id ?? null;
  let holdSecond = true;
  const waiting = [];
  let srv = null, dir = null, mgr = null;
  t.after(async () => {
    try { mgr?.interruptAll("cleanup"); } catch { /* ignore */ }
    for (const fn of waiting.splice(0)) { try { fn(); } catch { /* ignore */ } }
    if (srv) await srv.close().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  srv = await mockLlm((req, res, body) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      return res.end();
    }
    const it = itemByStem.get(extractStem(body.messages[0].content));
    if (!it) {
      res.writeHead(400);
      return res.end();
    }
    const reply = () => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `Answer: ${it.expected}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    if (holdSecond && it.id === mmlu[1].id) waiting.push(reply);
    else reply();
  });
  ({ dir, mgr } = tmpMgr({ s1: [makeSource({ port: srv.port, mmluFailed: 2 })] }));

  const job = mgr.start({ sparkId: "s1", lanIp: "127.0.0.1", port: srv.port, modelId: DS41_PRIMARY, contextLength: 1048576, backend: "ds41-fast", retryOf: "src-1", retryItemIds: [mmlu[0].id, mmlu[1].id], boundedThinking: true, verifyReasoning: true, concurrency: 1 });
  await until(() => mgr.getJob(job.benchId).progress.done === 1 && waiting.length === 1);
  mgr.interruptAll("Interrupted");
  assert.equal(mgr.getJob(job.benchId).resumable, true);
  assert.deepEqual(srv.chats.map(requestedItemId), [mmlu[0].id, mmlu[1].id]);
  assert.throws(() => mgr.resumeRun("s1", job.benchId, { lanIp: "127.0.0.1", backend: "vllm", modelId: DS41_PRIMARY, contextLength: 1048576 }), (e) => e.status === 409);
  holdSecond = false;
  for (const fn of waiting.splice(0)) fn();
  mgr.resumeRun("s1", job.benchId, { lanIp: "127.0.0.1", backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 });
  await until(() => !mgr.activeBySpark.has("s1"));
  const done = mgr.getJob(job.benchId);
  assert.deepEqual([done.status, done.config.verifyReasoning, done.results.overallPct, done.results.items.length], ["completed", true, null, 2]);
  assert.equal(done.results.items.every((r) => r.ok === true), true);
  const requestedIds = srv.chats.map(requestedItemId);
  assert.deepEqual(requestedIds, [mmlu[0].id, mmlu[1].id, mmlu[1].id]);
  assert.equal(requestedIds.filter((id) => id === mmlu[0].id).length, 1);
  assert.equal(srv.chats.every((c) => c.messages[0].content.endsWith(`${directiveSuffix}${finalSuffix}`)), true);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, "hist.json"), "utf8")).s1.find((j) => j.benchId === job.benchId);
  assert.equal(persisted.config.verifyReasoning, true);
});

test("runner advertises verifyReasoning capability and remote client gates pre-POST while preserving legacy requests", async (t) => {
  const dataDir = tmpDir("runner-verify-");
  fs.writeFileSync(path.join(dataDir, "quality-bench-history.json"), JSON.stringify({ sparky: [makeSource({ sparkId: "sparky", port: 18000, mmluFailed: 2 })] }));
  const runner = createBenchRunnerServer({ runnerId: "sparky", dataDir, targetHost: "127.0.0.1", targetPort: 8000, displayPort: 18000 });
  t.after(async () => { await runner.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  assert.equal((await runner.dispatch("GET", "/v1/health")).json.capabilities?.verifyReasoning, true);
  assert.equal((await runner.dispatch("GET", "/v1/state")).json.capabilities?.verifyReasoning, true);
  const mmluId = generateSuite({ categories: ["mmlupro"] })[0].id;
  for (const badBody of [
    { port: 18000, retryOf: "src-1", retryItemIds: [mmluId], boundedThinking: true, assistedRetry: true, verifyReasoning: true },
    { port: 18000, retryOf: "src-1", retryItemIds: ["tok-fixed-11"], boundedThinking: true, verifyReasoning: true },
    { port: 18000, retryOf: "src-1", retryItemIds: [mmluId], boundedThinking: true, verifyReasoning: "true" },
  ]) assert.equal((await runner.dispatch("POST", "/v1/quality", badBody)).status, 400);

  // Remote client against older runner (has requireCalculator, lacks verifyReasoning):
  const calls = [];
  let caps = { requireCalculator: true };
  const savedVerify = { benchId: "q-v-fail", sparkId: "sparky", status: "failed", startedAt: 2000, completedAt: 2500, config: { port: 18000, retryOf: "src-1", boundedThinking: true, verifyReasoning: true }, progress: { done: 1, total: 2 }, results: { overallPct: null, items: [{ id: mmluId, ok: true }] } };
  const baseJob = { benchId: "src-1", sparkId: "sparky", status: "completed", startedAt: 1000, completedAt: 1500, config: { port: 18000 }, progress: { done: 1, total: 1 }, results: { overallPct: 90, items: [{ id: mmluId, ok: false }] } };
  const transport = async (method, reqPath, body) => {
    calls.push({ method, reqPath, body });
    if (method === "GET" && reqPath === "/v1/health") return { transportOk: true, status: 200, json: { ok: true, version: RUNNER_PROTOCOL_VERSION, runnerId: "sparky", displayPort: 18000, capabilities: caps, activeKind: null, activeBenchId: null, activeCount: 0 } };
    if (method === "GET" && reqPath === "/v1/state") return { transportOk: true, status: 200, json: { version: RUNNER_PROTOCOL_VERSION, runnerId: "sparky", displayPort: 18000, capabilities: caps, decode: { active: null, last: null, history: [] }, prefill: { active: null, last: null, history: [] }, quality: { active: null, last: baseJob, history: [savedVerify, baseJob] }, liveDecodeTps: {} } };
    if (method === "POST") return { transportOk: true, status: 202, json: { benchId: "q-new", sparkId: "sparky", status: "running", config: body || {} } };
    return { transportOk: true, status: 404, json: { error: "not found" } };
  };

  const client = createRemoteBenchClient({ socketPath: "/unused", sparkId: "sparky", transport });
  assert.equal(await client.sync(), true);
  assert.equal(client.getQualityFleetSummaries().some((j) => j.benchId === "q-v-fail"), false);

  const verifyBody = { port: 18000, retryOf: "src-1", retryItemIds: [mmluId], boundedThinking: true, verifyReasoning: true };
  const blockedStart = await client.qualityStart(verifyBody);
  assert.equal(blockedStart.status, 400);
  assert.match(blockedStart.json.error, /verifyReasoning/);
  assert.equal(calls.some((c) => c.method === "POST" && c.reqPath === "/v1/quality"), false);

  const blockedResume = await client.qualityResume("q-v-fail", {});
  assert.equal(blockedResume.status, 409);
  assert.match(blockedResume.json.error, /verifyReasoning/);
  assert.equal(calls.some((c) => c.method === "POST" && c.reqPath.endsWith("/resume")), false);

  // Legacy requests (including requireCalculator) still succeed against runner lacking verifyReasoning.
  const legacyReq = await client.qualityStart({ port: 18000, retryOf: "src-1", retryItemIds: [mmluId], boundedThinking: true, assistedRetry: true, requireCalculator: true });
  assert.equal(legacyReq.status, 202);

  // Upgraded runner advertising verifyReasoning accepts and forwards verifyReasoning: true.
  caps = { requireCalculator: true, verifyReasoning: true };
  const okStart = await client.qualityStart(verifyBody);
  assert.equal(okStart.status, 202);
  const lastPost = [...calls].reverse().find((c) => c.method === "POST" && c.reqPath === "/v1/quality");
  assert.equal(lastPost?.body?.verifyReasoning, true);
  const okResume = await client.qualityResume("q-v-fail", {});
  assert.equal(okResume.status, 202);
});
