import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SUITE_V2_ROWS from "../../../server/collectors/data/mmlu-pro-300.json";
import { getQualityBench, listQualityBench, listQualityBenchFleet } from "../../api/client";
import type { QualityBenchDefaults, QualityBenchJob, QualityItemResult } from "../../api/types";
import { setLocale } from "../../i18n";
import { qualityAudit, qualityRetryable, qualityReviewReason } from "../../shared/qualityBench.js";
import { flush, render } from "../../testing/render";
import { QualityBenchDialog, QualityRunComparison } from "./QualityBenchDialog";
import {
  MMLU_PRO_CLEAN_COMMIT, MMLU_PRO_CLEAN_FLAGS, MMLU_PRO_CLEAN_LEDGER_PATH,
  MMLU_PRO_CLEAN_REPO, MMLU_PRO_CLEAN_SOURCE_URL, MMLU_PRO_SUITE_V2_IDS,
  evaluateMmluProClean, mmluProCleanFlag, supportsMmluProCleanHints,
} from "./mmluProClean";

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

const ACTUAL_SUITE_V2_IDS = SUITE_V2_ROWS.map((r) => `mmlupro-${String(r.n).padStart(5, "0")}`);
const ALL_300_IDS = [...new Set(ACTUAL_SUITE_V2_IDS)].sort();
const ALL_33_FLAGGED_IDS = [...MMLU_PRO_CLEAN_FLAGS.keys()];
const ALL_267_RETAINED_IDS = ALL_300_IDS.filter((id) => !MMLU_PRO_CLEAN_FLAGS.has(id));
const SAMPLE_CORRECT_FLAGGED = ["mmlupro-05331", "mmlupro-07570", "mmlupro-08938", "mmlupro-11032", "mmlupro-11138", "mmlupro-11788"];

const makeItem = (id: string, overrides: Partial<QualityItemResult> = {}): QualityItemResult => ({
  id, category: "mmlupro", ok: true, excerpt: "Answer: A", hash: `h-${id}`, finishReason: "stop",
  completionTokens: 250, promptTokens: 120, durationMs: 400, error: null, detail: "parsed A", ...overrides,
});

function makeJob(opts: {
  benchId?: string; label?: string; status?: QualityBenchJob["status"]; suiteVersion?: number;
  missedIds?: Iterable<string>; cutoffIds?: Iterable<string>; errorIds?: Iterable<string>;
  extraItems?: QualityItemResult[]; categories?: QualityBenchJob["config"]["categories"];
  profile?: QualityBenchJob["config"]["profile"]; retryOf?: string; retryItemIds?: string[]; ids?: string[];
} = {}): QualityBenchJob {
  const missed = new Set(opts.missedIds ?? []), cutoffs = new Set(opts.cutoffIds ?? []), errors = new Set(opts.errorIds ?? []);
  const mmluItems = (opts.ids ?? ALL_300_IDS).map((id) =>
    errors.has(id) ? makeItem(id, { ok: false, finishReason: null, error: "Timed out after 60s", excerpt: "", detail: null })
      : cutoffs.has(id) ? makeItem(id, { ok: false, finishReason: "length", reply: "", excerpt: "(no answer — reasoning only)", detail: "no 'Answer:' line" })
      : missed.has(id) ? makeItem(id, { ok: false, reply: "Answer: B", excerpt: "Answer: B", detail: "parsed B" })
      : makeItem(id)
  );
  const passed = mmluItems.filter((r) => r.ok).length;
  const errCount = mmluItems.filter((r) => Boolean(r.error)).length;
  const cutCount = mmluItems.filter((r) => !r.ok && !r.error && r.finishReason === "length").length;
  const scored = mmluItems.length - errCount - cutCount;
  const pct = scored > 0 ? Math.round((passed / scored) * 1000) / 10 : null;
  const ran = mmluItems.length - errCount;
  const extra = opts.extraItems ?? [];
  const items = [...extra, ...mmluItems];
  const cats = opts.categories ?? (extra.length ? ["qa", "mmlupro"] : ["mmlupro"]);
  const categorySummaries: QualityBenchJob["results"]["categories"] = {
    mmlupro: {
      passed, total: mmluItems.length, scored, pct, errors: errCount, truncated: cutCount, budgetLimited: cutCount > 0,
      coveragePct: mmluItems.length > 0 ? Math.round((scored / mmluItems.length) * 1000) / 10 : null,
      budgetedPct: ran > 0 ? Math.round((passed / ran) * 1000) / 10 : null, meanCompletionTokens: 250, maxTokens: 6144, hitMaxTokens: cutCount,
    },
  };
  if (extra.some((r) => r.category === "qa")) {
    const qa = extra.filter((r) => r.category === "qa");
    const qaPass = qa.filter((r) => r.ok).length;
    categorySummaries.qa = { passed: qaPass, total: qa.length, scored: qa.length, pct: Math.round((qaPass / qa.length) * 1000) / 10, errors: 0, meanCompletionTokens: 10, hitMaxTokens: 0 };
  }
  return {
    benchId: opts.benchId ?? "saved-run-generic", sparkId: "s1", status: opts.status ?? "completed",
    startedAt: 1_780_000_000_000, completedAt: opts.status === "running" ? null : 1_780_000_600_000, durationMs: 600_000,
    error: opts.status === "failed" ? "Run aborted" : null,
    config: {
      port: 18000, modelId: "Test-Model", contextLength: 65536, suiteVersion: opts.suiteVersion ?? 2, scoringVersion: 7,
      profile: opts.profile ?? (cats.length === 1 ? "custom" : "default"), categories: cats, longSizes: [], longItems: 3, concurrency: 4,
      label: opts.label ?? "saved", ...(opts.retryOf ? { retryOf: opts.retryOf } : {}), ...(opts.retryItemIds ? { retryItemIds: opts.retryItemIds } : {}),
    },
    progress: { currentCategory: null, categoryDone: 0, categoryTotal: 0, done: items.length, total: items.length, message: "Done" },
    results: { overallPct: pct, skippedLongSizes: [], itemCount: items.length, categories: categorySummaries, items },
  };
}

describe("MMLU-Pro-Clean v1.3.1 sensitivity math", () => {
  it("matches actual suite v2 IDs in server/collectors/data/mmlu-pro-300.json and pins 33 independent flags", () => {
    expect(SUITE_V2_ROWS).toHaveLength(300);
    for (const row of SUITE_V2_ROWS) expect(Number.isInteger(row.n) && row.n >= 0).toBe(true);
    expect(ALL_300_IDS).toHaveLength(300);
    expect([...MMLU_PRO_SUITE_V2_IDS].sort()).toEqual(ALL_300_IDS);
    expect(MMLU_PRO_CLEAN_FLAGS.size).toBe(33);
    const actualSet = new Set(ALL_300_IDS);
    const byReason = { ambiguous: 0, multiple_defensible: 0, wrong_key: 0 };
    const byConf = { high: 0, medium: 0 };
    for (const flag of MMLU_PRO_CLEAN_FLAGS.values()) {
      expect(actualSet.has(flag.id)).toBe(true);
      byReason[flag.reason] += 1;
      byConf[flag.confidence] += 1;
    }
    expect(byReason).toEqual({ ambiguous: 9, multiple_defensible: 17, wrong_key: 7 });
    expect(byConf).toEqual({ high: 30, medium: 3 });
    expect(qualityReviewReason("mmlupro-08617", 2)).toBe("rootPairs");
    expect(mmluProCleanFlag("mmlupro-08617", 2, "mmlupro")).toBeNull();
    expect(mmluProCleanFlag("mmlupro-03638", 2, "mmlupro")).toEqual({ id: "mmlupro-03638", reason: "wrong_key", confidence: "medium" });
    expect(mmluProCleanFlag("mmlupro-07570", 2, "mmlupro")).toEqual({ id: "mmlupro-07570", reason: "multiple_defensible", confidence: "medium" });
    expect(mmluProCleanFlag("mmlupro-11092", 2, "mmlupro")).toEqual({ id: "mmlupro-11092", reason: "multiple_defensible", confidence: "medium" });
  });

  it("excludes flagged passes symmetrically (clean score can rise or fall relative to official)", () => {
    const missed27Flagged = ALL_33_FLAGGED_IDS.filter((id) => !SAMPLE_CORRECT_FLAGGED.includes(id));
    const cleanA = evaluateMmluProClean(makeJob({ missedIds: [...missed27Flagged, ...ALL_267_RETAINED_IDS.slice(0, 11)] }))!;
    expect(cleanA).toMatchObject({ retained: 267, retainedPassed: 256, retainedMissed: 11, retainedCutoffs: 0, pct: 95.9, excluded: 33, excludedPassed: 6, excludedMissed: 27, excludedCutoffs: 0 });
    expect(cleanA.flaggedItems.filter((r) => r.outcome === "pass").map((r) => r.id)).toEqual(SAMPLE_CORRECT_FLAGGED);

    // Exclusions among passes: all 33 flagged passed while 100 retained missed -> official 66.7%, clean 167/267 (62.5%).
    const jobB = makeJob({ missedIds: ALL_267_RETAINED_IDS.slice(0, 100) });
    expect(jobB.results.categories.mmlupro?.pct).toBe(66.7);
    expect(evaluateMmluProClean(jobB)).toMatchObject({ retainedPassed: 167, retained: 267, pct: 62.5, excludedPassed: 33, excludedMissed: 0 });
  });

  it("keeps all 267 retained questions in the denominator even when cut off, while counting length-with-ok as pass", () => {
    const excludedMissed = ALL_33_FLAGGED_IDS.filter((id) => !SAMPLE_CORRECT_FLAGGED.includes(id));
    const job = makeJob({
      missedIds: [...excludedMissed, ...ALL_267_RETAINED_IDS.slice(0, 9)],
      cutoffIds: ["mmlupro-12026", "mmlupro-08617", "mmlupro-11788"],
    });
    job.results.items!.find((r) => r.id === ALL_267_RETAINED_IDS[20])!.finishReason = "length";
    const clean = evaluateMmluProClean(job)!;
    expect(clean).toMatchObject({ retained: 267, retainedPassed: 256, retainedCutoffs: 2, retainedMissed: 9, pct: 95.9, excludedPassed: 5, excludedMissed: 27, excludedCutoffs: 1 });
    expect(clean.flaggedItems.find((r) => r.id === "mmlupro-11788")?.outcome).toBe("cutoff");
    expect(job.results.categories.mmlupro).toMatchObject({ scored: 297, pct: 87.9 });
  });

  it("rejects partial, duplicate, non-matching, transport-error, failed/cancelled/running, retry and non-v2 runs", () => {
    expect(evaluateMmluProClean(makeJob({ ids: ALL_300_IDS.slice(0, 299) }))).toBeNull();
    const dup = makeJob({ ids: [...ALL_300_IDS.slice(0, 299), ALL_300_IDS[0]] });
    expect(evaluateMmluProClean(dup)).toBeNull();
    expect(supportsMmluProCleanHints(dup)).toBe(false);
    const foreign = makeJob({ ids: [...ALL_300_IDS.slice(0, 299), "mmlupro-99999"] });
    expect(evaluateMmluProClean(foreign)).toBeNull();
    expect(supportsMmluProCleanHints(foreign)).toBe(false);
    expect(evaluateMmluProClean(makeJob({ errorIds: [ALL_267_RETAINED_IDS[0]] }))).toBeNull();
    expect(evaluateMmluProClean(makeJob({ errorIds: ["mmlupro-02879"] }))).toBeNull();
    const interrupted = makeJob();
    interrupted.results.items![0] = { ...interrupted.results.items![0], ok: false, finishReason: null, reply: "", error: null };
    expect(evaluateMmluProClean(interrupted)).toBeNull();
    for (const status of ["failed", "cancelled", "running"] as const) expect(evaluateMmluProClean(makeJob({ status }))).toBeNull();
    expect(evaluateMmluProClean(makeJob({ retryOf: "parent-1", retryItemIds: ["mmlupro-02879"] }))).toBeNull();
    const v1 = makeJob({ suiteVersion: 1 });
    expect(evaluateMmluProClean(v1)).toBeNull();
    expect(supportsMmluProCleanHints(v1)).toBe(false);
    expect(mmluProCleanFlag("mmlupro-02879", 1, "mmlupro")).toBeNull();
    expect(mmluProCleanFlag("mmlupro-02879", 3, "mmlupro")).toBeNull();
    expect(mmluProCleanFlag("mmlupro-02879", 2, "mmlu")).toBeNull();
  });
});

describe("MMLU-Pro-Clean UI & localization", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(listQualityBenchFleet).mockResolvedValue({ runs: [], references: {} }); });

  it("renders sensitivity score, provenance, caveat and all 33 flagged items (incl. passed) in EN & zh-CN while preserving official score, stock audit and retry", async () => {
    const missed27Flagged = ALL_33_FLAGGED_IDS.filter((id) => !SAMPLE_CORRECT_FLAGGED.includes(id));
    const missed9Retained = ALL_267_RETAINED_IDS.filter((id) => id !== "mmlupro-08617" && id !== "mmlupro-12026").slice(0, 9);
    const job = makeJob({
      benchId: "saved-v2-full", label: "saved-v2", categories: ["qa", "reason", "arith", "track", "gsm8k", "mmlupro"], profile: "default",
      missedIds: [...missed27Flagged, ...missed9Retained], cutoffIds: ["mmlupro-08617", "mmlupro-12026"],
      extraItems: [makeItem("qa-fixed-01", { category: "qa", ok: true })],
    });
    job.results.overallPct = 93.7;
    vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: job, history: [job], defaults });
    vi.mocked(getQualityBench).mockResolvedValue(job);
    expect(qualityAudit(job.results.items, 2)?.excluded).toBe(4);
    expect(qualityRetryable(job.results.items!.find((r) => r.id === "mmlupro-02879"))).toBe(true);
    expect(qualityRetryable(job.results.items!.find((r) => r.id === "mmlupro-07570"))).toBe(false);

    const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="Test-Model" contextLength={65536} engine="ds41-fast" />);
    await flush();
    await act(async () => (container.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).click());
    await flush();
    expect(container.textContent).toContain("262/298 items");
    expect(container.textContent).toContain("87.9%");
    expect(container.textContent).toContain("Audited ");

    const cleanPanel = container.querySelector(".q-clean") as HTMLDetailsElement;
    expect(cleanPanel.querySelector(".q-clean__summary")?.textContent).toContain("MMLU-Pro-Clean v1.3.1 · 95.9% (256/267) · 33 excluded");
    const bodyText = cleanPanel.querySelector(".q-clean__body")?.textContent ?? "";
    expect(bodyText).toContain("33/300 fixed exclusions: 6 passed, 27 missed.");
    expect(bodyText).toContain("Denominator is all 267 retained questions; retained max_tokens cutoffs count as misses.");
    expect(bodyText).toContain("2 retained cutoffs counted as misses in the 267 denominator.");
    expect(bodyText).toContain("Diagnostic sensitivity view");
    expect(bodyText).toContain(MMLU_PRO_CLEAN_SOURCE_URL);
    expect(bodyText).toContain(MMLU_PRO_CLEAN_REPO);
    expect(bodyText).toContain(MMLU_PRO_CLEAN_COMMIT);
    expect(bodyText).toContain(MMLU_PRO_CLEAN_LEDGER_PATH);
    expect(cleanPanel.querySelector("a")?.getAttribute("href")).toBe(MMLU_PRO_CLEAN_SOURCE_URL);

    const rows = [...cleanPanel.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(33);
    expect(rows.find((tr) => tr.textContent?.includes("mmlupro-07570"))?.textContent).toMatch(/✓ Pass.*Multiple defensible answers.*Medium/);
    expect(rows.find((tr) => tr.textContent?.includes("mmlupro-03638"))?.textContent).toMatch(/✗ Miss.*Suspected wrong key.*Medium/);
    expect(rows.find((tr) => tr.textContent?.includes("mmlupro-11788"))?.textContent).toMatch(/✓ Pass.*Ambiguous.*High/);

    // ItemTable preserves stock review lines AND renders MMLU-Pro-Clean hints including passed flagged items.
    const allText = container.textContent ?? "";
    expect(allText).toContain("Flagged for review · The initial energy is missing.");
    expect(allText).toContain("Flagged for review · The question asks for a single count of positive roots");
    expect(allText).toContain("MMLU-Pro-Clean v1.3.1 · Ambiguous · High confidence");
    expect(allText).toContain("MMLU-Pro-Clean v1.3.1 · Multiple defensible answers · Medium confidence");
    expect(allText).toContain("MMLU-Pro-Clean v1.3.1 · Suspected wrong key · High confidence");

    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Retry failed items") as HTMLButtonElement;
    await act(async () => retryBtn.click());
    expect(container.querySelector(".q-retry")?.textContent).toContain("mmlupro-02879");
    expect(container.querySelector(".q-retry")?.textContent).toContain("mmlupro-08617");

    try {
      await act(() => setLocale("zh-CN"));
      expect(cleanPanel.querySelector(".q-clean__summary")?.textContent).toContain("MMLU-Pro-Clean v1.3.1 · 95.9%（256/267）· 排除 33 题");
      const zhBody = cleanPanel.querySelector(".q-clean__body")?.textContent ?? "";
      expect(zhBody).toContain("固定排除 33/300 题：通过 6，答错 27。");
      expect(zhBody).toContain("分母为全部 267 道保留题目，保留题中的 max_tokens 截断计为答错。");
      expect(zhBody).toContain("2 道保留题因截断在 267 题分母中计为答错。");
      expect(zhBody).toContain("仅供诊断参考的敏感度视图");
      expect(zhBody).toContain("✓ 通过");
      expect(zhBody).toContain("多个合理答案");
      expect(zhBody).toContain("疑似答案有误");
      expect(zhBody).toContain("存在歧义");
      expect(container.textContent).toContain("MMLU-Pro-Clean v1.3.1 · 多个合理答案 · 中置信度");
    } finally {
      await act(() => setLocale("en"));
    }
    await act(async () => root.unmount());
  });

  it("hides sensitivity score on partial, failed and errored runs and hides audit hints on unsupported suite versions", async () => {
    const cases = [
      makeJob({ ids: ALL_300_IDS.slice(0, 100) }),
      makeJob({ status: "failed" }),
      makeJob({ errorIds: ["mmlupro-00079"] }),
      makeJob({ suiteVersion: 1 }),
    ];
    for (const [idx, bad] of cases.entries()) {
      vi.mocked(listQualityBench).mockResolvedValue({ active: null, last: bad, history: [bad], defaults });
      vi.mocked(getQualityBench).mockResolvedValue(bad);
      const { container, root } = render(<QualityBenchDialog variant="page" sparkId="s1" llmPort={18000} modelId="Test-Model" contextLength={65536} />);
      await flush();
      await act(async () => (container.querySelector(".q-latest button.btn--primary") as HTMLButtonElement).click());
      await flush();
      expect(container.querySelector(".q-clean")).toBeNull();
      if (idx === 3) expect(container.textContent).not.toContain("MMLU-Pro-Clean");
      await act(async () => root.unmount());
    }
  });

  it("identifies Run A and Run B in QualityRunComparison breakdown and cutoff notes (EN & zh-CN)", async () => {
    const missedA = ALL_33_FLAGGED_IDS.filter((id) => !SAMPLE_CORRECT_FLAGGED.includes(id));
    const runA = makeJob({
      benchId: "cmp-a", label: "run-a",
      missedIds: [...missedA, ...ALL_267_RETAINED_IDS.slice(0, 10)],
      cutoffIds: [ALL_267_RETAINED_IDS[10]],
    });
    const runB = makeJob({
      benchId: "cmp-b", label: "run-b",
      missedIds: [...missedA, ...ALL_267_RETAINED_IDS.slice(0, 9)],
      cutoffIds: ["mmlupro-11788", ALL_267_RETAINED_IDS[11]],
    });
    const { container, root } = render(<QualityRunComparison job={runA} compareJob={runB} />);
    await flush();
    expect(container.querySelector(".q-clean__summary")?.textContent).toContain("MMLU-Pro-Clean v1.3.1 · A 95.9% (256/267) · B 96.3% (257/267) · 33 excluded");
    const cmpBody = container.querySelector(".q-clean__body")?.textContent ?? "";
    expect(cmpBody).toContain("33/300 fixed exclusions · Run A: 6 passed, 27 missed · Run B: 5 passed, 27 missed, 1 cut off.");
    expect(cmpBody).toContain("Run A: 1 retained cutoff counted as a miss in the 267 denominator.");
    expect(cmpBody).toContain("Run B: 1 retained cutoff counted as a miss in the 267 denominator.");
    expect([...container.querySelectorAll(".q-clean__table thead th")].map((th) => th.textContent)).toEqual(["Id", "Run A", "Run B", "Reason", "Confidence"]);
    try {
      await act(() => setLocale("zh-CN"));
      expect(container.querySelector(".q-clean__summary")?.textContent).toContain("MMLU-Pro-Clean v1.3.1 · A 95.9%（256/267）· B 96.3%（257/267）· 排除 33 题");
      const zhCmpBody = container.querySelector(".q-clean__body")?.textContent ?? "";
      expect(zhCmpBody).toContain("固定排除 33/300 题 · 运行 A：通过 6，答错 27 · 运行 B：通过 5，答错 27，截断 1。");
      expect(zhCmpBody).toContain("运行 A：1 道保留题因截断在 267 题分母中计为答错。");
      expect(zhCmpBody).toContain("运行 B：1 道保留题因截断在 267 题分母中计为答错。");
    } finally {
      await act(() => setLocale("en"));
    }
    await act(async () => root.unmount());

    // When comparing two comparable suite v2 runs and only Run A is clean-eligible, summary and breakdown still identify Run A.
    const runBIneligible = makeJob({ benchId: "cmp-b-err", label: "run-b-err", errorIds: ["mmlupro-00079"] });
    const singleCmp = render(<QualityRunComparison job={runA} compareJob={runBIneligible} />);
    await flush();
    expect(singleCmp.container.querySelector(".q-clean__summary")?.textContent).toContain("MMLU-Pro-Clean v1.3.1 · A 95.9% (256/267) · 33 excluded");
    expect(singleCmp.container.querySelector(".q-clean__body")?.textContent).toContain("33/300 fixed exclusions · Run A: 6 passed, 27 missed.");
    expect(singleCmp.container.querySelector(".q-clean__body")?.textContent).toContain("Run A: 1 retained cutoff counted as a miss in the 267 denominator.");
    expect(singleCmp.container.querySelector(".q-clean__body")?.textContent).not.toContain("Run B:");
    await act(async () => singleCmp.root.unmount());
  });
});
