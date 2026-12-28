import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getQualityBench, listQualityBench, listQualityBenchFleet, startQualityBench } from "../../api/client";
import type { QualityBenchDefaults, QualityBenchJob, QualityCategory, QualityItemResult } from "../../api/types";
import { setLocale } from "../../i18n";
import { qualityAudit, qualityRetryable, qualityReviewReason } from "../../shared/qualityBench.js";
import { flush, render } from "../../testing/render";
import { qualityHistoryRow } from "../bench/sparkdash/historyRows";
import { QualityBenchDialog } from "./QualityBenchDialog";
import { MMLU_PRO_CLEAN_FLAGS, MMLU_PRO_SUITE_V2_IDS, evaluateMmluProClean } from "./mmluProClean";
import { LOCAL_MMLU_PRO_REVIEWS, buildRetryRequest, canAssistRetrySelection, isAssistedRetryJob, isRequiredCalcRetryJob, isVerifyReasoningRetryJob, localMmluProReview, normalizeCalcDiagnostics, summarizeRetryComparison } from "./qualityRetry";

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
const ALL_300_IDS = [...MMLU_PRO_SUITE_V2_IDS];
const LOCAL_FIVE = ["mmlupro-06348", "mmlupro-08617", "mmlupro-09987", "mmlupro-06355", "mmlupro-11168"];
const btn = (root: ParentNode, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement;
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
    vi.mocked(startQualityBench).mockResolvedValue({ ...assistedRetryJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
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
    const lowCtx = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={32768} engine="ds41-fast" />);
    await flush();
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
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await flush();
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
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await flush();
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
    vi.mocked(startQualityBench).mockResolvedValue({ ...assistedRetryJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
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
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await flush();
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
    vi.mocked(startQualityBench).mockResolvedValue({ ...verifyJob(parent), status: "running" });
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush();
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
    vi.mocked(getQualityBench).mockResolvedValue(parent);
    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="DS41" contextLength={1048576} engine="ds41-fast" />);
    await flush(); await flush();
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
