import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelQualityBench, getQualityBench, listQualityBench, listQualityBenchFleet, pauseQualityBench, startQualityBench } from "../../api/client";
import type { QualityBenchDefaults, QualityBenchJob, QualityCategory, QualityItemResult, StartQualityBenchRequest } from "../../api/types";
import { setLocale } from "../../i18n";
import { qualityAudit, qualityRetryable, qualityReviewReason } from "../../shared/qualityBench.js";
import { flush, render } from "../../testing/render";
import { qualityHistoryRow } from "../bench/sparkdash/historyRows";
import { QualityBenchDialog } from "./QualityBenchDialog";
import { MMLU_PRO_CLEAN_FLAGS, MMLU_PRO_SUITE_V2_IDS, evaluateMmluProClean } from "./mmluProClean";
import { LOCAL_MMLU_PRO_REVIEWS, buildRetryRequest, canAssistRetrySelection, isAssistedRetryJob, isRequiredCalcRetryJob, isVerifyReasoningRetryJob, localMmluProReview, normalizeCalcDiagnostics, summarizeRetryComparison } from "./qualityRetry";
import { retryHint, type RetryHint } from "./retryHints";
import { MAX_SIBLING_DETAIL_FETCHES, loadSiblingRecoveries } from "./retryRecommendations";

vi.mock("../../api/client", () => ({
  cancelQualityBench: vi.fn(), pauseQualityBench: vi.fn(), resumeQualityBench: vi.fn(), clearQualityBenchHistory: vi.fn(),
  deleteQualityBenchRun: vi.fn(), getQualityBench: vi.fn(), listQualityBench: vi.fn(), startQualityBench: vi.fn(),
  getQualityFidelityCompare: vi.fn(), listQualityBenchFleet: vi.fn(), setQualityReference: vi.fn(), clearQualityReference: vi.fn(),
}));
vi.mock("./retryHints", () => ({ retryHint: vi.fn(() => null) }));

const defaults: QualityBenchDefaults = {
  categories: ["qa", "reason", "arith", "track", "gsm8k", "mmlupro", "math500", "mmlu", "follow", "long", "tokenizer", "fidelity", "divergence"],
  defaultCategories: ["qa", "reason", "arith", "track", "gsm8k", "mmlupro"],
  longSizes: [8192, 32768], defaultLongSizes: [32768], defaultLongItems: 3, maxLongItems: 5, defaultConcurrency: 4, maxConcurrency: 16,
};
const ALL_300_IDS = [...MMLU_PRO_SUITE_V2_IDS];
const LOCAL_FIVE = ["mmlupro-06348", "mmlupro-08617", "mmlupro-09987", "mmlupro-06355", "mmlupro-11168"];
const btn = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
const openLatest = async (root: ParentNode) => { await act(async () => (root.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).click()); await flush(); };
const openHistoryRow = async (root: ParentNode, index = 0) => {
  const rowBtn = root.querySelectorAll(".bp-table tbody tr")[index]?.querySelector("button") as HTMLButtonElement;
  await act(async () => rowBtn.click()); await flush();
};
const makeRow = (id: string, category: QualityCategory, extra: Partial<QualityItemResult> = {}): QualityItemResult => ({
  id, category, ok: true, excerpt: "ok", hash: `h-${id}`, finishReason: "stop", completionTokens: 20, promptTokens: 40, durationMs: 50, error: null, detail: "parsed A", ...extra,
});

function suiteV2ParentJob(suiteVersion = 2): QualityBenchJob {
  const mmlu = ALL_300_IDS.map((id) =>
    LOCAL_FIVE.includes(id) ? makeRow(id, "mmlupro", { ok: false, reply: "Answer: B", excerpt: "Answer: B", detail: "parsed B" })
      : id === "mmlupro-12026" ? makeRow(id, "mmlupro", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", detail: "no 'Answer:' line" })
      : makeRow(id, "mmlupro"),
  );
  const items: QualityItemResult[] = [makeRow("tok-rev-01", "tokenizer", { ok: false, reply: "bad", detail: "wrong" }), ...mmlu];
  return {
    benchId: "b-v2-parent", sparkId: "s1", status: "completed", startedAt: 1_780_000_000_000, completedAt: 1_780_001_000_000, durationMs: 1_000_000, error: null,
    engine: { probedAt: 1, capabilities: null, record: { backend: "ds41-fast", modelId: "DS41", contextLength: 1048576 } as NonNullable<QualityBenchJob["engine"]>["record"] },
    config: { port: 18000, modelId: "DS41", contextLength: 1048576, suiteVersion, scoringVersion: 7, profile: "full", categories: ["tokenizer", "mmlupro"], longSizes: [], longItems: 3, concurrency: 4, label: "v2 parent" },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" },
    results: { overallPct: 90, skippedLongSizes: [], itemCount: items.length, categories: { tokenizer: { passed: 0, total: 1, scored: 1, pct: 0, errors: 0, meanCompletionTokens: 10, hitMaxTokens: 0 }, mmlupro: { passed: 294, total: 300, scored: 299, pct: 98.3, errors: 0, truncated: 1, budgetLimited: true, meanCompletionTokens: 100, hitMaxTokens: 1 } }, items },
  };
}

function assistedRetryJob(parent: QualityBenchJob): QualityBenchJob {
  const items: QualityItemResult[] = [
    makeRow("mmlupro-06348", "mmlupro", { ok: true, calculationCount: 2, detail: "parsed C" }),
    makeRow("mmlupro-08617", "mmlupro", { ok: false, calculationCount: 1, carriedDraft: true, answerFallback: false, detail: "parsed D" }),
    makeRow("mmlupro-12026", "mmlupro", { ok: true, carriedDraft: true, answerFallback: true, answerReserve: 4096, detail: "parsed A" }),
  ];
  return {
    ...parent, benchId: "b-assisted-3", startedAt: 1_780_010_000_000, completedAt: 1_780_010_060_000, durationMs: 60_000,
    config: { ...parent.config, profile: "custom", categories: ["mmlupro"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: ["mmlupro-06348", "mmlupro-08617", "mmlupro-12026"], assistedRetry: true, label: "" },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 3, total: 3, message: "Done" },
    results: { overallPct: null, skippedLongSizes: [], itemCount: 3, categories: { mmlupro: { passed: 2, total: 3, scored: 3, pct: 66.7, errors: 0, meanCompletionTokens: 80, hitMaxTokens: 0 } }, items },
  };
}

describe("Assisted MMLU-Pro retry contract & local review annotations", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} }); });

  it("enforces assistedRetry contract, omits field when off/ineligible, and pins only the 5 local review notes", () => {
    const parent = suiteV2ParentJob(), rows = parent.results.items!.filter(qualityRetryable);
    expect(canAssistRetrySelection(rows, ["mmlupro-06348"], true, true)).toBe(true);
    expect(canAssistRetrySelection(rows, ["mmlupro-06348", "tok-rev-01"], true, true)).toBe(false);
    expect(canAssistRetrySelection(rows, ["mmlupro-06348"], true, false)).toBe(false);
    expect(canAssistRetrySelection(rows, ["mmlupro-06348"], false, true)).toBe(false);
    expect(canAssistRetrySelection(rows, [], true, true)).toBe(false);
    expect(buildRetryRequest(parent, ["mmlupro-06348"], true, 18000, "DS41", "", false)).not.toHaveProperty("assistedRetry");
    expect(buildRetryRequest(parent, ["mmlupro-06348", "tok-rev-01"], true, 18000, "DS41", "", true)).not.toHaveProperty("assistedRetry");
    expect(buildRetryRequest(parent, ["mmlupro-06348"], false, 18000, "DS41", "", true)).not.toHaveProperty("assistedRetry");
    const onReq = buildRetryRequest(parent, ["mmlupro-06348", "mmlupro-09987"], true, 18000, "DS41", "diag", true);
    expect(onReq).toMatchObject({ categories: ["mmlupro"], boundedThinking: true, assistedRetry: true, retryItemIds: ["mmlupro-06348", "mmlupro-09987"] });
    expect([...LOCAL_MMLU_PRO_REVIEWS.keys()]).toEqual(LOCAL_FIVE);
    expect([localMmluProReview("mmlupro-06348", 2, "mmlupro")?.confidence, localMmluProReview("mmlupro-09987", 2, "mmlupro")?.confidence, localMmluProReview("mmlupro-06355", 2, "mmlupro")?.confidence, localMmluProReview("mmlupro-11168", 2, "mmlupro")?.confidence]).toEqual(["high", "medium", "unconfirmed", "unconfirmed"]);
    expect([localMmluProReview("mmlupro-06348", 1, "mmlupro"), localMmluProReview("mmlupro-06348", 2, "mmlu"), localMmluProReview("mmlupro-12026", 2, "mmlupro")]).toEqual([null, null, null]);
    expect([MMLU_PRO_CLEAN_FLAGS.size, evaluateMmluProClean(parent)?.retained, qualityReviewReason("mmlupro-08617", 2), qualityAudit(parent.results.items, 2)?.excluded]).toEqual([33, 267, "rootPairs", 5]);
  });

  it("keeps assisted retry opt-in & gated to bounded MMLU-Pro on ds41-fast >=64k, clears on switch, and shows local annotations", async () => {
    const parent = suiteV2ParentJob();
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    vi.mocked(startQualityBench).mockResolvedValue({ ...assistedRetryJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openLatest(container);
    expect(container.textContent).toContain("Flagged for review · The question asks for a single count of positive roots");
    expect(container.textContent).toContain("Local review note · Actual vs possible positive roots (Descartes) · High confidence");
    expect(container.textContent).toContain("Local review note · Ambiguous anatomy reference/distractors · Unconfirmed");
    expect(container.textContent).toContain("Local review note · Broad vs specific Book X reading · Unconfirmed");
    await act(async () => btn(container, "Retry failed items").click());
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const toggle = panel.querySelector('input[data-testid="assisted-retry-toggle"]') as HTMLInputElement;
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(panel.textContent).toContain("Multiple true choices (mother-to-daughter also possible)");
    expect(panel.textContent).toContain("Rounding leaves no exact option pair");
    await act(async () => (panel.querySelector('input[aria-label="Select tok-rev-01"]') as HTMLInputElement).click());
    expect([toggle.checked, toggle.disabled]).toEqual([false, false]);
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(true);
    expect(btn(panel, "Run assisted retry (1)")).toBeTruthy();
    await act(async () => (panel.querySelectorAll('.q-retry__policy input[type="radio"]')[1] as HTMLInputElement).click());
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    await act(async () => (panel.querySelectorAll('.q-retry__policy input[type="radio"]')[0] as HTMLInputElement).click());
    expect([toggle.checked, toggle.disabled]).toEqual([false, false]);
    await act(async () => toggle.click());
    await act(async () => btn(panel, "Run assisted retry (1)").click());
    expect(startQualityBench).toHaveBeenCalledWith("s1", { port: 18000, categories: ["mmlupro"], retryOf: "b-v2-parent", retryItemIds: ["mmlupro-12026"], boundedThinking: true, assistedRetry: true, concurrency: 4, label: "", modelId: "DS41" });
    await act(async () => root.unmount());

    const v1 = suiteV2ParentJob(1);
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: v1, history: [v1], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(v1);
    const lowCtx = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={32768} engine="ds41-fast" />);
    await flush();
    await openLatest(lowCtx.container);
    expect(lowCtx.container.textContent).not.toContain("Local review note");
    await act(async () => btn(lowCtx.container, "Retry failed items").click());
    expect((lowCtx.container.querySelector('input[data-testid="assisted-retry-toggle"]') as HTMLInputElement).disabled).toBe(true);
    await act(async () => lowCtx.root.unmount());
  });

  it("labels assisted diagnostic results, counts/use, history and zh-CN while preserving legacy saved retries", async () => {
    const parent = suiteV2ParentJob(), assisted = assistedRetryJob(parent);
    expect(isAssistedRetryJob(assisted)).toBe(true);
    expect(summarizeRetryComparison(assisted, parent)).toMatchObject({ recovered: 2, stillMissed: 1, calculations: 3, itemsWithCalculations: 2, carriedDrafts: 2 });
    expect(qualityHistoryRow(assisted)).toMatchObject({ label: "Assisted diagnostic", headline: "2/3", comparable: false });
    expect(qualityHistoryRow(assisted).detail).toContain("Assisted diagnostic");
    const legacy: QualityBenchJob = { ...assisted, benchId: "b-legacy", config: { ...assisted.config, assistedRetry: undefined }, results: { ...assisted.results, items: [makeRow("mmlupro-06348", "mmlupro", { ok: true })] } };
    expect(isAssistedRetryJob(legacy)).toBe(false);
    expect(summarizeRetryComparison(legacy, parent)).toMatchObject({ calculations: 0, itemsWithCalculations: 0, carriedDrafts: 0 });
    expect(qualityHistoryRow(legacy).detail).not.toContain("Assisted diagnostic");

    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: assisted, history: [assisted, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === assisted.benchId ? assisted : parent));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await openHistoryRow(container, 0); await flush();
    for (const s of ["Assisted diagnostic", "Diagnostic assisted MMLU-Pro retry", "Calculations32 items", "Carried notes2/3", "2 calculations", "1 calculation · carried prior notes", "Used the direct answer reserve (4096 tokens) · carried prior notes", "Local review note · Multiple true choices"]) {
      expect(container.textContent).toContain(s);
    }
    try {
      await act(() => setLocale("zh-CN"));
      for (const s of ["辅助诊断", "计算次数", "带入笔记", "已带入前序笔记", "本地复核备注 · 多个正确选项（母传女亦可能） · 高置信度"]) expect(container.textContent).toContain(s);
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());
  });

  it("displays per-item calcDiagnostics outcomes, mixed rejections, reasoning counts without raw text, legacy rows and zh-CN", async () => {
    const parent = suiteV2ParentJob();
    const extraIds = ALL_300_IDS.filter((id) => !LOCAL_FIVE.includes(id) && id !== "mmlupro-12026").slice(0, 5);
    const [idExecClean, idExecMixed, idInvalid, idFinalClean, idFinalMixed, idNonePlain, idNoneReason, idBlocked, idLegacyCount, idLegacyBare, idExecNoCount] = [...LOCAL_FIVE, "mmlupro-12026", ...extraIds];
    const items: QualityItemResult[] = [
      makeRow(idExecClean, "mmlupro", { ok: true, calculationCount: 2, calcDiagnostics: { outcome: "executed", seen: 2, rejected: 0 }, detail: "parsed C" }),
      makeRow(idExecMixed, "mmlupro", { ok: false, calculationCount: 2, carriedDraft: true, calcDiagnostics: { outcome: "executed", seen: 3, rejected: 1 }, detail: "parsed D" }),
      makeRow(idInvalid, "mmlupro", { ok: false, calcDiagnostics: { outcome: "invalid", seen: 2, rejected: 2, reasoningSeen: 0 }, detail: "parsed B" }),
      makeRow(idFinalClean, "mmlupro", { ok: true, calcDiagnostics: { outcome: "final", seen: 1, rejected: 0 }, detail: "parsed A" }),
      makeRow(idFinalMixed, "mmlupro", { ok: true, calcDiagnostics: { outcome: "final", seen: 3, rejected: 1 }, detail: "parsed E" }),
      makeRow(idNonePlain, "mmlupro", { ok: true, calcDiagnostics: { outcome: "none", seen: 0, rejected: 0 }, detail: "parsed A" }),
      makeRow(idNoneReason, "mmlupro", { ok: false, reasoning: "PRIVATE_REASONING_CALC_SECRET", calcDiagnostics: { outcome: "none", seen: 0, rejected: 0, reasoningSeen: 2 }, detail: "parsed F" }),
      makeRow(idBlocked, "mmlupro", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", reasoning: "PRIVATE_BLOCKED_CALC_SECRET", calcDiagnostics: { outcome: "blocked", seen: 0, rejected: 0, reasoningSeen: 1 }, detail: "no 'Answer:' line" }),
      makeRow(idLegacyCount, "mmlupro", { ok: true, calculationCount: 1, detail: "parsed B" }),
      makeRow(idLegacyBare, "mmlupro", { ok: true, detail: "parsed C" }),
      makeRow(idExecNoCount, "mmlupro", { ok: true, calcDiagnostics: { outcome: "executed", seen: 2, rejected: 1 }, detail: "parsed G" }),
    ];
    const diagJob: QualityBenchJob = {
      ...assistedRetryJob(parent), benchId: "b-assisted-diag",
      config: { ...assistedRetryJob(parent).config, retryItemIds: items.map((r) => r.id) },
      results: { overallPct: null, skippedLongSizes: [], itemCount: items.length, categories: { mmlupro: { passed: 7, total: items.length, scored: 10, pct: 70, errors: 0, truncated: 1, meanCompletionTokens: 80, hitMaxTokens: 1 } }, items },
    };
    expect([normalizeCalcDiagnostics(undefined), normalizeCalcDiagnostics({ outcome: "unknown", seen: 1, rejected: 0 }), normalizeCalcDiagnostics({ outcome: "none", seen: 0 })]).toEqual([null, null, null]);
    expect(summarizeRetryComparison(diagJob, parent)).toMatchObject({ calculations: 5, itemsWithCalculations: 3 });

    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: diagJob, history: [diagJob, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === diagJob.benchId ? diagJob : parent));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await openHistoryRow(container, 0); await flush();
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const rowText = (id: string) => [...panel.querySelectorAll(".q-retry__list tbody tr")].find((tr) => tr.querySelector("td")?.textContent === id)?.textContent ?? "";
    expect(panel.textContent).toContain("Calculations53 items");
    expect(rowText(idExecClean)).toContain("2 calculations");
    expect(rowText(idExecClean)).not.toContain("rejected");
    expect(rowText(idExecMixed)).toContain("2 calculations (1 rejected) · carried prior notes");
    expect(rowText(idInvalid)).toContain("calculator not run (2 CALC lines rejected)");
    expect(rowText(idInvalid)).not.toContain("reasoning");
    expect(rowText(idFinalClean)).toContain("calculator skipped, final answer kept (1 CALC line)");
    expect(rowText(idFinalMixed)).toContain("calculator skipped, final answer kept (3 CALC lines, 1 rejected)");
    expect(rowText(idNonePlain)).toContain("no calculator request");
    expect(rowText(idNonePlain)).not.toContain("reasoning");
    expect(rowText(idNoneReason)).toContain("no calculator request · 2 CALC markers in reasoning (not run)");
    expect(rowText(idBlocked)).toContain("calculator blocked, first reply unusable · 1 CALC marker in reasoning (not run)");
    expect(panel.textContent).not.toContain("PRIVATE_REASONING_CALC_SECRET");
    expect(panel.textContent).not.toContain("PRIVATE_BLOCKED_CALC_SECRET");
    expect(rowText(idLegacyCount)).toContain("1 calculation");
    expect(rowText(idLegacyBare)).not.toContain("calculator");
    expect(rowText(idExecNoCount)).toContain("calculator ran (1 rejected)");
    expect(panel.textContent).not.toContain("0 calculation");
    try {
      await act(() => setLocale("zh-CN"));
      for (const s of ["2 次计算（1 条被拒）", "未运行计算器（2 条 CALC 行被拒）", "跳过计算器，已采用最终答案（3 条 CALC 行，1 条被拒）", "未请求计算器", "推理中含 2 处 CALC 标记（未执行）", "计算器未启用，首次回复不可用"]) expect(panel.textContent).toContain(s);
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());
  });

  it("gates opt-in requireCalculator to eligible assisted MMLU-Pro retries, clears on exit/ineligibility, and prevents leaks", async () => {
    const parent = suiteV2ParentJob();
    for (const args of [[["mmlupro-06348"], true, false, true], [["mmlupro-06348"], false, true, true], [["mmlupro-06348", "tok-rev-01"], true, true, true], [["mmlupro-06348"], true, true, false]] as const) {
      expect(buildRetryRequest(parent, args[0], args[1], 18000, "DS41", "", args[2], args[3])).not.toHaveProperty("requireCalculator");
    }
    expect(buildRetryRequest(parent, ["mmlupro-06348"], true, 18000, "DS41", "", true, true)).toMatchObject({ assistedRetry: true, requireCalculator: true });

    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    vi.mocked(startQualityBench).mockResolvedValue({ ...assistedRetryJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openLatest(container);
    await act(async () => btn(container, "Retry failed items").click());
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const assistToggle = () => panel.querySelector('input[data-testid="assisted-retry-toggle"]') as HTMLInputElement;
    const reqToggle = () => panel.querySelector('input[data-testid="require-calculator-toggle"]') as HTMLInputElement | null;
    const tokBox = () => panel.querySelector('input[aria-label="Select tok-rev-01"]') as HTMLInputElement;
    const policyRadio = (i: number) => panel.querySelectorAll('.q-retry__policy input[type="radio"]')[i] as HTMLInputElement;
    expect(reqToggle()).toBeNull();
    await act(async () => tokBox().click());
    expect(reqToggle()).toBeNull();
    await act(async () => assistToggle().click());
    const hintId = reqToggle()!.getAttribute("aria-describedby");
    expect([reqToggle()!.checked, Boolean(hintId && panel.querySelector(`[id="${hintId}"]`)?.textContent?.includes("request a calculation before answering"))]).toEqual([false, true]);
    await act(async () => reqToggle()!.click());
    expect([reqToggle()!.checked, Boolean(btn(panel, "Run calculator-required retry (1)"))]).toEqual([true, true]);
    await act(async () => assistToggle().click());
    expect(reqToggle()).toBeNull();
    await act(async () => assistToggle().click());
    expect(reqToggle()!.checked).toBe(false);
    await act(async () => reqToggle()!.click());
    await act(async () => tokBox().click());
    expect([assistToggle().checked, assistToggle().disabled, reqToggle()]).toEqual([false, true, null]);
    await act(async () => tokBox().click());
    await act(async () => assistToggle().click());
    expect(reqToggle()!.checked).toBe(false);
    await act(async () => reqToggle()!.click());
    await act(async () => policyRadio(1).click());
    expect([assistToggle().checked, reqToggle()]).toEqual([false, null]);
    await act(async () => policyRadio(0).click());
    await act(async () => assistToggle().click());
    expect(reqToggle()!.checked).toBe(false);
    await act(async () => reqToggle()!.click());
    await act(async () => btn(panel, "Run calculator-required retry (1)").click());
    expect(startQualityBench).toHaveBeenCalledWith("s1", { port: 18000, categories: ["mmlupro"], retryOf: "b-v2-parent", retryItemIds: ["mmlupro-12026"], boundedThinking: true, assistedRetry: true, requireCalculator: true, concurrency: 4, label: "", modelId: "DS41" });
    await act(async () => root.unmount());
  });

  it("distinguishes required vs optional mode in history/results/comparison, labels unmet protocol separately from outages/cutoffs, and supports zh-CN", async () => {
    const parent = suiteV2ParentJob(), optAssisted = assistedRetryJob(parent);
    const [idPass, idWrong, idUnmetFinal, idUnmetInvalid, idErr, idCutoff] = [...LOCAL_FIVE, "mmlupro-12026"];
    const items: QualityItemResult[] = [
      makeRow(idPass, "mmlupro", { ok: true, calculationCount: 2, calcDiagnostics: { outcome: "executed", seen: 2, rejected: 0 }, detail: "parsed A" }),
      makeRow(idWrong, "mmlupro", { ok: false, calculationCount: 1, calcDiagnostics: { outcome: "executed", seen: 1, rejected: 0 }, detail: "parsed D" }),
      makeRow(idUnmetFinal, "mmlupro", { ok: false, calculatorRequiredUnmet: true, calcDiagnostics: { outcome: "final", seen: 1, rejected: 0 }, detail: "parsed B" }),
      makeRow(idUnmetInvalid, "mmlupro", { ok: false, calculatorRequiredUnmet: true, calcDiagnostics: { outcome: "invalid", seen: 2, rejected: 2 }, detail: "no 'Answer:' line" }),
      makeRow(idErr, "mmlupro", { ok: false, finishReason: null, error: "Timed out after 60s", excerpt: "", detail: null }),
      makeRow(idCutoff, "mmlupro", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", calcDiagnostics: { outcome: "blocked", seen: 0, rejected: 0 }, detail: "no 'Answer:' line" }),
    ];
    const reqJob: QualityBenchJob = {
      ...optAssisted, benchId: "b-assisted-req", config: { ...optAssisted.config, retryItemIds: items.map((r) => r.id), requireCalculator: true },
      results: { overallPct: null, skippedLongSizes: [], itemCount: items.length, categories: { mmlupro: { passed: 1, total: items.length, scored: 4, pct: 25, errors: 1, truncated: 1, meanCompletionTokens: 80, hitMaxTokens: 1 } }, items },
    };
    expect([isRequiredCalcRetryJob(optAssisted), isRequiredCalcRetryJob(reqJob), isRequiredCalcRetryJob({ ...reqJob, config: { ...reqJob.config, assistedRetry: undefined } })]).toEqual([false, true, false]);
    expect(qualityHistoryRow(optAssisted).detail).toContain("optional calculator");
    expect(qualityHistoryRow(reqJob)).toMatchObject({ label: "Assisted diagnostic · require calculator", headline: "1/6", comparable: false });
    expect(qualityHistoryRow(reqJob).detail).toContain("require calculator");
    expect(summarizeRetryComparison(reqJob, parent)).toMatchObject({ recovered: 1, stillMissed: 3, cutoffs: 1, errors: 1, calculatorUnmet: 2 });

    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: reqJob, history: [reqJob, optAssisted, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === reqJob.benchId ? reqJob : parent));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await openHistoryRow(container, 0); await flush();
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const rowText = (id: string) => [...panel.querySelectorAll(".q-retry__list tbody tr")].find((tr) => tr.querySelector("td")?.textContent === id)?.textContent ?? "";
    expect([panel.textContent?.includes("Calculator required"), panel.textContent?.includes("Skipped calculator2"), container.textContent?.includes("optional calculator")]).toEqual([true, true, true]);
    expect([rowText(idPass).includes("PassRecovered"), rowText(idWrong).includes("WrongStill missed") && !rowText(idWrong).includes("Skipped calculator")]).toEqual([true, true]);
    expect(rowText(idUnmetFinal)).toContain("Skipped calculatorStill missed");
    expect(rowText(idUnmetFinal)).toContain("Calculation required · answered early, calculator not run (1 CALC line)");
    expect(rowText(idUnmetFinal)).not.toContain("final answer kept");
    expect(rowText(idUnmetInvalid)).toContain("Calculation required · calculator not run (2 CALC lines rejected)");
    expect([rowText(idErr).includes("ErrorError") && !rowText(idErr).includes("Skipped calculator"), rowText(idCutoff).includes("Answerless cutoffCutoff") && !rowText(idCutoff).includes("Skipped calculator")]).toEqual([true, true]);
    const itemTr = [...container.querySelectorAll("details table tbody tr")].find((tr) => tr.querySelector("td")?.textContent === idUnmetFinal);
    expect([itemTr?.querySelectorAll("td")[1]?.textContent, itemTr?.querySelectorAll("td")[1]?.getAttribute("title"), itemTr?.textContent?.includes("Calculation required"), itemTr?.textContent?.includes("answered early, calculator not run (1 CALC line)"), itemTr?.textContent?.includes("final answer kept")]).toEqual(["✗", "Calculation required before answering. Counted as a miss.", true, true, false]);
    try {
      await act(() => setLocale("zh-CN"));
      for (const s of ["必用计算器", "未用计算器", "要求计算", "提前作答，未运行计算器（1 条 CALC 行）", "可选计算器"]) expect(container.textContent).toContain(s);
      expect(container.textContent).not.toContain("已采用最终答案");
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());
  });
});

function parentJob(): QualityBenchJob {
  const items: QualityItemResult[] = [
    makeRow("tok-rev-01", "tokenizer", { ok: false, reply: "bad", detail: "wrong" }),
    makeRow("mmlupro-00001", "mmlupro", { ok: false, reply: "Answer: B", excerpt: "Answer: B", detail: "parsed B" }),
    makeRow("mmlupro-12026", "mmlupro", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", detail: "no 'Answer:' line" }),
  ];
  return {
    benchId: "b-parent", sparkId: "s1", status: "completed", startedAt: 1_780_000_000_000, completedAt: 1_780_001_000_000, durationMs: 1_000_000, error: null,
    engine: { probedAt: 1, capabilities: null, record: { backend: "ds41-fast", modelId: "DS41", contextLength: 1048576 } as NonNullable<QualityBenchJob["engine"]>["record"] },
    config: { port: 18000, modelId: "DS41", contextLength: 1048576, suiteVersion: 2, scoringVersion: 7, profile: "full", categories: ["tokenizer", "mmlupro"], longSizes: [], longItems: 3, concurrency: 4, label: "parent" },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" },
    results: { overallPct: 50, skippedLongSizes: [], itemCount: items.length, categories: { tokenizer: { passed: 0, total: 1, scored: 1, pct: 0, errors: 0, meanCompletionTokens: 10, hitMaxTokens: 0 }, mmlupro: { passed: 0, total: 2, scored: 1, pct: 0, errors: 0, truncated: 1, budgetLimited: true, meanCompletionTokens: 100, hitMaxTokens: 1 } }, items },
  };
}

function verifyJob(parent: QualityBenchJob, label = ""): QualityBenchJob {
  const items: QualityItemResult[] = [
    makeRow("mmlupro-00001", "mmlupro", { ok: true, detail: "parsed A" }),
    makeRow("mmlupro-12026", "mmlupro", { ok: false, detail: "parsed C" }),
  ];
  return {
    ...parent, benchId: "b-verify-2", startedAt: 1_780_010_000_000, completedAt: 1_780_010_060_000, durationMs: 60_000,
    config: { ...parent.config, profile: "custom", categories: ["mmlupro"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: ["mmlupro-00001", "mmlupro-12026"], verifyReasoning: true, label },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: 2, total: 2, message: "Done" },
    results: { overallPct: null, skippedLongSizes: [], itemCount: 2, categories: { mmlupro: { passed: 1, total: 2, scored: 2, pct: 50, errors: 0, meanCompletionTokens: 80, hitMaxTokens: 0 } }, items },
  };
}

describe("Verify reasoning diagnostic MMLU-Pro retry", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} }); });

  it("enforces verifyReasoning request contract and mutual exclusion in buildRetryRequest", () => {
    const parent = parentJob();
    for (const args of [
      [["mmlupro-00001"], true, false, false, false],
      [["mmlupro-00001"], false, false, false, true],
      [["mmlupro-00001", "tok-rev-01"], true, false, false, true],
      [["mmlupro-00001"], true, true, false, true],
      [["mmlupro-00001"], true, false, true, true],
    ] as const) {
      const req = buildRetryRequest(parent, args[0], args[1], 18000, "DS41", "", args[2], args[3], args[4]);
      expect(req).not.toHaveProperty("verifyReasoning");
    }
    const valid = buildRetryRequest(parent, ["mmlupro-00001"], true, 18000, "DS41", "check", false, false, true);
    expect(valid).toMatchObject({ categories: ["mmlupro"], boundedThinking: true, verifyReasoning: true, retryItemIds: ["mmlupro-00001"], label: "check" });
    expect(valid).not.toHaveProperty("assistedRetry");
    expect(valid).not.toHaveProperty("requireCalculator");
  });

  it("gates verifyReasoning to bounded MMLU-Pro, keeps it mutually exclusive with assisted/calc, and clears stale state", async () => {
    const parent = parentJob();
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    vi.mocked(startQualityBench).mockResolvedValue({ ...verifyJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openLatest(container);
    await act(async () => btn(container, "Retry failed items").click());
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const assistToggle = () => panel.querySelector('input[data-testid="assisted-retry-toggle"]') as HTMLInputElement;
    const reqToggle = () => panel.querySelector('input[data-testid="require-calculator-toggle"]') as HTMLInputElement | null;
    const verifyToggle = () => panel.querySelector('input[data-testid="verify-reasoning-toggle"]') as HTMLInputElement;
    const tokBox = () => panel.querySelector('input[aria-label="Select tok-rev-01"]') as HTMLInputElement;
    const policyRadio = (i: number) => panel.querySelectorAll('.q-retry__policy input[type="radio"]')[i] as HTMLInputElement;

    // Off & disabled on mixed initial preset (tokenizer + mmlupro); explanation attached via aria-describedby.
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, true]);
    const hintId = verifyToggle().getAttribute("aria-describedby");
    expect(Boolean(hintId && panel.querySelector(`[id="${hintId}"]`)?.textContent?.includes("MMLU-Pro"))).toBe(true);

    // Deselect tokenizer -> eligible; mutual exclusion with assisted + requireCalculator works in both directions.
    await act(async () => tokBox().click());
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, false]);
    await act(async () => assistToggle().click());
    await act(async () => reqToggle()!.click());
    expect([assistToggle().checked, reqToggle()!.checked, verifyToggle().checked]).toEqual([true, true, false]);
    await act(async () => verifyToggle().click());
    expect([verifyToggle().checked, assistToggle().checked, reqToggle()]).toEqual([true, false, null]);
    expect(btn(panel, "Run verify-reasoning retry (1)")).toBeTruthy();
    await act(async () => assistToggle().click());
    expect([assistToggle().checked, verifyToggle().checked]).toEqual([true, false]);
    await act(async () => verifyToggle().click());
    expect([verifyToggle().checked, assistToggle().checked]).toEqual([true, false]);

    // Eligibility changes clear verifyReasoning without stale re-check on return.
    await act(async () => tokBox().click());
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, true]);
    await act(async () => tokBox().click());
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, false]);
    await act(async () => verifyToggle().click());
    await act(async () => policyRadio(1).click());
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, true]);
    await act(async () => policyRadio(0).click());
    expect([verifyToggle().checked, verifyToggle().disabled]).toEqual([false, false]);

    // Submit sends verifyReasoning: true only (no assistedRetry / requireCalculator).
    await act(async () => verifyToggle().click());
    await act(async () => btn(panel, "Run verify-reasoning retry (1)").click());
    expect(startQualityBench).toHaveBeenCalledWith("s1", {
      port: 18000, categories: ["mmlupro"], retryOf: "b-parent", retryItemIds: ["mmlupro-12026"],
      boundedThinking: true, verifyReasoning: true, concurrency: 4, label: "", modelId: "DS41",
    });
    await act(async () => root.unmount());

    // Low context (<64k) keeps toggle disabled.
    const lowCtx = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={32768} engine="ds41-fast" />);
    await flush();
    await openLatest(lowCtx.container);
    await act(async () => btn(lowCtx.container, "Retry failed items").click());
    expect((lowCtx.container.querySelector('input[data-testid="verify-reasoning-toggle"]') as HTMLInputElement).disabled).toBe(true);
    await act(async () => lowCtx.root.unmount());
  });

  it("distinctly labels verifyReasoning results and history in English and zh-CN without calculator stats", async () => {
    const parent = parentJob();
    const verified = verifyJob(parent);
    const customLabeled = verifyJob(parent, "my-check");
    expect([isVerifyReasoningRetryJob(verified), isVerifyReasoningRetryJob(parent), isVerifyReasoningRetryJob({ ...verified, config: { ...verified.config, assistedRetry: true } })]).toEqual([true, false, false]);
    expect(qualityHistoryRow(verified)).toMatchObject({ label: "Verify reasoning", headline: "1/2", comparable: false });
    expect(qualityHistoryRow(verified).detail).toContain("Verify reasoning");
    expect(qualityHistoryRow(verified).detail).not.toContain("Assisted diagnostic");
    expect(qualityHistoryRow(customLabeled)).toMatchObject({ label: "my-check", comparable: false });
    expect(qualityHistoryRow(customLabeled).detail).toContain("Verify reasoning");

    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: verified, history: [verified, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === verified.benchId ? verified : parent));
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await openHistoryRow(container, 0); await flush();
    expect(container.textContent).toContain("Verify reasoning");
    expect(container.textContent).toContain("Diagnostic bounded MMLU-Pro retry with reasoning verification prompt");
    expect(container.textContent).not.toContain("Assisted diagnostic");
    expect(container.textContent).not.toContain("Calculations");
    try {
      await act(() => setLocale("zh-CN"));
      expect(container.textContent).toContain("核验推理");
      expect(container.textContent).toContain("诊断用限额思考 MMLU-Pro 核验推理重试");
    } finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());
  });
});

const REC_HINT_MAP: Record<string, RetryHint> = { "mmlupro-00079": "verify", "mmlupro-00150": "required", "mmlupro-00190": "optional", "mmlupro-00205": "review", "mmlupro-00259": "review", "mmlupro-00353": "verify", "mmlupro-00758": "verify", "mmlupro-06348": "required" };
const setSelect = (el: HTMLSelectElement, val: string) => act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, val); el.dispatchEvent(new Event("change", { bubbles: true })); });
const tickPoll = async (ms = 1000) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await flush(); };
function recParentJob(suiteVersion = 2): QualityBenchJob {
  const fails = new Map<string, Partial<QualityItemResult>>([
    ["mmlupro-00079", { ok: false, reply: "Answer: B", detail: "parsed B" }], ["mmlupro-00150", { ok: false, reply: "Answer: C", detail: "parsed C" }],
    ["mmlupro-00190", { ok: false, reply: "Answer: D", detail: "parsed D" }], ["mmlupro-00205", { ok: false, reply: "Answer: E", detail: "parsed E" }],
    ["mmlupro-00237", { ok: false, reply: "Answer: F", detail: "parsed F" }], ["mmlupro-00353", { ok: false, reply: "Answer: B", detail: "parsed B" }],
    ["mmlupro-00758", { ok: false, reply: "Answer: B", detail: "parsed B" }], ["mmlupro-06348", { ok: false, reply: "Answer: B", detail: "parsed B" }],
    ["mmlupro-00259", { ok: false, finishReason: null, error: "Timed out after 60s", excerpt: "", detail: null }],
    ["mmlupro-12026", { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", detail: "no 'Answer:' line" }],
  ]);
  const items: QualityItemResult[] = [makeRow("tok-rev-01", "tokenizer", { ok: false, reply: "bad", detail: "wrong" }), ...ALL_300_IDS.map((id) => makeRow(id, "mmlupro", fails.get(id) ?? {}))];
  return { ...suiteV2ParentJob(suiteVersion), benchId: "b-rec-parent", progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" }, results: { overallPct: 90, skippedLongSizes: [], itemCount: items.length, categories: { tokenizer: { passed: 0, total: 1, scored: 1, pct: 0, errors: 0, meanCompletionTokens: 10, hitMaxTokens: 0 }, mmlupro: { passed: 290, total: 300, scored: 298, pct: 97.3, errors: 1, truncated: 1, budgetLimited: true, meanCompletionTokens: 100, hitMaxTokens: 1 } }, items } };
}
const jobFromReq = (parent: QualityBenchJob, benchId: string, req: StartQualityBenchRequest, status: QualityBenchJob["status"]): QualityBenchJob => ({
  ...parent, benchId, status, startedAt: 1_780_020_000_000, completedAt: status === "running" ? null : 1_780_020_050_000, durationMs: 50_000,
  config: { ...parent.config, profile: "custom", categories: req.categories, boundedThinking: req.boundedThinking, retryOf: req.retryOf, retryItemIds: req.retryItemIds, assistedRetry: req.assistedRetry, requireCalculator: req.requireCalculator, verifyReasoning: req.verifyReasoning, label: req.label ?? "" },
  progress: { currentCategory: status === "running" ? "mmlupro" : null, categoryDone: 0, categoryTotal: req.retryItemIds?.length ?? 0, done: status === "running" ? 0 : (req.retryItemIds?.length ?? 0), total: req.retryItemIds?.length ?? 0, message: status },
  results: { overallPct: null, skippedLongSizes: [], itemCount: req.retryItemIds?.length ?? 0, categories: {}, items: (req.retryItemIds ?? []).map((id) => makeRow(id, "mmlupro", { ok: true })) },
});

describe("Recommended MMLU-Pro retries & sequential queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} });
    vi.mocked(retryHint).mockImplementation((id: string) => REC_HINT_MAP[id] ?? null);
  });

  it("gates eligibility, classifies groups/flags/recoveries from sibling GETs, keeps manual defaults, supports overrides and zh-CN", async () => {
    const parent = recParentJob();
    const sibSummary: QualityBenchJob = { ...jobFromReq(parent, "b-sib-verify", { categories: ["mmlupro"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: ["mmlupro-00353", "mmlupro-00079"], verifyReasoning: true }, "completed"), results: { overallPct: null, skippedLongSizes: [], itemCount: 2, categories: {} } };
    const sibDetail: QualityBenchJob = { ...sibSummary, results: { overallPct: null, skippedLongSizes: [], itemCount: 2, categories: {}, items: [makeRow("mmlupro-00353", "mmlupro", { ok: true }), makeRow("mmlupro-00079", "mmlupro", { ok: true, error: "err" })] } };
    const ignored = [{ ...sibSummary, benchId: "b-sib-fail", status: "failed" as const }, { ...sibSummary, benchId: "b-sib-other", config: { ...sibSummary.config, retryOf: "b-other" } }, { ...sibSummary, benchId: "b-sib-v1", config: { ...sibSummary.config, suiteVersion: 1 } }];
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: null, history: [sibSummary, ...ignored, parent], defaults });
    vi.mocked(getQualityBench).mockImplementation(async (_s, id) => (id === parent.benchId ? parent : sibDetail));

    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
    await openLatest(container);
    vi.mocked(listQualityBench).mockClear();
    vi.mocked(getQualityBench).mockClear();
    await act(async () => btn(container, "Retry failed items").click());
    expect([(container.querySelector('input[data-testid="verify-reasoning-toggle"]') as HTMLInputElement).checked, vi.mocked(listQualityBench).mock.calls.length, vi.mocked(getQualityBench).mock.calls.length]).toEqual([false, 0, 0]);
    await act(async () => btn(container, "Recommended retries").click());
    await flush(); await flush();
    expect(vi.mocked(listQualityBench).mock.calls).toEqual([["s1", 18000, "all", "poll"]]);
    expect([vi.mocked(getQualityBench).mock.calls.length, vi.mocked(getQualityBench).mock.calls[0]]).toEqual([1, ["s1", "b-sib-verify"]]);
    const panel = container.querySelector(".q-retry") as HTMLElement;
    const rowText = (id: string) => [...panel.querySelectorAll("tbody tr")].find((tr) => tr.querySelector("td")?.textContent === id)?.textContent ?? "";
    const rowMode = (id: string) => (panel.querySelector(`select[aria-label="Retry mode for ${id}"]`) as HTMLSelectElement).value;
    expect(panel.textContent).toContain("1 failed item in another category is not listed here");
    expect([rowMode("mmlupro-00259"), rowMode("mmlupro-12026"), rowMode("mmlupro-00079"), rowMode("mmlupro-00150"), rowMode("mmlupro-00190")]).toEqual(["standard", "standard", "verify", "required", "optional"]);
    expect([rowMode("mmlupro-00205"), rowMode("mmlupro-00237"), rowMode("mmlupro-00353"), rowMode("mmlupro-00758"), rowMode("mmlupro-06348")]).toEqual(["skip", "skip", "skip", "skip", "skip"]);
    for (const [id, text] of [["mmlupro-00758", "Verify reasoning"], ["mmlupro-00758", "MMLU-Pro-Clean v1.3.1 · Ambiguous"], ["mmlupro-06348", "Assisted (calc required)"], ["mmlupro-06348", "Local review note · Multiple true choices"], ["mmlupro-00353", "Recovered in Verify reasoning"], ["mmlupro-00259", "Request error. Try standard retry first."], ["mmlupro-12026", "Cut off before answering"], ["mmlupro-00205", "Review only. No clear retry benefit."], ["mmlupro-00237", "No static hint for this item."]]) expect(rowText(id)).toContain(text);
    await setSelect(panel.querySelector('select[aria-label="Retry mode for mmlupro-00758"]') as HTMLSelectElement, "verify");
    await setSelect(panel.querySelector('select[aria-label="Retry mode for mmlupro-00190"]') as HTMLSelectElement, "skip");
    expect([rowMode("mmlupro-00758"), rowMode("mmlupro-00190"), rowText("mmlupro-00758").includes("Changed")]).toEqual(["verify", "skip", true]);
    await act(async () => btn(panel, "Reset changes").click());
    expect([rowMode("mmlupro-00758"), rowMode("mmlupro-00190")]).toEqual(["skip", "optional"]);
    try { await act(() => setLocale("zh-CN")); expect([panel.textContent?.includes("运行推荐重试"), panel.textContent?.includes("已在核验推理中恢复")]).toEqual([true, true]); }
    finally { await act(() => setLocale("en")); }
    await act(async () => root.unmount());

    vi.mocked(retryHint).mockClear();
    for (const cfg of [{ job: recParentJob(1), engine: "ds41-fast", ctx: 1048576, remote: null }, { job: parent, engine: "vllm", ctx: 1048576, remote: null }, { job: parent, engine: "ds41-fast", ctx: 32768, remote: null }, { job: parent, engine: "ds41-fast", ctx: 1048576, remote: { host: "10.0.0.9", port: 18000, tls: false } }]) {
      vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: null, history: [cfg.job], defaults });
      vi.mocked(getQualityBench).mockResolvedValue(cfg.job);
      const r = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={cfg.ctx} engine={cfg.engine} remoteTarget={cfg.remote} />);
      await flush(); await openLatest(r.container); await act(async () => btn(r.container, "Retry failed items").click());
      expect(btn(r.container, "Recommended retries")).toBeUndefined();
      await act(async () => r.root.unmount());
    }
    expect(retryHint).not.toHaveBeenCalled();
  });

  it("blocks run while idle/loading/rechecking/returning from manual or disconnected, clears loading on error, and requires opt-in for degraded history", async () => {
    const parent = recParentJob();
    const sibSummary: QualityBenchJob = { ...jobFromReq(parent, "b-sib-p", { categories: ["mmlupro"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: ["mmlupro-00079"] }, "completed"), results: { overallPct: null, skippedLongSizes: [], itemCount: 1, categories: {} } };
    const manySibs = Array.from({ length: MAX_SIBLING_DETAIL_FETCHES + 2 }, (_, i) => ({ ...sibSummary, benchId: `b-sib-${i}` }));
    const getSpy = vi.fn(async (_s: string, id: string) => jobFromReq(parent, id, { categories: ["mmlupro"], boundedThinking: true, retryOf: parent.benchId, retryItemIds: ["mmlupro-00079"] }, "completed"));
    const bounded = await loadSiblingRecoveries("s1", parent, new Set(["mmlupro-00079"]), 18000, async () => ({ active: null, last: parent, history: [...manySibs, parent], defaults }), getSpy);
    expect([bounded.status, getSpy.mock.calls.length, bounded.skippedSiblings, bounded.recoveredById.has("mmlupro-00079")]).toEqual(["partial", MAX_SIBLING_DETAIL_FETCHES, 2, true]);

    const defer = <T,>() => { let resolve!: (v: T) => void, reject!: (e: Error) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
    const d1 = defer<Awaited<ReturnType<typeof listQualityBench>>>(), d2 = defer<Awaited<ReturnType<typeof listQualityBench>>>(), d3 = defer<Awaited<ReturnType<typeof listQualityBench>>>();
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: null, history: [parent], defaults })
      .mockResolvedValueOnce({ active: null, last: null, history: [parent], defaults })
      .mockImplementationOnce(() => d1.promise);
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await openLatest(container); await act(async () => btn(container, "Retry failed items").click());
    await act(async () => btn(container, "Recommended retries").click());
    expect([btn(container, "Run recommended retries").disabled, container.textContent?.includes("Checking earlier retries")]).toEqual([true, true]);
    expect(vi.mocked(listQualityBench).mock.calls[1]).toEqual(["s1", 18000, "all", "poll"]);
    d1.resolve({ active: null, last: null, history: [parent], defaults });
    await flush(); await flush();
    expect(btn(container, "Run recommended retries").disabled).toBe(false);

    // Returning from Manual must disable Run while refreshed history is still pending.
    await act(async () => btn(container, "Manual").click());
    vi.mocked(listQualityBench).mockImplementationOnce(() => d2.promise);
    await act(async () => btn(container, "Recommended retries").click());
    expect([btn(container, "Run recommended retries").disabled, container.textContent?.includes("Checking earlier retries")]).toEqual([true, true]);
    // Partial history (sibling detail fetch fails) requires explicit opt-in.
    vi.mocked(getQualityBench).mockRejectedValueOnce(new Error("detail failed"));
    d2.resolve({ active: null, last: parent, history: [sibSummary, parent], defaults });
    await flush(); await flush();
    expect([container.textContent?.includes("Retry history is incomplete"), btn(container, "Run recommended retries").disabled]).toEqual([true, true]);
    await act(async () => (container.querySelector('input[data-testid="rec-history-opt-in"]') as HTMLInputElement).click());
    expect(btn(container, "Run recommended retries").disabled).toBe(false);

    // Recheck disables Run immediately and clears opt-in; rejection leaves failed state (no sticky loading) and requires opt-in.
    vi.mocked(listQualityBench).mockImplementationOnce(() => d3.promise);
    await act(async () => btn(container, "Recheck history").click());
    expect([btn(container, "Run recommended retries").disabled, container.textContent?.includes("Checking earlier retries")]).toEqual([true, true]);
    d3.reject(new Error("history timeout"));
    await flush(); await flush();
    expect([container.textContent?.includes("Could not load earlier retries (history timeout)"), container.textContent?.includes("Checking earlier retries"), btn(container, "Run recommended retries").disabled]).toEqual([true, false, true]);
    await act(async () => (container.querySelector('input[data-testid="rec-history-opt-in"]') as HTMLInputElement).click());
    expect(btn(container, "Run recommended retries").disabled).toBe(false);

    // Missing parent and disconnected/stale remote runner (no opt-in for disconnected/stale).
    vi.mocked(listQualityBench).mockResolvedValueOnce({ active: null, last: parent, history: [], defaults });
    await act(async () => btn(container, "Recheck history").click()); await flush(); await flush();
    expect([container.textContent?.includes("original run is not in recent history"), btn(container, "Run recommended retries").disabled]).toEqual([true, true]);
    await act(async () => btn(container, "Switch to Manual").click());
    expect(container.querySelector('input[data-testid="verify-reasoning-toggle"]')).toBeTruthy();

    vi.mocked(listQualityBench).mockResolvedValueOnce({ active: null, last: null, history: [parent], defaults, runner: { mode: "remote", id: "sparky", connected: false, stale: true, error: "offline", lastSyncAt: 1 } });
    await act(async () => btn(container, "Recommended retries").click()); await flush(); await flush();
    expect([container.textContent?.includes("Remote runner is disconnected or refreshing history"), btn(container, "Run recommended retries").disabled, container.querySelector('input[data-testid="rec-history-opt-in"]')]).toEqual([true, true, null]);

    // Reconnect on Recheck refreshes poll view & clears panel remoteBlocked without mutating parent runner.
    vi.mocked(listQualityBench).mockResolvedValueOnce({ active: null, last: null, history: [parent], defaults, runner: { mode: "remote", id: "sparky", connected: true, stale: false, error: null, lastSyncAt: 2 } });
    await act(async () => btn(container, "Recheck history").click()); await flush(); await flush();
    expect(vi.mocked(listQualityBench).mock.calls.at(-1)).toEqual(["s1", 18000, "all", "poll"]);
    expect([btn(container, "Run recommended retries").disabled, container.textContent?.includes("Remote runner is disconnected or refreshing history")]).toEqual([false, false]);

    // 503 RUNNER_UNAVAILABLE on poll view blocks without opt-in; stale earlier check cannot overwrite a newer check.
    const dLate = defer<Awaited<ReturnType<typeof listQualityBench>>>();
    const err503 = Object.assign(new Error("Runner unavailable"), { status: 503, code: "RUNNER_UNAVAILABLE" });
    await act(async () => btn(container, "Manual").click());
    vi.mocked(listQualityBench).mockImplementationOnce(() => dLate.promise).mockRejectedValueOnce(err503);
    await act(async () => btn(container, "Recommended retries").click());
    await act(async () => btn(container, "Manual").click());
    await act(async () => btn(container, "Recommended retries").click());
    await flush(); await flush();
    dLate.resolve({ active: null, last: null, history: [parent], defaults, runner: { mode: "remote", id: "sparky", connected: true, stale: false, error: null, lastSyncAt: 3 } });
    await flush(); await flush();
    expect([btn(container, "Run recommended retries").disabled, container.querySelector('input[data-testid="rec-history-opt-in"]'), container.textContent?.includes("Remote runner is disconnected or refreshing history")]).toEqual([true, null, true]);
    await act(async () => root.unmount());

    // Parent polling stays authoritative: a stale recovery result cannot overwrite a newer parent runner disconnect.
    vi.useFakeTimers();
    try {
      const dRec = defer<Awaited<ReturnType<typeof listQualityBench>>>(), okRunner = { mode: "remote" as const, id: "sparky", connected: true, stale: false, error: null, lastSyncAt: 10 };
      vi.mocked(listQualityBench).mockReset().mockResolvedValueOnce({ active: null, last: null, history: [parent], defaults, runner: okRunner }).mockImplementationOnce(() => dRec.promise).mockRejectedValueOnce(err503);
      vi.mocked(getQualityBench).mockReset().mockResolvedValue(parent);
      const auth = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
      await flush(); await openLatest(auth.container);
      await act(async () => btn(auth.container, "Retry failed items").click()); await act(async () => btn(auth.container, "Recommended retries").click());
      await tickPoll(5000);
      expect(auth.container.querySelector('[role="alert"]')?.textContent).toContain("Runner sparky disconnected");
      dRec.resolve({ active: null, last: null, history: [parent], defaults, runner: okRunner }); await flush(); await flush();
      expect([auth.container.querySelector('[role="alert"]')?.textContent?.includes("Runner sparky disconnected"), btn(auth.container, "Run recommended retries").disabled]).toEqual([true, true]);
      await act(async () => auth.root.unmount());
    } finally { vi.useRealTimers(); }
  });

  it("runs selected groups sequentially on confirmed completion only and supports Stop remaining groups", async () => {
    vi.useFakeTimers();
    try {
      const parent = recParentJob(), jobsById = new Map<string, QualityBenchJob>([[parent.benchId, parent]]), started: QualityBenchJob[] = [];
      let seq = 0;
      vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
      vi.mocked(getQualityBench).mockImplementation(async (_s, id) => jobsById.get(id) ?? parent);
      vi.mocked(startQualityBench).mockImplementation(async (_s, req) => { const j = jobFromReq(parent, `b-q-${++seq}`, req, "running"); started.push(j); jobsById.set(j.benchId, j); return j; });

      const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
      await flush(); await openLatest(container); await act(async () => btn(container, "Retry failed items").click()); await act(async () => btn(container, "Recommended retries").click()); await flush(); await flush();
      await act(async () => (container.querySelector('input[data-testid="rec-group-optional"]') as HTMLInputElement).click());
      await act(async () => btn(container, "Run recommended retries").click()); await flush();
      expect(vi.mocked(startQualityBench).mock.calls[0][1]).toMatchObject({ retryOf: "b-rec-parent", boundedThinking: true, categories: ["mmlupro"], retryItemIds: ["mmlupro-00259", "mmlupro-12026"] });
      expect([vi.mocked(startQualityBench).mock.calls.length, vi.mocked(startQualityBench).mock.calls[0][1].verifyReasoning, vi.mocked(startQualityBench).mock.calls[0][1].assistedRetry]).toEqual([1, undefined, undefined]);
      expect([container.textContent?.includes("Recommended retry queue · 0/3"), container.textContent?.includes("Keep this page open"), container.textContent?.includes("active job keeps running"), container.textContent?.includes("Retry scores stay separate"), !container.textContent?.includes("Sparky")]).toEqual([true, true, true, true, true]);

      await tickPoll();
      expect(startQualityBench).toHaveBeenCalledTimes(1);
      jobsById.set(started[0].benchId, { ...started[0], status: "completed", completedAt: 2 });
      await tickPoll();
      expect(vi.mocked(startQualityBench).mock.calls[1][1]).toMatchObject({ retryOf: "b-rec-parent", boundedThinking: true, verifyReasoning: true, retryItemIds: ["mmlupro-00079", "mmlupro-00353"] });
      expect(vi.mocked(startQualityBench).mock.calls[1][1].assistedRetry).toBeUndefined();

      jobsById.set(started[1].benchId, { ...started[1], status: "completed", completedAt: 3 });
      await tickPoll();
      expect(vi.mocked(startQualityBench).mock.calls[2][1]).toMatchObject({ retryOf: "b-rec-parent", boundedThinking: true, assistedRetry: true, requireCalculator: true, retryItemIds: ["mmlupro-00150"] });
      expect(vi.mocked(startQualityBench).mock.calls[2][1].verifyReasoning).toBeUndefined();

      jobsById.set(started[2].benchId, { ...started[2], status: "completed", completedAt: 4 });
      await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, container.textContent?.includes("Recommended retry queue · 3/3")]).toEqual([3, true]);
      await act(async () => root.unmount());

      vi.mocked(startQualityBench).mockClear(); seq = 0; started.length = 0;
      const run2 = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
      await flush(); await openLatest(run2.container); await act(async () => btn(run2.container, "Retry failed items").click()); await act(async () => btn(run2.container, "Recommended retries").click()); await flush(); await flush();
      await act(async () => btn(run2.container, "Run recommended retries").click()); await flush();
      await act(async () => btn(run2.container, "Stop remaining groups").click());
      jobsById.set(started[0].benchId, { ...started[0], status: "completed", completedAt: 5 });
      await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, run2.container.textContent?.includes("Stopped")]).toEqual([1, true]);
      await act(async () => run2.root.unmount());
    } finally { vi.useRealTimers(); }
  });

  it("fails closed on capability/POST error, polling fallback, mismatched/duplicate job, late start, stale poll, pause, cancel and modal close", async () => {
    vi.useFakeTimers();
    try {
      const parent = recParentJob(), jobsById = new Map<string, QualityBenchJob>([[parent.benchId, parent]]);
      let pollFailOnce = false, j1!: QualityBenchJob;
      vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
      vi.mocked(getQualityBench).mockImplementation(async (_s, id) => { if (pollFailOnce && id !== parent.benchId) { pollFailOnce = false; throw new Error("transient 502"); } return jobsById.get(id) ?? parent; });
      const openAndLaunch = async (variant: "page" | "modal" = "page") => {
        const r = render(<QualityBenchDialog open variant={variant} sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
        await flush();
        const scope = variant === "modal" ? (document.querySelector('[role="dialog"]') as HTMLElement) : r.container;
        await openLatest(scope);
        await act(async () => btn(scope, "Retry failed items").click()); await act(async () => btn(scope, "Recommended retries").click()); await flush(); await flush();
        await act(async () => btn(scope, "Run recommended retries").click()); await flush();
        return { ...r, scope };
      };
      const startOnce = (id: string) => vi.mocked(startQualityBench).mockReset().mockImplementationOnce(async (_s, req) => { j1 = jobFromReq(parent, id, req, "running"); jobsById.set(j1.benchId, j1); return j1; });

      // 1) Capability error on step 2 POST -> no retry, no silent fallback.
      startOnce("b-cap-1").mockRejectedValueOnce(new Error("Remote benchmark runner for s1 does not support verifyReasoning"));
      const cap = await openAndLaunch();
      jobsById.set(j1.benchId, { ...j1, status: "completed", completedAt: 2 }); await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, cap.scope.textContent?.includes("does not support verifyReasoning")]).toEqual([2, true]);
      await act(async () => cap.root.unmount());

      // 2) Polling fallback -> NEVER advances queue.
      startOnce("b-fb-1"); const fb = await openAndLaunch();
      pollFailOnce = true; vi.mocked(listQualityBench).mockResolvedValueOnce({ active: null, last: { ...j1, status: "completed", completedAt: 3 }, history: [parent], defaults });
      await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, fb.scope.textContent?.includes("could not be confirmed")]).toEqual([1, true]);
      await act(async () => fb.root.unmount());

      // 3) Mismatched job (wrong retryOf) and duplicate benchId across steps -> fail closed.
      startOnce("b-amb-1"); const amb = await openAndLaunch();
      jobsById.set(j1.benchId, { ...j1, status: "completed", config: { ...j1.config, retryOf: "b-other-parent" } }); await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, amb.scope.textContent?.includes("did not match the requested run or retry mode")]).toEqual([1, true]);
      await act(async () => amb.root.unmount());

      startOnce("b-dup-1").mockImplementationOnce(async (_s, req) => jobFromReq(parent, "b-dup-1", req, "completed"));
      const dup = await openAndLaunch();
      jobsById.set(j1.benchId, { ...j1, status: "completed", completedAt: 3 }); await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, dup.scope.textContent?.includes("did not match the requested run or retry mode")]).toEqual([2, true]);
      await act(async () => dup.root.unmount());

      // 4) Pause & Cancel -> halt remaining groups while keeping active controls.
      startOnce("b-p-1"); vi.mocked(pauseQualityBench).mockImplementationOnce(async () => ({ ...j1, paused: true }));
      const p = await openAndLaunch(); await act(async () => btn(p.scope, "Pause").click()); await flush();
      jobsById.set(j1.benchId, { ...j1, status: "completed", completedAt: 4 }); await tickPoll();
      expect([vi.mocked(startQualityBench).mock.calls.length, p.scope.textContent?.includes("active job was paused")]).toEqual([1, true]);
      await act(async () => p.root.unmount());

      startOnce("b-c-1"); vi.mocked(cancelQualityBench).mockImplementationOnce(async () => ({ ...j1, status: "cancelled" }));
      const c = await openAndLaunch(); await act(async () => btn(c.scope, "Cancel run").click()); await flush();
      expect([vi.mocked(startQualityBench).mock.calls.length, c.scope.textContent?.includes("active job was cancelled")]).toEqual([1, true]);
      await act(async () => c.root.unmount());

      // 5) Late start from an old queue never overwrites a new target/queue.
      const parent2: QualityBenchJob = { ...parent, benchId: "b-rec-parent-2", sparkId: "s2" };
      jobsById.set(parent2.benchId, parent2);
      let resolveOld!: (j: QualityBenchJob) => void;
      vi.mocked(listQualityBench).mockImplementation(async (sid) => ({ active: null, last: null, history: [sid === "s2" ? parent2 : parent], defaults }));
      vi.mocked(startQualityBench).mockReset()
        .mockImplementationOnce(() => new Promise<QualityBenchJob>((res) => { resolveOld = res; }))
        .mockImplementationOnce(async (_s, req) => { const j = jobFromReq(parent2, "b-s2-1", req, "running"); jobsById.set(j.benchId, j); return j; });
      const late = await openAndLaunch();
      act(() => late.root.render(<QualityBenchDialog open variant="page" sparkId="s2" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />));
      await flush(); await openLatest(late.scope); await act(async () => btn(late.scope, "Retry failed items").click()); await act(async () => btn(late.scope, "Recommended retries").click()); await flush(); await flush();
      await act(async () => btn(late.scope, "Run recommended retries").click()); await flush();
      resolveOld(jobFromReq(parent, "b-old-1", vi.mocked(startQualityBench).mock.calls[0][1], "completed"));
      await flush();
      expect([vi.mocked(startQualityBench).mock.calls.length, late.scope.textContent?.includes("Recommended retry queue · 0/4")]).toEqual([2, true]);
      await act(async () => late.root.unmount());

      // 6) Stale in-flight poll after Stop remaining groups or target change never advances.
      vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: parent, history: [parent], defaults });
      let resolvePoll!: (j: QualityBenchJob) => void;
      startOnce("b-stale-1"); const st = await openAndLaunch();
      vi.mocked(getQualityBench).mockImplementationOnce(() => new Promise<QualityBenchJob>((res) => { resolvePoll = res; }));
      await tickPoll();
      await act(async () => btn(st.scope, "Stop remaining groups").click());
      resolvePoll({ ...j1, status: "completed", completedAt: 6 }); await flush();
      expect([vi.mocked(startQualityBench).mock.calls.length, st.scope.textContent?.includes("Stopped")]).toEqual([1, true]);
      await act(async () => st.root.unmount());

      let resolvePoll2!: (j: QualityBenchJob) => void;
      startOnce("b-stale-2"); const st2 = await openAndLaunch();
      vi.mocked(getQualityBench).mockImplementationOnce(() => new Promise<QualityBenchJob>((res) => { resolvePoll2 = res; }));
      await tickPoll();
      act(() => st2.root.render(<QualityBenchDialog open variant="page" sparkId="s2" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />));
      await flush();
      resolvePoll2({ ...j1, status: "completed", completedAt: 7 }); await flush();
      expect([vi.mocked(startQualityBench).mock.calls.length, st2.scope.textContent?.includes("Recommended retry queue")]).toEqual([1, false]);
      await act(async () => st2.root.unmount());

      // 7) Closing modal halts queue and re-opening never replays it.
      vi.mocked(getQualityBench).mockImplementation(async (_s, id) => jobsById.get(id) ?? parent);
      startOnce("b-m-1"); const m = await openAndLaunch("modal");
      act(() => m.root.render(<QualityBenchDialog open={false} variant="modal" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />));
      await tickPoll(2000);
      act(() => m.root.render(<QualityBenchDialog open variant="modal" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />));
      await flush();
      expect(startQualityBench).toHaveBeenCalledTimes(1);
      await act(async () => m.root.unmount());
    } finally { vi.useRealTimers(); }
  });
});
