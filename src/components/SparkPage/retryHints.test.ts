import { describe, expect, it } from "vitest";
import rawSuite from "../../../server/collectors/data/mmlu-pro-300.json";
import { retryHint, type RetryHint } from "./retryHints";

const SUITE_SHA256 = "23f3bdf2d501c03c49a4cda7d5570e3425c22bdbae838c79eefe808151667dc7";

describe("retryHint", () => {
  it("covers all 300 pinned suite IDs and guards stripped content", async () => {
    const ids = rawSuite.map(({ n }) => `mmlupro-${String(n).padStart(5, "0")}`);
    expect([ids.length, new Set(ids).size]).toEqual([300, 300]);
    expect(new Set(ids.map((id) => retryHint(id)))).toEqual(new Set<RetryHint>(["required", "optional", "verify", "review"]));
    const stripped = JSON.stringify(rawSuite.map(({ n, q, o }) => [n, q, o]).sort((a, b) => Number(a[0]) - Number(b[0])));
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stripped))),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    expect(digest).toBe(SUITE_SHA256);
  });

  it("returns null for unknown or malformed IDs", () => {
    for (const id of ["", "mmlupro-79", "mmlupro-00079 ", "MMLUPRO-00079", "mmlupro-00000", "other-00079"])
      expect(retryHint(id)).toBeNull();
  });

  it("maps representative examples", () => {
    const cases: [string, RetryHint][] = [
      ["mmlupro-00150", "required"], ["mmlupro-12026", "required"], ["mmlupro-00205", "optional"],
      ["mmlupro-02069", "verify"], ["mmlupro-00079", "review"],
    ];
    for (const [id, want] of cases) expect(retryHint(id)).toBe(want);
  });
});
