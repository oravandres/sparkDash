/**
 * GET /api/sparks/:id/llm/quality-bench: `port` picks the endpoint of the current
 * run view, `historyPort` (a port or "all") scopes the saved-run list on its own,
 * so runs from other ports on the same unit stay reachable for comparison.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import zlib from "node:zlib";
import { isolatedConfigEnv } from "./isolatedEnv.js";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const job = (benchId, port) => ({
  benchId,
  sparkId: "alpha",
  status: "completed",
  startedAt: 1_780_000_000_000 + port,
  config: { port, modelId: `m${port}`, label: "" },
  results: { overallPct: 50, categories: {}, items: [] },
});

async function startHistoryServer(t, history) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sparkdash-quality-history-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await writeFile(path.join(tmp, "sparks.json"), '{"sparks":[]}\n');
  const historyPath = path.join(tmp, "quality_bench_history_path.json");
  await writeFile(historyPath, JSON.stringify(history));
  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      ...isolatedConfigEnv(tmp),
      QUALITY_BENCH_HISTORY_PATH: historyPath,
      BIND_HOST: "127.0.0.1",
      PORT: String(port),
      SPARKDASH_TOKEN: "",
      HOME: tmp,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  let output = "";
  child.stdout.on("data", (c) => (output += c));
  child.stderr.on("data", (c) => (output += c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 10_000);
    const check = () => (output.includes("server listening") ? (clearTimeout(timer), resolve()) : setTimeout(check, 10));
    check();
  });
  const base = `http://127.0.0.1:${port}`;
  const created = await fetch(`${base}/api/sparks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "alpha", name: "alpha", lanIp: "127.0.0.1", isLocal: true, ssh: { host: "127.0.0.1", user: os.userInfo().username, auth: "key" } }),
  });
  assert.equal(created.status, 200);
  return { port, base };
}

function rawRequest(port, reqPath, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

const hasVaryAcceptEncoding = (res) =>
  String(res.headers.vary || "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .includes("accept-encoding");

test("quality bench history can be listed for all ports or one, independent of `port`", async (t) => {
  const { base } = await startHistoryServer(t, {
    alpha: [job("a", 8888), job("b", 18891), job("c", 8888), job("d", 8000)],
  });
  const ids = async (query) => {
    const res = await fetch(`${base}/api/sparks/alpha/llm/quality-bench${query}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    return (await res.json()).history.map((h) => h.benchId).sort();
  };
  const url = `${base}/api/sparks/alpha/llm/quality-bench?port=18891&historyPort=all`;
  const full = await (await fetch(url)).json();
  assert.equal(full.last.benchId, "b");
  const poll = await (await fetch(`${url}&view=poll`)).json();
  assert.deepEqual(poll, { ...full, last: null });
  // Unchanged: without historyPort the list still follows `port`.
  assert.deepEqual(await ids("?port=18891"), ["b"]);
  assert.deepEqual(await ids(""), ["a", "b", "c", "d"]);
  // The endpoint selected for a new run no longer hides other ports' runs.
  assert.deepEqual(await ids("?port=18891&historyPort=all"), ["a", "b", "c", "d"]);
  assert.deepEqual(await ids("?port=18891&historyPort=8888"), ["a", "c"]);
  assert.equal((await fetch(`${base}/api/sparks/alpha/llm/quality-bench?historyPort=nope`)).status, 400);
});

test("quality bench GET JSON negotiates gzip with byte equality, 304, HEAD, and preserves small/error replies", async (t) => {
  const largeJob = {
    ...job("large", 8888),
    startedAt: 1_780_000_200_000,
    results: {
      overallPct: 82,
      categories: { coding: { pct: 82, passed: 1, total: 1 } },
      items: [{ id: "coding-0", category: "coding", ok: true, response: "ok — ".repeat(300) }],
    },
  };
  const smallJob = { ...job("small", 8888), startedAt: 1_780_000_199_000 };
  const summaryJobs = Array.from({ length: 5 }, (_, i) => ({
    ...job(`h-${i}`, 8888),
    startedAt: 1_780_000_000_000 + i * 1000,
    config: { port: 8888, modelId: `model-${i}-${"m".repeat(100)}`, label: `label-${i}-${"l".repeat(80)}` },
  }));
  const { port } = await startHistoryServer(t, { alpha: [largeJob, smallJob, ...summaryJobs] });

  const checkGzipRoute = async (reqPath, { expectNoStore = false } = {}) => {
    const [idRes, gzRes] = await Promise.all([
      rawRequest(port, reqPath, { headers: { "Accept-Encoding": "identity" } }),
      rawRequest(port, reqPath, { headers: { "Accept-Encoding": "gzip, deflate" } }),
    ]);
    assert.equal(idRes.status, 200);
    assert.equal(idRes.headers["content-encoding"], undefined);
    assert.ok(hasVaryAcceptEncoding(idRes));
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers["content-encoding"], "gzip");
    assert.ok(hasVaryAcceptEncoding(gzRes));
    assert.match(String(gzRes.headers["content-type"]), /^application\/json;\s*charset=utf-8$/i);
    assert.equal(Number(gzRes.headers["content-length"]), gzRes.body.length);
    assert.ok(gzRes.body.length < idRes.body.length);
    assert.ok(zlib.gunzipSync(gzRes.body).equals(idRes.body));
    assert.match(String(gzRes.headers.etag), /^W\/"/);
    assert.equal(gzRes.headers.etag, idRes.headers.etag);
    if (expectNoStore) {
      assert.equal(idRes.headers["cache-control"], "no-store");
      assert.equal(gzRes.headers["cache-control"], "no-store");
    }
    return { idRes, gzRes };
  };

  const { idRes: detailId, gzRes: detailGz } = await checkGzipRoute("/api/sparks/alpha/llm/quality-bench/large");
  const { gzRes: listGz } = await checkGzipRoute("/api/sparks/alpha/llm/quality-bench?port=8888&historyPort=all", { expectNoStore: true });
  await checkGzipRoute("/api/quality-bench/runs");

  // Clients declining gzip (absent header, q=0, higher identity q) get exact uncompressed bytes + Vary.
  for (const headers of [
    {},
    { "Accept-Encoding": "gzip;q=0" },
    { "Accept-Encoding": "identity;q=1, gzip;q=0.5" },
  ]) {
    const declined = await rawRequest(port, "/api/sparks/alpha/llm/quality-bench/large", { headers });
    assert.equal(declined.status, 200);
    assert.equal(declined.headers["content-encoding"], undefined);
    assert.ok(hasVaryAcceptEncoding(declined));
    assert.ok(declined.body.equals(detailId.body));
  }

  // Conditional 304 and HEAD preserve ETag, Vary, Cache-Control, and omit body.
  const res304 = await rawRequest(port, "/api/sparks/alpha/llm/quality-bench?port=8888&historyPort=all", {
    headers: { "Accept-Encoding": "gzip", "If-None-Match": listGz.headers.etag },
  });
  assert.equal(res304.status, 304);
  assert.equal(res304.body.length, 0);
  assert.equal(res304.headers["content-encoding"], undefined);
  assert.equal(res304.headers["content-type"], undefined);
  assert.equal(res304.headers["content-length"], undefined);
  assert.equal(res304.headers.etag, listGz.headers.etag);
  assert.ok(hasVaryAcceptEncoding(res304));
  assert.equal(res304.headers["cache-control"], "no-store");

  const headGz = await rawRequest(port, "/api/sparks/alpha/llm/quality-bench/large", {
    method: "HEAD",
    headers: { "Accept-Encoding": "gzip" },
  });
  assert.equal(headGz.status, 200);
  assert.equal(headGz.body.length, 0);
  assert.equal(headGz.headers["content-encoding"], "gzip");
  assert.equal(headGz.headers["content-length"], detailGz.headers["content-length"]);
  assert.equal(headGz.headers.etag, detailGz.headers.etag);
  assert.ok(hasVaryAcceptEncoding(headGz));

  // Small replies, error replies, and unrelated APIs stay uncompressed.
  for (const [reqPath, status, expectBenchId] of [
    ["/api/sparks/alpha/llm/quality-bench/small", 200, "small"],
    ["/api/sparks/alpha/llm/quality-bench/missing", 404],
    ["/api/sparks", 200],
  ]) {
    const res = await rawRequest(port, reqPath, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(res.status, status);
    assert.equal(res.headers["content-encoding"], undefined);
    if (expectBenchId) assert.equal(JSON.parse(res.body.toString("utf8")).benchId, expectBenchId);
  }
});
