/**
 * POST /api/sparks/:id/llm/quality-bench retry route contract: rejects malformed/invalid
 * retry fields without widening, runs exact selected subset, isolates last/fleet/reference.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { isolatedConfigEnv } from "./isolatedEnv.js";
import { SCORING_VERSION, SUITE_VERSION } from "../collectors/qualitySuite.js";
import { DS41_PRIMARY, ds41Models, ds41V0150Metrics } from "../collectors/__tests__/fixtures/ds41.js";

test("POST quality-bench retry route validates strictly, runs selected IDs, and isolates last/fleet/reference", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sparkdash-quality-retry-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  let completions = 0;
  const chats = [];
  const llm = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url === "/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(ds41Models([DS41_PRIMARY], "ds41"))); }
      if (req.url === "/metrics") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end(ds41V0150Metrics()); }
      if (req.url === "/v1/completions") { completions += 1; res.writeHead(404); return res.end("{}"); }
      if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end("{}"); }
      chats.push(raw ? JSON.parse(raw) : {});
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"dlofrosnet"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  llm.listen(0, "127.0.0.1");
  await once(llm, "listening");
  t.after(() => new Promise((r) => llm.close(r)));
  const llmPort = llm.address().port;

  await writeFile(path.join(tmp, "sparks.json"), '{"sparks":[]}\n');
  const historyPath = path.join(tmp, "quality_bench_history_path.json");
  const source = {
    benchId: "src-full", sparkId: "alpha", status: "completed", startedAt: 1000, completedAt: 2000, error: null,
    config: { port: llmPort, modelId: DS41_PRIMARY, contextLength: 1048576, suiteVersion: SUITE_VERSION, scoringVersion: SCORING_VERSION, profile: "full", categories: ["tokenizer"], longSizes: [], longItems: 3, concurrency: 2, label: "baseline", noiseFloor: false },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 2, total: 2, message: "Done" },
    results: { overallPct: 50, categories: {}, skippedLongSizes: [], items: [{ id: "tok-fixed-11", category: "tokenizer", ok: false, finishReason: "stop", error: null }, { id: "tok-fixed-12", category: "tokenizer", ok: true, finishReason: "stop", error: null }] },
    engine: { record: { backend: "ds41-fast", modelId: DS41_PRIMARY, contextLength: 1048576 }, capabilities: null, modelsReachable: true, probedAt: 1000 },
  };
  await writeFile(historyPath, JSON.stringify({ alpha: [source] }));

  const probe = http.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: { ...process.env, ...isolatedConfigEnv(tmp), QUALITY_BENCH_HISTORY_PATH: historyPath, BIND_HOST: "127.0.0.1", PORT: String(port), SPARKDASH_TOKEN: "", HOME: tmp },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  await new Promise((res, rej) => { const tm = setTimeout(() => rej(new Error(out)), 10000); const tick = () => (out.includes("server listening") ? (clearTimeout(tm), res()) : setTimeout(tick, 10)); tick(); });

  const base = `http://127.0.0.1:${port}`;
  const req = (p, body, method = "POST") => fetch(`${base}${p}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await req("/api/sparks", { id: "alpha", name: "alpha", lanIp: "127.0.0.1", isLocal: true, llmPorts: [llmPort], ssh: { host: "127.0.0.1", user: os.userInfo().username, auth: "key" } })).status, 200);
  for (let i = 0; i < 60; i++) {
    const snap = await (await fetch(`${base}/api/sparks`)).json();
    if (snap.sparks?.[0]?.metrics?.llm?.[0]?.backend === "ds41-fast") break;
    await new Promise((r) => setTimeout(r, 50));
  }

  for (const [body, code] of [
    [{ port: llmPort, retryOf: "src-full", retryItemIds: [] }, 400],
    [{ port: llmPort, retryItemIds: ["tok-fixed-11"] }, 400],
    [{ port: llmPort, retryOf: "missing", retryItemIds: ["tok-fixed-11"] }, 404],
    [{ port: llmPort, retryOf: "src-full", retryItemIds: ["tok-fixed-12"] }, 400],
    [{ port: llmPort, retryOf: "src-full", retryItemIds: ["tok-fixed-11"], modelId: "Wrong-Model" }, 400],
  ]) assert.equal((await req("/api/sparks/alpha/llm/quality-bench", body)).status, code, JSON.stringify(body));
  assert.equal(chats.length, 0);

  const started = await req("/api/sparks/alpha/llm/quality-bench", { port: llmPort, retryOf: "src-full", retryItemIds: ["tok-fixed-11"], boundedThinking: true, noiseFloor: true, modelId: DS41_PRIMARY });
  assert.equal(started.status, 202);
  const job = await started.json();
  assert.deepEqual([job.config.retryOf, job.config.retryItemIds, job.config.boundedThinking, job.config.noiseFloor, job.progress.total], ["src-full", ["tok-fixed-11"], true, false, 1]);

  let done;
  for (let i = 0; i < 100; i++) {
    done = await (await fetch(`${base}/api/sparks/alpha/llm/quality-bench/${job.benchId}`)).json();
    if (done.status !== "running") break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.deepEqual([done.status, done.results.items.length, done.results.items[0].ok, done.results.overallPct, chats.length, completions], ["completed", 1, true, null, 1, 0]);
  assert.deepEqual([chats[0].max_tokens, chats[0].chat_template_kwargs?.enable_thinking], [384, true]);
  const list = await (await fetch(`${base}/api/sparks/alpha/llm/quality-bench?port=${llmPort}`)).json();
  assert.equal(list.last.benchId, "src-full");
  assert.deepEqual(list.history.map((h) => h.benchId), [job.benchId, "src-full"]);
  assert.deepEqual((await (await fetch(`${base}/api/quality-bench/runs`)).json()).runs.map((r) => r.benchId), ["src-full"]);
  assert.equal((await req("/api/quality-bench/reference", { sparkId: "alpha", benchId: job.benchId }, "PUT")).status, 409);
});
