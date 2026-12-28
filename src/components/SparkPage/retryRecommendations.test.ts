import { describe, expect, it } from "vitest";
import type { QualityBenchJob } from "../../api/types";
import {
  extractRecoveredFromSibling, matchesQueueStepJob, matchesStepItemIds, type RetryQueueStepState,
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
});
