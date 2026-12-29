import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getQualityBench, listQualityBench, listQualityBenchFleet, startQualityBench } from "../../api/client";
import type { QualityBenchDefaults, QualityBenchJob, QualityCategory, QualityItemResult } from "../../api/types";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import { qualityHistoryRow } from "../bench/sparkdash/historyRows";
import { QualityComparePage } from "../bench/sparkdash/QualityComparePage";
import { QualityBenchDialog } from "./QualityBenchDialog";

vi.mock("../../api/client", () => ({
  cancelQualityBench: vi.fn(), pauseQualityBench: vi.fn(), resumeQualityBench: vi.fn(), clearQualityBenchHistory: vi.fn(),
  deleteQualityBenchRun: vi.fn(), getQualityBench: vi.fn(), listQualityBench: vi.fn(), startQualityBench: vi.fn(),
  getQualityFidelityCompare: vi.fn(), listQualityBenchFleet: vi.fn(), setQualityReference: vi.fn(), clearQualityReference: vi.fn(),
}));

const defaults: QualityBenchDefaults = {
  categories: ["qa", "reason", "arith", "track", "gsm8k", "mmlupro", "math500", "mmlu", "follow", "long", "tokenizer", "fidelity", "divergence"],
  defaultCategories: ["qa", "reason", "arith", "track", "gsm8k", "mmlupro"],
  longSizes: [8192, 32768], defaultLongSizes: [32768], defaultLongItems: 3, maxLongItems: 5, defaultConcurrency: 4, maxConcurrency: 16,
};
const row = (id: string, category: QualityCategory, extra: Partial<QualityItemResult> = {}): QualityItemResult => ({
  id, category, ok: true, excerpt: "ok", hash: `h-${id}`, finishReason: "stop", completionTokens: 12, promptTokens: 40, durationMs: 50, error: null, detail: null, ...extra,
});
const PRESET_IDS = [...Array.from({ length: 10 }, (_, i) => `tok-${String(i + 1).padStart(2, "0")}`), "mmlupro-0001", "mmlupro-0002", "mmlupro-0003", "math500-0001"];
const btn = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
const openLatest = async (root: ParentNode) => { await act(async () => (root.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).click()); await flush(); };
const openHistoryRow = async (root: ParentNode, index = 0) => {
  const rowBtn = root.querySelectorAll(".bp-table tbody tr")[index]?.querySelector("button") as HTMLButtonElement;
  await act(async () => rowBtn.click()); await flush();
};

function mixedParentJob(): QualityBenchJob {
  const items: QualityItemResult[] = [
    row("qa-0001", "qa"), row("tok-ok-1", "tokenizer"), row("mmlupro-ok-len", "mmlupro", { ok: true, finishReason: "length" }),
    ...Array.from({ length: 10 }, (_, i) => row(`tok-${String(i + 1).padStart(2, "0")}`, "tokenizer", { ok: false, reply: "bad", detail: "wrong" })),
    ...["mmlupro-0001", "mmlupro-0002", "mmlupro-0003"].map((id) => row(id, "mmlupro", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", reasoningChars: 24000 })),
    row("math500-0001", "math500", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", reasoningChars: 28000 }),
    row("mmlupro-partial", "mmlupro", { ok: false, finishReason: "length", reply: "Option A...", excerpt: "Option A..." }),
    row("mmlupro-08617", "mmlupro", { ok: false, reply: "Answer: A", detail: "parsed A" }),
    row("qa-err-1", "qa", { ok: false, finishReason: null, error: "Timed out after 60s", excerpt: "" }),
    row("gsm8k-0952", "gsm8k", { ok: false, disputed: true, reply: "Answer: 1800" }),
    row("fid-prose", "fidelity", { ok: false, error: "unsupported" }), row("div-01", "divergence", { ok: false }),
  ];
  return {
    benchId: "b-full-2239", sparkId: "s1", status: "completed", startedAt: 1_780_000_000_000, completedAt: 1_780_003_600_000, durationMs: 3_600_000, error: null,
    engine: { probedAt: 1, capabilities: null, record: { backend: "ds41-fast", modelId: "DeepSeek-V4.1-Flash-1214", contextLength: 1048576 } as NonNullable<QualityBenchJob["engine"]>["record"] },
    config: { port: 18000, modelId: "DeepSeek-V4.1-Flash-1214", contextLength: 1048576, suiteVersion: 2, scoringVersion: 7, profile: "full", categories: ["qa", "mmlupro", "math500", "gsm8k", "tokenizer", "fidelity", "divergence"], longSizes: [], longItems: 3, concurrency: 4, label: "ds41 full" },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 2239, total: 2239, message: "Done" },
    results: { overallPct: 93.4, skippedLongSizes: [], itemCount: 2239, categories: { qa: { passed: 1, total: 2, scored: 1, pct: 100, errors: 1, meanCompletionTokens: 5, hitMaxTokens: 0 }, mmlupro: { passed: 1, total: 6, scored: 2, pct: 50, errors: 0, truncated: 4, budgetLimited: true, meanCompletionTokens: 100, hitMaxTokens: 5 }, math500: { passed: 0, total: 1, scored: 0, pct: null, errors: 0, truncated: 1, budgetLimited: true, meanCompletionTokens: 100, hitMaxTokens: 1 }, tokenizer: { passed: 1, total: 11, scored: 11, pct: 9.1, errors: 0, meanCompletionTokens: 8, hitMaxTokens: 0 } }, items },
  };
}

function finishedRetryJob(parent: QualityBenchJob): QualityBenchJob {
  const retryItems = PRESET_IDS.map((id, idx) => {
    const cat: QualityCategory = id.startsWith("tok-") ? "tokenizer" : id.startsWith("mmlupro-") ? "mmlupro" : "math500";
    if (idx === 0) return row(id, cat, { ok: false, reply: "still bad", detail: "still wrong" });
    if (idx === 11) return row(id, cat, { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)" });
    if (idx === 12) return row(id, cat, { ok: false, finishReason: null, error: "Timed out", excerpt: "" });
    return row(id, cat, { ok: true, answerFallback: idx >= 10, answerReserve: idx >= 10 ? 4096 : undefined, detail: "passed" });
  });
  return {
    ...parent, benchId: "b-retry-14", startedAt: 1_780_010_000_000, completedAt: 1_780_010_120_000, durationMs: 120_000,
    config: { ...parent.config, profile: "custom", categories: ["mmlupro", "math500", "tokenizer"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: PRESET_IDS, label: "retry bounded" },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 14, total: 14, message: "Done" },
    results: { overallPct: null, skippedLongSizes: [], itemCount: 14, categories: { mmlupro: { passed: 1, total: 3, scored: 1, pct: 100, errors: 1, truncated: 1, meanCompletionTokens: 20, hitMaxTokens: 1 }, math500: { passed: 1, total: 1, scored: 1, pct: 100, errors: 0, meanCompletionTokens: 20, hitMaxTokens: 0 }, tokenizer: { passed: 9, total: 10, scored: 10, pct: 90, errors: 0, meanCompletionTokens: 20, hitMaxTokens: 0 } }, items: retryItems },
  };
}

describe("Quality retry workflow", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} }); });

  it("reviews eligible failures with exact 14 preset, Bounded thinking ON by default, guards double-submit & unrelated starts, and posts exact retry payload", async () => {
    const parent = mixedParentJob();
    let resolveStart!: (j: QualityBenchJob) => void;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    vi.mocked(startQualityBench).mockImplementation(() => new Promise((r) => { resolveStart = r; }));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DeepSeek-V4.1-Flash-1214" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openLatest(container);
    expect([...container.querySelectorAll('.qrun__profile input[type="radio"]')].map((r) => (r as HTMLInputElement).checked)).toEqual([true, false]);
    expect(container.querySelector(".qrun__note")?.textContent).toContain("Recommended on ds41-fast");
    expect(container.textContent).toContain("single count of positive roots");
    await act(async () => btn(container, "Retry failed items").click());
    const panel = container.querySelector(".q-retry") as HTMLElement;
    expect(panel.querySelectorAll("tbody tr")).toHaveLength(17);
    for (const ex of ["gsm8k-0952", "fid-prose", "div-01", "qa-0001", "mmlupro-ok-len"]) expect(panel.textContent).not.toContain(ex);
    expect(panel.textContent).toContain("14 of 17 eligible selected");
    expect(btn(container, "Run quality bench").disabled).toBe(true);
    expect([...panel.querySelectorAll('input[type="radio"]')].map((r) => (r as HTMLInputElement).checked)).toEqual([true, false]);
    await act(async () => (panel.querySelector('input[aria-label="Select mmlupro-08617"]') as HTMLInputElement).click());
    expect(panel.textContent).toContain("15 of 17 eligible selected");
    await act(async () => btn(panel, "Clear").click());
    expect(btn(panel, "Run retry (0)").disabled).toBe(true);
    await act(async () => btn(panel, "Select all (17)").click());
    expect(panel.textContent).toContain("17 of 17 eligible selected");
    await act(async () => btn(panel, "Tokenizer misses + answerless cutoffs (14)").click());
    const submit = btn(panel, "Run retry (14)");
    await act(async () => { submit.click(); submit.click(); });
    expect(startQualityBench).toHaveBeenCalledTimes(1);
    expect(startQualityBench).toHaveBeenCalledWith("s1", { port: 18000, categories: ["mmlupro", "math500", "tokenizer"], retryOf: "b-full-2239", retryItemIds: PRESET_IDS, boundedThinking: true, concurrency: 4, label: "", modelId: "DeepSeek-V4.1-Flash-1214" });
    await act(async () => resolveStart({ ...finishedRetryJob(parent), status: "running" }));
    await flush(); await act(async () => root.unmount());
  });

  it("supports modal review, Original/off toggle & non-ds41 fallback, clears stale review on job switch, and omits retry fields on ordinary runs", async () => {
    const parent = mixedParentJob();
    const other: QualityBenchJob = { ...parent, benchId: "b-other", config: { ...parent.config, label: "other" }, results: { ...parent.results, items: [row("qa-0001", "qa")] } };
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent, other], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === "b-full-2239" ? parent : other));
    vi.mocked(startQualityBench).mockResolvedValue({ ...other, status: "running" });
    const modal = render(<QualityBenchDialog open sparkId="s1" llmPort={18000} modelId="DeepSeek-V4.1-Flash-1214" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await openLatest(dialog);
    await act(async () => btn(dialog, "Retry failed items").click());
    expect(btn(dialog, "Run again")).toBeUndefined();
    await act(async () => (dialog.querySelectorAll('input[type="radio"]')[1] as HTMLInputElement).click());
    await act(async () => btn(dialog, "Run retry (14)").click());
    expect(vi.mocked(startQualityBench).mock.calls[0][1].boundedThinking).toBe(false);
    await act(async () => modal.root.unmount());
    vi.mocked(startQualityBench).mockClear();
    const page = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DeepSeek-V4.1-Flash-1214" contextLength={1048576} engine="vllm" />);
    await flush();
    await openLatest(page.container);
    await act(async () => btn(page.container, "Retry failed items").click());
    expect(page.container.querySelector(".q-retry")?.textContent).toContain("requires ds41-fast");
    await act(async () => btn(page.container, "View").click());
    await flush();
    expect(page.container.querySelector(".q-retry")).toBeNull();
    await act(async () => btn(page.container, "Run quality bench").click());
    expect(vi.mocked(startQualityBench).mock.calls[0][1]).not.toHaveProperty("retryOf");
    expect(vi.mocked(startQualityBench).mock.calls[0][1]).not.toHaveProperty("retryItemIds");
    await act(async () => page.root.unmount());
  });

  it("shows subset comparison vs parent distinct from normal score/compare/history and supports zh-CN", async () => {
    const parent = mixedParentJob(), retry = finishedRetryJob(parent);
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: retry, history: [retry, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === retry.benchId ? retry : parent));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DeepSeek-V4.1-Flash-1214" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openHistoryRow(container, 0);
    await flush();
    expect(getQualityBench).toHaveBeenCalledWith("s1", "b-full-2239");
    expect(container.querySelector(".q-score__ring")).toBeNull();
    expect(btn(container, "Pin as reference")).toBeUndefined();
    expect(container.textContent).toContain("Retry subset · 14 items");
    expect(container.textContent).toContain("11/14");
    expect(container.textContent).toContain("Used the direct answer reserve (4096 tokens)");
    expect(qualityHistoryRow(retry)).toMatchObject({ headline: "11/14", comparable: false });
    vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [retry, parent], references: {} });
    const cmp = render(<QualityComparePage />);
    await flush();
    expect(cmp.container.textContent).not.toContain("retry bounded");
    await act(async () => cmp.root.unmount());
    try {
      await act(() => setLocale("zh-CN"));
      expect(container.textContent).toContain("重试子集 · 14 项");
      expect(container.textContent).toContain("已恢复");
      await act(async () => btn(container, "打开父运行").click());
      await flush();
      expect(container.textContent).toContain("题目询问正根的单个数量，但选项给出的是未作说明的数对。");
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());
  });
});
