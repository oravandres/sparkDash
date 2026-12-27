import { useTranslation } from "react-i18next";
import {
  MMLU_PRO_CLEAN_COMMIT,
  MMLU_PRO_CLEAN_LEDGER_PATH,
  MMLU_PRO_CLEAN_REPO,
  MMLU_PRO_CLEAN_SOURCE_URL,
  MMLU_PRO_CLEAN_VERSION,
  type MmluProCleanConfidence,
  type MmluProCleanItemOutcome,
  type MmluProCleanReason,
  type MmluProCleanSummary,
} from "./mmluProClean";

export interface MmluProCleanLabels {
  reasons: Record<MmluProCleanReason, string>;
  confidence: Record<MmluProCleanConfidence, string>;
  confidenceShort: Record<MmluProCleanConfidence, string>;
  outcomes: Record<MmluProCleanItemOutcome, string>;
}

/** Static-key i18n labels for MMLU-Pro-Clean reasons, confidence and outcomes. */
export function useMmluProCleanLabels(): MmluProCleanLabels {
  const { t } = useTranslation("benchmarks");
  return {
    reasons: {
      ambiguous: t("quality.mmluProClean.reasons.ambiguous"),
      multiple_defensible: t("quality.mmluProClean.reasons.multipleDefensible"),
      wrong_key: t("quality.mmluProClean.reasons.wrongKey"),
    },
    confidence: {
      high: t("quality.mmluProClean.confidence.high"),
      medium: t("quality.mmluProClean.confidence.medium"),
    },
    confidenceShort: {
      high: t("quality.mmluProClean.confidenceShort.high"),
      medium: t("quality.mmluProClean.confidenceShort.medium"),
    },
    outcomes: {
      pass: t("quality.mmluProClean.outcomePass"),
      miss: t("quality.mmluProClean.outcomeMiss"),
      cutoff: t("quality.mmluProClean.outcomeCutoff"),
    },
  };
}

export function MmluProCleanDetails({
  clean,
  compareClean = null,
  comparing = false,
}: {
  clean: MmluProCleanSummary;
  compareClean?: MmluProCleanSummary | null;
  comparing?: boolean;
}) {
  const { t } = useTranslation("benchmarks");
  const labels = useMmluProCleanLabels();
  const baseParams = {
    version: MMLU_PRO_CLEAN_VERSION,
    pct: clean.pct.toFixed(1),
    passed: clean.retainedPassed,
    retained: clean.retained,
    excluded: clean.excluded,
  };
  const summaryText =
    comparing && compareClean
      ? t("quality.mmluProClean.summaryWithCompare", {
          ...baseParams,
          otherPct: compareClean.pct.toFixed(1),
          otherPassed: compareClean.retainedPassed,
        })
      : comparing
        ? t("quality.mmluProClean.summaryRunA", baseParams)
        : t("quality.mmluProClean.summary", baseParams);
  const formatExcludedCounts = (s: MmluProCleanSummary) =>
    s.excludedCutoffs > 0
      ? t("quality.mmluProClean.excludedCountsCutoffs", {
          passed: s.excludedPassed,
          missed: s.excludedMissed,
          cutoffs: s.excludedCutoffs,
        })
      : t("quality.mmluProClean.excludedCounts", {
          passed: s.excludedPassed,
          missed: s.excludedMissed,
        });
  const breakdownText =
    comparing && compareClean
      ? t("quality.mmluProClean.excludedBreakdownCompare", {
          excluded: clean.excluded,
          total: clean.total,
          countsA: formatExcludedCounts(clean),
          countsB: formatExcludedCounts(compareClean),
        })
      : comparing
        ? t("quality.mmluProClean.excludedBreakdownRunA", {
            excluded: clean.excluded,
            total: clean.total,
            countsA: formatExcludedCounts(clean),
          })
        : t("quality.mmluProClean.excludedBreakdown", {
            excluded: clean.excluded,
            total: clean.total,
            counts: formatExcludedCounts(clean),
          });
  const compareById = compareClean ? new Map(compareClean.flaggedItems.map((row) => [row.id, row])) : null;
  const showCompareCol = Boolean(comparing && compareById);
  const cutoffNotes: string[] = [];
  if (comparing) {
    if (clean.retainedCutoffs > 0) {
      cutoffNotes.push(
        t("quality.mmluProClean.retainedCutoffsNoteRun", {
          run: t("quality.runA"),
          count: clean.retainedCutoffs,
          retained: clean.retained,
        })
      );
    }
    if (compareClean && compareClean.retainedCutoffs > 0) {
      cutoffNotes.push(
        t("quality.mmluProClean.retainedCutoffsNoteRun", {
          run: t("quality.runB"),
          count: compareClean.retainedCutoffs,
          retained: compareClean.retained,
        })
      );
    }
  } else if (clean.retainedCutoffs > 0) {
    cutoffNotes.push(
      t("quality.mmluProClean.retainedCutoffsNote", {
        count: clean.retainedCutoffs,
        retained: clean.retained,
      })
    );
  }

  return (
    <details className="q-clean">
      <summary className="q-clean__summary">
        <span>{summaryText}</span>
        <span className="q-clean__toggle">{t("quality.mmluProClean.detailsToggle")}</span>
      </summary>
      <div className="q-clean__body">
        <p className="q-clean__meta">{breakdownText}</p>
        <p className="q-clean__meta">{t("quality.mmluProClean.denominatorNote", { retained: clean.retained })}</p>
        {cutoffNotes.map((note) => (
          <p key={note} className="q-clean__meta q-clean__warn">{note}</p>
        ))}
        <p className="q-clean__caveat">{t("quality.mmluProClean.caveat")}</p>
        <p className="q-clean__meta">
          {t("quality.mmluProClean.sourcePrefix")}{" "}
          <a href={MMLU_PRO_CLEAN_SOURCE_URL} target="_blank" rel="noopener noreferrer">{MMLU_PRO_CLEAN_SOURCE_URL}</a>{" "}
          · {t("quality.mmluProClean.ledgerRef", { repo: MMLU_PRO_CLEAN_REPO, rev: MMLU_PRO_CLEAN_COMMIT, path: MMLU_PRO_CLEAN_LEDGER_PATH })}
        </p>
        <div className="q-clean__list" role="region" aria-label={t("quality.mmluProClean.tableCaption", { count: clean.flaggedItems.length })}>
          <table className="q-clean__table">
            <thead>
              <tr>
                <th>{t("quality.id")}</th>
                <th>{comparing ? t("quality.runA") : t("quality.mmluProClean.colOutcome")}</th>
                {showCompareCol ? <th>{t("quality.runB")}</th> : null}
                <th>{t("quality.mmluProClean.colReason")}</th>
                <th>{t("quality.mmluProClean.colConfidence")}</th>
              </tr>
            </thead>
            <tbody>
              {clean.flaggedItems.map((row) => {
                const other = compareById?.get(row.id);
                return (
                  <tr key={row.id}>
                    <td className="mono">{row.id}</td>
                    <td className={`q-clean__outcome q-clean__outcome--${row.outcome}`} title={row.detail ?? undefined}>
                      {labels.outcomes[row.outcome]}
                    </td>
                    {showCompareCol && other ? (
                      <td className={`q-clean__outcome q-clean__outcome--${other.outcome}`} title={other.detail ?? undefined}>
                        {labels.outcomes[other.outcome]}
                      </td>
                    ) : null}
                    <td>{labels.reasons[row.reason]}</td>
                    <td>{labels.confidenceShort[row.confidence]}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}
