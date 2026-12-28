import type { LlmBenchTarget, QualityBenchJob, QualityCalcDiagnosticOutcome, QualityCalcDiagnostics, QualityCategory, QualityItemResult, StartQualityBenchRequest } from "../../api/types";
import { QUALITY_CATEGORIES, qualityRetryable, qualityRowUnscored } from "../../shared/qualityBench.js";

export type RetryRowStatus = "pass" | "wrong" | "calcUnmet" | "emptyCutoff" | "cutoff" | "error" | "disputed";
export type RetryOutcome = "recovered" | "stillMissed" | "cutoff" | "error";
export type LocalMmluProReviewReason = "multipleTrue" | "descartesRoots" | "roundingPair" | "anatomyAmbiguous" | "bookXReading";
export type LocalMmluProReviewConfidence = "high" | "medium" | "unconfirmed";
export interface LocalMmluProReview { readonly id: string; readonly reason: LocalMmluProReviewReason; readonly confidence: LocalMmluProReviewConfidence; }

/** Local UI-only review annotations on fixed suite v2 MMLU-Pro items (never sent to the model or folded into stats). */
export const LOCAL_MMLU_PRO_REVIEWS: ReadonlyMap<string, LocalMmluProReview> = new Map([
  ["mmlupro-06348", { id: "mmlupro-06348", reason: "multipleTrue", confidence: "high" }],
  ["mmlupro-08617", { id: "mmlupro-08617", reason: "descartesRoots", confidence: "high" }],
  ["mmlupro-09987", { id: "mmlupro-09987", reason: "roundingPair", confidence: "medium" }],
  ["mmlupro-06355", { id: "mmlupro-06355", reason: "anatomyAmbiguous", confidence: "unconfirmed" }],
  ["mmlupro-11168", { id: "mmlupro-11168", reason: "bookXReading", confidence: "unconfirmed" }],
]);

export const localMmluProReview = (id: string, suiteVersion?: number, category?: string): LocalMmluProReview | null =>
  suiteVersion === 2 && (category === undefined || category === "mmlupro") ? (LOCAL_MMLU_PRO_REVIEWS.get(id) ?? null) : null;

export const isRetryJob = (job: Pick<QualityBenchJob, "config"> | null | undefined): boolean =>
  Boolean(job?.config?.retryOf || (job?.config?.retryItemIds?.length ?? 0) > 0);

export const isAssistedRetryJob = (job: Pick<QualityBenchJob, "config"> | null | undefined): boolean =>
  isRetryJob(job) && job?.config?.assistedRetry === true;

export const isRequiredCalcRetryJob = (job: Pick<QualityBenchJob, "config"> | null | undefined): boolean =>
  isAssistedRetryJob(job) && job?.config?.requireCalculator === true;

export const isVerifyReasoningRetryJob = (job: Pick<QualityBenchJob, "config"> | null | undefined): boolean =>
  isRetryJob(job) && job?.config?.verifyReasoning === true && job?.config?.assistedRetry !== true && job?.config?.requireCalculator !== true;

export function canAssistRetrySelection(rows: readonly QualityItemResult[], selectedIds: Iterable<string>, canBound: boolean, boundedThinking: boolean): boolean {
  if (!canBound || !boundedThinking) return false;
  const idSet = new Set(selectedIds);
  const picked = rows.filter((r) => idSet.has(r.id) && qualityRetryable(r));
  return picked.length > 0 && picked.every((r) => r.category === "mmlupro");
}

export function isAnswerlessCutoff(row: QualityItemResult): boolean {
  if (!qualityRetryable(row) || qualityRowUnscored(row) !== "truncated") return false;
  if (typeof row.reply === "string") return row.reply.trim().length === 0;
  const ex = (row.excerpt ?? "").trim();
  return !ex || ex === "(no answer — reasoning only)" || ex === "(empty reply)";
}

export const isRetryPresetItem = (row: QualityItemResult): boolean =>
  qualityRetryable(row) && ((row.category === "tokenizer" && !row.error) || isAnswerlessCutoff(row));

export function retryRowStatus(row: QualityItemResult): RetryRowStatus {
  const why = qualityRowUnscored(row);
  if (why === "error" || why === "disputed") return why;
  if (why === "truncated") return isAnswerlessCutoff(row) ? "emptyCutoff" : "cutoff";
  if (!row.ok && row.calculatorRequiredUnmet === true) return "calcUnmet";
  return row.ok ? "pass" : "wrong";
}

export const retryableRows = (job: QualityBenchJob | null | undefined): QualityItemResult[] =>
  (job?.results?.items ?? []).filter((row) => qualityRetryable(row));

export function canBoundRetryTarget(
  sourceJob: QualityBenchJob,
  liveEngine: string | null | undefined,
  liveContext: number | null | undefined,
  benchPort: number,
  remoteTarget: LlmBenchTarget | null | undefined,
): boolean {
  if (remoteTarget || sourceJob.config.host) return false;
  const samePort = !sourceJob.config.port || sourceJob.config.port === benchPort;
  const backend = (samePort ? liveEngine : null) ?? sourceJob.engine?.record?.backend ?? null;
  const ctx = (samePort ? liveContext : null) ?? sourceJob.config.contextLength ?? sourceJob.engine?.record?.contextLength ?? 0;
  return backend === "ds41-fast" && ctx >= 65536;
}

export function buildRetryRequest(
  sourceJob: QualityBenchJob,
  selectedIds: Iterable<string>,
  boundedThinking: boolean,
  fallbackPort: number,
  fallbackModelId: string | null,
  label: string,
  assistedRetry = false,
  requireCalculator = false,
  verifyReasoning = false,
): StartQualityBenchRequest {
  const idSet = new Set(selectedIds);
  const picked = retryableRows(sourceJob).filter((r) => idSet.has(r.id));
  const catSet = new Set(picked.map((r) => r.category));
  const eligibleMmlu = Boolean(boundedThinking && picked.length > 0 && picked.every((r) => r.category === "mmlupro"));
  const assist = Boolean(assistedRetry && !verifyReasoning && eligibleMmlu);
  const reqCalc = Boolean(assist && requireCalculator);
  const verify = Boolean(verifyReasoning && !assistedRetry && !requireCalculator && eligibleMmlu);
  const cfg = sourceJob.config;
  return {
    port: Number.isInteger(cfg.port) ? cfg.port : fallbackPort,
    categories: QUALITY_CATEGORIES.filter((c) => catSet.has(c)),
    retryOf: sourceJob.benchId,
    retryItemIds: picked.map((r) => r.id),
    boundedThinking,
    ...(assist ? { assistedRetry: true as const } : {}),
    ...(reqCalc ? { requireCalculator: true as const } : {}),
    ...(verify ? { verifyReasoning: true as const } : {}),
    concurrency: cfg.concurrency,
    ...(catSet.has("long") && cfg.longSizes?.length ? { longSizes: cfg.longSizes, longItems: cfg.longItems } : {}),
    label: label.trim(),
    modelId: cfg.modelId || fallbackModelId || undefined,
    ...(cfg.host ? { host: cfg.host, tls: cfg.tls } : {}),
  };
}

const CALC_DIAGNOSTIC_OUTCOMES: ReadonlySet<QualityCalcDiagnosticOutcome> = new Set([
  "none", "invalid", "final", "executed", "blocked",
]);
const nonNegInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

export function normalizeCalcDiagnostics(raw: unknown): QualityCalcDiagnostics | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.outcome !== "string" || !CALC_DIAGNOSTIC_OUTCOMES.has(d.outcome as QualityCalcDiagnosticOutcome)) return null;
  const seen = nonNegInt(d.seen);
  const rejected = nonNegInt(d.rejected);
  if (seen === null || rejected === null) return null;
  const reasoningSeen = nonNegInt(d.reasoningSeen);
  return reasoningSeen !== null
    ? { outcome: d.outcome as QualityCalcDiagnosticOutcome, seen, rejected, reasoningSeen }
    : { outcome: d.outcome as QualityCalcDiagnosticOutcome, seen, rejected };
}

export function summarizeRetryComparison(retryJob: QualityBenchJob, parentJob: QualityBenchJob | null) {
  const parentById = new Map((parentJob?.results?.items ?? []).map((it) => [it.id, it]));
  const catMap = new Map<
    QualityCategory,
    { total: number; recovered: number; stillMissed: number; cutoffs: number; errors: number }
  >();
  const totals = { recovered: 0, stillMissed: 0, cutoffs: 0, errors: 0, calculations: 0, itemsWithCalculations: 0, carriedDrafts: 0, calculatorUnmet: 0 };
  const rows = (retryJob.results.items ?? []).map((row) => {
    const after = retryRowStatus(row);
    const outcome: RetryOutcome =
      after === "pass"
        ? "recovered"
        : after === "error"
          ? "error"
          : after === "cutoff" || after === "emptyCutoff"
            ? "cutoff"
            : "stillMissed";
    const p = parentById.get(row.id);
    const b = catMap.get(row.category) ?? { total: 0, recovered: 0, stillMissed: 0, cutoffs: 0, errors: 0 };
    const key = outcome === "cutoff" ? "cutoffs" : outcome === "error" ? "errors" : outcome;
    const calculationCount = typeof row.calculationCount === "number" && row.calculationCount > 0 ? row.calculationCount : 0;
    const carriedDraft = row.carriedDraft === true;
    const calculatorRequiredUnmet = after === "calcUnmet";
    b.total += 1;
    totals[key] += 1;
    if (calculationCount > 0) {
      totals.calculations += calculationCount;
      totals.itemsWithCalculations += 1;
    }
    if (carriedDraft) totals.carriedDrafts += 1;
    if (calculatorRequiredUnmet) totals.calculatorUnmet += 1;
    b[key] += 1;
    catMap.set(row.category, b);
    return {
      id: row.id,
      category: row.category,
      before: p ? retryRowStatus(p) : null,
      after,
      outcome,
      detail: row.error || row.detail || row.excerpt || null,
      answerFallback: Boolean(row.answerFallback),
      answerReserve: row.answerReserve,
      calculationCount,
      calcDiagnostics: normalizeCalcDiagnostics(row.calcDiagnostics),
      carriedDraft,
      calculatorRequiredUnmet,
    };
  });
  return {
    total: rows.length,
    ...totals,
    byCategory: QUALITY_CATEGORIES.filter((c) => catMap.has(c)).map((c) => ({ category: c, ...catMap.get(c)! })),
    rows,
  };
}
