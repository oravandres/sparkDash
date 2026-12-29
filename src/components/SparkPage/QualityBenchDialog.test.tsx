import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelQualityBench, deleteQualityBenchRun, getQualityBench, getQualityFidelityCompare, listQualityBench, listQualityBenchFleet, pauseQualityBench, resumeQualityBench, startQualityBench } from "../../api/client";
import type { QualityBenchDefaults, QualityBenchJob } from "../../api/types";
import { mcnemarExactP } from "../../shared/qualityBench.js";
import { flush, render } from "../../testing/render";
import { setLocale } from "../../i18n";
import { QualityBenchDialog, qualityComparisonText } from "./QualityBenchDialog";

vi.mock("../../api/client", () => ({
  cancelQualityBench: vi.fn(),
  pauseQualityBench: vi.fn(),
  resumeQualityBench: vi.fn(),
  clearQualityBenchHistory: vi.fn(),
  deleteQualityBenchRun: vi.fn(),
  getQualityBench: vi.fn(),
  listQualityBench: vi.fn(),
  startQualityBench: vi.fn(),
  getQualityFidelityCompare: vi.fn(),
  listQualityBenchFleet: vi.fn(),
  setQualityReference: vi.fn(),
  clearQualityReference: vi.fn(),
}));

function run(benchId: string, label: string, oks: boolean[], hashPrefix: string): QualityBenchJob {
  const passed = oks.filter(Boolean).length;
  const pct = Math.round((passed / oks.length) * 1000) / 10;
  return {
    benchId,
    sparkId: "s1",
    status: "completed",
    startedAt: 1_780_000_000_000,
    completedAt: 1_780_000_060_000,
    durationMs: 60_000,
    error: null,
    config: {
      port: 8888,
      modelId: "test-model",
      contextLength: 32768,
      suiteVersion: 1,
      categories: ["qa"],
      longSizes: [],
      longItems: 2,
      concurrency: 4,
      label,
    },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: oks.length, total: oks.length, message: "Done" },
    results: {
      overallPct: pct,
      skippedLongSizes: [],
      categories: {
        qa: { passed, total: oks.length, pct, errors: 0, meanCompletionTokens: 5, hitMaxTokens: 0 },
      },
      items: oks.map((ok, i) => ({
        id: `qa-fixed-${i}`,
        category: "qa" as const,
        ok,
        excerpt: `reply ${i}`,
        hash: i === 0 ? "same" : `${hashPrefix}${i}`,
        finishReason: "stop",
        completionTokens: 5,
        promptTokens: 20,
        durationMs: 100,
        error: null,
        detail: null,
      })),
    },
  };
}

describe("QualityBenchDialog", () => {
  const openLatest = async (root: ParentNode) => {
    await act(async () => (root.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).click());
    await flush();
  };

  beforeEach(() => {
    vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} });
  });

  it("starts a new run from the Defaults preset, not the last run's categories", async () => {
    const last = run("b-last", "custom run", [true, true, false, true], "z");
    last.config.categories = ["qa"];
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last, history: [last], defaults });
    render(
      <QualityBenchDialog variant="page" sparkId="s1" llmPort={8888} modelId="GLM-5.3-Flash" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    await flush();
    // The six default categories are selected; the last run's ["qa"]-only set was not copied in.
    expect(document.querySelectorAll(".qsel-item.is-on")).toHaveLength(6);
  });

  it("WP4: offers other units' runs as compare targets, defaults to the pinned reference and names serving differences", async () => {
    const current = run("b-rtx", "exl3 4-bit", [true, true, true, false], "a");
    current.unit = { id: "s1", name: "RTX" };
    current.cost = { decodeTps1: 120.5, weightsGb: 60 };
    current.engine = { probedAt: 1, record: { backend: "tensorfold", modelId: "GLM-5.3-Flash", ownedBy: "tensorfold", engineVersion: "1.1.9", gitCommit: "f350cd3e", patches: null, device: null, checkpoint: null, checkpointSha256: "8be9949d", quantization: { quant_method: "exl3", bits: 4 }, computeDtype: null, kvCacheDtype: "fp8", tensorParallel: 2, contextLength: null, speculative: null, tokenizerSha256: null, tokenizerName: null, promptBos: null, promptLogprobsCap: null, reasoning: null }, capabilities: null };
    const other = run("b-spark", "bf16", [true, true, true, true], "b");
    other.sparkId = "s2";
    other.unit = { id: "s2", name: "Spark one" };
    other.cost = { decodeTps1: 40.2, weightsGb: 230 };
    other.engine = { probedAt: 1, record: { ...current.engine.record!, kvCacheDtype: "bf16", tensorParallel: 1 }, capabilities: null };
    const { items: _i, ...otherSummary } = other.results;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current], defaults });
    vi.mocked(listQualityBenchFleet).mockResolvedValue({
      runs: [{ ...other, results: { ...otherSummary, itemCount: 4 } }],
      references: { "glm-5.3-flash": { sparkId: "s2", benchId: "b-spark", modelId: "GLM-5.3-Flash", pinnedAt: 1 } },
    });
    current.config.modelId = "GLM-5.3-Flash-FP8";
    other.config.modelId = "GLM-5.3-Flash";
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "b-rtx" ? current : other));
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="GLM-5.3-Flash-FP8" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    await flush();
    // the pinned reference of the family was selected on its own, fetched from the other unit
    expect(getQualityBench).toHaveBeenCalledWith("s2", "b-spark");
    const select = dialog.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("b-spark");
    expect(dialog.querySelector("optgroup")?.getAttribute("label")).toBe("Other units");
    expect(select.options[1].textContent).toContain("Spark one");
    expect(select.options[1].textContent).toContain("reference");
    const text = dialog.textContent ?? "";
    expect(text).toContain("this compares serving configurations, not only weights");
    expect(text).toContain("unit, KV cache, tensor parallel");
    expect(dialog.querySelector(".q-quant")?.textContent).toContain("Decode tok/s120.5 (bench ×1)40.2 (bench ×1)+80.3 tok/s");
    expect(dialog.querySelector(".q-quant")?.textContent).toContain("60.0 GB weights230.0 GB weights-170.0 GB");
    expect([...dialog.querySelectorAll("button")].some((b) => b.textContent === "Pin as reference")).toBe(true);
    await act(async () => root.unmount());
  });

  it("drops a pinned reference whose run was deleted instead of showing 'Benchmark not found'", async () => {
    const current = run("b-rtx", "exl3 4-bit", [true, true, true, false], "a");
    current.config.modelId = "GLM-5.3-Flash";
    const older = run("b-old", "older", [true, true, false, false], "c");
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current, older], defaults });
    vi.mocked(listQualityBenchFleet).mockResolvedValue({
      runs: [],
      references: { "glm-5.3-flash": { sparkId: "s1", benchId: "b-gone", modelId: "GLM-5.3-Flash", pinnedAt: 1 } },
    });
    vi.mocked(getQualityBench).mockImplementation((_id, benchId) =>
      benchId === "b-gone" ? Promise.reject(new Error("Benchmark not found")) : Promise.resolve(current)
    );
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="GLM-5.3-Flash" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    await flush();
    await flush();
    expect(getQualityBench).toHaveBeenCalledWith("s1", "b-gone");
    const text = dialog.textContent ?? "";
    expect(text).not.toContain("Benchmark not found");
    expect(text).toContain("The run picked for comparison is no longer saved");
    expect((dialog.querySelector("select") as HTMLSelectElement).value).toBe("");
    await act(async () => root.unmount());
  });

  it("reports truncated and disputed items as unscored with the stored reply, and flags a budget-limited score", async () => {
    const job = run("b-v3", "v3", [true, true, false, false], "x");
    job.config.scoringVersion = 3;
    job.results.categories.qa = {
      passed: 2, total: 4, scored: 3, pct: 66.7, errors: 0, truncated: 1, disputed: 0, budgetLimited: true, meanCompletionTokens: 5, hitMaxTokens: 1,
    };
    const items = job.results.items!;
    items[2] = { ...items[2], finishReason: "length", reply: "75 ÷ 2 = 37 remainder 1 …", detail: null };
    items[3] = { ...items[3], category: "gsm8k", id: "gsm8k-0952", disputed: true, reply: "… 60 × 30 = 1800 reports Answer: 1800", detail: "parsed 1800 · disputed reference, not scored: Reference answer 360 is wrong" };
    job.results.categories.gsm8k = { passed: 0, total: 1, scored: 0, pct: null, errors: 0, truncated: 0, disputed: 1, budgetLimited: false, meanCompletionTokens: 5, maxTokens: 8192, hitMaxTokens: 0 };
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: job, history: [job], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(job);
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    const text = dialog.textContent ?? "";
    expect(text).toContain("1 reply ran out of token budget before answering, left out");
    expect(text).toContain("budget-limited");
    expect(text).toContain("1 disputed, not scored");
    expect(text).toContain("0 hit max_tokens (" + (8192).toLocaleString() + ")");
    expect(dialog.querySelector(".q-flag")).not.toBeNull();
    const cells = Array.from(dialog.querySelectorAll("td")).map((td) => td.textContent?.trim());
    expect(cells).toContain("cut");
    expect(cells).toContain("n/a");
    expect(dialog.querySelectorAll(".q-reply__text").length).toBe(2);
    expect(text).toContain("60 × 30 = 1800 reports");
    await act(async () => root.unmount());
  });

  it("WP0: shows the engine record, the noise floor and reasoning tokens on rows", async () => {
    const job = run("b-wp0", "wp0", [true, true, false, true], "x");
    job.config.noiseFloor = true;
    job.engine = {
      probedAt: 1,
      modelsReachable: true,
      record: {
        backend: "tensorfold", modelId: "test-model", ownedBy: "tensorfold", engineVersion: "1.1.9", gitCommit: "f350cd3e", patches: "19c01c48",
        device: "RTX", checkpoint: "/model", checkpointSha256: "8be9949d8f6aef14f299194d51069efae530aafdfb5a991560bcae65d8537f7f",
        quantization: { quant_method: "exl3", bits: 4 }, computeDtype: "bfloat16", kvCacheDtype: "fp8", tensorParallel: 2, contextLength: 875520,
        speculative: { enabled: true, kind: "DFlash2" }, tokenizerSha256: "19e7", tokenizerName: "TokenizersBackend", promptBos: false, promptLogprobsCap: 128, reasoning: null,
      },
      capabilities: { promptLogprobs: true, shape: "openai-completions", reason: null, probedAt: 1, cap: 128, capSource: "advertised", actualIncluded: true, aligned: true },
    };
    job.results.noise = {
      primaryConcurrency: 4,
      repeatFlipPct: 25,
      batchFlipPct: 50,
      passes: [
        { index: 1, kind: "repeat", concurrency: 4, pairs: 4, discordant: 1, identical: 3, flipPct: 25, identicalPct: 75, categories: { qa: { pairs: 4, discordant: 1, identical: 3, flipPct: 25 } } },
        { index: 2, kind: "serial", concurrency: 1, pairs: 4, discordant: 2, identical: 1, flipPct: 50, identicalPct: 25, categories: { qa: { pairs: 4, discordant: 2, identical: 1, flipPct: 50 } } },
      ],
    };
    const items = job.results.items!;
    items[2] = { ...items[2], reasoningTokens: 3, reasoningChars: 13, reasoning: "let me think " };
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: job, history: [job], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(job);
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    const text = dialog.textContent ?? "";
    expect(text).toContain("tensorfold 1.1.9 · exl3 4-bit · KV fp8 · TP 2 · spec DFlash2 · ckpt 8be9949d8f6a");
    expect(text).toContain("prompt logprobs: yes, K ≤ 128");
    expect(dialog.querySelector(".q-engine__grid")?.textContent).toContain("8be9949d8f6aef14f299194d51069efae530aafdfb5a991560bcae65d8537f7f");
    expect(text).toContain("Run-to-run noise 25.0% · batch effect 50.0%");
    expect(text).toContain("Repeat at concurrency 4");
    expect(text).toContain("Serial pass (concurrency 1)");
    expect(text).toContain("1/4 · 25.0%");
    expect(text).toContain("3 reasoning tok");
    expect(dialog.querySelector(".q-reply__text--reasoning")?.textContent).toBe("let me think ");
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull(); // the options panel is folded behind a finished run
    await act(async () => root.unmount());
  });

  it("WP3: a divergence run shows its structural rates and the reply-by-reply comparison", async () => {
    const div = (benchId: string, replyB: string) => {
      const job = run(benchId, benchId, [true, true], "d");
      job.config.categories = ["divergence"];
      job.config.profile = "fidelity";
      job.results.overallPct = null;
      job.results.categories = {
        divergence: {
          passed: 2, total: 2, scored: 2, pct: null, errors: 0, meanCompletionTokens: 40, hitMaxTokens: 0, coveragePct: 100,
          divergence: { rows: 2, terminatedPct: 100, loops: 0, loopPct: 0, jsonValidPct: 100, jsonSchemaPct: 100, toolOkPct: null, meanChars: 120, meanTokens: 40 },
        },
      };
      job.results.items = [
        { id: "div-prose-01", category: "divergence", kind: "prose", ok: true, excerpt: "same", hash: "same", finishReason: "stop", completionTokens: 40, promptTokens: 30, durationMs: 1, error: null, detail: null, reply: "the same reply", chars: 14, terminated: true, loop: { loop: false, cycle: null, tailShare: 0 } },
        { id: "div-json-01", category: "divergence", kind: "json", ok: true, excerpt: "json", hash: `j-${replyB}`, finishReason: "stop", completionTokens: 40, promptTokens: 30, durationMs: 1, error: null, detail: null, reply: replyB, chars: replyB.length, terminated: true, loop: { loop: false, cycle: null, tailShare: 0 }, json: { valid: true, schema: true, fenced: false, missing: [] } },
      ];
      return job;
    };
    const current = div("d-quant", '{"name":"Ada","age":36}');
    const reference = div("d-ref", '{"name":"Ada","age":37}');
    const { items: _i, ...refSummary } = reference.results;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current, { ...reference, results: refSummary }], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "d-quant" ? current : reference));
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    expect(dialog.textContent).toContain("2 stored replies, greedy, thinking off");
    expect(dialog.querySelector(".q-div")?.textContent).toContain("Terminated100.0%");
    const select = dialog.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "d-ref";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    const text = dialog.querySelector(".q-div")?.textContent ?? "";
    expect(text).toContain("Identical replies50.0%1/2");
    expect(text).toContain("First divergence (median)21 ch");
    expect(text).toContain("how sensitive the output is to the serving stack");
    await act(async () => root.unmount());
  });

  it("WP2: a fidelity run shows corpus NLL and perplexity, and compares token by token against a reference run", async () => {
    const fid = (benchId: string, nll: number) => {
      const job = run(benchId, benchId, [true, true], "f");
      job.config.categories = ["fidelity"];
      job.config.profile = "fidelity";
      job.results.overallPct = null;
      job.results.fidelity = { corpusVersion: 1, corpusSha256: "9bb6", k: 20, docs: 2, sideFile: true };
      job.results.categories = {
        fidelity: {
          passed: 2, total: 2, scored: 2, pct: null, errors: 0, meanCompletionTokens: 0, hitMaxTokens: 0, coveragePct: 100,
          fidelity: { docs: 2, tokens: 8000, bytes: 30000, sumNll: nll * 8000, k: 20, nll, ppl: Math.exp(nll), bitsPerByte: (nll * 8000) / Math.LN2 / 30000 },
        },
      };
      job.results.items = [
        { id: "fid-prose-a", category: "fidelity", ok: true, excerpt: "", hash: "a", finishReason: null, completionTokens: 0, promptTokens: 5000, durationMs: 1, error: null, detail: null, docId: "prose-a", kind: "prose", lang: "en", tokens: 5000, nll, ppl: Math.exp(nll), top1Pct: 61.2 },
        { id: "fid-code-b", category: "fidelity", ok: true, excerpt: "", hash: "b", finishReason: null, completionTokens: 0, promptTokens: 3000, durationMs: 1, error: null, detail: null, docId: "code-b", kind: "code", lang: "js", tokens: 3000, nll: nll + 0.1, ppl: Math.exp(nll + 0.1), top1Pct: 70 },
      ];
      return job;
    };
    const current = fid("f-quant", 1.2345);
    const reference = fid("f-ref", 1.2);
    const { items: _i, ...refSummary } = reference.results;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current, { ...reference, results: refSummary }], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "f-quant" ? current : reference));
    vi.mocked(getQualityFidelityCompare).mockResolvedValue({
      a: "f-quant", b: "f-ref", comparable: true, reason: null, k: { a: 20, b: 20 }, tokens: 8000, matchedDocs: 2, mismatchedDocs: 0,
      nllA: 1.2345, nllB: 1.2, pplA: 3.44, pplB: 3.32, dNll: 0.0345, dNllCi: [0.01, 0.06], top1AgreementPct: 97.5, tailLossPct: 0.4, divergence: 0.012,
      docs: [
        { id: "fid-prose-a", tokens: 5000, match: true, dNll: 0.03, top1AgreementPct: 98, tailLossPct: 0.3, divergence: 0.01, scoredTop: 5000 },
        { id: "fid-code-b", tokens: 3000, match: true, dNll: 0.04, top1AgreementPct: 96.7, tailLossPct: 0.6, divergence: 0.015, scoredTop: 3000 },
      ],
    });
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    let text = dialog.textContent ?? "";
    expect(text).toContain("8,000 tokens in 2 documents · top-20");
    expect(text).toContain("1.2345");
    expect(text).not.toContain("Partial run");
    expect(dialog.querySelector(".q-fid__docs")?.textContent).toContain("prose-a");
    const select = dialog.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "f-ref";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await flush();
    expect(getQualityFidelityCompare).toHaveBeenCalledWith("s1", "f-quant", "f-ref", "s1");
    text = dialog.textContent ?? "";
    expect(text).toContain("+0.0345");
    expect(text).toContain("+0.0100 to +0.0600");
    expect(text).toContain("97.5%");
    expect(text).toContain("not a KL");
    try {
      await act(() => setLocale("zh-CN"));
      expect(dialog.querySelector(".q-fid__docs th.is-num")?.textContent).toBe("Token 数");
      expect(dialog.querySelector(".q-fid__docs")?.textContent).toContain("prose-a");
      expect(dialog.textContent).toContain("+0.0100 至 +0.0600");
      expect(dialog.textContent).toContain("97.5%");
      expect(select.value).toBe("f-ref");
    } finally {
      await act(() => setLocale("en"));
    }
    await act(async () => root.unmount());
  });

  it("WP2: an observed-only (K=0) fidelity run displays actual-tokens-only scope and marks unavailable top-K comparisons explicitly", async () => {
    const fid0 = (benchId: string, nll: number) => {
      const job = run(benchId, benchId, [true, true], "f0");
      job.config.categories = ["fidelity"];
      job.config.profile = "fidelity";
      job.results.overallPct = null;
      job.engine = {
        probedAt: 1,
        modelsReachable: true,
        record: {
          backend: "ds41-fast", modelId: "DeepSeek-V4.1-Flash-1214", ownedBy: "ds41", engineVersion: null, gitCommit: null, patches: null,
          device: null, checkpoint: null, checkpointSha256: null, quantization: null, computeDtype: null, kvCacheDtype: null, tensorParallel: null,
          contextLength: 1048576, speculative: null, tokenizerSha256: null, tokenizerName: null, promptBos: null, promptLogprobsCap: null, reasoning: null,
        },
        capabilities: { promptLogprobs: true, shape: "openai-completions", reason: null, probedAt: 1, cap: 0, capSource: "probed", actualIncluded: true, aligned: true },
      };
      job.results.fidelity = { corpusVersion: 1, corpusSha256: "9bb6", k: 0, docs: 2, sideFile: true };
      job.results.categories = {
        fidelity: {
          passed: 2, total: 2, scored: 2, pct: null, errors: 0, meanCompletionTokens: 0, hitMaxTokens: 0, coveragePct: 100,
          fidelity: { docs: 2, tokens: 8000, bytes: 30000, sumNll: nll * 8000, k: 0, nll, ppl: Math.exp(nll), bitsPerByte: (nll * 8000) / Math.LN2 / 30000 },
        },
      };
      job.results.items = [
        { id: "fid-prose-a", category: "fidelity", ok: true, excerpt: "", hash: "a", finishReason: null, completionTokens: 0, promptTokens: 5000, durationMs: 1, error: null, detail: null, docId: "prose-a", kind: "prose", lang: "en", k: 0, tokens: 5000, nll, ppl: Math.exp(nll), top1Pct: null },
        { id: "fid-code-b", category: "fidelity", ok: true, excerpt: "", hash: "b", finishReason: null, completionTokens: 0, promptTokens: 3000, durationMs: 1, error: null, detail: null, docId: "code-b", kind: "code", lang: "js", k: 0, tokens: 3000, nll: nll + 0.1, ppl: Math.exp(nll + 0.1), top1Pct: null },
      ];
      return job;
    };
    const current = fid0("f0-cur", 1.225);
    const reference = fid0("f0-ref", 1.2);
    const { items: _i, ...refSummary } = reference.results;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current, { ...reference, results: refSummary }], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "f0-cur" ? current : reference));
    vi.mocked(getQualityFidelityCompare).mockResolvedValue({
      a: "f0-cur", b: "f0-ref", comparable: true, reason: null, k: { a: 0, b: 0 }, tokens: 8000, matchedDocs: 2, mismatchedDocs: 0,
      nllA: 1.225, nllB: 1.2, pplA: 3.404, pplB: 3.32, dNll: 0.025, dNllCi: [0.01, 0.04], top1AgreementPct: null, tailLossPct: null, divergence: null,
      docs: [
        { id: "fid-prose-a", tokens: 5000, match: true, dNll: 0.02, top1AgreementPct: null, tailLossPct: null, divergence: null, scoredTop: 0 },
        { id: "fid-code-b", tokens: 3000, match: true, dNll: 0.0333, top1AgreementPct: null, tailLossPct: null, divergence: null, scoredTop: 0 },
      ],
    });
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={18000} modelId="DeepSeek-V4.1-Flash-1214" contextLength={1048576} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    let text = dialog.textContent ?? "";
    expect(text).toContain("actual tokens only");
    expect(text).not.toContain("K ≤ 0");
    expect(text).not.toContain("top-0");
    expect(dialog.querySelector(".q-fid__docs")?.textContent).not.toContain("0.0%");
    const select = dialog.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "f0-ref";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await flush();
    text = dialog.textContent ?? "";
    expect(text).toContain("+0.0250");
    expect(text).toContain("unavailable (no top-K)");
    expect(dialog.querySelector(".q-quant")?.textContent).toContain("unavailable (no top-K)");
    await act(async () => root.unmount());
  });

  it("WP1: a named profile shows the overall with its interval, coverage columns and a thinking warning; a partial run shows none", async () => {
    const job = run("b-wp1", "wp1", [true, true, true, false], "x");
    job.config.profile = "default";
    job.config.categories = ["qa", "reason", "arith", "track", "gsm8k", "mmlu"];
    job.results.overallPct = 94.4;
    job.results.overallCi = [91.9, 96.2];
    job.results.categories.qa = {
      passed: 3, total: 4, scored: 4, pct: 75, errors: 0, truncated: 0, disputed: 0, budgetLimited: false, meanCompletionTokens: 5, hitMaxTokens: 0,
      coveragePct: 80, budgetedPct: 60, ci: [30.1, 95.4], budgetedCi: [20, 90],
    };
    const counts = { passed: 0, total: 1, errors: 0, meanCompletionTokens: 10, hitMaxTokens: 0 };
    job.results.categories.reason = { ...counts, pct: 0 };
    job.results.categories.divergence = { ...counts, pct: null };
    job.results.warnings = [{ kind: "thinkingNotHonoured", category: "qa", rows: 4, reasoningRows: 2, truncated: 1 }];
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: job, history: [job], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(job);
    const { root } = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    const text = dialog.textContent ?? "";
    expect(text).toContain("94.4");
    expect(text).toContain("95% CI 91.9–96.2");
    expect(text).toContain("Mean of 2 category scores");
    expect(text).not.toContain("Partial run");
    expect(text).toContain("30.1–95.4");
    expect(text).toContain("coverage 80.0% · budgeted 60.0%");
    expect(dialog.querySelector(".q-warning")?.textContent).toContain(
      "Thinking off was not honoured by test-model in QA: 2 of 4 replies carried reasoning and 1 were cut off"
    );
    await act(async () => root.unmount());

    // A custom category set: no headline, the categories named instead; Wilson computed client-side.
    const partial = run("b-partial", "partial", [true, true, false, false], "y");
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: partial, history: [partial], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(partial);
    const second = render(
      <QualityBenchDialog open sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} onClose={() => {}} />
    );
    await flush();
    const dialog2 = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog2);
    expect(dialog2.textContent).toContain("Partial run — no headline overall");
    expect(dialog2.querySelector(".q-score__ring")?.textContent).toContain("—");
    expect(dialog2.textContent).toContain("15.0–85.0");
    await act(async () => second.root.unmount());
  });

  it("shows the last run's score and compares with a previous run", async () => {
    const current = run("b2", "fp4 KV", [true, true, true, false], "a");
    const previous = run("b1", "bf16 KV", [true, false, true, true], "b");
    const { items: _items, ...prevSummary } = previous.results;
    vi.mocked(listQualityBench).mockResolvedValue({
      active: null,
      last: current,
      history: [current, { ...previous, results: prevSummary }],
      defaults: {
        categories: ["qa", "reason", "arith", "track", "gsm8k", "mmlu", "follow", "long"],
        defaultCategories: ["qa", "reason", "arith", "track", "gsm8k", "mmlu"],
        longSizes: [8192],
        defaultLongSizes: [32768],
        defaultLongItems: 2,
        maxLongItems: 5,
        defaultConcurrency: 4,
        maxConcurrency: 16,
      },
    });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "b2" ? current : previous));

    render(
      <QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />
    );
    await flush();

    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    expect(dialog.textContent).toContain("75.0%");
    expect(dialog.textContent).toContain("3/4");

    const select = dialog.querySelector("select") as HTMLSelectElement;
    expect(select.options).toHaveLength(2);
    await act(async () => {
      select.value = "b1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    expect(getQualityBench).toHaveBeenCalledWith("s1", "b1");
    expect(dialog.textContent).toContain("insufficient evidence of a difference");
    // one item only right in this run, one only in the other → p = 1
    expect(mcnemarExactP(1, 1)).toBe(1);
    expect(dialog.textContent).toContain("1/4");
  });

  const defaults: QualityBenchDefaults = {
    categories: ["qa", "reason", "arith", "track", "gsm8k", "mmlu", "follow", "long"],
    defaultCategories: ["qa", "reason", "arith", "track", "gsm8k", "mmlu"],
    longSizes: [8192],
    defaultLongSizes: [32768],
    defaultLongItems: 2,
    maxLongItems: 5,
    defaultConcurrency: 4,
    maxConcurrency: 16,
  };

  it("lists and compares saved runs from every port, not only the selected one", async () => {
    const current = run("b2", "model B", [true, true, true, false], "a");
    const other = run("b1", "model A", [true, false, true, true], "b");
    current.config.port = 18891;
    other.config.port = 8888;
    const { items: _items, ...otherSummary } = other.results;
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({
      active: null,
      last: current,
      history: [current, { ...other, results: otherSummary }],
      defaults,
    });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "b2" ? current : other));

    render(
      <QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={18891} modelId="m" contextLength={32768} />
    );
    await flush();

    // The port selects the endpoint of the new run; history is requested for all ports via poll view.
    expect(listQualityBench).toHaveBeenCalledWith("s1", 18891, "all", "poll");
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    const select = dialog.querySelector("select") as HTMLSelectElement;
    expect(select.options).toHaveLength(2);
    expect(select.options[1].textContent).toContain("port 8888");
    const clear = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Clear all ports");
    expect(clear?.getAttribute("title")).toContain("all LLM ports");
  });

  it("refuses to compare runs scored by different rules", async () => {
    const current = run("b2", "new", [true, true, true, false], "a");
    current.config.scoringVersion = 2;
    const previous = run("b1", "old", [true, false, true, true], "b");
    previous.config.scoringVersion = 1;
    const { items: _items, ...prevSummary } = previous.results;
    vi.mocked(listQualityBench).mockResolvedValue({
      active: null,
      last: current,
      history: [current, { ...previous, results: prevSummary }],
      defaults,
    });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "b2" ? current : previous));
    render(<QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    const select = dialog.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      select.value = "b1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(dialog.textContent).toContain("scored by different rules");
    expect(dialog.textContent).not.toContain("McNemar p =");
  });

  it("starts a new run with a blank label and marks the item filters as toggles", async () => {
    const current = run("b2", "fp4 KV", [true, false], "a");
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: current, history: [current], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(current);
    render(<QualityBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();
    await openLatest(document);
    const input = document.querySelector('input[placeholder="e.g. fp4 KV"]') as HTMLInputElement;
    expect(input.value).toBe("");
    const filters = [...document.querySelectorAll("details button")] as HTMLButtonElement[];
    expect(filters.length).toBeGreaterThan(1);
    expect(filters.every((b) => b.getAttribute("aria-pressed") != null)).toBe(true);
    expect(filters[0].getAttribute("aria-pressed")).toBe("true");
  });

  it("shows a running job as a progressbar with a polite status", async () => {
    const running = run("b3", "", [true], "a");
    running.status = "running";
    running.progress = { currentCategory: "qa", categoryDone: 1, categoryTotal: 4, done: 1, total: 4, message: "QA…" };
    running.results = { overallPct: 100, skippedLongSizes: [], itemCount: 1, categories: running.results.categories };
    vi.mocked(listQualityBench).mockResolvedValue({ active: running, last: null, history: [], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(running);
    render(<QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();
    const bar = document.querySelector('[role="progressbar"]') as HTMLElement;
    expect(bar.getAttribute("aria-valuenow")).toBe("25");
    expect(document.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("Running");
  });

  it("pauses and resumes a running job from the footer, and reads a paused job as Paused", async () => {
    const running = run("b3", "", [true], "a");
    running.status = "running";
    running.progress = { currentCategory: "qa", categoryDone: 1, categoryTotal: 4, done: 1, total: 4, message: "QA…" };
    running.results = { overallPct: 100, skippedLongSizes: [], itemCount: 1, categories: running.results.categories };
    const paused = { ...running, paused: true, pausedAt: 1, pausedMs: 0, progress: { ...running.progress, message: "Paused" } };
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: running, last: null, history: [], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(running);
    vi.mocked(pauseQualityBench).mockResolvedValue(paused);
    vi.mocked(resumeQualityBench).mockResolvedValue(running);
    render(<QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const footer = dialog.querySelector("footer") as HTMLElement;
    const pause = [...footer.querySelectorAll("button")].find((b) => b.textContent === "Pause") as HTMLButtonElement;
    expect(pause).toBeTruthy();
    expect([...footer.querySelectorAll("button")].some((b) => b.textContent === "Cancel")).toBe(true);
    await act(async () => pause.click());
    await flush();
    expect(pauseQualityBench).toHaveBeenCalledWith("s1", "b3");
    expect(document.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("Paused");
    const resume = [...footer.querySelectorAll("button")].find((b) => b.textContent === "Resume") as HTMLButtonElement;
    expect(resume).toBeTruthy();
    await act(async () => resume.click());
    await flush();
    expect(resumeQualityBench).toHaveBeenCalledWith("s1", "b3");
    expect(document.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("Running");
  });

  it("offers to resume an interrupted run from its scored rows and polls the relaunched job", async () => {
    const interrupted = run("b4", "exl3", [true, true, false], "a");
    interrupted.status = "failed";
    interrupted.error = "Interrupted — server restarted while the benchmark was running";
    interrupted.resumable = true;
    interrupted.progress = { ...interrupted.progress, done: 3, total: 40 };
    const relaunched = { ...interrupted, status: "running" as const, error: null, resumable: undefined, resumes: 1, resumedFrom: 3, progress: { ...interrupted.progress, message: "Resuming from 3 scored items…" } };
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: interrupted, history: [interrupted], defaults });
    vi.mocked(resumeQualityBench).mockResolvedValue(relaunched);
    vi.mocked(getQualityBench).mockResolvedValue(relaunched);
    render(<QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const resume = [...dialog.querySelectorAll("button")].filter((b) => b.textContent === "Resume from 3 scored");
    expect(resume.length).toBeGreaterThan(0);
    await act(async () => resume[0].click());
    await flush();
    expect(resumeQualityBench).toHaveBeenCalledWith("s1", "b4");
    expect(document.querySelector('[role="status"][aria-live="polite"]')?.textContent).toContain("Running");
  });

  it("disables long sizes with the server's context rule (1.2x + 512)", async () => {
    const current = run("b2", "x", [true], "a");
    current.config.categories = ["long"];
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
    render(<QualityBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={10000} />);
    await flush();
    // enable the long category chip
    const chips = [...document.querySelectorAll('button[aria-pressed]')] as HTMLButtonElement[];
    const longChip = chips.find((b) => /Long-context/i.test(b.textContent ?? ""));
    expect(longChip).toBeTruthy();
    await act(async () => longChip!.click());
    const size8k = [...document.querySelectorAll('[aria-label="Long-context sizes"] button')].find((b) => b.textContent === "8k") as HTMLButtonElement;
    // 8192*1.2 = 9831 + 512 = 10343 > 10000 -> disabled (the old n+512 rule would allow it)
    expect(size8k.disabled).toBe(true);
  });

  it("loads history via poll on entry, fetches full run once on demand, and keeps it visible during page polls", async () => {
    vi.useFakeTimers();
    try {
      const current = run("b2", "fp4 KV", [true, true], "a");
      const { items: _i, ...summary } = current.results;
      const data = { active: null, last: null, history: [{ ...current, results: { ...summary, itemCount: 2 } }], defaults };
      vi.mocked(listQualityBench).mockReset().mockResolvedValue(data);
      vi.mocked(getQualityBench).mockReset().mockResolvedValue(current);
      const { container } = render(<QualityBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
      await flush();
      expect(listQualityBench).toHaveBeenNthCalledWith(1, "s1", 8888, "all", "poll");
      expect(getQualityBench).not.toHaveBeenCalled();
      expect(container.querySelector(".q-score")).toBeNull();
      await openLatest(container);
      expect(getQualityBench).toHaveBeenCalledTimes(1);
      expect(getQualityBench).toHaveBeenCalledWith("s1", "b2");
      expect(container.querySelector(".q-score")).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(listQualityBench).toHaveBeenNthCalledWith(2, "s1", 8888, "all", "poll");
      expect(getQualityBench).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".q-score")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes one saved run after a confirmation and keeps the rest", async () => {
    const current = run("b2", "fp4 KV", [true, true], "a");
    const previous = run("b1", "bf16 KV", [true, false], "b");
    const { items: _items, ...prevSummary } = previous.results;
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({
      active: null,
      last: current,
      history: [current, { ...previous, results: prevSummary }],
      defaults,
    });
    vi.mocked(deleteQualityBenchRun).mockResolvedValue({ success: true });
    const confirmStub = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmStub);
    try {
      render(<QualityBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
      await flush();

      const historyTable = [...document.querySelectorAll("table")].find((t) =>
        (t.querySelector("thead")?.textContent ?? "").includes("Label")
      ) as HTMLTableElement;
      const rows = [...historyTable.querySelectorAll("tbody tr")] as HTMLElement[];
      expect(rows).toHaveLength(2);
      const del = [...rows[1].querySelectorAll("button")].find((b) => b.textContent === "Delete") as HTMLButtonElement;
      expect(del).toBeTruthy();

      await act(async () => del.click());
      await flush();

      expect(confirmStub).toHaveBeenCalled();
      expect(deleteQualityBenchRun).toHaveBeenCalledWith("s1", "b1");
      // The list is reloaded so the deleted run stops being offered for comparison.
      expect(listQualityBench).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers no delete for a run still in flight", async () => {
    const running = run("b3", "live", [true], "a");
    running.status = "running";
    running.results = { overallPct: 100, skippedLongSizes: [], itemCount: 1, categories: running.results.categories };
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: running, last: null, history: [running], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(running);
    render(<QualityBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
    await flush();

    const historyTable = [...document.querySelectorAll("table")].find((t) =>
      (t.querySelector("thead")?.textContent ?? "").includes("Label")
    ) as HTMLTableElement;
    const rows = [...historyTable.querySelectorAll("tbody tr")] as HTMLElement[];
    expect(rows.length).toBeGreaterThan(0);
    expect([...rows[0].querySelectorAll("button")].some((b) => b.textContent === "Delete")).toBe(false);
  });

  it("deletes the open run from the dialog footer", async () => {
    const current = run("b2", "fp4 KV", [true, true], "a");
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: current, history: [current], defaults });
    vi.mocked(getQualityBench).mockReset().mockResolvedValue(current);
    vi.mocked(deleteQualityBenchRun).mockResolvedValue({ success: true });
    const confirmStub = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmStub);
    try {
      render(<QualityBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="test-model" contextLength={32768} />);
      await flush();

      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      await openLatest(dialog);
      const del = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Delete run") as HTMLButtonElement;
      expect(del).toBeTruthy();
      await act(async () => del.click());
      await flush();
      expect(deleteQualityBenchRun).toHaveBeenCalledWith("s1", "b2");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows thinking on for qa, tokenizer, follow and mmlu cards when bounded thinking is preselected and clears it when Standard is selected", async () => {
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: null, history: [], defaults });
    const { container, root } = render(
      <QualityBenchDialog variant="page" sparkId="s1" llmPort={8888} modelId="m" contextLength={65536} engine="ds41-fast" onClose={() => {}} />
    );
    await flush();
    const cardTag = (name: string) =>
      [...container.querySelectorAll(".qsel-card")]
        .find((c) => c.querySelector(".qsel-card__name")?.firstChild?.textContent === name)
        ?.querySelector(".qsel-card__meta small")?.textContent ?? null;
    const extra = ["QA", "Tokenizer", "Instruction following", "MMLU"];
    expect(extra.map(cardTag)).toEqual(["thinking on", "thinking on", "thinking on", "thinking on"]);
    expect(cardTag("Reasoning")).toBe("thinking on");
    expect(cardTag("Long-context recall")).toBeNull();
    const standardRadio = container.querySelectorAll('.qrun__profile input[type="radio"]')[1] as HTMLInputElement;
    await act(async () => standardRadio.click());
    expect(extra.map(cardTag)).toEqual([null, null, null, null]);
    expect(cardTag("Reasoning")).toBe("thinking on");
    await act(async () => root.unmount());
  });

  it("preselects Bounded thinking on eligible ds41-fast (incl. Full), keeps explicit Standard across refreshes, respects incompatible targets and avoids Fidelity-only thinking claims", async () => {
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: null, history: [], defaults });
    vi.mocked(startQualityBench).mockReset().mockResolvedValue(run("b-started", "", [true], "a"));
    const props = { variant: "page" as const, sparkId: "s1", llmPort: 18000, modelId: "DS41", contextLength: 1048576, engine: "ds41-fast", onClose: () => {} };
    const { container, root } = render(<QualityBenchDialog {...props} />);
    await flush();
    const radios = (c: ParentNode = container) => [...c.querySelectorAll('.qrun__profile input[type="radio"]')] as HTMLInputElement[];
    const clickBtn = (text: string) => act(async () => ([...container.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement).click());

    // Preselected on eligible ds41-fast including Select all (Full).
    expect(radios().map((r) => r.checked)).toEqual([true, false]);
    await clickBtn("Select all");
    expect(radios().map((r) => r.checked)).toEqual([true, false]);
    await clickBtn("Run quality bench");
    await flush();
    expect(vi.mocked(startQualityBench).mock.calls[0][1].boundedThinking).toBe(true);

    // Explicit Standard survives prop/engine refresh blips.
    vi.mocked(startQualityBench).mockClear();
    await act(async () => radios()[1].click());
    await act(async () => root.render(<QualityBenchDialog {...props} engine={null} contextLength={null} />));
    await act(async () => root.render(<QualityBenchDialog {...props} engine="ds41-fast" contextLength={1048576} />));
    expect(radios().map((r) => r.checked)).toEqual([false, true]);
    await clickBtn("Run quality bench");
    await flush();
    expect(vi.mocked(startQualityBench).mock.calls[0][1].boundedThinking).toBeUndefined();

    // Fidelity-only omits boundedThinking and makes no misleading thinking claim.
    vi.mocked(startQualityBench).mockClear();
    await act(async () => radios()[0].click());
    await clickBtn("Defaults");
    for (const name of ["Fidelity", "QA", "Reasoning", "Arithmetic chain", "State tracking", "GSM8K (Platinum)", "MMLU-Pro"]) {
      const chip = [...container.querySelectorAll(".qsel-card")].find((c) => c.querySelector(".qsel-card__name")?.firstChild?.textContent === name) as HTMLButtonElement;
      await act(async () => chip.click());
    }
    const pText = container.querySelector(".qrun__profile")?.textContent ?? "";
    expect(pText).toContain("Fidelity only");
    expect(pText).not.toContain("Bounded thinking (recommended)");
    await clickBtn("Run quality bench");
    await flush();
    expect(vi.mocked(startQualityBench).mock.calls[0][1].categories).toEqual(["fidelity"]);
    expect(vi.mocked(startQualityBench).mock.calls[0][1].boundedThinking).toBeUndefined();
    await act(async () => root.unmount());

    // Delayed telemetry arrival auto-preselects Bounded thinking; incompatible engines/contexts stay Standard.
    const delayed = render(<QualityBenchDialog {...props} engine={null} contextLength={null} />);
    await flush();
    expect(radios(delayed.container)).toHaveLength(0);
    await act(async () => delayed.root.render(<QualityBenchDialog {...props} engine="ds41-fast" contextLength={65536} />));
    expect(radios(delayed.container).map((r) => r.checked)).toEqual([true, false]);
    await act(async () => delayed.root.render(<QualityBenchDialog {...props} engine="vllm" contextLength={1048576} />));
    expect(radios(delayed.container)).toHaveLength(0);
    expect(delayed.container.querySelector(".qrun__profile")?.textContent).toContain("Standard");
    await act(async () => delayed.root.unmount());
  });

  it("displays profile on results/history/compare and separates Fidelity timeout/busy/unavailable skips from unsupported", async () => {
    const mkEng = (capabilities: NonNullable<QualityBenchJob["engine"]>["capabilities"]) =>
      ({ probedAt: 1, modelsReachable: true, record: { backend: "ds41-fast", modelId: "DS41" } as NonNullable<QualityBenchJob["engine"]>["record"], capabilities });
    const openPage = () => render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" onClose={() => {}} />);
    const bounded = run("b-bnd", "bnd", [true, true], "a");
    bounded.config.boundedThinking = true;
    bounded.config.categories = ["qa", "fidelity"];
    bounded.engine = mkEng({ promptLogprobs: false, status: "timeout", shape: null, reason: "prompt_logprobs=0 timed out", probedAt: 1 });
    bounded.results.fidelitySkipped = { status: "timeout", reason: "prompt_logprobs=0 timed out" };
    const legacy = run("b-leg", "legacy", [true, false], "b");
    const fidOnly = run("b-fid", "fid", [true], "c");
    fidOnly.config.categories = ["fidelity"];
    fidOnly.config.profile = "fidelity";
    fidOnly.results.overallPct = null;
    fidOnly.results.categories = { fidelity: { passed: 1, total: 1, scored: 1, pct: null, errors: 0, meanCompletionTokens: 0, hitMaxTokens: 0 } };
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: bounded, history: [bounded, legacy, fidOnly], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_id, benchId) => (benchId === "b-bnd" ? bounded : legacy));

    const { container, root } = openPage();
    await flush();
    await openLatest(container);
    expect(container.querySelector(".bench-status-row")?.textContent).toContain("Bounded thinking");
    expect(container.querySelector(".q-engine")?.textContent).toContain("timed out");
    expect(container.querySelector(".q-engine")?.textContent).not.toContain("prompt logprobs: no");
    expect(container.querySelector(".q-fid__unsupported")?.textContent).toContain("probe timeout");

    const hRows = [...([...container.querySelectorAll("table")].find((t) => (t.querySelector("thead")?.textContent ?? "").includes("Label"))!.querySelectorAll("tbody tr"))].map((tr) => tr.textContent ?? "");
    expect(hRows[0]).toContain("Bounded thinking");
    expect(hRows[1]).toContain("Standard");
    expect(hRows[2]).toContain("Fidelity only");
    expect(hRows[2]).not.toContain("Standard");
    const opts = [...(container.querySelector(".q-pick select") as HTMLSelectElement).options].map((o) => o.textContent ?? "");
    expect(opts.some((o) => o.includes("legacy") && o.includes("Standard"))).toBe(true);
    expect(opts.some((o) => o.includes("fid") && o.includes("Fidelity only") && !o.includes("Standard"))).toBe(true);
    try {
      await act(() => setLocale("zh-CN"));
      expect(container.querySelector(".bench-status-row")?.textContent).toContain("限额思考");
      expect(container.querySelector(".q-fid__unsupported")?.textContent).toContain("超时");
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());

    // Legacy saved timeout (112de642 shape, no status/fidelitySkipped) renders timed out without mutating stored data; legacy 404 stays unsupported.
    const toMsg = "prompt_logprobs=0 request failed: The operation was aborted due to timeout";
    const legTo = run("112de642", "old-to", [true, false], "d");
    legTo.engine = mkEng({ promptLogprobs: false, shape: null, reason: toMsg, probedAt: 1 });
    legTo.results.fidelityUnsupported = toMsg;
    const leg404 = run("old-404", "old-404", [true, false], "e");
    leg404.engine = mkEng({ promptLogprobs: false, shape: null, reason: "HTTP 404: Not Found", probedAt: 1 });
    leg404.results.fidelityUnsupported = "HTTP 404: Not Found";
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: legTo, history: [legTo, leg404], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(legTo);
    const vTo = openPage();
    await flush();
    await openLatest(vTo.container);
    expect(vTo.container.querySelector(".q-engine")?.textContent).toContain("prompt logprobs: timed out");
    expect(vTo.container.querySelector(".q-engine")?.textContent).not.toContain("prompt logprobs: no");
    expect(vTo.container.querySelector(".q-fid__unsupported")?.textContent).toContain("Fidelity skipped after probe timeout:");
    expect(qualityComparisonText(legTo, leg404)).toMatch(/prompt logprobs timed out[\s\S]*Fidelity skipped \(timed out\):/);
    expect([legTo.results.fidelitySkipped, legTo.engine.capabilities?.status]).toEqual([undefined, undefined]);
    await act(async () => vTo.root.unmount());
    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: leg404, history: [leg404], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(leg404);
    const v404 = openPage();
    await flush();
    await openLatest(v404.container);
    expect(v404.container.querySelector(".q-engine")?.textContent).toContain("prompt logprobs: no");
    expect(v404.container.querySelector(".q-fid__unsupported")?.textContent).toContain("Fidelity was skipped: HTTP 404");
    expect(qualityComparisonText(leg404, legTo)).toMatch(/prompt logprobs no[\s\S]*Fidelity skipped: HTTP 404/);
    await act(async () => v404.root.unmount());
  });

  it("shows remote runner disconnect/stale state, keeps request errors visible across reconnect, and reattaches", async () => {
    vi.useFakeTimers();
    try {
      const running: QualityBenchJob = {
        ...run("b-remote", "sparky-run", [true], "r"),
        sparkId: "sparky",
        status: "running",
        completedAt: null,
        progress: { currentCategory: "qa", categoryDone: 1, categoryTotal: 4, done: 1, total: 4, message: "Running…" },
      };
      const done: QualityBenchJob = { ...run("b-remote", "sparky-run", [true, true, true, true], "r"), sparkId: "sparky" };
      const err503 = Object.assign(new Error("Remote benchmark runner for sparky is unavailable"), { status: 503, code: "RUNNER_UNAVAILABLE" });
      vi.mocked(listQualityBench).mockReset()
        .mockResolvedValueOnce({
          active: running, last: null, history: [], defaults,
          runner: { mode: "remote", id: "sparky", connected: true, stale: false, error: null, lastSyncAt: 1000 },
        })
        .mockResolvedValueOnce({
          active: running, last: null, history: [], defaults,
          runner: { mode: "remote", id: "sparky", connected: true, stale: true, error: null, lastSyncAt: 1000 },
        })
        .mockResolvedValue({
          active: null, last: done, history: [done], defaults,
          runner: { mode: "remote", id: "sparky", connected: true, stale: false, error: null, lastSyncAt: 2000 },
        });
      vi.mocked(getQualityBench).mockReset()
        .mockRejectedValueOnce(err503)
        .mockResolvedValueOnce(running)
        .mockResolvedValueOnce(done);
      vi.mocked(cancelQualityBench).mockReset().mockRejectedValueOnce(err503);

      const { container, root } = render(
        <QualityBenchDialog variant="page" sparkId="sparky" llmPort={18000} modelId="GLM-5.3-Flash" contextLength={32768} onClose={() => {}} />
      );
      await flush();
      expect(container.textContent).toContain("Remote runner: sparky");

      // Poll 1 hits 503 disconnect -> shows alert and keeps polling; user Cancel surfaces request error.
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Runner sparky disconnected");
      const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) => /cancel/i.test(b.textContent || ""));
      await act(async () => { cancelBtn?.click(); await Promise.resolve(); });
      expect(container.textContent).toContain("Remote benchmark runner for sparky is unavailable");

      // Poll 2 reconnects while mirror is still stale -> keeps BOTH stale notice AND request error visible.
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("refreshing mirrored data");
      expect(container.textContent).toContain("Remote benchmark runner for sparky is unavailable");

      // Poll 3 finishes and refreshes clean runner status -> clears stale alert and renders completed results.
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(container.textContent).toContain("Remote runner: sparky");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector(".bench-status-pill--completed")).not.toBeNull();
      await act(async () => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads lightweight history on demand in page and modal, highlights the latest completed port run, and scopes ports via poll", async () => {
    const summaryOf = (j: QualityBenchJob): QualityBenchJob => { const { items, ...rest } = j.results; return { ...j, results: { ...rest, itemCount: items?.length ?? 0 } }; };
    const retryRun = { ...run("b-retry", "retry subset", [true], "r"), config: { ...run("b-retry", "retry subset", [true], "r").config, port: 18000, retryOf: "b-full-18k", retryItemIds: ["qa-fixed-0"] } };
    const failedRun = { ...run("b-fail", "failed run", [false], "f"), status: "failed" as const, error: "aborted", config: { ...run("b-fail", "failed run", [false], "f").config, port: 18000 } };
    const otherPort = { ...run("b-8888", "port8888 run", [true, false], "p"), config: { ...run("b-8888", "port8888 run", [true, false], "p").config, port: 8888 } };
    const latest18k = { ...run("b-full-18k", "latest 18k", [true, true, true, false], "m"), config: { ...run("b-full-18k", "latest 18k", [true, true, true, false], "m").config, port: 18000 } };
    const allSummaries = [retryRun, failedRun, otherPort, latest18k].map(summaryOf);
    vi.mocked(listQualityBench).mockReset().mockImplementation(async (_id, _port, hp) => ({ active: null, last: null, history: hp === 8888 ? [summaryOf(otherPort)] : allSummaries, defaults }));
    vi.mocked(getQualityBench).mockReset().mockImplementation(async (_id, bid) => (bid === "b-full-18k" ? latest18k : otherPort));

    const page = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="m" contextLength={32768} />);
    await flush();
    expect(listQualityBench).toHaveBeenCalledWith("s1", 18000, "all", "poll");
    expect([vi.mocked(getQualityBench).mock.calls.length, page.container.querySelector(".bp-empty"), page.container.querySelector(".q-score"), page.container.querySelector(".q-latest")?.textContent?.includes("latest 18k")]).toEqual([0, null, null, true]);
    await openLatest(page.container);
    expect([vi.mocked(getQualityBench).mock.calls[0], Boolean(page.container.querySelector(".q-score"))]).toEqual([["s1", "b-full-18k"], true]);
    const scopeSelect = page.container.querySelector('select[aria-label="History scope"]') as HTMLSelectElement;
    await act(async () => { scopeSelect.value = "8888"; scopeSelect.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(listQualityBench).toHaveBeenLastCalledWith("s1", 18000, 8888, "poll");
    await act(async () => page.root.unmount());

    vi.mocked(listQualityBench).mockClear(); vi.mocked(getQualityBench).mockClear();
    const modal = render(<QualityBenchDialog open sparkId="s1" llmPort={18000} modelId="m" contextLength={32768} onClose={() => {}} />);
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(listQualityBench).toHaveBeenCalledWith("s1", 18000, "all", "poll");
    expect([vi.mocked(getQualityBench).mock.calls.length, dialog.querySelector(".q-saved .q-latest")?.textContent?.includes("latest 18k"), dialog.querySelectorAll(".q-saved details tbody tr").length, Boolean(dialog.querySelector(".qsel"))]).toEqual([0, true, 4, true]);
    await openLatest(dialog);
    expect([vi.mocked(getQualityBench).mock.calls[0], Boolean(dialog.querySelector(".q-score")), dialog.querySelector(".qsel")]).toEqual([["s1", "b-full-18k"], true, null]);
    await act(async () => ([...dialog.querySelectorAll("button")].find((b) => b.textContent === "Run again") as HTMLButtonElement).click());
    expect([Boolean(dialog.querySelector(".q-saved .q-latest")), Boolean(dialog.querySelector(".qsel"))]).toEqual([true, true]);
    await act(async () => modal.root.unmount());
  });

  it("ignores stale view/list responses across user selection, start, scope change, and surfaces load failures cleanly", async () => {
    const defer = <T,>() => { let resolve!: (v: T) => void, reject!: (e: Error) => void; return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject }; };
    const summaryOf = (j: QualityBenchJob): QualityBenchJob => { const { items, ...rest } = j.results; return { ...j, results: { ...rest, itemCount: items?.length ?? 0 } }; };
    const r1 = run("b-r1", "run one", [true, false], "a"), r2 = run("b-r2", "run two", [true, true], "b");
    r1.config.port = 8888; r2.config.port = 18000;

    // 1) Out-of-order View(r1)->View(r2), stale scope change, duplicate click & deleted loading run.
    const d1 = defer<QualityBenchJob>(), d2 = defer<QualityBenchJob>(), dErr = defer<QualityBenchJob>(), dScopeSlow = defer<Awaited<ReturnType<typeof listQualityBench>>>();
    vi.mocked(listQualityBench).mockReset()
      .mockResolvedValueOnce({ active: null, last: null, history: [summaryOf(r2), summaryOf(r1)], defaults })
      .mockImplementationOnce(() => dScopeSlow.promise)
      .mockResolvedValue({ active: null, last: null, history: [summaryOf(r2)], defaults });
    vi.mocked(getQualityBench).mockReset().mockImplementationOnce(() => d1.promise).mockImplementationOnce(() => d2.promise);
    const viewRace = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="m" contextLength={32768} />);
    await flush();
    const rowBtns = () => [...viewRace.container.querySelectorAll(".bp-table tbody tr")].map((tr) => tr.querySelector("button") as HTMLButtonElement);
    await act(async () => rowBtns()[1].click());
    expect(rowBtns()[1].disabled).toBe(true);
    await act(async () => rowBtns()[0].click());
    d2.resolve(r2); await flush(); d1.resolve(r1); await flush();
    const activeRow = viewRace.container.querySelector(".bp-table tbody tr.is-active")?.textContent ?? "";
    expect(activeRow).toContain("run two");
    expect(activeRow).not.toContain("run one");
    const scopeSel = viewRace.container.querySelector('select[aria-label="History scope"]') as HTMLSelectElement;
    await act(async () => { scopeSel.value = "8888"; scopeSel.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { scopeSel.value = "18000"; scopeSel.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    dScopeSlow.resolve({ active: null, last: null, history: [summaryOf(r1)], defaults });
    await flush();
    expect([viewRace.container.querySelectorAll(".bp-table tbody tr").length, viewRace.container.querySelector(".bp-table tbody")?.textContent?.includes("run two")]).toEqual([1, true]);
    vi.mocked(getQualityBench).mockReset().mockImplementationOnce(() => dErr.promise);
    await act(async () => rowBtns()[0].click());
    expect(getQualityBench).not.toHaveBeenCalled();
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: null, history: [summaryOf(r2), summaryOf(r1)], defaults });
    await act(async () => { scopeSel.value = "all"; scopeSel.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    await act(async () => rowBtns()[1].click());
    await act(async () => rowBtns()[1].click());
    expect(getQualityBench).toHaveBeenCalledTimes(1);
    vi.mocked(deleteQualityBenchRun).mockResolvedValue({ success: true });
    vi.stubGlobal("confirm", () => true);
    try {
      const delBtn = [...viewRace.container.querySelectorAll(".bp-table tbody tr")[1].querySelectorAll("button")].find((b) => b.textContent === "Delete") as HTMLButtonElement;
      await act(async () => delBtn.click()); await flush();
      dErr.reject(new Error("stale 404")); await flush();
      expect(viewRace.container.textContent).not.toContain("stale 404");
    } finally { vi.unstubAllGlobals(); }
    await act(async () => viewRace.root.unmount());

    // 2) Delayed initial poll resolving after Start never overwrites the live run.
    const dInit = defer<Awaited<ReturnType<typeof listQualityBench>>>();
    const started: QualityBenchJob = { ...run("b-live", "", [true], "l"), status: "running", completedAt: null, progress: { currentCategory: "qa", categoryDone: 0, categoryTotal: 4, done: 0, total: 4, message: "Running…" } };
    vi.mocked(listQualityBench).mockReset().mockImplementationOnce(() => dInit.promise).mockResolvedValue({ active: started, last: null, history: [summaryOf(r1)], defaults });
    vi.mocked(startQualityBench).mockReset().mockResolvedValue(started);
    const startRace = render(<QualityBenchDialog open sparkId="s1" llmPort={18000} modelId="m" contextLength={32768} onClose={() => {}} />);
    const modal = document.querySelector('[role="dialog"]') as HTMLElement;
    await act(async () => ([...modal.querySelectorAll("button")].find((b) => b.textContent === "Run quality bench") as HTMLButtonElement).click());
    await flush();
    dInit.resolve({ active: { ...r1, status: "running" }, last: null, history: [summaryOf(r1)], defaults });
    await flush();
    expect([Boolean(modal.querySelector('[role="progressbar"]')), modal.textContent?.includes("run one")]).toEqual([true, false]);
    await act(async () => startRace.root.unmount());

    // 3) 503 failure on initial list (no false empty state) and on View (clears loading, marks runner disconnected).
    const err503 = Object.assign(new Error("Remote runner unavailable"), { status: 503, code: "RUNNER_UNAVAILABLE" });
    vi.mocked(listQualityBench).mockReset().mockRejectedValueOnce(err503);
    const failInit = render(<QualityBenchDialog variant="page" sparkId="sparky" llmPort={18000} modelId="m" contextLength={32768} />);
    await flush();
    expect([failInit.container.querySelector(".bp-empty"), failInit.container.querySelector('[role="alert"]')?.textContent?.includes("Runner sparky disconnected")]).toEqual([null, true]);
    await act(async () => failInit.root.unmount());

    vi.mocked(listQualityBench).mockReset().mockResolvedValue({ active: null, last: null, history: [summaryOf(r2)], defaults });
    vi.mocked(getQualityBench).mockReset().mockRejectedValueOnce(err503);
    const failView = render(<QualityBenchDialog variant="page" sparkId="sparky" llmPort={18000} modelId="m" contextLength={32768} />);
    await flush();
    await openLatest(failView.container);
    expect([failView.container.querySelector('[role="alert"]')?.textContent?.includes("Runner sparky disconnected"), failView.container.textContent?.includes("Remote runner unavailable"), (failView.container.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).disabled]).toEqual([true, true, false]);
    await act(async () => failView.root.unmount());
  });

  it("suppresses background polls during slow initial/poll/scoped loads and resumes after errors or target changes", async () => {
    vi.useFakeTimers();
    try {
      const defer = <T,>() => { let resolve!: (v: T) => void, reject!: (e: Error) => void; return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject }; };
      const summaryOf = (j: QualityBenchJob): QualityBenchJob => { const { items, ...rest } = j.results; return { ...j, results: { ...rest, itemCount: items?.length ?? 0 } }; };
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await flush(); };
      const r1 = run("b-p1", "run one", [true, false], "a"), r2 = run("b-p2", "run two", [true, true], "b");
      r1.config.port = 8888; r2.config.port = 18000;
      const [dInit, dSlowPoll, dScope, dTarget2] = Array.from({ length: 4 }, () => defer<Awaited<ReturnType<typeof listQualityBench>>>());
      const err503 = Object.assign(new Error("Remote runner unavailable"), { status: 503, code: "RUNNER_UNAVAILABLE" });
      vi.mocked(listQualityBench).mockReset()
        .mockImplementationOnce(() => dInit.promise).mockImplementationOnce(() => dSlowPoll.promise)
        .mockImplementationOnce(() => dScope.promise).mockRejectedValueOnce(err503)
        .mockResolvedValueOnce({ active: null, last: null, history: [summaryOf(r1)], defaults }).mockImplementationOnce(() => dTarget2.promise);

      const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="m" contextLength={32768} />);
      await tick(10000); expect(listQualityBench).toHaveBeenCalledTimes(1);
      dInit.resolve({ active: null, last: null, history: [summaryOf(r1)], defaults }); await flush();
      expect(container.querySelector(".bp-table tbody")?.textContent).toContain("run one");
      await tick(10000); expect(listQualityBench).toHaveBeenCalledTimes(2);
      dSlowPoll.resolve({ active: null, last: null, history: [summaryOf(r2), summaryOf(r1)], defaults }); await flush();
      expect(container.querySelector(".bp-table tbody")?.textContent).toContain("run two");
      const scopeSel = container.querySelector('select[aria-label="History scope"]') as HTMLSelectElement;
      await act(async () => { scopeSel.value = "8888"; scopeSel.dispatchEvent(new Event("change", { bubbles: true })); });
      await tick(5000); expect(listQualityBench).toHaveBeenCalledTimes(3);
      dScope.resolve({ active: null, last: null, history: [summaryOf(r1)], defaults }); await flush();
      await tick(5000);
      expect([vi.mocked(listQualityBench).mock.calls.at(-1), container.querySelector('[role="alert"]')?.textContent?.includes("Runner s1 disconnected")]).toEqual([["s1", 18000, 8888, "poll"], true]);
      await tick(5000); expect(container.querySelector('[role="alert"]')).toBeNull();
      await act(async () => root.render(<QualityBenchDialog variant="page" sparkId="s2" llmPort={18000} modelId="m" contextLength={32768} />));
      await tick(5000); expect(listQualityBench).toHaveBeenCalledTimes(6);
      dTarget2.resolve({ active: null, last: null, history: [{ ...summaryOf(r2), sparkId: "s2" }], defaults }); await flush();
      expect(container.querySelector(".bp-table tbody")?.textContent).toContain("run two");
      await act(async () => root.unmount()); await tick(5000); expect(listQualityBench).toHaveBeenCalledTimes(6);
    } finally { vi.useRealTimers(); }
  });
});
