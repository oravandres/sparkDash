import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getQualityBench } from "../../api/client";
import type { QualityBenchJob, QualityCalcDiagnostics, QualityItemResult } from "../../api/types";
import { QUALITY_LABEL_MAX } from "../../shared/qualityBench.js";
import { useQualityCategoryLabels } from "./qualityCategoryLabels";
import { supportsMmluProCleanHints } from "./mmluProClean";
import {
  canAssistRetrySelection, isAssistedRetryJob, isRequiredCalcRetryJob, isRetryPresetItem, isVerifyReasoningRetryJob, localMmluProReview, normalizeCalcDiagnostics, retryRowStatus, summarizeRetryComparison,
  type LocalMmluProReviewConfidence, type LocalMmluProReviewReason, type RetryOutcome, type RetryRowStatus,
} from "./qualityRetry";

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

export function QualityRetryReview({
  sourceJob,
  rows,
  canBound,
  submitting,
  onCancel,
  onSubmit,
}: {
  sourceJob: QualityBenchJob;
  rows: QualityItemResult[];
  canBound: boolean;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (selectedIds: string[], boundedThinking: boolean, label: string, assistedRetry: boolean, requireCalculator: boolean, verifyReasoning: boolean) => void;
}) {
  const { t } = useTranslation("benchmarks");
  const qualityCategories = useQualityCategoryLabels();
  const statusLabels = useRetryStatusLabels();
  const localReviewLabels = useLocalMmluProReviewLabels();
  const localReviewSupported = useMemo(() => supportsMmluProCleanHints(sourceJob), [sourceJob]);
  const policyGroup = useId();
  const requireCalcHintId = useId();
  const verifyHintId = useId();
  const presetIds = useMemo(() => rows.filter(isRetryPresetItem).map((r) => r.id), [rows]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(presetIds));
  const [boundedThinking, setBoundedThinking] = useState(canBound);
  const [assistedRetry, setAssistedRetry] = useState(false);
  const [requireCalculator, setRequireCalculator] = useState(false);
  const [verifyReasoning, setVerifyReasoning] = useState(false);
  const [label, setLabel] = useState("");
  const validSelected = useMemo(() => rows.filter((r) => selectedIds.has(r.id)).map((r) => r.id), [rows, selectedIds]);
  const hasMmluPro = useMemo(() => rows.some((r) => r.category === "mmlupro"), [rows]);
  const canAssist = useMemo(() => canAssistRetrySelection(rows, validSelected, canBound, boundedThinking), [rows, validSelected, canBound, boundedThinking]);
  useEffect(() => {
    if (!canAssist && assistedRetry) setAssistedRetry(false);
    if ((!canAssist || !assistedRetry) && requireCalculator) setRequireCalculator(false);
    if (!canAssist && verifyReasoning) setVerifyReasoning(false);
  }, [canAssist, assistedRetry, requireCalculator, verifyReasoning]);
  const assistedActive = canAssist && assistedRetry && !verifyReasoning;
  const requireCalcActive = assistedActive && requireCalculator;
  const verifyActive = canAssist && verifyReasoning && !assistedRetry && !requireCalculator;
  const presetActive =
    presetIds.length > 0 && validSelected.length === presetIds.length && presetIds.every((id) => selectedIds.has(id));
  const toggle = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  return (
    <section className="q-retry" aria-label={t("quality.retry.reviewTitle")}>
      <div className="q-retry__head">
        <div>
          <h3 className="bench-sheet__section-title">{t("quality.retry.reviewTitle")}</h3>
          <p className="bench-sheet__hint">
            {t("quality.retry.reviewSub", { source: sourceTitle(sourceJob), selected: validSelected.length, total: rows.length })}
          </p>
        </div>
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
