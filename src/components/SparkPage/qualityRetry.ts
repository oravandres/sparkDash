import type { LlmBenchTarget, QualityBenchJob, QualityCategory, QualityItemResult, StartQualityBenchRequest } from "../../api/types";
import { QUALITY_CATEGORIES, qualityRetryable, qualityRowUnscored } from "../../shared/qualityBench.js";

export type RetryRowStatus = "pass" | "wrong" | "emptyCutoff" | "cutoff" | "error" | "disputed";
export type RetryOutcome = "recovered" | "stillMissed" | "cutoff" | "error";

export const isRetryJob = (job: Pick<QualityBenchJob, "config"> | null | undefined): boolean =>
  Boolean(job?.config?.retryOf || (job?.config?.retryItemIds?.length ?? 0) > 0);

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
): StartQualityBenchRequest {
  const idSet = new Set(selectedIds);
  const picked = retryableRows(sourceJob).filter((r) => idSet.has(r.id));
  const catSet = new Set(picked.map((r) => r.category));
  const cfg = sourceJob.config;
  return {
    port: Number.isInteger(cfg.port) ? cfg.port : fallbackPort,
    categories: QUALITY_CATEGORIES.filter((c) => catSet.has(c)),
    retryOf: sourceJob.benchId,
    retryItemIds: picked.map((r) => r.id),
    boundedThinking,
    concurrency: cfg.concurrency,
    ...(catSet.has("long") && cfg.longSizes?.length ? { longSizes: cfg.longSizes, longItems: cfg.longItems } : {}),
    label: label.trim(),
    modelId: cfg.modelId || fallbackModelId || undefined,
    ...(cfg.host ? { host: cfg.host, tls: cfg.tls } : {}),
  };
}

export function summarizeRetryComparison(retryJob: QualityBenchJob, parentJob: QualityBenchJob | null) {
  const parentById = new Map((parentJob?.results?.items ?? []).map((it) => [it.id, it]));
  const catMap = new Map<
    QualityCategory,
    { total: number; recovered: number; stillMissed: number; cutoffs: number; errors: number }
  >();
  const totals = { recovered: 0, stillMissed: 0, cutoffs: 0, errors: 0 };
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
    b.total += 1;
    totals[key] += 1;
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
    };
  });
  return {
    total: rows.length,
    ...totals,
    byCategory: QUALITY_CATEGORIES.filter((c) => catMap.has(c)).map((c) => ({ category: c, ...catMap.get(c)! })),
    rows,
  };
}
