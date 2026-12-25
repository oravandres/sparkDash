/**
 * Quality bench, WP0: what the served engine is and what it can do, recorded on every run.
 *
 *  - `engineRecordFromModels` turns `/v1/models` (plus `/health` or `/version` where an engine has
 *    them) into a reproducibility record: checkpoint hash, quantisation, KV dtype, tensor-parallel
 *    size, speculative decoding, tokenizer identity, engine build.
 *  - `probePromptLogprobs` asks for prompt log-probabilities the way vLLM and TensorFold take them
 *    (non-streamed `/v1/completions`, `prompt_logprobs: K`) and reports what came back: never
 *    inferred from the engine's name, always measured.
 *  - `noiseSummary` compares the extra passes of a noise-floor run with the primary pass item by
 *    item, so run-to-run and batch (concurrency) noise is a number beside every score.
 *
 * Pure except for the two fetches; both take an injectable `fetchImpl` for tests.
 */

import { fetch as undiciFetch } from "undici";
import { LLM_STREAM_AGENT } from "./LlmStreaming.js";
import { engineRecordLine } from "../../src/shared/qualityBench.js";
import { inspectPromptLogprobsRows, parsePromptLogprobs, tokenizePrompt } from "./qualityFidelity.js";

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_PROMPT = "The quick brown fox jumps over the lazy dog.";
/** Caps tried, highest first, after the K=1 shape probe; the first that answers is the recorded cap. */
const CAP_LADDER = [128, 20, 5];
export const DS41_IDLE_WAIT_MS = 120_000;
export const DS41_IDLE_POLL_MS = 1_000;
export const DS41_IDLE_RETRY_DELAY_MS = 2_000;
export const DS41_IDLE_RETRY_WAIT_MS = 60_000;
const DS41_IDLE_REQ_MS = 5_000;

/** owned_by values that name the engine itself (mirrors LlmProbe's set). */
const OWNED_BY_ENGINES = new Set([
  "locals", "splash", "tensorfold", "ds4", "sglang", "exl3", "q27", "freetoken", "radiance", "ninfer", "ignis", "infernix", "vllm",
]);

const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function normalizeBackendName(backend, ownedBy) {
  const b = str(backend)?.toLowerCase();
  if (b) return b === "ds41" ? "ds41-fast" : b;
  const o = str(ownedBy)?.toLowerCase();
  if (!o) return null;
  if (/^ds41(?:-fast)?$/.test(o)) return "ds41-fast";
  return OWNED_BY_ENGINES.has(o) ? o : null;
}

function createRequestTimeout(parentSignal, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort(parentSignal.reason);
    else parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new DOMException(`Timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  return {
    signal: ctrl.signal,
    didTimeout: () => timedOut && !parentSignal?.aborted,
    cleanup: () => { clearTimeout(timer); parentSignal?.removeEventListener("abort", onAbort); },
  };
}

function cancellableSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function classifyHttpFailure(status) {
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "busy";
  if (status === 401 || status === 403 || (status >= 500 && status !== 501)) return "unavailable";
  return "unsupported";
}

function classifyErrorFailure(err, timedOut, parentAborted) {
  if (parentAborted) return "cancelled";
  if (timedOut || err?.name === "TimeoutError" || /\btimed?\s*out\b|\btimeout\b/i.test(err?.message || "")) return "timeout";
  const http = String(err?.message || "").match(/^HTTP (\d{3}):/);
  return http ? classifyHttpFailure(Number(http[1])) : "unavailable";
}

function parsePromGauge(body, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc}(?:\\{[^}]*\\})?[ \\t]+([^\\s]+)(?:[ \\t]+\\d+(?:\\.\\d+)?)?[ \\t]*\\r?$`, "gm");
  let sum = 0, found = false, m;
  while ((m = re.exec(body)) !== null) {
    const v = Number(m[1]);
    if (!Number.isFinite(v) || v < 0) return { present: true, value: null };
    sum += v;
    found = true;
  }
  return { present: found, value: found ? sum : null };
}

function combineGaugePair(a, b) {
  if ((a.present && a.value == null) || (b.present && b.value == null)) return null;
  return a.value != null && b.value != null ? Math.max(a.value, b.value) : a.value ?? b.value;
}

const HEALTH_BUSY_FIELDS = ["num_requests_running", "active_requests", "running", "active_slots", "num_requests_waiting", "queued_requests", "waiting", "queue_depth"];

/** Live idle check against ds41-fast `/metrics` (and `/health` when 0/0). Never treats unknown as idle. */
export async function readDs41IdleState(baseUrl, { apiKey = null, signal = null, fetchImpl = undiciFetch, requestTimeoutMs = DS41_IDLE_REQ_MS } = {}) {
  const mk = (state, reason = null, running = 0, waiting = 0) => ({ state, running, waiting, reason });
  const cancelled = mk("cancelled", "Cancelled by user", null, null);
  if (signal?.aborted) return cancelled;
  /** @type {Record<string, string>} */
  const headers = { Accept: "text/plain, application/json, */*" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const getText = async (route) => {
    const req = createRequestTimeout(signal, requestTimeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}${route}`, { headers, signal: req.signal, dispatcher: LLM_STREAM_AGENT });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (err) {
      if (signal?.aborted) return { cancelled: true };
      return { err: `${route} ${req.didTimeout() ? "timed out" : err?.message || String(err)}` };
    } finally { req.cleanup(); }
  };

  const m = await getText("/metrics");
  if (m.cancelled) return cancelled;
  if (m.err || !m.ok) return mk("unknown", m.err || `/metrics HTTP ${m.status}`, null, null);
  const running = combineGaugePair(parsePromGauge(m.text, "ds41_active_slots"), parsePromGauge(m.text, "vllm:num_requests_running"));
  const waiting = combineGaugePair(parsePromGauge(m.text, "ds41_queue_depth"), parsePromGauge(m.text, "vllm:num_requests_waiting"));
  if (running == null || waiting == null) return mk("unknown", "live /metrics missing running/waiting counts", running, waiting);
  if (running > 0 || waiting > 0) return mk("busy", `${running} running, ${waiting} queued`, running, waiting);

  const h = await getText("/health");
  if (h.cancelled) return cancelled;
  if (h.err) return mk("unknown", h.err);
  if (h.status === 404 || h.status === 405 || h.status === 501) return mk("idle");
  if (h.status === 429) return mk("busy", "/health HTTP 429");
  let json = null;
  try { json = JSON.parse(h.text); } catch { /* plain text */ }
  if (json && typeof json === "object") {
    const st = str(json.status);
    const isBusy = json.busy === true || json.draining === true || (st != null && /^(busy|draining)$/i.test(st)) ||
      HEALTH_BUSY_FIELDS.some((k) => { const v = num(json[k]); return v != null && v > 0; });
    if (isBusy) return mk("busy", `/health reported ${st || "busy"}`);
    if (json.ready === false || json.ok === false || (st != null && /^(loading|starting|unhealthy|error|not_ready|degraded|down|fail|failed)$/i.test(st))) {
      return mk("unhealthy", `/health reported ${st || "unhealthy"}`);
    }
  }
  return h.ok ? mk("idle") : mk("unhealthy", `/health HTTP ${h.status}`);
}

/** Bounded, cancellable wait for a truly idle ds41-fast window (0 running, 0 waiting). */
export async function waitForDs41Idle(baseUrl, { apiKey = null, signal = null, fetchImpl = undiciFetch, waitMs = DS41_IDLE_WAIT_MS, pollMs = DS41_IDLE_POLL_MS, requestTimeoutMs = DS41_IDLE_REQ_MS, onStatus = null, phase = "initial", now = Date.now, sleepImpl = cancellableSleep } = {}) {
  const t0 = now(), limitSec = Math.max(1, Math.round(waitMs / 1000));
  for (let polls = 1; ; polls += 1) {
    if (signal?.aborted) return { ok: false, status: "cancelled", reason: "Cancelled by user", waitedMs: now() - t0, polls };
    const sample = await readDs41IdleState(baseUrl, { apiKey, signal, fetchImpl, requestTimeoutMs });
    if (sample.state === "cancelled" || signal?.aborted) return { ok: false, status: "cancelled", reason: "Cancelled by user", waitedMs: now() - t0, polls };
    if (sample.state === "idle") return { ok: true, status: "idle", reason: null, waitedMs: now() - t0, polls };
    const elapsed = Math.max(0, now() - t0), remaining = waitMs - elapsed;
    if (typeof onStatus === "function") {
      const prefix = phase === "retry" ? "Retrying Fidelity probe, waiting" : "Waiting";
      const what = sample.state === "busy" ? "for ds41-fast to become idle" : sample.state === "unhealthy" ? "for ds41-fast to become healthy" : "for ds41-fast live metrics";
      onStatus(`${prefix} ${what} before Fidelity probe (${sample.reason} · ${Math.round(elapsed / 1000)}s/${limitSec}s)…`);
    }
    if (remaining <= 0) {
      return sample.state === "busy"
        ? { ok: false, status: "busy", reason: `ds41-fast stayed busy (${sample.reason}) after waiting ${limitSec}s`, waitedMs: elapsed, polls }
        : { ok: false, status: "unavailable", reason: `ds41-fast ${sample.state === "unhealthy" ? "stayed unhealthy" : "idle state stayed unknown"} (${sample.reason}) after waiting ${limitSec}s`, waitedMs: elapsed, polls };
    }
    await sleepImpl(Math.min(pollMs, remaining), signal);
  }
}

/**
 * @param {any} modelsJson the `/v1/models` body
 * @param {{ backend?: string | null, health?: any, version?: any, modelId?: string | null }} [extras]
 *   `health`: TensorFold's `/health` body; `version`: vLLM's `/version` body; `backend`: the probe's id.
 */
export function engineRecordFromModels(modelsJson, extras = {}) {
  const list = Array.isArray(modelsJson?.data) ? modelsJson.data : [];
  const wanted = str(extras.modelId);
  const m = (wanted && list.find((x) => x?.id === wanted)) || list[0] || null;
  const tf = m?.tensorfold && typeof m.tensorfold === "object" ? m.tensorfold : null;
  const owned = str(m?.owned_by);
  const backend = normalizeBackendName(extras.backend, owned);
  const health = extras.health && typeof extras.health === "object" ? extras.health : null;
  const version = extras.version && typeof extras.version === "object" ? extras.version : null;
  const ctx = num(m?.max_model_len ?? m?.context_length ?? m?.meta?.n_ctx_train);
  /** @type {Record<string, any>} */
  const rec = {
    backend,
    modelId: str(m?.id),
    ownedBy: owned,
    engineVersion: str(tf?.engine_version) || str(health?.version) || str(version?.version) || null,
    gitCommit: str(tf?.git_commit) || null,
    patches: str(tf?.patches) || null,
    device: str(health?.device) || null,
    checkpoint: str(tf?.checkpoint) || null,
    checkpointSha256: str(tf?.checkpoint_sha256) || null,
    quantization: tf?.quantization && typeof tf.quantization === "object" ? { ...tf.quantization } : null,
    computeDtype: str(tf?.compute_dtype) || null,
    kvCacheDtype: str(tf?.kv_cache_dtype) || null,
    tensorParallel: num(tf?.tensor_parallel),
    contextLength: num(tf?.context) ?? ctx,
    speculative: tf?.speculative && typeof tf.speculative === "object" ? { ...tf.speculative } : null,
    tokenizerSha256: str(tf?.tokenizer_sha256) || null,
    tokenizerName: str(tf?.tokenizer_name) || null,
    promptBos: typeof tf?.prompt_bos === "boolean" ? tf.prompt_bos : null,
    promptLogprobsCap: num(tf?.prompt_logprobs_cap),
    reasoning: m?.reasoning && typeof m.reasoning === "object" ? { ...m.reasoning } : null,
  };
  // llama.cpp's model entry carries its own facts.
  if (m?.meta && typeof m.meta === "object") {
    rec.params = num(m.meta.n_params);
    rec.fileSizeBytes = num(m.meta.size);
  }
  return rec;
}

export { engineRecordLine };

async function postJson(fetchImpl, url, body, { apiKey = null, signal = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  /** @type {Record<string, string>} */
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const req = createRequestTimeout(signal, timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal, dispatcher: LLM_STREAM_AGENT });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text: text.slice(0, 300) };
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    wrapped._timedOut = req.didTimeout();
    throw wrapped;
  } finally { req.cleanup(); }
}

async function getJson(fetchImpl, url, { apiKey = null, signal = null } = {}) {
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const req = createRequestTimeout(signal, PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: req.signal, dispatcher: LLM_STREAM_AGENT });
    return res.ok ? await res.json() : null;
  } catch { return null; } finally { req.cleanup(); }
}

/**
 * Does the engine score a prompt's tokens (`prompt_logprobs`)? Measured, not assumed.
 * Shape "openai-completions": vLLM/TensorFold (K >= 1) or observed-token-only engines such as
 * ds41-fast (K = 0), position 0 null, then `{ id: { logprob, rank?, decoded_token? } }`.
 * @returns {Promise<object>} capability descriptor; `promptLogprobs` false carries `status` and `reason`.
 */
export async function probePromptLogprobs(baseUrl, modelId, { apiKey = null, signal = null, fetchImpl = undiciFetch, cap = null, backend = null, probeTimeoutMs = PROBE_TIMEOUT_MS, startK: explicitStartK = null, onFallbackZero = null } = {}) {
  const body = (k) => ({
    model: modelId || undefined,
    prompt: PROBE_PROMPT,
    max_tokens: 1,
    temperature: 0,
    stream: false,
    prompt_logprobs: k,
  });
  const out = { promptLogprobs: false, status: "unsupported", shape: null, reason: null, probedAt: Date.now() };
  const advertised = num(cap);
  const startK = explicitStartK != null ? explicitStartK : advertised === 0 ? 0 : 1;
  let first;
  try {
    first = await postJson(fetchImpl, `${baseUrl}/v1/completions`, body(startK), { apiKey, signal, timeoutMs: probeTimeoutMs });
  } catch (err) {
    out.status = classifyErrorFailure(err, Boolean(err?._timedOut), Boolean(signal?.aborted));
    out.reason = `${startK === 0 ? "prompt_logprobs=0" : "completions"} request failed: ${err?.message || err}`;
    return out;
  }
  if (first.status === 404 && backend === "ds41-fast" && !first.json?.error) {
    out.reason = "This ds41-fast server does not expose the prompt token log probabilities required for Fidelity (/v1/completions).";
    return out;
  }

  let res = first;
  let probedK = startK;
  if (startK === 1 && (first.status === 400 || first.status === 422)) {
    onFallbackZero?.();
    let zero;
    try {
      zero = await postJson(fetchImpl, `${baseUrl}/v1/completions`, body(0), { apiKey, signal, timeoutMs: probeTimeoutMs });
    } catch (err) {
      out.status = classifyErrorFailure(err, Boolean(err?._timedOut), Boolean(signal?.aborted));
      out.reason = `prompt_logprobs=0 request failed: ${err?.message || err}`;
      return out;
    }
    if (zero.status === 200 || (zero.status !== 400 && zero.status !== 422)) {
      res = zero;
      probedK = 0;
    }
  }

  if (res.status !== 200) {
    out.status = classifyHttpFailure(res.status);
    out.reason = `HTTP ${res.status}: ${res.json?.error?.message || res.text || "no body"}`;
    return out;
  }
  const choice = res.json?.choices?.[0];
  const rows = choice?.prompt_logprobs;
  if (!Array.isArray(rows)) {
    out.reason = "no prompt_logprobs in the reply";
    return out;
  }
  const { wellFormed, actualIncluded } = inspectPromptLogprobsRows(rows);
  if (!wellFormed) {
    out.reason = "prompt_logprobs rows are not in the vLLM shape";
    return out;
  }

  const promptTokens = num(res.json?.usage?.prompt_tokens);
  if (probedK === 0) {
    let ids = choice.prompt_token_ids;
    if (ids === undefined || ids === null) {
      const tokReq = createRequestTimeout(signal, probeTimeoutMs);
      try {
        ids = await tokenizePrompt(fetchImpl, baseUrl, modelId, PROBE_PROMPT, { apiKey, signal: tokReq.signal });
      } catch (err) {
        out.status = classifyErrorFailure(err, tokReq.didTimeout(), Boolean(signal?.aborted));
        out.reason = `tokenize request failed: ${err?.message || err}`;
        return out;
      } finally {
        tokReq.cleanup();
      }
    }
    const parsed = parsePromptLogprobs(rows, ids, 0);
    if ("error" in parsed) {
      out.reason = parsed.error;
      return out;
    }
    out.promptLogprobs = true;
    out.status = "supported";
    out.shape = "openai-completions";
    out.positions = rows.length;
    out.promptTokens = promptTokens;
    out.aligned = promptTokens != null ? rows.length === promptTokens : null;
    out.actualIncluded = true;
    out.ranksIncluded = parsed.rank != null;
    out.promptTokenIds = Array.isArray(choice?.prompt_token_ids);
    out.exactMode = str(res.json?.exact_mode);
    out.cap = 0;
    out.capSource = advertised === 0 ? "advertised" : "probed";
    return out;
  }

  out.promptLogprobs = true;
  out.status = "supported";
  out.shape = "openai-completions";
  out.positions = rows.length;
  out.promptTokens = promptTokens;
  out.aligned = promptTokens != null ? rows.length === promptTokens : null;
  out.actualIncluded = actualIncluded;
  out.promptTokenIds = Array.isArray(choice?.prompt_token_ids);
  out.exactMode = str(res.json?.exact_mode);
  // The cap: trust an advertised one, else climb the ladder until a K answers.
  if (advertised != null && advertised >= 1) {
    out.cap = advertised;
    out.capSource = "advertised";
  } else {
    out.cap = 1;
    out.capSource = "probed";
    for (const k of CAP_LADDER) {
      try {
        const r = await postJson(fetchImpl, `${baseUrl}/v1/completions`, body(k), { apiKey, signal, timeoutMs: probeTimeoutMs });
        const pl = r.json?.choices?.[0]?.prompt_logprobs;
        if (r.status === 200 && Array.isArray(pl) && pl.some((row) => row && Object.keys(row).length >= Math.min(k, 2))) {
          out.cap = k;
          break;
        }
      } catch {
        /* next rung */
      }
    }
  }
  return out;
}

/**
 * The whole WP0 descriptor for a run: the build record and the measured capabilities.
 * Never throws; a failed part is null with a reason.
 * @param {string} baseUrl
 * @param {{ modelId?: string | null, apiKey?: string | null, signal?: AbortSignal | null, backend?: string | null, fetchImpl?: Function, logprobs?: boolean, fidelityRequested?: boolean, onStatus?: ((msg: string) => void) | null, ds41Idle?: object | null }} [opts]
 */
export async function probeEngine(baseUrl, { modelId = null, apiKey = null, signal = null, backend = null, fetchImpl = undiciFetch, logprobs = true, fidelityRequested = undefined, onStatus = null, ds41Idle = null } = {}) {
  const key = apiKey != null && String(apiKey).trim() ? String(apiKey).trim() : null;
  const models = await getJson(fetchImpl, `${baseUrl}/v1/models`, { apiKey: key, signal });
  const first = Array.isArray(models?.data) ? models.data[0] : null;
  const owned = str(first?.owned_by)?.toLowerCase() || null;
  const kind = normalizeBackendName(backend, owned) || owned;
  // Only the engines that have these endpoints are asked; the others would answer 404 or a web page.
  const health = kind === "tensorfold" ? await getJson(fetchImpl, `${baseUrl}/health`, { apiKey: key, signal }) : null;
  const version = kind === "vllm" ? await getJson(fetchImpl, `${baseUrl}/version`, { apiKey: key, signal }) : null;
  const record = engineRecordFromModels(models, { backend, health, version, modelId });
  const isDs41 = kind === "ds41-fast";
  let capabilities = null;
  if (logprobs && !signal?.aborted && !(isDs41 && fidelityRequested === false)) {
    const probeOpts = { apiKey: key, signal, fetchImpl, cap: record.promptLogprobsCap, backend: first ? kind : null, probeTimeoutMs: ds41Idle?.probeTimeoutMs ?? PROBE_TIMEOUT_MS };
    if (isDs41 && fidelityRequested === true) {
      const failCap = (status, reason) => ({ promptLogprobs: false, status, shape: null, reason, probedAt: Date.now() });
      const idleCfg = {
        apiKey: key, signal, fetchImpl, onStatus,
        waitMs: ds41Idle?.waitMs ?? DS41_IDLE_WAIT_MS, pollMs: ds41Idle?.pollMs ?? DS41_IDLE_POLL_MS,
        requestTimeoutMs: ds41Idle?.requestTimeoutMs ?? DS41_IDLE_REQ_MS,
        now: ds41Idle?.now ?? Date.now, sleepImpl: ds41Idle?.sleepImpl ?? cancellableSleep,
      };
      const idle = await waitForDs41Idle(baseUrl, { ...idleCfg, phase: "initial" });
      if (!idle.ok) {
        capabilities = failCap(idle.status, idle.reason);
      } else {
        onStatus?.("Probing ds41-fast Fidelity support…");
        let fellBackZero = false;
        capabilities = await probePromptLogprobs(baseUrl, modelId || record.modelId, { ...probeOpts, onFallbackZero: () => { fellBackZero = true; } });
        if (!capabilities.promptLogprobs && capabilities.status === "timeout" && !signal?.aborted) {
          onStatus?.("Fidelity probe timed out on ds41-fast, waiting before retry (1/1)…");
          await idleCfg.sleepImpl(ds41Idle?.retryDelayMs ?? DS41_IDLE_RETRY_DELAY_MS, signal);
          const retryIdle = signal?.aborted
            ? { ok: false, status: "cancelled", reason: "Cancelled by user" }
            : await waitForDs41Idle(baseUrl, { ...idleCfg, waitMs: ds41Idle?.retryWaitMs ?? DS41_IDLE_RETRY_WAIT_MS, phase: "retry" });
          if (!retryIdle.ok) {
            capabilities = failCap(retryIdle.status, retryIdle.status === "cancelled" ? "Cancelled by user" : `Fidelity probe timed out and retry did not run: ${retryIdle.reason}`);
          } else {
            onStatus?.("Retrying ds41-fast Fidelity probe (1/1)…");
            capabilities = { ...(await probePromptLogprobs(baseUrl, modelId || record.modelId, { ...probeOpts, ...(fellBackZero ? { startK: 0 } : {}) })), retried: true };
          }
        }
      }
    } else {
      capabilities = await probePromptLogprobs(baseUrl, modelId || record.modelId, probeOpts);
    }
  }
  return { record, capabilities, modelsReachable: models != null, probedAt: Date.now() };
}

/**
 * Noise floor: every extra pass paired with the primary pass by item id.
 * @param {object[]} primary the run's scored rows (pass 0)
 * @param {{ index: number, concurrency: number, kind: "repeat" | "serial", items: object[] }[]} passes
 * @param {number} primaryConcurrency
 */
export function noiseSummary(primary, passes, primaryConcurrency) {
  if (!Array.isArray(passes) || !passes.length) return null;
  const byId = new Map((primary || []).map((r) => [r.id, r]));
  const scored = (r) => r && !r.error && !r.disputed && !(r.ok === false && r.finishReason === "length");
  const out = { primaryConcurrency, passes: [] };
  for (const p of passes) {
    /** @type {Record<string, { pairs: number, discordant: number, identical: number, flipPct: number | null }>} */
    const categories = {};
    let pairs = 0;
    let discordant = 0;
    let identical = 0;
    for (const row of p.items || []) {
      const a = byId.get(row.id);
      if (!scored(a) || !scored(row)) continue;
      const c = categories[row.category] || (categories[row.category] = { pairs: 0, discordant: 0, identical: 0, flipPct: null });
      c.pairs += 1;
      pairs += 1;
      if (Boolean(a.ok) !== Boolean(row.ok)) {
        c.discordant += 1;
        discordant += 1;
      }
      if (a.hash && a.hash === row.hash) {
        c.identical += 1;
        identical += 1;
      }
    }
    for (const c of Object.values(categories)) c.flipPct = c.pairs ? Math.round((c.discordant / c.pairs) * 1000) / 10 : null;
    out.passes.push({
      index: p.index,
      kind: p.kind,
      concurrency: p.concurrency,
      pairs,
      discordant,
      identical,
      flipPct: pairs ? Math.round((discordant / pairs) * 1000) / 10 : null,
      identicalPct: pairs ? Math.round((identical / pairs) * 1000) / 10 : null,
      categories,
    });
  }
  const repeat = out.passes.filter((p) => p.kind === "repeat");
  const serial = out.passes.filter((p) => p.kind === "serial");
  const worst = (list) => (list.length ? Math.max(...list.map((p) => p.flipPct ?? 0)) : null);
  // The headline: the largest flip rate seen between runs that should be identical, and the batch
  // effect: how much the concurrency-1 passes differ from the primary (batched) pass.
  out.repeatFlipPct = worst(repeat);
  out.batchFlipPct = worst(serial);
  return out;
}

/**
 * WP1: was "thinking off" honoured? A thinking-off category whose replies carry reasoning (the
 * server counted reasoning tokens, or the stream had reasoning text) or that was cut off a lot is
 * flagged, so a run on a model that ignores the flag is not read as the model's quality. During a
 * run the rule waits for 10 rows of a category; at the end any size counts.
 * @param {Array<{ category: string, thinking?: boolean, reasoningTokens?: number | null, reasoningChars?: number, ok?: boolean, finishReason?: string | null, error?: string | null, disputed?: boolean }>} rows
 * @param {{ final?: boolean }} [opts]
 * @returns {Array<{ kind: "thinkingNotHonoured", category: string, rows: number, reasoningRows: number, truncated: number }>}
 */
export function thinkingWarnings(rows, { final = false } = {}) {
  /** @type {Record<string, { rows: number, reasoningRows: number, truncated: number }>} */
  const byCat = {};
  for (const r of rows || []) {
    if (r.thinking !== false || r.error) continue;
    const c = byCat[r.category] || (byCat[r.category] = { rows: 0, reasoningRows: 0, truncated: 0 });
    c.rows += 1;
    if ((Number(r.reasoningTokens) || 0) > 0 || (Number(r.reasoningChars) || 0) > 0) c.reasoningRows += 1;
    if (!r.ok && !r.disputed && r.finishReason === "length") c.truncated += 1;
  }
  const out = [];
  for (const [category, c] of Object.entries(byCat)) {
    if (!final && c.rows < 10) continue;
    if (c.reasoningRows / c.rows >= 0.1 || c.truncated / c.rows >= 0.2) {
      out.push({ kind: "thinkingNotHonoured", category, rows: c.rows, reasoningRows: c.reasoningRows, truncated: c.truncated });
    }
  }
  return out;
}

/** The passes a run makes: the primary, then the noise-floor extras when asked. */
export function planPasses(concurrency, noiseFloor) {
  const c = Math.max(1, Number(concurrency) || 1);
  const passes = [{ index: 0, kind: "primary", concurrency: c }];
  if (!noiseFloor) return passes;
  passes.push({ index: 1, kind: "repeat", concurrency: c });
  if (c > 1) {
    passes.push({ index: 2, kind: "serial", concurrency: 1 });
    passes.push({ index: 3, kind: "serial", concurrency: 1 });
  }
  return passes;
}
