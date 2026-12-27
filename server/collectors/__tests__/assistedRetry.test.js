/**
 * Opt-in calculator-assisted MMLU-Pro retry and smarter reserve regression tests:
 * bounded arithmetic parser, strict validation/resume/history isolation, 2-leg execution,
 * ordinary default preservation, and remote runner normalization.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { QualityBenchManager, isResumable, normalizeQualityOptions } from "../QualityBench.js";
import { generateSuite, SCORING_VERSION, SUITE_VERSION } from "../qualitySuite.js";
import {
  buildAssistedFirstPrompt,
  buildCalcDiagnostics,
  evaluateCalcExpression,
  extractCalcRequests,
  sanitizeCarryText,
} from "../assistedCalc.js";
import { createBenchRunnerServer } from "../../benchRunnerServer.js";
import { createRemoteBenchClient } from "../../remoteBench.js";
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
  const mmlu0 = generateSuite({ categories: ["mmlupro"] })[0];
  let client = null, runner = null, srv = null, dir = null;
  t.after(async () => {
    try { client?.stop(); } catch { /* ignore */ }
    if (runner) await runner.close().catch(() => {});
    if (srv) await srv.close().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });
  srv = await mockLlm((req, res, body) => {
    const thinking = Boolean(body.chat_template_kwargs?.enable_thinking);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: thinking ? "CALC: 6*7" : `Answer: ${mmlu0.expected}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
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
});
