import { getQualityBench, listQualityBench } from "../../api/client";
import type { BenchRunnerStatus, QualityBenchJob, QualityBenchListResponse, QualityItemResult, StartQualityBenchRequest } from "../../api/types";
import { qualityRetryable, qualityReviewReason, qualityRowUnscored } from "../../shared/qualityBench.js";
import { mmluProCleanFlag, supportsMmluProCleanHints, type MmluProCleanFlag } from "./mmluProClean";
import {
  buildRetryRequest, isAnswerlessCutoff, isAssistedRetryJob, isRequiredCalcRetryJob, isRetryJob,
  isVerifyReasoningRetryJob, localMmluProReview, retryRowStatus, type LocalMmluProReview, type RetryRowStatus,
} from "./qualityRetry";
import { retryHint, type RetryHint } from "./retryHints";

export type RetryExecutionMode = "standard" | "verify" | "optional" | "required";
export type RetryRowAssignment = RetryExecutionMode | "skip";
export type RetrySuggestedMode = RetryExecutionMode | "review" | "unknown";
export type RetrySuggestionReason = "transportError" | "answerlessCutoff" | "verify" | "required" | "optional" | "review" | "unknown";
export type RetryExclusionReason = "recovered" | "cleanFlag" | "auditFlag" | "localReview" | "reviewOnly" | "unknown";
export type RetrySiblingMode = "verify" | "required" | "optional" | "standardBounded" | "standardOriginal";
export type AuditReviewReason = NonNullable<ReturnType<typeof qualityReviewReason>>;
export type SiblingRecoveryStatus = "idle" | "loading" | "ok" | "stale" | "missing" | "partial" | "failed";
export type RetryQueueStatus = "running" | "stopped" | "failed" | "completed";
export type RetryQueueStepStatus = "pending" | "starting" | "running" | "completed" | "failed" | "stopped";

export const RETRY_EXECUTION_MODES: readonly RetryExecutionMode[] = ["standard", "verify", "optional", "required"];
export const MAX_SIBLING_DETAIL_FETCHES = 12;
const SIBLING_FETCH_CONCURRENCY = 4;
const MIN_BOUNDED_CONTEXT = 65536;

export interface RecoveredItemInfo { readonly benchId: string; readonly mode: RetrySiblingMode; readonly completedAt: number | null; }
export interface SiblingRecoveryState {
  readonly status: SiblingRecoveryStatus; readonly recoveredById: ReadonlyMap<string, RecoveredItemInfo>;
  readonly checkedSiblings: number; readonly failedSiblings: number; readonly skippedSiblings: number;
  readonly runnerDisconnected: boolean; readonly runner: BenchRunnerStatus | null; readonly error: string | null;
}
export interface RecommendedRetryItem {
  readonly row: QualityItemResult; readonly rowStatus: RetryRowStatus; readonly suggestedMode: RetrySuggestedMode;
  readonly suggestionReason: RetrySuggestionReason; readonly cleanFlag: MmluProCleanFlag | null;
  readonly auditReason: AuditReviewReason | null; readonly localReview: LocalMmluProReview | null;
  readonly recovered: RecoveredItemInfo | null; readonly defaultExclusionReasons: readonly RetryExclusionReason[];
  readonly defaultAssignment: RetryRowAssignment;
}
export interface RecommendedRetryGroupSelection { readonly mode: RetryExecutionMode; readonly itemIds: readonly string[]; }
export interface RecommendedRetryStep { readonly mode: RetryExecutionMode; readonly itemIds: readonly string[]; readonly request: StartQualityBenchRequest; }
export interface RetryQueueStepState {
  readonly mode: RetryExecutionMode; readonly itemIds: readonly string[]; readonly request: StartQualityBenchRequest;
  readonly status: RetryQueueStepStatus; readonly benchId: string | null; readonly error: string | null;
}
export interface RetryQueueState {
  readonly id: number; readonly sparkId: string; readonly targetKey: string; readonly parentBenchId: string;
  readonly status: RetryQueueStatus; readonly currentIndex: number; readonly steps: readonly RetryQueueStepState[];
  readonly stopRequested: boolean; readonly message: string | null;
}
export const EMPTY_SIBLING_RECOVERY: SiblingRecoveryState = {
  status: "idle", recoveredById: new Map(), checkedSiblings: 0, failedSiblings: 0, skippedSiblings: 0,
  runnerDisconnected: false, runner: null, error: null,
};

type SiblingParentJob = Pick<QualityBenchJob, "benchId" | "sparkId" | "config"> & Partial<Pick<QualityBenchJob, "engine">>;

const trimStr = (v: string | null | undefined): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const isCleanId = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v === v.trim();
const isMmluOnly = (cats: readonly string[] | undefined): boolean => Array.isArray(cats) && cats.length === 1 && cats[0] === "mmlupro";
const retryableMmluIds = (job: Pick<QualityBenchJob, "results">): Set<string> =>
  new Set((job.results?.items ?? []).filter((r) => r.category === "mmlupro" && qualityRetryable(r)).map((r) => r.id));

function hasSameHostTarget(
  a: Pick<StartQualityBenchRequest, "host" | "tls"> | undefined,
  b: Pick<StartQualityBenchRequest, "host" | "tls"> | undefined,
): boolean {
  const hostA = trimStr(a?.host), hostB = trimStr(b?.host);
  return hostA === hostB && Boolean(hostA && a?.tls) === Boolean(hostB && b?.tls);
}

function hasValidSiblingModeConfig(
  cfg: Pick<QualityBenchJob["config"], "boundedThinking" | "assistedRetry" | "requireCalculator" | "verifyReasoning" | "categories">,
): boolean {
  if (cfg.requireCalculator === true && cfg.assistedRetry !== true) return false;
  if (cfg.verifyReasoning === true && (cfg.assistedRetry === true || cfg.requireCalculator === true)) return false;
  if ((cfg.assistedRetry === true || cfg.verifyReasoning === true) && (cfg.boundedThinking !== true || !isMmluOnly(cfg.categories))) return false;
  return true;
}

export function canRecommendRetries(
  sourceJob: Pick<QualityBenchJob, "status" | "config" | "results"> | null | undefined,
  rows: readonly QualityItemResult[], canBound: boolean,
): boolean {
  return Boolean(
    canBound && sourceJob && sourceJob.status === "completed" && !isRetryJob(sourceJob) &&
      sourceJob.config?.suiteVersion === 2 && trimStr(sourceJob.config.host) === null &&
      supportsMmluProCleanHints(sourceJob) && rows.some((r) => r.category === "mmlupro" && qualityRetryable(r)),
  );
}

export function siblingRetryMode(job: Pick<QualityBenchJob, "config">): RetrySiblingMode {
  if (isVerifyReasoningRetryJob(job)) return "verify";
  if (isRequiredCalcRetryJob(job)) return "required";
  if (isAssistedRetryJob(job)) return "optional";
  return job.config?.boundedThinking ? "standardBounded" : "standardOriginal";
}

export function isCandidateSiblingRetry(
  entry: QualityBenchJob | null | undefined, parentJob: SiblingParentJob, targetIds: ReadonlySet<string>,
): boolean {
  if (!entry?.config || !parentJob?.config || !isCleanId(entry.benchId) || !isCleanId(parentJob.benchId)) return false;
  if (entry.benchId === parentJob.benchId || entry.sparkId !== parentJob.sparkId || isRetryJob(parentJob)) return false;
  if (entry.status !== "completed" || entry.error || entry.config.retryOf !== parentJob.benchId) return false;
  if (parentJob.config.suiteVersion !== 2 || entry.config.suiteVersion !== 2) return false;
  if (!Number.isInteger(parentJob.config.port) || entry.config.port !== parentJob.config.port) return false;
  if (!hasSameHostTarget(entry.config, parentJob.config) || trimStr(entry.config.modelId) !== trimStr(parentJob.config.modelId)) return false;
  const parentCtx = posInt(parentJob.config.contextLength), entryCtx = posInt(entry.config.contextLength);
  if (parentCtx !== null && entryCtx !== null && entryCtx !== parentCtx) return false;
  if (entry.config.boundedThinking === true && entryCtx !== null && entryCtx < MIN_BOUNDED_CONTEXT) return false;
  if (parentJob.config.scoringVersion != null && entry.config.scoringVersion != null &&
      entry.config.scoringVersion !== parentJob.config.scoringVersion) return false;
  const parentBackend = trimStr(parentJob.engine?.record?.backend), entryBackend = trimStr(entry.engine?.record?.backend);
  if (parentBackend && entryBackend && entryBackend !== parentBackend) return false;
  if (entry.config.boundedThinking === true && entryBackend && entryBackend !== "ds41-fast") return false;
  if (!Array.isArray(entry.config.categories) || !entry.config.categories.includes("mmlupro") || !hasValidSiblingModeConfig(entry.config)) return false;
  const ids = entry.config.retryItemIds;
  return Array.isArray(ids) && ids.length > 0 && ids.some((id) => typeof id === "string" && targetIds.has(id));
}

export function extractRecoveredFromSibling(
  detail: QualityBenchJob | null | undefined, expectedBenchId: string, parentJob: SiblingParentJob, targetIds: ReadonlySet<string>,
): { ok: true; recoveredIds: string[]; mode: RetrySiblingMode; completedAt: number | null } | { ok: false } {
  if (!detail || typeof detail !== "object" || detail.benchId !== expectedBenchId || !isCandidateSiblingRetry(detail, parentJob, targetIds)) {
    return { ok: false };
  }
  const selected = detail.config?.retryItemIds, items = detail.results?.items, categories = detail.config?.categories;
  if (!Array.isArray(selected) || !selected.length || !Array.isArray(items) || !items.length || !Array.isArray(categories)) return { ok: false };
  const selectedSet = new Set<string>();
  for (const id of selected) {
    if (!isCleanId(id) || selectedSet.has(id)) return { ok: false };
    selectedSet.add(id);
  }
  if (items.length !== selectedSet.size) return { ok: false };
  const categorySet = new Set<string>(categories), seenRowIds = new Set<string>(), recoveredSet = new Set<string>();
  for (const row of items) {
    if (!row || typeof row !== "object" || !isCleanId(row.id) || typeof row.category !== "string" || typeof row.ok !== "boolean" ||
        !categorySet.has(row.category) || !selectedSet.has(row.id) || seenRowIds.has(row.id)) return { ok: false };
    seenRowIds.add(row.id);
    if (row.category === "mmlupro" && targetIds.has(row.id) && row.ok === true &&
        !row.error && !row.disputed && row.calculatorRequiredUnmet !== true && qualityRowUnscored(row) === null) {
      recoveredSet.add(row.id);
    }
  }
  if (seenRowIds.size !== selectedSet.size) return { ok: false };
  return { ok: true, recoveredIds: [...recoveredSet], mode: siblingRetryMode(detail), completedAt: detail.completedAt ?? detail.startedAt ?? null };
}

export async function loadSiblingRecoveries(
  sparkId: string, parentJob: QualityBenchJob, targetIds: ReadonlySet<string>, benchPort: number,
  listFn: (id: string, port?: number, historyPort?: number | "all", view?: "poll") => Promise<QualityBenchListResponse> = listQualityBench,
  getFn: (id: string, benchId: string) => Promise<QualityBenchJob> = getQualityBench,
): Promise<SiblingRecoveryState> {
  if (!targetIds.size) return { ...EMPTY_SIBLING_RECOVERY, status: "ok" };
  if (parentJob.sparkId !== sparkId) return { ...EMPTY_SIBLING_RECOVERY, status: "failed", error: "Parent benchmark does not match Spark" };
  const queryPort = Number.isInteger(parentJob.config?.port) ? parentJob.config.port : benchPort;
  let data: QualityBenchListResponse;
  try { data = await listFn(sparkId, queryPort, "all", "poll"); }
  catch (err: unknown) { return { ...EMPTY_SIBLING_RECOVERY, status: "failed", error: err instanceof Error ? err.message : String(err) }; }
  const runner = data?.runner ?? null;
  if (runner?.mode === "remote" && (!runner.connected || runner.stale)) {
    return { ...EMPTY_SIBLING_RECOVERY, status: "stale", runnerDisconnected: !runner.connected, runner, error: runner.error };
  }
  if (!Array.isArray(data?.history)) return { ...EMPTY_SIBLING_RECOVERY, status: "failed", runner, error: "Invalid history response" };
  const parentInHistory = data.history.some((h) => h?.benchId === parentJob.benchId && h?.sparkId === parentJob.sparkId);
  const candidates = data.history
    .filter((h) => isCandidateSiblingRetry(h, parentJob, targetIds))
    .sort((a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0));
  const toInspect = candidates.slice(0, MAX_SIBLING_DETAIL_FETCHES), skippedSiblings = Math.max(0, candidates.length - toInspect.length);
  const recoveredById = new Map<string, RecoveredItemInfo>();
  let checkedSiblings = 0, failedSiblings = 0;
  for (let i = 0; i < toInspect.length; i += SIBLING_FETCH_CONCURRENCY) {
    const batch = toInspect.slice(i, i + SIBLING_FETCH_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map(async (e) => (Array.isArray(e.results?.items) && e.results.items.length > 0 ? e : await getFn(sparkId, e.benchId))),
    );
    for (let j = 0; j < settled.length; j += 1) {
      const detail = settled[j].status === "fulfilled" ? (settled[j] as PromiseFulfilledResult<QualityBenchJob>).value : null;
      const summaryIds = batch[j].config?.retryItemIds ?? [];
      const parsed = detail && matchesStepItemIds(detail.config?.retryItemIds, summaryIds)
        ? extractRecoveredFromSibling(detail, batch[j].benchId, parentJob, targetIds)
        : ({ ok: false } as const);
      if (!parsed.ok) { failedSiblings += 1; continue; }
      checkedSiblings += 1;
      for (const id of parsed.recoveredIds) {
        if (!recoveredById.has(id)) recoveredById.set(id, { benchId: batch[j].benchId, mode: parsed.mode, completedAt: parsed.completedAt });
      }
    }
  }
  const status: SiblingRecoveryStatus = failedSiblings > 0 || skippedSiblings > 0 ? "partial" : !parentInHistory ? "missing" : "ok";
  return { status, recoveredById, checkedSiblings, failedSiblings, skippedSiblings, runnerDisconnected: false, runner, error: null };
}

export function buildMmluProRecommendations(
  sourceJob: Pick<QualityBenchJob, "status" | "config" | "results"> | null | undefined,
  rows: readonly QualityItemResult[], recoveredById: ReadonlyMap<string, RecoveredItemInfo>,
): RecommendedRetryItem[] {
  if (!sourceJob || sourceJob.status !== "completed" || isRetryJob(sourceJob) ||
      sourceJob.config?.suiteVersion !== 2 || !supportsMmluProCleanHints(sourceJob)) return [];
  return rows.filter((r) => r.category === "mmlupro" && qualityRetryable(r)).map((row) => {
    const rowStatus = retryRowStatus(row), cleanFlag = mmluProCleanFlag(row.id, sourceJob.config.suiteVersion, row.category);
    const auditReason = qualityReviewReason(row.id, sourceJob.config.suiteVersion);
    const localReview = localMmluProReview(row.id, sourceJob.config.suiteVersion, row.category);
    const recovered = recoveredById.get(row.id) ?? null;
    // Transport failures and answerless cutoffs use ordinary retry first; flags never decide mode.
    let suggestedMode: RetrySuggestedMode, suggestionReason: RetrySuggestionReason;
    if (rowStatus === "error") { suggestedMode = "standard"; suggestionReason = "transportError"; }
    else if (rowStatus === "emptyCutoff" || isAnswerlessCutoff(row)) { suggestedMode = "standard"; suggestionReason = "answerlessCutoff"; }
    else { const hint: RetryHint | null = retryHint(row.id); suggestedMode = hint ?? "unknown"; suggestionReason = hint ?? "unknown"; }
    const defaultExclusionReasons: RetryExclusionReason[] = [];
    if (recovered) defaultExclusionReasons.push("recovered");
    if (cleanFlag) defaultExclusionReasons.push("cleanFlag");
    if (auditReason && !cleanFlag) defaultExclusionReasons.push("auditFlag");
    if (localReview) defaultExclusionReasons.push("localReview");
    if (suggestedMode === "review") defaultExclusionReasons.push("reviewOnly");
    if (suggestedMode === "unknown") defaultExclusionReasons.push("unknown");
    const defaultAssignment: RetryRowAssignment =
      defaultExclusionReasons.length > 0 || suggestedMode === "review" || suggestedMode === "unknown" ? "skip" : suggestedMode;
    return { row, rowStatus, suggestedMode, suggestionReason, cleanFlag, auditReason, localReview, recovered, defaultExclusionReasons, defaultAssignment };
  });
}

export function matchesModeFlags(
  cfg: Pick<StartQualityBenchRequest, "boundedThinking" | "assistedRetry" | "requireCalculator" | "verifyReasoning"> | undefined,
  mode: RetryExecutionMode,
): boolean {
  if (!cfg || cfg.boundedThinking !== true) return false;
  if (mode === "verify") return cfg.verifyReasoning === true && cfg.assistedRetry !== true && cfg.requireCalculator !== true;
  if (mode === "required") return cfg.assistedRetry === true && cfg.requireCalculator === true && cfg.verifyReasoning !== true;
  if (mode === "optional") return cfg.assistedRetry === true && cfg.requireCalculator !== true && cfg.verifyReasoning !== true;
  if (mode === "standard") return cfg.assistedRetry !== true && cfg.requireCalculator !== true && cfg.verifyReasoning !== true;
  return false;
}

export function matchesStepItemIds(actual: readonly string[] | undefined, expected: readonly string[]): boolean {
  if (!Array.isArray(actual) || actual.length === 0 || actual.length !== expected.length) return false;
  const expSet = new Set<string>(), seenActual = new Set<string>();
  for (const id of expected) {
    if (!isCleanId(id) || expSet.has(id)) return false;
    expSet.add(id);
  }
  for (const id of actual) {
    if (!isCleanId(id) || !expSet.has(id) || seenActual.has(id)) return false;
    seenActual.add(id);
  }
  return seenActual.size === expSet.size;
}

export function buildRecommendedSteps(
  sourceJob: QualityBenchJob, groups: readonly RecommendedRetryGroupSelection[],
  fallbackPort: number, fallbackModelId: string | null, label: string,
): RecommendedRetryStep[] {
  const validMmluIds = retryableMmluIds(sourceJob), seenIds = new Set<string>(), byMode = new Map<RetryExecutionMode, string[]>();
  for (const g of groups) {
    if (!RETRY_EXECUTION_MODES.includes(g.mode)) continue;
    const bucket = byMode.get(g.mode) ?? [];
    for (const id of g.itemIds) if (validMmluIds.has(id) && !seenIds.has(id)) { seenIds.add(id); bucket.push(id); }
    byMode.set(g.mode, bucket);
  }
  return RETRY_EXECUTION_MODES.flatMap((mode) => {
    const ids = byMode.get(mode);
    if (!ids?.length) return [];
    const request = buildRetryRequest(
      sourceJob, ids, true, fallbackPort, fallbackModelId, label,
      mode === "optional" || mode === "required", mode === "required", mode === "verify",
    );
    const retryIds = request.retryItemIds ?? [];
    return retryIds.length ? [{ mode, itemIds: retryIds, request }] : [];
  });
}

export function validateRecommendedSteps(sourceJob: QualityBenchJob | null | undefined, steps: readonly RecommendedRetryStep[]): boolean {
  if (!sourceJob || sourceJob.status !== "completed" || isRetryJob(sourceJob) || sourceJob.config?.suiteVersion !== 2 ||
      trimStr(sourceJob.config.host) !== null || !supportsMmluProCleanHints(sourceJob) || !steps.length) return false;
  const validMmluIds = retryableMmluIds(sourceJob);
  const srcPort = Number.isInteger(sourceJob.config.port) ? sourceJob.config.port : null, srcModel = trimStr(sourceJob.config.modelId);
  const seenModes = new Set<RetryExecutionMode>(), seenIds = new Set<string>();
  for (const s of steps) {
    const reqModel = trimStr(s?.request?.modelId);
    if (!s?.request || !RETRY_EXECUTION_MODES.includes(s.mode) || seenModes.has(s.mode) || !s.itemIds.length ||
        s.request.retryOf !== sourceJob.benchId || trimStr(s.request.host) !== null ||
        (srcPort !== null && s.request.port !== srcPort) ||
        (srcModel !== null && reqModel !== null && reqModel !== srcModel) ||
        !isMmluOnly(s.request.categories) || !matchesModeFlags(s.request, s.mode) || !matchesStepItemIds(s.request.retryItemIds, s.itemIds)) {
      return false;
    }
    seenModes.add(s.mode);
    for (const id of s.itemIds) { if (!validMmluIds.has(id) || seenIds.has(id)) return false; seenIds.add(id); }
  }
  return true;
}

export function matchesQueueStepJob(
  job: QualityBenchJob | null | undefined, sparkId: string, parentBenchId: string,
  step: Pick<RetryQueueStepState, "mode" | "itemIds" | "benchId" | "request">, requireBenchId = false,
): boolean {
  if (!job?.config || !step?.request || !isCleanId(job.benchId) || !isCleanId(parentBenchId) || job.benchId === parentBenchId) return false;
  if (requireBenchId && (!step.benchId || job.benchId !== step.benchId)) return false;
  if (job.sparkId !== sparkId || job.config.retryOf !== parentBenchId || job.config.noiseFloor === true) return false;
  if (step.request.retryOf !== undefined && step.request.retryOf !== parentBenchId) return false;
  if (!Number.isInteger(job.config.port)) return false;
  if (step.request.port !== undefined && (!Number.isInteger(step.request.port) || job.config.port !== step.request.port)) return false;
  if (trimStr(job.config.host) !== null || trimStr(step.request.host) !== null) return false;
  const reqModel = trimStr(step.request.modelId);
  if (reqModel !== null && trimStr(job.config.modelId) !== reqModel) return false;
  const ctx = posInt(job.config.contextLength);
  if (job.config.suiteVersion !== 2 || ctx === null || ctx < MIN_BOUNDED_CONTEXT) return false;
  const backend = trimStr(job.engine?.record?.backend);
  if (backend !== null && backend !== "ds41-fast") return false;
  if (!isMmluOnly(job.config.categories) || !isMmluOnly(step.request.categories)) return false;
  if (step.request.retryItemIds !== undefined && !matchesStepItemIds(step.request.retryItemIds, step.itemIds)) return false;
  return matchesModeFlags(job.config, step.mode) && matchesStepItemIds(job.config.retryItemIds, step.itemIds);
}

export function createRetryQueue(
  id: number, sparkId: string, targetKey: string, parentBenchId: string, steps: readonly RecommendedRetryStep[],
): RetryQueueState {
  return {
    id, sparkId, targetKey, parentBenchId, status: "running", currentIndex: 0, stopRequested: false, message: null,
    steps: steps.map((s, idx): RetryQueueStepState => ({
      mode: s.mode, itemIds: [...s.itemIds], request: s.request, status: idx === 0 ? "starting" : "pending", benchId: null, error: null,
    })),
  };
}

export function haltRetryQueue(
  queue: RetryQueueState, status: "stopped" | "failed", message: string, markCurrentFailed = false,
): RetryQueueState {
  return {
    ...queue, status, stopRequested: true, message,
    steps: queue.steps.map((step, idx): RetryQueueStepState =>
      idx === queue.currentIndex && (step.status === "starting" || step.status === "running")
        ? (markCurrentFailed ? { ...step, status: "failed", error: message } : { ...step, status: "stopped" })
        : step.status === "pending" ? { ...step, status: "stopped" } : step),
  };
}
