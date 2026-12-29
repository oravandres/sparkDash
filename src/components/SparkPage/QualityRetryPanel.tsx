import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getQualityBench, listQualityBench } from "../../api/client";
import type { BenchRunnerStatus, QualityBenchJob, QualityCalcDiagnostics, QualityItemResult } from "../../api/types";
import { QUALITY_LABEL_MAX } from "../../shared/qualityBench.js";
import { isRunnerUnavailableError } from "./BenchRunnerNotice";
import { useQualityCategoryLabels } from "./qualityCategoryLabels";
import { MMLU_PRO_CLEAN_VERSION, supportsMmluProCleanHints } from "./mmluProClean";
import { useMmluProCleanLabels } from "./MmluProCleanDetails";
import {
  canAssistRetrySelection, isAssistedRetryJob, isRequiredCalcRetryJob, isRetryPresetItem, isVerifyReasoningRetryJob, localMmluProReview, normalizeCalcDiagnostics, retryRowStatus, summarizeRetryComparison,
  type LocalMmluProReviewConfidence, type LocalMmluProReviewReason, type RetryOutcome, type RetryRowStatus,
} from "./qualityRetry";
import {
  buildMmluProRecommendations, canRecommendRetries, EMPTY_SIBLING_RECOVERY, loadSiblingRecoveries, RETRY_EXECUTION_MODES,
  type AuditReviewReason, type RecommendedRetryGroupSelection, type RetryExclusionReason, type RetryExecutionMode,
  type RetryQueueState, type RetryQueueStepStatus, type RetryRowAssignment, type RetrySiblingMode, type RetrySuggestionReason, type SiblingRecoveryState,
} from "./retryRecommendations";

const sourceTitle = (job: QualityBenchJob) => [job.config.label, job.config.modelId].filter(Boolean).join(" · ") || job.benchId;

export function useLocalMmluProReviewLabels(): { reasons: Record<LocalMmluProReviewReason, string>; confidence: Record<LocalMmluProReviewConfidence, string> } {
  const { t } = useTranslation("benchmarks");
  return {
    reasons: {
      multipleTrue: t("quality.localReview.reasons.multipleTrue"), descartesRoots: t("quality.localReview.reasons.descartesRoots"),
      roundingPair: t("quality.localReview.reasons.roundingPair"), anatomyAmbiguous: t("quality.localReview.reasons.anatomyAmbiguous"),
      bookXReading: t("quality.localReview.reasons.bookXReading"),
    },
    confidence: { high: t("quality.localReview.confidence.high"), medium: t("quality.localReview.confidence.medium"), unconfirmed: t("quality.localReview.confidence.unconfirmed") },
  };
}

export function useCalcDiagnosticFormatter() {
  const { t } = useTranslation("benchmarks");
  return (calculationCount: number | undefined, rawDiag: QualityCalcDiagnostics | null | undefined, calculatorRequiredUnmet = false): string[] => {
    const count = typeof calculationCount === "number" && calculationCount > 0 ? calculationCount : 0;
    const diag = normalizeCalcDiagnostics(rawDiag);
    if (!diag) return count > 0 ? [t("quality.retry.rowCalcs", { count })] : [];
    const parts: string[] = [];
    if (diag.outcome === "executed") {
      parts.push(
        count > 0
          ? diag.rejected > 0 ? t("quality.retry.calcExecutedMixed", { count, rejected: diag.rejected }) : t("quality.retry.rowCalcs", { count })
          : diag.rejected > 0 ? t("quality.retry.calcExecutedRejected", { rejected: diag.rejected }) : t("quality.retry.calcExecuted"),
      );
    } else if (diag.outcome === "none") parts.push(t("quality.retry.calcNone"));
    else if (diag.outcome === "invalid") parts.push(diag.rejected > 0 ? t("quality.retry.calcInvalidCount", { count: diag.rejected }) : t("quality.retry.calcInvalid"));
    else if (diag.outcome === "final") {
      parts.push(
        calculatorRequiredUnmet
          ? diag.seen > 0 && diag.rejected > 0 ? t("quality.retry.calcFinalUnmetMixed", { count: diag.seen, rejected: diag.rejected })
            : diag.seen > 0 ? t("quality.retry.calcFinalUnmetSeen", { count: diag.seen })
            : t("quality.retry.calcFinalUnmet")
          : diag.seen > 0 && diag.rejected > 0 ? t("quality.retry.calcFinalMixed", { count: diag.seen, rejected: diag.rejected })
            : diag.seen > 0 ? t("quality.retry.calcFinalSeen", { count: diag.seen })
            : t("quality.retry.calcFinal"),
      );
    } else if (diag.outcome === "blocked") parts.push(t("quality.retry.calcBlocked"));
    if (diag.reasoningSeen && diag.reasoningSeen > 0) parts.push(t("quality.retry.calcReasoning", { count: diag.reasoningSeen }));
    return parts;
  };
}

export function AssistedRetryBadges({ job }: { job: Pick<QualityBenchJob, "config"> }) {
  const { t } = useTranslation("benchmarks");
  if (isVerifyReasoningRetryJob(job)) {
    return <span className="tag tag--info q-retry__assist-tag">{t("quality.retry.verifyBadge")}</span>;
  }
  if (!isAssistedRetryJob(job)) return null;
  const required = isRequiredCalcRetryJob(job);
  return (
    <>
      <span className="tag tag--warn q-retry__assist-tag">{t("quality.retry.assistedBadge")}</span>
      <span className={`tag${required ? " tag--acc" : ""} q-retry__assist-tag`}>
        {required ? t("quality.retry.calcRequiredBadge") : t("quality.retry.calcOptionalBadge")}
      </span>
    </>
  );
}

function useRetryStatusLabels(): Record<RetryRowStatus, string> {
  const { t } = useTranslation("benchmarks");
  return {
    pass: t("quality.retry.statusPass"),
    wrong: t("quality.retry.statusWrong"),
    calcUnmet: t("quality.retry.statusCalcUnmet"),
    emptyCutoff: t("quality.retry.statusEmptyCutoff"),
    cutoff: t("quality.retry.statusCutoff"),
    error: t("quality.retry.statusError"),
    disputed: t("quality.retry.statusWrong"),
  };
}

function useRetryModeLabels(): Record<RetryExecutionMode, string> {
  const { t } = useTranslation("benchmarks");
  return { standard: t("quality.retry.recGroupStandard"), verify: t("quality.retry.recGroupVerify"), optional: t("quality.retry.recGroupOptional"), required: t("quality.retry.recGroupRequired") };
}

function useRecommendationText() {
  const { t } = useTranslation("benchmarks");
  const modeLabels = useRetryModeLabels();
  const auditLabels: Record<AuditReviewReason, string> = {
    missingStatements: t("quality.review.missingStatements"), missingEnergy: t("quality.review.missingEnergy"), trainTest: t("quality.review.trainTest"),
    overflow: t("quality.review.overflow"), pressure: t("quality.review.pressure"), spread: t("quality.review.spread"), genome: t("quality.review.genome"), rootPairs: t("quality.review.rootPairs"),
  };
  const groupHints: Record<RetryExecutionMode, string> = { standard: t("quality.retry.recGroupStandardHint"), verify: t("quality.retry.recReasonVerify"), optional: t("quality.retry.recReasonOptional"), required: t("quality.retry.recReasonRequired") };
  const reasons: Record<RetrySuggestionReason, string> = {
    transportError: t("quality.retry.recReasonTransport"), answerlessCutoff: t("quality.retry.recReasonAnswerless"), verify: t("quality.retry.recReasonVerify"),
    required: t("quality.retry.recReasonRequired"), optional: t("quality.retry.recReasonOptional"), review: t("quality.retry.recReasonReview"), unknown: t("quality.retry.recReasonUnknown"),
  };
  const siblingModes: Record<RetrySiblingMode, string> = {
    verify: t("quality.retry.recGroupVerify"), required: t("quality.retry.recGroupRequired"), optional: t("quality.retry.recGroupOptional"),
    standardBounded: t("quality.retry.recGroupStandard"), standardOriginal: t("quality.retry.recRecoveredStandardOriginal"),
  };
  const exclusions: Record<RetryExclusionReason, string> = {
    recovered: t("quality.retry.recExclRecovered"), cleanFlag: t("quality.retry.recExclClean", { version: MMLU_PRO_CLEAN_VERSION }),
    auditFlag: t("quality.retry.recExclAudit"), localReview: t("quality.retry.recExclLocal"), reviewOnly: t("quality.retry.recExclReview"), unknown: t("quality.retry.recExclUnknown"),
  };
  return { modeLabels, auditLabels, groupHints, reasons, siblingModes, exclusions };
}

export function RetryQueueBanner({ queue, activeBenchId, canViewStep, onStopRemaining, onDismiss, onViewStep }: {
  queue: RetryQueueState; activeBenchId: string | null; canViewStep: boolean;
  onStopRemaining: () => void; onDismiss: () => void; onViewStep: (benchId: string) => void;
}) {
  const { t } = useTranslation("benchmarks");
  const modeLabels = useRetryModeLabels();
  const qLabels: Record<RetryQueueState["status"], string> = { running: t("quality.retry.queueStatusRunning"), completed: t("quality.retry.queueStatusCompleted"), stopped: t("quality.retry.queueStatusStopped"), failed: t("quality.retry.queueStatusFailed") };
  const sLabels: Record<RetryQueueStepStatus, string> = { pending: t("quality.retry.queueStepPending"), starting: t("quality.retry.queueStepStarting"), running: t("quality.retry.queueStatusRunning"), completed: t("quality.retry.queueStepCompleted"), stopped: t("quality.retry.queueStatusStopped"), failed: t("quality.retry.queueStatusFailed") };
  const doneCount = queue.steps.filter((s) => s.status === "completed").length;
  const hasPending = queue.steps.some((s) => s.status === "pending");
  const pillStatus = queue.status === "completed" ? "completed" : queue.status === "failed" ? "failed" : "cancelled";
  return (
    <section className="q-retry q-retry-queue" aria-label={t("quality.retry.queueTitle", { done: doneCount, total: queue.steps.length })}>
      <div className="q-retry__head">
        <div className="q-retry__badges">
          <b className="bench-sheet__section-title">{t("quality.retry.queueTitle", { done: doneCount, total: queue.steps.length })}</b>
          <span className={`bench-status-pill bench-status-pill--${pillStatus}`} role="status" aria-live="polite">{qLabels[queue.status]}</span>
          {queue.status === "running" && queue.stopRequested && <span className="tag tag--warn q-retry__assist-tag">{t("quality.retry.queueStopping")}</span>}
        </div>
        <div className="q-rec-banner__actions">
          {queue.status === "running" && hasPending && !queue.stopRequested && <button type="button" className="btn btn--sm btn--ghost" onClick={onStopRemaining}>{t("quality.retry.queueStopRemaining")}</button>}
          {queue.status !== "running" && <button type="button" className="btn btn--sm btn--ghost" onClick={onDismiss}>{t("quality.retry.queueDismiss")}</button>}
        </div>
      </div>
      {queue.status === "running" && <p className="bench-sheet__hint">{t("quality.retry.queueKeepOpen")}</p>}
      {queue.message && <p className={queue.status === "failed" ? "bench-sheet__error" : "bench-sheet__hint"} role={queue.status === "failed" ? "alert" : "status"}>{queue.message}</p>}
      <ol className="q-retry-queue__steps">
        {queue.steps.map((step, idx) => (
          <li key={`${step.mode}-${idx}`} className={`q-retry-queue__step q-retry-queue__step--${step.status}`}>
            <span className="q-retry-queue__mode">{modeLabels[step.mode]}</span>
            <span className="q-muted">{t("quality.retry.recGroupCount", { count: step.itemIds.length })}</span>
            <span className="q-retry-queue__state">{sLabels[step.status]}</span>
            {canViewStep && step.status === "completed" && step.benchId && step.benchId !== activeBenchId && <button type="button" className="qsel-bulk__btn" onClick={() => onViewStep(step.benchId!)}>{t("quality.retry.queueViewStep")}</button>}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function QualityRetryReview({
  sparkId, benchPort, runner = null, sourceJob, rows, canBound, submitting, onCancel, onSubmit, onSubmitRecommended,
}: {
  sparkId?: string; benchPort?: number; runner?: BenchRunnerStatus | null; sourceJob: QualityBenchJob; rows: QualityItemResult[];
  canBound: boolean; submitting: boolean; onCancel: () => void;
  onSubmit: (selectedIds: string[], boundedThinking: boolean, label: string, assistedRetry: boolean, requireCalculator: boolean, verifyReasoning: boolean) => void;
  onSubmitRecommended?: (groups: RecommendedRetryGroupSelection[], label: string) => void;
}) {
  const { t } = useTranslation("benchmarks");
  const qualityCategories = useQualityCategoryLabels();
  const statusLabels = useRetryStatusLabels();
  const localReviewLabels = useLocalMmluProReviewLabels();
  const cleanLabels = useMmluProCleanLabels();
  const recText = useRecommendationText();
  const localReviewSupported = useMemo(() => supportsMmluProCleanHints(sourceJob), [sourceJob]);
  const canRecommend = useMemo(() => Boolean(onSubmitRecommended && sparkId && canRecommendRetries(sourceJob, rows, canBound)), [onSubmitRecommended, sparkId, sourceJob, rows, canBound]);
  const policyGroup = useId(), requireCalcHintId = useId(), verifyHintId = useId();
  const [view, setView] = useState<"manual" | "recommended">("manual");
  const presetIds = useMemo(() => rows.filter(isRetryPresetItem).map((r) => r.id), [rows]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(presetIds));
  const [boundedThinking, setBoundedThinking] = useState(canBound);
  const [assistedRetry, setAssistedRetry] = useState(false);
  const [requireCalculator, setRequireCalculator] = useState(false);
  const [verifyReasoning, setVerifyReasoning] = useState(false);
  const [label, setLabel] = useState("");
  const [recoveryState, setRecoveryState] = useState<SiblingRecoveryState>(EMPTY_SIBLING_RECOVERY);
  const [recheckSeq, setRecheckSeq] = useState(0);
  const [loadedHistoryKey, setLoadedHistoryKey] = useState<string | null>(null);
  const [historyOptIn, setHistoryOptIn] = useState(false);
  const [rowOverrides, setRowOverrides] = useState<Map<string, RetryRowAssignment>>(() => new Map());
  const [excludedGroups, setExcludedGroups] = useState<Set<RetryExecutionMode>>(() => new Set());

  const mmluIdSet = useMemo(() => new Set(rows.filter((r) => r.category === "mmlupro").map((r) => r.id)), [rows]);
  const mmluIdKey = useMemo(() => [...mmluIdSet].sort().join(","), [mmluIdSet]);
  const historyKey = `${sparkId ?? ""}:${sourceJob.benchId}:${benchPort ?? sourceJob.config.port ?? ""}:${mmluIdKey}:${recheckSeq}`;
  const nonMmluCount = rows.length - mmluIdSet.size;
  const historyPending = recoveryState.status === "idle" || recoveryState.status === "loading" || loadedHistoryKey !== historyKey;

  const startHistoryCheck = (force = false) => {
    if (submitting || (!force && view === "recommended" && historyPending)) return;
    setHistoryOptIn(false); setLoadedHistoryKey(null);
    setRecoveryState((p) => (p.status === "loading" && p.error === null ? p : { ...p, status: "loading", error: null }));
    setRecheckSeq((n) => n + 1);
  };
  const openRecommended = () => { startHistoryCheck(true); setView("recommended"); };
  const openManual = () => { setHistoryOptIn(false); setLoadedHistoryKey(null); setView("manual"); };
  useEffect(() => { if (!canRecommend && view === "recommended") { setHistoryOptIn(false); setLoadedHistoryKey(null); setView("manual"); } }, [canRecommend, view]);

  useEffect(() => {
    if (view !== "recommended" || !canRecommend || !sparkId) return;
    let cancelled = false, fetchRunnerDown = false;
    setHistoryOptIn(false); setLoadedHistoryKey(null);
    setRecoveryState((p) => (p.status === "loading" && p.error === null ? p : { ...p, status: "loading", error: null }));
    const onErr = (err: unknown) => {
      if (cancelled) return;
      const down = fetchRunnerDown || isRunnerUnavailableError(err);
      const message = err instanceof Error ? err.message : String(err);
      setRecoveryState({ ...EMPTY_SIBLING_RECOVERY, status: down ? "stale" : "failed", runnerDisconnected: down, error: message });
      setLoadedHistoryKey(historyKey);
    };
    try {
      void loadSiblingRecoveries(sparkId, sourceJob, mmluIdSet, benchPort ?? sourceJob.config.port,
        async (id, port, hp, listView) => { try { return await listQualityBench(id, port, hp, listView); } catch (e: unknown) { if (isRunnerUnavailableError(e)) fetchRunnerDown = true; throw e; } },
        async (id, bid) => { try { return await getQualityBench(id, bid); } catch (e: unknown) { if (isRunnerUnavailableError(e)) fetchRunnerDown = true; throw e; } },
      ).then((res) => {
        if (cancelled) return;
        setRecoveryState(fetchRunnerDown ? { ...res, status: "stale" as const, runnerDisconnected: true } : res);
        setLoadedHistoryKey(historyKey);
      }).catch(onErr);
    } catch (err: unknown) { onErr(err); }
    return () => { cancelled = true; };
  }, [view, canRecommend, sparkId, sourceJob, mmluIdSet, benchPort, historyKey]);

  const recItems = useMemo(() => (view === "recommended" && canRecommend ? buildMmluProRecommendations(sourceJob, rows, recoveryState.recoveredById) : []), [view, canRecommend, sourceJob, rows, recoveryState.recoveredById]);
  const recBuckets = useMemo(() => {
    const byMode: Record<RetryExecutionMode, string[]> = { standard: [], verify: [], optional: [], required: [] };
    let skipped = 0;
    for (const item of recItems) {
      const assigned = rowOverrides.get(item.row.id) ?? item.defaultAssignment;
      if (assigned === "skip") skipped += 1; else byMode[assigned].push(item.row.id);
    }
    const selectedGroups: RecommendedRetryGroupSelection[] = RETRY_EXECUTION_MODES.filter((m) => !excludedGroups.has(m) && byMode[m].length > 0).map((m) => ({ mode: m, itemIds: byMode[m] }));
    return { byMode, skipped, selectedGroups, selectedItemCount: selectedGroups.reduce((n, g) => n + g.itemIds.length, 0) };
  }, [recItems, rowOverrides, excludedGroups]);

  const hasOverrides = rowOverrides.size > 0 || excludedGroups.size > 0;
  const remoteBlocked = recoveryState.status === "stale" || recoveryState.runnerDisconnected || Boolean(recoveryState.runner?.mode === "remote" && (!recoveryState.runner.connected || recoveryState.runner.stale)) || Boolean(runner?.mode === "remote" && (!runner.connected || runner.stale));
  const historyDegraded = !historyPending && (remoteBlocked || recoveryState.status === "failed" || recoveryState.status === "missing" || recoveryState.status === "partial");
  const canRunRecommended = !submitting && recBuckets.selectedGroups.length > 0 && !historyPending && !remoteBlocked && (recoveryState.status === "ok" || (historyDegraded && historyOptIn));
  useEffect(() => { if (remoteBlocked && historyOptIn) setHistoryOptIn(false); }, [remoteBlocked, historyOptIn]);
  const setRowMode = (id: string, mode: RetryRowAssignment, def: RetryRowAssignment) => setRowOverrides((p) => { const n = new Map(p); if (mode === def) n.delete(id); else n.set(id, mode); return n; });
  const toggleGroup = (mode: RetryExecutionMode) => setExcludedGroups((p) => { const n = new Set(p); n.has(mode) ? n.delete(mode) : n.add(mode); return n; });

  const validSelected = useMemo(() => rows.filter((r) => selectedIds.has(r.id)).map((r) => r.id), [rows, selectedIds]);
  const hasMmluPro = useMemo(() => rows.some((r) => r.category === "mmlupro"), [rows]);
  const canAssist = useMemo(() => canAssistRetrySelection(rows, validSelected, canBound, boundedThinking), [rows, validSelected, canBound, boundedThinking]);
  useEffect(() => {
    if (!canAssist && assistedRetry) setAssistedRetry(false);
    if ((!canAssist || !assistedRetry) && requireCalculator) setRequireCalculator(false);
    if (!canAssist && verifyReasoning) setVerifyReasoning(false);
  }, [canAssist, assistedRetry, requireCalculator, verifyReasoning]);
  const assistedActive = canAssist && assistedRetry && !verifyReasoning, requireCalcActive = assistedActive && requireCalculator;
  const verifyActive = canAssist && verifyReasoning && !assistedRetry && !requireCalculator;
  const presetActive = presetIds.length > 0 && validSelected.length === presetIds.length && presetIds.every((id) => selectedIds.has(id));
  const toggle = (id: string) => setSelectedIds((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });

  const viewSwitcher = canRecommend ? (
    <div className="qsel-bulk" role="group" aria-label={t("quality.retry.modeSwitchAria")}>
      <button type="button" className={`qsel-bulk__btn${view === "manual" ? " is-active" : ""}`} aria-pressed={view === "manual"} disabled={submitting} onClick={() => { if (view !== "manual") openManual(); }}>{t("quality.retry.modeManual")}</button>
      <button type="button" className={`qsel-bulk__btn${view === "recommended" ? " is-active" : ""}`} aria-pressed={view === "recommended"} disabled={submitting} onClick={() => { if (view !== "recommended") openRecommended(); }}>{t("quality.retry.modeRecommended")}</button>
    </div>
  ) : null;

  if (view === "recommended" && canRecommend) {
    const recoveredCount = recoveryState.recoveredById.size;
    return (
      <section className="q-retry" aria-label={t("quality.retry.modeRecommended")}>
        <div className="q-retry__head"><div><h3 className="bench-sheet__section-title">{t("quality.retry.modeRecommended")}</h3><p className="bench-sheet__hint">{t("quality.retry.recHint")}</p></div>{viewSwitcher}</div>
        {nonMmluCount > 0 && <p className="bench-sheet__hint">{t("quality.retry.recOtherCategories", { count: nonMmluCount })}</p>}
        {historyPending && <p className="bench-sheet__hint" role="status">{t("quality.retry.recHistoryLoading")}</p>}
        {!historyPending && !remoteBlocked && recoveryState.status === "ok" && <p className="bench-sheet__hint" role="status">{recoveredCount > 0 ? t("quality.retry.recHistoryOk", { count: recoveryState.checkedSiblings, recovered: recoveredCount }) : t("quality.retry.recHistoryNone")}</p>}
        {historyDegraded && (
          <div className="q-warning q-rec-banner" role="alert">
            <p className="q-rec-banner__text">
              {remoteBlocked ? t("quality.retry.recHistoryStale")
                : recoveryState.status === "failed" ? t("quality.retry.recHistoryFailed", { error: recoveryState.error ?? "unknown error" })
                : recoveryState.status === "missing" ? t("quality.retry.recHistoryMissing")
                : t("quality.retry.recHistoryPartial", { failed: recoveryState.failedSiblings, skipped: recoveryState.skippedSiblings })}
            </p>
            <div className="q-rec-banner__actions">
              <button type="button" className="qsel-bulk__btn" disabled={submitting || historyPending} onClick={() => startHistoryCheck()}>{t("quality.retry.recHistoryRecheck")}</button>
              <button type="button" className="qsel-bulk__btn" disabled={submitting} onClick={openManual}>{t("quality.retry.recHistoryManual")}</button>
            </div>
            {!remoteBlocked && <label className="q-retry__radio"><input type="checkbox" data-testid="rec-history-opt-in" checked={historyOptIn} disabled={submitting} onChange={(e) => setHistoryOptIn(e.target.checked)} /><span>{t("quality.retry.recHistoryOptIn")}</span></label>}
          </div>
        )}
        <div className="q-rec-groups" role="group" aria-label={t("quality.retry.modeRecommended")}>
          {RETRY_EXECUTION_MODES.map((mode) => {
            const count = recBuckets.byMode[mode].length, checked = count > 0 && !excludedGroups.has(mode);
            return (
              <div key={mode} className={`q-rec-group${checked ? " is-on" : ""}`}>
                <label className="q-rec-group__head"><input type="checkbox" data-testid={`rec-group-${mode}`} checked={checked} disabled={submitting || count === 0} onChange={() => toggleGroup(mode)} /><span className="q-rec-group__name">{recText.modeLabels[mode]}</span><span className="q-rec-group__count">{t("quality.retry.recGroupCount", { count })}</span></label>
                <p className="bench-sheet__hint">{recText.groupHints[mode]}</p>
              </div>
            );
          })}
          <div className="q-rec-group q-rec-group--skip">
            <div className="q-rec-group__head"><span className="q-rec-group__name">{t("quality.retry.recGroupSkip")}</span><span className="q-rec-group__count">{t("quality.retry.recGroupCount", { count: recBuckets.skipped })}</span></div>
            <p className="bench-sheet__hint">{t("quality.retry.recGroupSkipHint")}</p>
          </div>
        </div>
        <div className="q-retry__controls">
          <label className="qrun__field qrun__field--grow"><span>{t("quality.runLabel")}</span><input type="text" value={label} maxLength={QUALITY_LABEL_MAX} disabled={submitting} placeholder={t("quality.retry.labelPlaceholder")} onChange={(e) => setLabel(e.target.value)} className="bench-input bench-input--wide" /></label>
          {hasOverrides && <button type="button" className="qsel-bulk__btn" disabled={submitting} onClick={() => { setRowOverrides(new Map()); setExcludedGroups(new Set()); }}>{t("quality.retry.recReset")}</button>}
        </div>
        <div className="q-table-wrap q-retry__list">
          <table className="q-table">
            <thead><tr><th>{t("quality.id")}</th><th>{t("quality.retry.status")}</th><th>{t("quality.retry.recColSuggestion")}</th><th>{t("quality.retry.recColAction")}</th></tr></thead>
            <tbody>
              {recItems.map(({ row, rowStatus, suggestedMode, suggestionReason, cleanFlag, auditReason, localReview, recovered, defaultExclusionReasons, defaultAssignment }) => {
                const assigned = rowOverrides.get(row.id) ?? defaultAssignment;
                const sugLabel = suggestedMode === "standard" ? t("quality.retry.recTagOrdinary") : suggestedMode === "review" ? t("quality.retry.recTagReview") : suggestedMode === "unknown" ? t("quality.retry.recTagUnknown") : recText.modeLabels[suggestedMode];
                return (
                  <tr key={row.id} className={assigned === "skip" ? "q-rec-row--skip" : undefined}>
                    <td className="mono">{row.id}</td>
                    <td className={`q-retry__st q-retry__st--${rowStatus}`}>{statusLabels[rowStatus]}</td>
                    <td className="q-table__note">
                      <span className="q-rec-tags">
                        <span className="tag q-retry__assist-tag">{sugLabel}</span>
                        {rowOverrides.has(row.id) && <span className="tag tag--info q-retry__assist-tag">{t("quality.retry.recTagOverride")}</span>}
                        {recovered && <span className="tag tag--acc q-retry__assist-tag">{t("quality.retry.recRecovered", { mode: recText.siblingModes[recovered.mode] })}</span>}
                      </span>
                      <span className="q-retry__local-note">{recText.reasons[suggestionReason]}</span>
                      {cleanFlag && <span className="q-retry__local-note q-rec-note--warn">{t("quality.mmluProClean.itemHint", { version: MMLU_PRO_CLEAN_VERSION, reason: cleanLabels.reasons[cleanFlag.reason], confidence: cleanLabels.confidence[cleanFlag.confidence] })}</span>}
                      {auditReason && <span className="q-retry__local-note q-rec-note--warn">{t("quality.flagged")} · {recText.auditLabels[auditReason]}</span>}
                      {localReview && <span className="q-retry__local-note q-rec-note--warn">{t("quality.localReview.itemHint", { reason: localReviewLabels.reasons[localReview.reason], confidence: localReviewLabels.confidence[localReview.confidence] })}</span>}
                      {defaultExclusionReasons.length > 0 && <span className="q-retry__local-note">{t("quality.retry.recExcludedByDefault", { reasons: defaultExclusionReasons.map((r) => recText.exclusions[r]).join(", ") })}</span>}
                    </td>
                    <td>
                      <select className="q-rec-select" aria-label={t("quality.retry.recRowModeAria", { id: row.id })} value={assigned} disabled={submitting} onChange={(e) => setRowMode(row.id, e.target.value as RetryRowAssignment, defaultAssignment)}>
                        <option value="skip">{t("quality.retry.recModeSkip")}</option>
                        {RETRY_EXECUTION_MODES.map((m) => <option key={m} value={m}>{recText.modeLabels[m]}</option>)}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="q-retry__footer q-rec-footer">
          <span className="bench-sheet__hint">{recBuckets.selectedGroups.length > 0 ? `${t("quality.retry.recSummaryGroups", { count: recBuckets.selectedGroups.length })} · ${t("quality.retry.recGroupCount", { count: recBuckets.selectedItemCount })}` : t("quality.retry.recSummaryEmpty")}</span>
          <div className="q-rec-banner__actions">
            <button type="button" className="btn btn--sm btn--ghost" disabled={submitting} onClick={onCancel}>{t("dialog.cancel")}</button>
            <button type="button" className="btn btn--sm btn--primary" disabled={!canRunRecommended} onClick={() => { if (canRunRecommended) onSubmitRecommended?.(recBuckets.selectedGroups, label); }}>{submitting ? t("quality.starting") : t("quality.retry.runRecommended")}</button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="q-retry" aria-label={t("quality.retry.reviewTitle")}>
      <div className="q-retry__head">
        <div>
          <h3 className="bench-sheet__section-title">{t("quality.retry.reviewTitle")}</h3>
          <p className="bench-sheet__hint">
            {t("quality.retry.reviewSub", { source: sourceTitle(sourceJob), selected: validSelected.length, total: rows.length })}
          </p>
        </div>
        <div className="q-rec-head-tools">
          {viewSwitcher}
          <div className="qsel-bulk" role="group" aria-label={t("quality.retry.reviewTitle")}>
          <button
            type="button"
            className={`qsel-bulk__btn${presetActive ? " is-active" : ""}`}
            aria-pressed={presetActive}
            disabled={submitting || !presetIds.length}
            onClick={() => setSelectedIds(new Set(presetIds))}
          >
            {t("quality.retry.preset", { count: presetIds.length })}
          </button>
          <button
            type="button"
            className="qsel-bulk__btn"
            disabled={submitting || validSelected.length === rows.length}
            onClick={() => setSelectedIds(new Set(rows.map((r) => r.id)))}
          >
            {t("quality.retry.selectAll", { count: rows.length })}
          </button>
          <button
            type="button"
            className="qsel-bulk__btn"
            disabled={submitting || !validSelected.length}
            onClick={() => setSelectedIds(new Set())}
          >
            {t("quality.retry.clear")}
          </button>
          </div>
        </div>
      </div>
      <div className="q-retry__controls">
        <fieldset className="q-retry__policy" disabled={submitting}>
          <legend>{t("quality.retry.policy")}</legend>
          {canBound ? (
            <>
              <div className="q-retry__radios">
                <label className="q-retry__radio">
                  <input type="radio" name={policyGroup} checked={boundedThinking} onChange={() => setBoundedThinking(true)} />
                  <span>{t("quality.retry.policyBounded")}</span>
                </label>
                <label className="q-retry__radio">
                  <input type="radio" name={policyGroup} checked={!boundedThinking} onChange={() => setBoundedThinking(false)} />
                  <span>{t("quality.retry.policyOriginal")}</span>
                </label>
              </div>
              <p className="bench-sheet__hint">{t("quality.retry.policyBoundedHint")}</p>
            </>
          ) : (
            <p className="bench-sheet__hint">{t("quality.retry.policyUnsupported")}</p>
          )}
        </fieldset>
        <label className="qrun__field qrun__field--grow">
          <span>{t("quality.runLabel")}</span>
          <input
            type="text"
            value={label}
            maxLength={QUALITY_LABEL_MAX}
            disabled={submitting}
            placeholder={t("quality.retry.labelPlaceholder")}
            onChange={(e) => setLabel(e.target.value)}
            className="bench-input bench-input--wide"
          />
        </label>
      </div>
      {hasMmluPro && (
        <>
          <div className="q-retry__assist">
            <label className="q-retry__radio">
              <input type="checkbox" name="assistedRetry" data-testid="assisted-retry-toggle" checked={assistedActive} disabled={submitting || !canAssist} onChange={(e) => { setAssistedRetry(e.target.checked); if (e.target.checked) setVerifyReasoning(false); else setRequireCalculator(false); }} />
              <span>{t("quality.retry.assistedLabel")}</span>
            </label>
            <p className="bench-sheet__hint">{canAssist ? t("quality.retry.assistedHint") : t("quality.retry.assistedUnavailable")}</p>
            {assistedActive && (
              <div className="q-retry__assist-sub">
                <label className="q-retry__radio">
                  <input type="checkbox" name="requireCalculator" data-testid="require-calculator-toggle" checked={requireCalcActive} disabled={submitting} aria-describedby={requireCalcHintId} onChange={(e) => setRequireCalculator(e.target.checked)} />
                  <span>{t("quality.retry.requireCalcLabel")}</span>
                </label>
                <p id={requireCalcHintId} className="bench-sheet__hint">{t("quality.retry.requireCalcHint")}</p>
              </div>
            )}
          </div>
          <div className="q-retry__assist">
            <label className="q-retry__radio">
              <input type="checkbox" name="verifyReasoning" data-testid="verify-reasoning-toggle" checked={verifyActive} disabled={submitting || !canAssist} aria-describedby={verifyHintId} onChange={(e) => { setVerifyReasoning(e.target.checked); if (e.target.checked) { setAssistedRetry(false); setRequireCalculator(false); } }} />
              <span>{t("quality.retry.verifyLabel")}</span>
            </label>
            <p id={verifyHintId} className="bench-sheet__hint">{canAssist ? t("quality.retry.verifyHint") : t("quality.retry.verifyUnavailable")}</p>
          </div>
        </>
      )}
      <div className="q-table-wrap q-retry__list">
        <table className="q-table">
          <thead>
            <tr>
              <th />
              <th>{t("quality.id")}</th>
              <th>{t("quality.category")}</th>
              <th>{t("quality.retry.status")}</th>
              <th>{t("quality.retry.detail")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const st = retryRowStatus(r);
              const localNote = localReviewSupported ? localMmluProReview(r.id, sourceJob.config.suiteVersion, r.category) : null;
              return (
                <tr key={r.id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(r.id)}
                      disabled={submitting}
                      aria-label={t("quality.retry.selectRow", { id: r.id })}
                      onChange={() => toggle(r.id)}
                    />
                  </td>
                  <td className="mono">{r.id}</td>
                  <td>{qualityCategories[r.category]}</td>
                  <td className={`q-retry__st q-retry__st--${st}`}>{statusLabels[st]}</td>
                  <td className="q-table__note">
                    {r.error || r.detail || r.excerpt}
                    {localNote && <span className="q-retry__local-note">{t("quality.localReview.itemHint", { reason: localReviewLabels.reasons[localNote.reason], confidence: localReviewLabels.confidence[localNote.confidence] })}</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="q-retry__footer">
        <button type="button" className="btn btn--sm btn--ghost" disabled={submitting} onClick={onCancel}>
          {t("dialog.cancel")}
        </button>
        <button type="button" className="btn btn--sm btn--primary" disabled={submitting || !validSelected.length} onClick={() => onSubmit(validSelected, canBound && boundedThinking, label, assistedActive, requireCalcActive, verifyActive)}>
          {submitting ? t("quality.starting") : verifyActive ? t("quality.retry.runVerify", { count: validSelected.length }) : requireCalcActive ? t("quality.retry.runAssistedRequired", { count: validSelected.length }) : assistedActive ? t("quality.retry.runAssisted", { count: validSelected.length }) : t("quality.retry.run", { count: validSelected.length })}
        </button>
      </div>
    </section>
  );
}

export function QualityRetryComparison({
  sparkId,
  job,
  onOpenParent,
}: {
  sparkId: string;
  job: QualityBenchJob;
  onOpenParent?: (benchId: string) => void;
}) {
  const { t } = useTranslation("benchmarks");
  const qualityCategories = useQualityCategoryLabels();
  const statusLabels = useRetryStatusLabels();
  const localReviewLabels = useLocalMmluProReviewLabels();
  const formatCalcDiag = useCalcDiagnosticFormatter();
  const localReviewSupported = useMemo(() => supportsMmluProCleanHints(job), [job]);
  const isAssisted = isAssistedRetryJob(job);
  const isRequiredCalc = isRequiredCalcRetryJob(job);
  const isVerify = isVerifyReasoningRetryJob(job);
  const parentId = job.config.retryOf ?? null;
  const [parentState, setParentState] = useState<{
    job: QualityBenchJob | null;
    loading: boolean;
    missing: boolean;
    error: string | null;
  }>({ job: null, loading: false, missing: false, error: null });
  useEffect(() => {
    if (!parentId) {
      setParentState({ job: null, loading: false, missing: false, error: null });
      return;
    }
    let cancelled = false;
    setParentState({ job: null, loading: true, missing: false, error: null });
    void getQualityBench(sparkId, parentId)
      .then((p) => {
        if (!cancelled) setParentState({ job: p, loading: false, missing: false, error: null });
      })
      .catch((err: Error) => {
        if (!cancelled)
          setParentState({
            job: null,
            loading: false,
            missing: err.message === "Benchmark not found",
            error: err.message === "Benchmark not found" ? null : err.message,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [sparkId, parentId, job.benchId]);

  const summary = useMemo(() => summarizeRetryComparison(job, parentState.job), [job, parentState.job]);
  const showAssistStats = isAssisted || summary.calculations > 0 || summary.carriedDrafts > 0;
  const outcomeLabels: Record<RetryOutcome, string> = {
    recovered: t("quality.retry.recovered"),
    stillMissed: t("quality.retry.stillMissed"),
    cutoff: t("quality.retry.statusCutoff"),
    error: t("quality.retry.statusError"),
  };

  return (
    <div className="q-retry q-retry--result">
      <div className="q-retry__head">
        <div className="q-retry__badges">
          <span className="q-ref-badge">
            {t("quality.retry.subsetBadge", { count: job.config.retryItemIds?.length ?? summary.total })}
          </span>
          <span className="q-note-tag">
            {job.config.boundedThinking ? t("quality.boundedThinking") : t("quality.retry.policyOriginal")}
          </span>
          <AssistedRetryBadges job={job} />
        </div>
        {parentId && parentState.job && onOpenParent ? (
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => onOpenParent(parentId)}>
            {t("quality.retry.openParent")}
          </button>
        ) : null}
      </div>
      <p className="bench-sheet__hint">{isVerify ? t("quality.retry.verifyNotice") : isRequiredCalc ? t("quality.retry.assistedRequiredNotice") : isAssisted ? t("quality.retry.assistedNotice") : t("quality.retry.subsetNotice")}</p>
      {parentState.error && <p className="bench-sheet__error">{parentState.error}</p>}
      {parentId && (
        <p className="bench-sheet__hint">
          {parentState.loading
            ? t("quality.retry.parentLoading")
            : parentState.missing
              ? t("quality.retry.parentMissing")
              : t("quality.retry.fromParent", { parent: parentState.job ? sourceTitle(parentState.job) : parentId })}
        </p>
      )}
      <div className="q-fid__stats">
        <div className="q-fid__stat">
          <span className="eyebrow">{t("quality.retry.recovered")}</span>
          <b className={summary.recovered > 0 ? "is-up" : ""}>
            {summary.recovered}/{summary.total}
          </b>
        </div>
        <div className="q-fid__stat">
          <span className="eyebrow">{t("quality.retry.stillMissed")}</span>
          <b className={summary.stillMissed > 0 ? "is-down" : ""}>{summary.stillMissed}</b>
        </div>
        <div className="q-fid__stat">
          <span className="eyebrow">{t("quality.retry.cutoffs")}</span>
          <b>{summary.cutoffs}</b>
        </div>
        <div className="q-fid__stat">
          <span className="eyebrow">{t("quality.retry.errors")}</span>
          <b className={summary.errors > 0 ? "is-down" : ""}>{summary.errors}</b>
        </div>
        {showAssistStats && (
          <>
            <div className="q-fid__stat">
              <span className="eyebrow">{t("quality.retry.calculations")}</span>
              <b>{summary.calculations}</b>
              <span className="q-ci">{t("quality.retry.itemsCount", { count: summary.itemsWithCalculations })}</span>
            </div>
            <div className="q-fid__stat">
              <span className="eyebrow">{t("quality.retry.carriedDrafts")}</span>
              <b>{summary.carriedDrafts}/{summary.total}</b>
            </div>
          </>
        )}
        {(isRequiredCalc || summary.calculatorUnmet > 0) && (
          <div className="q-fid__stat">
            <span className="eyebrow">{t("quality.retry.calcUnmetStat")}</span>
            <b className={summary.calculatorUnmet > 0 ? "is-down" : ""}>{summary.calculatorUnmet}</b>
          </div>
        )}
      </div>
      {summary.byCategory.length > 0 && (
        <table className="q-cat-table">
          <thead>
            <tr>
              <th>{t("quality.category")}</th>
              <th className="is-num">{t("quality.retry.retried")}</th>
              <th className="is-num">{t("quality.retry.recovered")}</th>
              <th className="is-num">{t("quality.retry.stillMissed")}</th>
              <th className="is-num">{t("quality.retry.cutoffs")}</th>
              <th className="is-num">{t("quality.retry.errors")}</th>
            </tr>
          </thead>
          <tbody>
            {summary.byCategory.map((c) => (
              <tr key={c.category}>
                <td className="q-cat-table__name">{qualityCategories[c.category]}</td>
                <td className="is-num">{c.total}</td>
                <td className="is-num is-strong">{c.recovered}</td>
                <td className="is-num">{c.stillMissed}</td>
                <td className="is-num">{c.cutoffs}</td>
                <td className="is-num">{c.errors}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {summary.rows.length > 0 && (
        <div className="q-table-wrap q-retry__list">
          <table className="q-table">
            <thead>
              <tr>
                <th>{t("quality.id")}</th>
                <th>{t("quality.category")}</th>
                <th>{t("quality.retry.parentCol")}</th>
                <th>{t("quality.retry.retryCol")}</th>
                <th>{t("quality.retry.outcome")}</th>
                <th>{t("quality.retry.detail")}</th>
              </tr>
            </thead>
            <tbody>
              {summary.rows.map((r) => {
                const localNote = localReviewSupported ? localMmluProReview(r.id, job.config.suiteVersion, r.category) : null;
                return (
                  <tr key={r.id}>
                    <td className="mono">{r.id}</td>
                    <td>{qualityCategories[r.category]}</td>
                    <td className="q-muted">{r.before ? statusLabels[r.before] : "—"}</td>
                    <td className={`q-retry__st q-retry__st--${r.after}`}>{statusLabels[r.after]}</td>
                    <td className={r.outcome === "recovered" ? "is-ok" : "is-no"}>{outcomeLabels[r.outcome]}</td>
                    <td className="q-table__note">
                      {[r.detail, r.calculatorRequiredUnmet ? t("quality.retry.rowCalcUnmet") : null, r.answerFallback ? t("quality.usedReserve", { n: r.answerReserve }) : null, ...formatCalcDiag(r.calculationCount, r.calcDiagnostics, r.calculatorRequiredUnmet), r.carriedDraft ? t("quality.retry.rowCarriedDraft") : null].filter(Boolean).join(" · ")}
                      {localNote && <span className="q-retry__local-note">{t("quality.localReview.itemHint", { reason: localReviewLabels.reasons[localNote.reason], confidence: localReviewLabels.confidence[localNote.confidence] })}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
