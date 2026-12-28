// Offline, answer-blind diagnostic retry hints for pinned MMLU-Pro 300 v2 IDs (advisory; manual override allowed).
// Rubric (mutually exclusive; abstain conservatively on recall and incidental numbers):
// - required: numeric inputs & answer; <=4 pure arithmetic (+ - * / **) exprs materially useful (even with formula recall).
// - optional: quantitative where arithmetic helps partly (symbolic, logs/trig/CDF, tables, trivial).
// - verify: complex vignette needing careful scope, fact-vs-assumption separation & option comparison.
// - review: abstain (fact/definition/numeric recall, underspecified/missing inputs, no clear benefit).

export type RetryHint = "verify" | "required" | "optional" | "review";

const BY_HINT: Record<RetryHint, readonly number[]> = {
  required: [
    150, 237, 353, 524, 551, 612, 641, 2421, 3584, 3638, 3679, 3817, 3838, 4139, 4146, 4220, 4223, 4266, 4351, 4368,
    4422, 4566, 4643, 4654, 7986, 8148, 8608, 8862, 9074, 9078, 9181, 9560, 9575, 9987, 10229, 11555, 11788, 11923, 12026, 12080, 12214,
  ],
  optional: [
    205, 378, 432, 557, 602, 838, 3656, 3893, 4177, 4381, 4618, 5181, 5851, 7345, 7608, 7713, 7868, 7948, 8196, 8205,
    8556, 8569, 8662, 8829, 8910, 8938, 9023, 9407, 9414, 9438, 9503, 9565, 9579, 9674, 9965, 10123, 10232, 10244, 10464, 10465,
    11351, 11396, 11425, 11485, 11514, 11519, 11654, 11805, 12020, 12034,
  ],
  verify: [
    909, 935, 1044, 1133, 1136, 1166, 1231, 1233, 1244, 1339, 1385, 1440, 1477, 1551, 1732, 1798, 1871, 1895, 1978, 2069,
    2095, 2142, 2291, 6252,
  ],
  review: [
    79, 134, 190, 259, 362, 363, 440, 758, 884, 1059, 1647, 2061, 2099, 2125, 2162, 2405, 2413, 2431, 2558, 2563,
    2581, 2635, 2670, 2673, 2693, 2717, 2727, 2819, 2879, 2886, 2889, 2926, 2969, 2987, 2998, 3017, 3026, 3102, 3112, 3144,
    3146, 3208, 3219, 3258, 3325, 3411, 3478, 3482, 3983, 4681, 4692, 4746, 4778, 4807, 4812, 4829, 4866, 4872, 4881, 4882,
    4923, 4937, 4939, 4965, 4977, 4993, 5005, 5014, 5042, 5050, 5063, 5229, 5275, 5281, 5289, 5331, 5350, 5388, 5424, 5510,
    5527, 5789, 5811, 5826, 5868, 5904, 5938, 5948, 5965, 5984, 6013, 6064, 6102, 6132, 6162, 6185, 6282, 6348, 6355, 6369,
    6391, 6394, 6525, 6582, 6604, 6701, 6729, 6734, 6740, 6782, 6839, 6891, 6972, 6974, 6981, 7035, 7125, 7134, 7160, 7173,
    7204, 7326, 7341, 7348, 7468, 7516, 7563, 7570, 7600, 7940, 8084, 8617, 8687, 8801, 8913, 9548, 9931, 10060, 10205, 10357,
    10367, 10376, 10378, 10379, 10455, 10458, 10484, 10499, 10507, 10508, 10513, 10601, 10618, 10633, 10662, 10696, 10712, 10736, 10777, 10877,
    10893, 10929, 10990, 10999, 11002, 11032, 11037, 11064, 11073, 11092, 11129, 11133, 11138, 11168, 11189, 11210, 11231, 11256, 11258, 11305,
    11736, 11737, 12027, 12065, 12096,
  ],
};

const ID_RE = /^mmlupro-(\d{5})$/;
const HINTS = new Map<number, RetryHint>();
for (const [hint, ids] of Object.entries(BY_HINT) as [RetryHint, readonly number[]][]) {
  for (const n of ids) {
    if (HINTS.has(n)) throw new Error(`Duplicate retry hint ID: ${n}`);
    HINTS.set(n, hint);
  }
}

export function retryHint(id: string): RetryHint | null {
  const m = ID_RE.exec(id);
  return m ? (HINTS.get(Number(m[1])) ?? null) : null;
}
