import { describe, expect, it, vi } from "vitest";
import type { QualityBenchDefaults, QualityBenchJob } from "../../api/types";
import {
  extractRecoveredFromSibling, loadSiblingRecoveries, matchesQueueStepJob, matchesStepItemIds, type RetryQueueStepState,
} from "./retryRecommendations";

const baseCfg = {
  suiteVersion: 2, port: 8000, modelId: "qwen-72b", contextLength: 1048576, categories: ["mmlupro"],
};

const parentJob = {
  benchId: "parent-1", sparkId: "spark-1", status: "completed",
  engine: { record: { backend: "ds41-fast" } }, config: baseCfg,
} as unknown as QualityBenchJob;

const makeRetryJob = (over: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}) => ({
  benchId: "retry-1", sparkId: "spark-1", status: "completed", completedAt: 1700000000000,
  engine: { record: { backend: "ds41-fast" } },
  config: { ...baseCfg, retryOf: "parent-1", retryItemIds: ["A", "B"], boundedThinking: true, ...cfg },
  ...over,
}) as unknown as QualityBenchJob;

const step: Pick<RetryQueueStepState, "mode" | "itemIds" | "benchId" | "request"> = {
  mode: "standard", itemIds: ["A", "B"], benchId: null,
  request: {
    port: 8000, modelId: "qwen-72b", categories: ["mmlupro"], retryOf: "parent-1",
    retryItemIds: ["A", "B"], boundedThinking: true,
  } as unknown as RetryQueueStepState["request"],
};

describe("retryRecommendations", () => {
  it("matchesStepItemIds rejects duplicate actual IDs and accepts reordered IDs", () => {
    expect(matchesStepItemIds(["B", "A"], ["A", "B"])).toBe(true);
    expect(matchesStepItemIds(["A", "A"], ["A", "B"])).toBe(false);
  });

  it("matchesQueueStepJob accepts a matching bounded retry and rejects mismatches", () => {
    expect(matchesQueueStepJob(makeRetryJob(), "spark-1", "parent-1", step)).toBe(true);
    expect(matchesQueueStepJob(makeRetryJob({}, { retryItemIds: ["A", "A"] }), "spark-1", "parent-1", step)).toBe(false);
    expect(matchesQueueStepJob(makeRetryJob({ benchId: "parent-1" }), "spark-1", "parent-1", step)).toBe(false);
    expect(matchesQueueStepJob(makeRetryJob({}, { port: 8001 }), "spark-1", "parent-1", step)).toBe(false);
    expect(matchesQueueStepJob(makeRetryJob({}, { modelId: "other-model" }), "spark-1", "parent-1", step)).toBe(false);
  });

  it("extractRecoveredFromSibling requires exact selected rows and marks only ok:true", () => {
    const targets = new Set(["A", "B"]);
    const row = (id: string, ok: boolean) => ({ id, category: "mmlupro", ok });
    const exact = makeRetryJob({ results: { items: [row("A", true), row("B", false)] } });
    expect(extractRecoveredFromSibling(exact, "retry-1", parentJob, targets)).toEqual({
      ok: true, recoveredIds: ["A"], mode: "standardBounded", completedAt: 1700000000000,
    });
    const dup = makeRetryJob({ results: { items: [row("A", true), row("A", true)] } });
    const missing = makeRetryJob({ results: { items: [row("A", true)] } });
    const unselected = makeRetryJob({ results: { items: [row("A", true), row("C", true)] } });
    expect(extractRecoveredFromSibling(dup, "retry-1", parentJob, targets)).toEqual({ ok: false });
    expect(extractRecoveredFromSibling(missing, "retry-1", parentJob, targets)).toEqual({ ok: false });
    expect(extractRecoveredFromSibling(unselected, "retry-1", parentJob, targets)).toEqual({ ok: false });
  });

  it("loadSiblingRecoveries requests poll view, preserves fresh runner state, and fetches only matched sibling details", async () => {
    const defaults = {} as QualityBenchDefaults;
    const targets = new Set(["A", "B"]);
    const summary = (over: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}) =>
      makeRetryJob({ results: { overallPct: null, skippedLongSizes: [], itemCount: 2, categories: {} }, ...over }, cfg);
    const matched = summary({ benchId: "sib-match" });
    const ignored = [
      summary({ benchId: "sib-fail", status: "failed" }),
      summary({ benchId: "sib-other-parent" }, { retryOf: "parent-2" }),
      summary({ benchId: "sib-other-port" }, { port: 8001 }),
      summary({ benchId: "sib-unrelated" }, { retryItemIds: ["Z"] }),
    ];
    const freshRunner = { mode: "remote" as const, id: "spark-1", connected: true, stale: false, error: null, lastSyncAt: 42 };
    const listFn = vi.fn(async () => ({ active: null, last: null, history: [matched, ...ignored, parentJob], defaults, runner: freshRunner }));
    const getFn = vi.fn(async (_id: string, bid: string) =>
      makeRetryJob({ benchId: bid, results: { items: [{ id: "A", category: "mmlupro", ok: true }, { id: "B", category: "mmlupro", ok: false }] } }),
    );
    const res = await loadSiblingRecoveries("spark-1", parentJob, targets, 8000, listFn, getFn);
    expect(listFn).toHaveBeenCalledWith("spark-1", 8000, "all", "poll");
    expect(getFn.mock.calls).toEqual([["spark-1", "sib-match"]]);
    expect(res).toMatchObject({ status: "ok", checkedSiblings: 1, runner: freshRunner, runnerDisconnected: false });
    expect([...res.recoveredById.keys()]).toEqual(["A"]);

    const staleRunner = { mode: "remote" as const, id: "spark-1", connected: false, stale: true, error: "offline", lastSyncAt: 10 };
    const getSkipped = vi.fn();
    const staleRes = await loadSiblingRecoveries("spark-1", parentJob, targets, 8000, vi.fn(async () => ({ active: null, last: null, history: [matched, parentJob], defaults, runner: staleRunner })), getSkipped);
    expect(staleRes).toMatchObject({ status: "stale", runnerDisconnected: true, runner: staleRunner, error: "offline" });
    expect(getSkipped).not.toHaveBeenCalled();

    const failRes = await loadSiblingRecoveries("spark-1", parentJob, targets, 8000, vi.fn(async () => { throw new Error("poll failed"); }), getSkipped);
    expect(failRes).toMatchObject({ status: "failed", error: "poll failed" });
    expect(getSkipped).not.toHaveBeenCalled();
  });
});
