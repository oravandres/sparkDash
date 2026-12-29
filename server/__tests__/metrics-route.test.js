/**
 * GET /metrics is opt-in: 404 until Settings → Prometheus metrics is on, then
 * Prometheus text — never the SPA fallback's index.html / "Frontend not built".
 */
import assert from "node:assert/strict";
import { isolatedConfigEnv } from "./isolatedEnv.js";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

function rawRequest(port, reqPath, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path: reqPath, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject).end();
  });
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("GET /metrics answers 404 while off and Prometheus text once enabled", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sparkdash-metrics-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sparksPath = path.join(tmp, "sparks.json");
  await writeFile(sparksPath, '{"sparks":[]}\n');
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const appRoot = path.join(tmp, ".local", "sparkdash");
  const distDir = path.join(appRoot, "dist");
  const indexHtml = "<!doctype html><title>sparkdash</title>\n";
  const dotfile = "hidden-dotfile-secret\n";
  await mkdir(distDir, { recursive: true });
  for (const entry of ["server", "src", "node_modules", "package.json"]) {
    await symlink(path.join(repoRoot, entry), path.join(appRoot, entry));
  }
  await writeFile(path.join(distDir, "index.html"), indexHtml);
  await writeFile(path.join(distDir, ".secret"), dotfile);
  const port = await freePort();
  const child = spawn(process.execPath, ["--preserve-symlinks-main", "server/index.js"], {
    cwd: appRoot,
    env: {
      ...process.env,
      ...isolatedConfigEnv(tmp),
      BIND_HOST: "127.0.0.1",
      PORT: String(port),
      SPARKDASH_TOKEN: "",
      SPARKS_JSON_PATH: sparksPath,
      SETTINGS_JSON_PATH: path.join(tmp, "settings.json"),
      SPARKS_SECRETS_PATH: path.join(tmp, "sparks-secrets.json"),
      SECRETS_KEY_PATH: path.join(tmp, ".secrets-key"),
      LLM_DAILY_JSON_PATH: path.join(tmp, "llm-daily.json"),
      LLM_TOKEN_JSON_PATH: path.join(tmp, "llm-token-totals.json"),
      FLEET_ENERGY_JSON_PATH: path.join(tmp, "fleet-energy.json"),
      FLEET_ENERGY_MONTHLY_JSON_PATH: path.join(tmp, "fleet-energy-monthly.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });

  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  await Promise.race([
    new Promise((resolve) => {
      const check = () => (output.includes("server listening") ? resolve() : setTimeout(check, 10));
      check();
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 3_000)
    ),
  ]);
  const base = `http://127.0.0.1:${port}`;

  const off = await fetch(`${base}/metrics`);
  assert.equal(off.status, 404);
  assert.match(off.headers.get("content-type"), /^text\/plain/);
  assert.match(await off.text(), /Prometheus export is off/);

  const put = await fetch(`${base}/api/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prometheusExport: true }),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).prometheusExport, true);

  const on = await fetch(`${base}/metrics`);
  assert.equal(on.status, 200);
  assert.equal(on.headers.get("content-type"), "text/plain; version=0.0.4; charset=utf-8");
  assert.equal(on.headers.get("cache-control"), "no-store");
  const body = await on.text();
  assert.match(body, /^# HELP sparkdash_up /);
  assert.match(body, /\n# TYPE sparkdash_up gauge\n$/);

  await t.test("SPA fallback serves direct routes under a hidden parent without exposing dotfiles", async () => {
    for (const route of ["/", "/bench/quality", "/bench/decode"]) {
      const res = await fetch(`${base}${route}`);
      assert.equal(res.status, 200, `${route} returned ${res.status}`);
      assert.match(res.headers.get("content-type") || "", /^text\/html\b/i);
      assert.equal(await res.text(), indexHtml);
    }

    const hidden = await fetch(`${base}/.secret`);
    assert.equal(hidden.status, 200);
    assert.equal(await hidden.text(), indexHtml, "dotfile inside dist must not be served");
  });

  await t.test("serves pre-compressed hashed assets with content negotiation", async () => {
    const assetsDir = path.join(distDir, "assets");
    const js = `export const v = "${"sparkdash-".repeat(32)}";\n`, jsGz = gzipSync(js);
    const css = `.card { color: ${"red ".repeat(64).trim()}; }\n`, legacyJs = "export const legacy = true;\n";
    await mkdir(assetsDir, { recursive: true });
    await Promise.all([
      ["index-Ab12_dE4.js", js], ["index-Ab12_dE4.js.gz", jsGz],
      ["index-Ab12_dE4.css", css], ["index-Ab12_dE4.css.gz", gzipSync(css)],
      ["legacy-Cd34_eF5.js", legacyJs],
    ].map(([f, d]) => writeFile(path.join(assetsDir, f), d)));
    const req = (p, h, m) => rawRequest(port, p, h, m);
    const gz = await req("/assets/index-Ab12_dE4.js", { "Accept-Encoding": "gzip" });
    assert.deepEqual([gz.status, gz.headers["content-encoding"]], [200, "gzip"]);
    assert.match(gz.headers.vary || "", /\baccept-encoding\b/i);
    assert.match(gz.headers["content-type"] || "", /javascript/i);
    assert.deepEqual(gz.body, jsGz);
    assert.equal(gunzipSync(gz.body).toString("utf8"), js);
    const cssRes = await req("/assets/index-Ab12_dE4.css", { "Accept-Encoding": "gzip" });
    assert.deepEqual([cssRes.status, cssRes.headers["content-encoding"]], [200, "gzip"]);
    assert.match(cssRes.headers["content-type"] || "", /^text\/css\b/i);
    let idEtag;
    for (const h of [{}, { "Accept-Encoding": "identity" }, { "Accept-Encoding": "gzip;q=0" }]) {
      const r = await req("/assets/index-Ab12_dE4.js", h);
      assert.deepEqual([r.status, r.headers["content-encoding"], r.body.toString("utf8")], [200, undefined, js]);
      assert.match(r.headers.vary || "", /\baccept-encoding\b/i);
      if (h["Accept-Encoding"] === "identity") idEtag = r.headers.etag;
    }
    assert.ok(gz.headers.etag && idEtag && gz.headers.etag !== idEtag);
    const notMod = await req("/assets/index-Ab12_dE4.js", { "Accept-Encoding": "gzip", "If-None-Match": gz.headers.etag });
    assert.equal(notMod.status, 304);
    assert.match(notMod.headers.vary || "", /\baccept-encoding\b/i);
    const cross = await req("/assets/index-Ab12_dE4.js", { "Accept-Encoding": "identity", "If-None-Match": gz.headers.etag });
    assert.deepEqual([cross.status, cross.headers["content-encoding"]], [200, undefined]);
    const head = await req("/assets/index-Ab12_dE4.js", { "Accept-Encoding": "gzip" }, "HEAD");
    assert.deepEqual([head.status, head.headers["content-encoding"], head.headers["content-length"], head.body.length], [200, "gzip", String(jsGz.length), 0]);
    assert.match(head.headers.vary || "", /\baccept-encoding\b/i);
    const ranged = await req("/assets/index-Ab12_dE4.js", { "Accept-Encoding": "gzip", Range: "bytes=0-15" });
    assert.deepEqual([ranged.status, ranged.headers["content-encoding"], ranged.headers["content-range"], ranged.body.toString("utf8")], [206, undefined, `bytes 0-15/${Buffer.byteLength(js)}`, js.slice(0, 16)]);
    assert.match(ranged.headers.vary || "", /\baccept-encoding\b/i);
    const legacy = await req("/assets/legacy-Cd34_eF5.js", { "Accept-Encoding": "gzip" });
    assert.deepEqual([legacy.status, legacy.headers["content-encoding"], legacy.body.toString("utf8")], [200, undefined, legacyJs]);
    assert.match(legacy.headers.vary || "", /\baccept-encoding\b/i);
    for (const [p, expected] of [["/assets/missing-Ef56_gH7.js", indexHtml], ["/", indexHtml], ["/api/health", null]]) {
      const r = await req(p, { "Accept-Encoding": "gzip" });
      assert.deepEqual([r.status, r.headers["content-encoding"], r.headers.vary], [200, undefined, undefined]);
      if (expected) assert.equal(r.body.toString("utf8"), expected);
      else assert.ok(JSON.parse(r.body.toString("utf8")).version);
    }
  });
});
