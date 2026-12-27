import type { QualityBenchJob, QualityItemResult } from "../../api/types";
import { isRetryJob } from "./qualityRetry";

export const MMLU_PRO_CLEAN_VERSION = "1.3.1";
export const MMLU_PRO_CLEAN_SOURCE_URL = "https://github.com/adamallcock/mmlu-pro-clean";
export const MMLU_PRO_CLEAN_REPO = "adamallcock/mmlu-pro-clean";
export const MMLU_PRO_CLEAN_COMMIT = "6c9dccf25634824c0f3fe2027442e6309ae10a5c";
export const MMLU_PRO_CLEAN_LEDGER_PATH = "data/exclusions.jsonl";
export const MMLU_PRO_CLEAN_SUITE_TOTAL = 300;
export const MMLU_PRO_CLEAN_EXCLUDED_TOTAL = 33;
export const MMLU_PRO_CLEAN_RETAINED_TOTAL = 267;

export type MmluProCleanReason = "ambiguous" | "multiple_defensible" | "wrong_key";
export type MmluProCleanConfidence = "high" | "medium";
export type MmluProCleanItemOutcome = "pass" | "miss" | "cutoff";

export interface MmluProCleanFlag {
  readonly id: string;
  readonly reason: MmluProCleanReason;
  readonly confidence: MmluProCleanConfidence;
}

export interface MmluProCleanFlaggedRow extends MmluProCleanFlag {
  readonly outcome: MmluProCleanItemOutcome;
  readonly detail: string | null;
}

export interface MmluProCleanSummary {
  readonly total: number;
  readonly retained: number;
  readonly retainedPassed: number;
  readonly retainedMissed: number;
  readonly retainedCutoffs: number;
  readonly pct: number;
  readonly excluded: number;
  readonly excludedPassed: number;
  readonly excludedMissed: number;
  readonly excludedCutoffs: number;
  readonly flaggedItems: readonly MmluProCleanFlaggedRow[];
}

/** Pinned suite v2 MMLU-Pro question indices (300 unique items). */
const MMLU_PRO_SUITE_V2_INDICES: readonly number[] = [
  79, 134, 150, 190, 205, 237, 259, 353, 362, 363, 378, 432, 440, 524, 551, 557, 602, 612, 641, 758, 838, 884, 909, 935, 1044,
  1059, 1133, 1136, 1166, 1231, 1233, 1244, 1339, 1385, 1440, 1477, 1551, 1647, 1732, 1798, 1871, 1895, 1978, 2061, 2069, 2095, 2099, 2125, 2142, 2162,
  2291, 2405, 2413, 2421, 2431, 2558, 2563, 2581, 2635, 2670, 2673, 2693, 2717, 2727, 2819, 2879, 2886, 2889, 2926, 2969, 2987, 2998, 3017, 3026, 3102,
  3112, 3144, 3146, 3208, 3219, 3258, 3325, 3411, 3478, 3482, 3584, 3638, 3656, 3679, 3817, 3838, 3893, 3983, 4139, 4146, 4177, 4220, 4223, 4266, 4351,
  4368, 4381, 4422, 4566, 4618, 4643, 4654, 4681, 4692, 4746, 4778, 4807, 4812, 4829, 4866, 4872, 4881, 4882, 4923, 4937, 4939, 4965, 4977, 4993, 5005,
  5014, 5042, 5050, 5063, 5181, 5229, 5275, 5281, 5289, 5331, 5350, 5388, 5424, 5510, 5527, 5789, 5811, 5826, 5851, 5868, 5904, 5938, 5948, 5965, 5984,
  6013, 6064, 6102, 6132, 6162, 6185, 6252, 6282, 6348, 6355, 6369, 6391, 6394, 6525, 6582, 6604, 6701, 6729, 6734, 6740, 6782, 6839, 6891, 6972, 6974,
  6981, 7035, 7125, 7134, 7160, 7173, 7204, 7326, 7341, 7345, 7348, 7468, 7516, 7563, 7570, 7600, 7608, 7713, 7868, 7940, 7948, 7986, 8084, 8148, 8196,
  8205, 8556, 8569, 8608, 8617, 8662, 8687, 8801, 8829, 8862, 8910, 8913, 8938, 9023, 9074, 9078, 9181, 9407, 9414, 9438, 9503, 9548, 9560, 9565, 9575,
  9579, 9674, 9931, 9965, 9987, 10060, 10123, 10205, 10229, 10232, 10244, 10357, 10367, 10376, 10378, 10379, 10455, 10458, 10464, 10465, 10484, 10499, 10507, 10508, 10513,
  10601, 10618, 10633, 10662, 10696, 10712, 10736, 10777, 10877, 10893, 10929, 10990, 10999, 11002, 11032, 11037, 11064, 11073, 11092, 11129, 11133, 11138, 11168, 11189, 11210,
  11231, 11256, 11258, 11305, 11351, 11396, 11425, 11485, 11514, 11519, 11555, 11654, 11736, 11737, 11788, 11805, 11923, 12020, 12026, 12027, 12034, 12065, 12080, 12096, 12214,
];

export const MMLU_PRO_SUITE_V2_IDS: ReadonlySet<string> = new Set(
  MMLU_PRO_SUITE_V2_INDICES.map((n) => `mmlupro-${String(n).padStart(5, "0")}`)
);

/**
 * Fixed independent exclusions for suite v2 MMLU-Pro from MMLU-Pro-Clean v1.3.1
 * (adamallcock/mmlu-pro-clean @ 6c9dccf25634824c0f3fe2027442e6309ae10a5c, data/exclusions.jsonl).
 */
const MMLU_PRO_CLEAN_ENTRIES: ReadonlyArray<readonly [string, MmluProCleanReason, MmluProCleanConfidence]> = [
  ["mmlupro-00134", "multiple_defensible", "high"], ["mmlupro-00758", "ambiguous", "high"],
  ["mmlupro-01044", "multiple_defensible", "high"], ["mmlupro-01133", "wrong_key", "high"],
  ["mmlupro-01166", "wrong_key", "high"], ["mmlupro-01385", "multiple_defensible", "high"],
  ["mmlupro-01647", "ambiguous", "high"], ["mmlupro-02563", "ambiguous", "high"],
  ["mmlupro-02879", "ambiguous", "high"], ["mmlupro-03638", "wrong_key", "medium"],
  ["mmlupro-03656", "wrong_key", "high"], ["mmlupro-04746", "multiple_defensible", "high"],
  ["mmlupro-04882", "multiple_defensible", "high"], ["mmlupro-05331", "multiple_defensible", "high"],
  ["mmlupro-05510", "ambiguous", "high"], ["mmlupro-06064", "multiple_defensible", "high"],
  ["mmlupro-06391", "multiple_defensible", "high"], ["mmlupro-06582", "ambiguous", "high"],
  ["mmlupro-06839", "multiple_defensible", "high"], ["mmlupro-06981", "multiple_defensible", "high"],
  ["mmlupro-07125", "multiple_defensible", "high"], ["mmlupro-07570", "multiple_defensible", "medium"],
  ["mmlupro-08938", "ambiguous", "high"], ["mmlupro-09931", "multiple_defensible", "high"],
  ["mmlupro-09965", "ambiguous", "high"], ["mmlupro-10458", "wrong_key", "high"],
  ["mmlupro-10633", "wrong_key", "high"], ["mmlupro-10893", "multiple_defensible", "high"],
  ["mmlupro-11032", "multiple_defensible", "high"], ["mmlupro-11092", "multiple_defensible", "medium"],
  ["mmlupro-11138", "multiple_defensible", "high"], ["mmlupro-11231", "wrong_key", "high"],
  ["mmlupro-11788", "ambiguous", "high"],
];

export const MMLU_PRO_CLEAN_FLAGS: ReadonlyMap<string, MmluProCleanFlag> = new Map(
  MMLU_PRO_CLEAN_ENTRIES.map(([id, reason, confidence]) => [id, { id, reason, confidence }])
);

/** Lookup one pinned MMLU-Pro-Clean v1.3.1 flag; null outside suite v2 MMLU-Pro. */
export function mmluProCleanFlag(id: string, suiteVersion?: number, category?: string): MmluProCleanFlag | null {
  if (suiteVersion !== 2 || (category !== undefined && category !== "mmlupro")) return null;
  return MMLU_PRO_CLEAN_FLAGS.get(id) ?? null;
}

/** Whether per-item MMLU-Pro-Clean audit hints apply to this run's MMLU-Pro rows. */
export function supportsMmluProCleanHints(job: Pick<QualityBenchJob, "config" | "results"> | null | undefined): boolean {
  if (!job || job.config?.suiteVersion !== 2 || !Array.isArray(job.results?.items)) return false;
  const seen = new Set<string>();
  for (const row of job.results.items) {
    if (row.category !== "mmlupro") continue;
    if (!MMLU_PRO_SUITE_V2_IDS.has(row.id) || seen.has(row.id)) return false;
    seen.add(row.id);
  }
  return seen.size > 0;
}

function itemOutcome(row: Pick<QualityItemResult, "ok" | "finishReason">): MmluProCleanItemOutcome {
  if (row.ok === true) return "pass";
  return row.finishReason === "length" ? "cutoff" : "miss";
}

/**
 * Separate MMLU-Pro-Clean v1.3.1 sensitivity score over the 267 retained suite v2 items.
 * Returns null unless the run is completed, non-retry, suite v2, has all 300 unique matching
 * suite v2 MMLU-Pro IDs, and has zero transport errors. Retained cutoffs remain in the 267 denominator.
 */
export function evaluateMmluProClean(
  job: Pick<QualityBenchJob, "status" | "config" | "results"> | null | undefined
): MmluProCleanSummary | null {
  if (!job || job.status !== "completed" || isRetryJob(job) || job.config?.suiteVersion !== 2) return null;
  const items = job.results?.items;
  if (!Array.isArray(items)) return null;
  const catSummary = job.results?.categories?.mmlupro;
  if (catSummary && (catSummary.errors > 0 || (catSummary.disputed ?? 0) > 0 || catSummary.total !== MMLU_PRO_CLEAN_SUITE_TOTAL)) {
    return null;
  }

  const byId = new Map<string, QualityItemResult>();
  for (const row of items) {
    if (row.category !== "mmlupro") continue;
    if (row.error || row.disputed || (row.ok !== true && !row.finishReason && row.reply === "")) return null;
    if (!MMLU_PRO_SUITE_V2_IDS.has(row.id) || byId.has(row.id)) return null;
    byId.set(row.id, row);
  }
  if (byId.size !== MMLU_PRO_CLEAN_SUITE_TOTAL) return null;

  let retainedPassed = 0, retainedMissed = 0, retainedCutoffs = 0;
  let excludedPassed = 0, excludedMissed = 0, excludedCutoffs = 0;
  for (const [id, row] of byId.entries()) {
    const out = itemOutcome(row);
    if (MMLU_PRO_CLEAN_FLAGS.has(id)) {
      if (out === "pass") excludedPassed += 1;
      else if (out === "cutoff") excludedCutoffs += 1;
      else excludedMissed += 1;
    } else if (out === "pass") retainedPassed += 1;
    else if (out === "cutoff") retainedCutoffs += 1;
    else retainedMissed += 1;
  }

  const flaggedItems: MmluProCleanFlaggedRow[] = MMLU_PRO_CLEAN_ENTRIES.map(([id, reason, confidence]) => {
    const row = byId.get(id)!;
    return { id, reason, confidence, outcome: itemOutcome(row), detail: row.detail ?? null };
  });

  const retained = MMLU_PRO_CLEAN_RETAINED_TOTAL;
  return {
    total: MMLU_PRO_CLEAN_SUITE_TOTAL,
    retained,
    retainedPassed,
    retainedMissed,
    retainedCutoffs,
    pct: Math.round((retainedPassed / retained) * 1000) / 10,
    excluded: MMLU_PRO_CLEAN_EXCLUDED_TOTAL,
    excludedPassed,
    excludedMissed,
    excludedCutoffs,
    flaggedItems,
  };
}
