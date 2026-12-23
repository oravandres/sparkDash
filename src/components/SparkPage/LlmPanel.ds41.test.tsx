import { describe, expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import type { LlmMetrics } from "../../api/types";
// @ts-expect-error The plain JavaScript server modules have no TypeScript declarations.
import { LlmProbe } from "../../../server/collectors/LlmProbe.js";
// @ts-expect-error Shared JS fixture module for ds41-fast payloads.
import { DS41_ALIAS, DS41_PRIMARY, ds41Models, ds41OlderMetrics, ds41V0150Metrics } from "../../../server/collectors/__tests__/fixtures/ds41.js";
import { LlmPanel } from "./LlmPanel";
import { SparkCard } from "../OverviewPage/SparkCard";
import { LlmLiveOverview } from "../LlmServersPage/LlmLiveOverview";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

async function runTwoPolls(firstMetrics: string, secondMetrics: string): Promise<LlmMetrics> {
  let now = 10_000;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const probe = new LlmProbe({ id: "sparky", lanIp: "127.0.0.1" }, 18000);
    const pollWith = async (body: string) => {
      now += 5000;
      probe._fetch = async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/v1/models") return Response.json(ds41Models([DS41_PRIMARY, DS41_ALIAS], "ds41"));
        if (path === "/metrics") return new Response(body, { status: 200 });
        return new Response("", { status: 404 });
      };
      return (await probe.probe()) as LlmMetrics;
    };
    await pollWith(firstMetrics);
    return await pollWith(secondMetrics);
  } finally {
    spy.mockRestore();
  }
}

describe("ds41-fast dashboard rendering from production LlmProbe snapshots", () => {
  it("displays native v0.15.0 decode, computed/cached prefill, KV free/pool, slots, cache hit and p95 latency", async () => {
    const snap = await runTwoPolls(
      ds41V0150Metrics(),
      ds41V0150Metrics({
        emitted: 54437,
        activeSlots: 1,
        queueDepth: 2,
        kvUsed: 1048576,
        reused: 539535,
        prefilled: 3771759,
        prompt: 4311334,
        ttftSum: 652.935755,
        ttftCount: 1573,
      }),
    );

    const { container } = render(<LlmPanel llm={snap} sparkId="sparky" llmPort={18000} />);
    expect(container.textContent).toContain("ds41-fast · :18000");
    expect(container.textContent).toContain("DeepSeek-V4.1-Flash-1214");
    expect(container.textContent).toContain("50.0tok/s");
    expect(container.textContent).toContain("100.0tok/s");
    expect(container.textContent).toContain("Cached prefill");
    expect(container.textContent).toContain("Uncached prefill");
    expect(container.textContent).toContain("2,000tok/s");
    const prefillMetric = [...container.querySelectorAll(".sp-metric")].find((el) => el.querySelector(".eyebrow")?.textContent === "Prefill");
    expect(prefillMetric?.getAttribute("title")).toContain("Uncached (computed) prefill");
    const prefixTile = container.querySelector('[aria-label="Prefix hit info"]')!.closest(".sp-tile")!;
    expect(prefixTile.querySelector("b")!.textContent).toBe("1%");
    const kvTile = container.querySelector('[aria-label="KV cache info"]')!.closest(".sp-tile")!;
    expect(kvTile.querySelector("b")!.textContent).toBe("13%");
    expect(kvTile.querySelector("small")!.textContent).toBe("7.3M free · 8.4M pool");
    const slotsTile = [...container.querySelectorAll(".sp-tile")].find((el) => el.querySelector("span")?.textContent === "Slots");
    expect(slotsTile?.querySelector("b")?.textContent).toBe("1 / 64");
    expect(container.textContent).toContain("1 / 2");
    expect(container.textContent).toContain("451 ms");
    expect(container.textContent).toContain("11.02s");
    expect(container.textContent).toContain("0.75");
    expect(container.textContent).not.toContain("Preempts");
    expect(container.textContent).not.toContain("Inter-token p95");

    const spark = makeSpark();
    spark.id = "sparky";
    spark.llmPort = 18000;
    spark.llmPorts = [18000];
    spark.metrics.llm = [snap];
    const card = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(card.container.textContent).toContain("50.0");
    expect(card.container.textContent).toContain("100");
    expect(card.container.textContent).toContain("64 slots");
    expect(card.container.textContent).not.toContain("Not measured live");

    const live = render(
      <LlmLiveOverview llm={snap} points={[]} insights={null} available={snap.available} measured={snap.measurementValid !== false} range="1h" />,
    );
    expect(live.container.textContent).toContain("1 / 2");
    expect(live.container.textContent).toContain("3 of 64 slots");
    expect(live.container.textContent).toContain("0.5 s");
    expect(live.container.textContent).toContain("mean 0.8 s");
    expect(live.container.textContent).toContain("1%");
    expect(live.container.textContent).toContain("11 s");
    expect(live.container.textContent).toContain("75%");
  });

  it("preserves unavailable prefill and unfabricated slot/pool states on older ds41-fast builds", async () => {
    const snap = await runTwoPolls(ds41OlderMetrics(10000), ds41OlderMetrics(10500));

    const { container } = render(<LlmPanel llm={snap} sparkId="sparky" llmPort={18000} />);
    expect(container.textContent).toContain("ds41-fast · :18000");
    expect(container.textContent).toContain("100.0tok/s");
    expect(container.textContent).toContain("Not measured live");
    expect(container.textContent).not.toContain("Cached prefill");
    const prefillMetric = [...container.querySelectorAll(".sp-metric")].find((el) => el.querySelector(".eyebrow")?.textContent === "Prefill");
    expect(prefillMetric?.getAttribute("title")).toContain("No current prefill measurement");
    expect(container.querySelector('[aria-label="Prefix hit info"]')).toBeNull();
    const kvTile = container.querySelector('[aria-label="KV cache info"]')!.closest(".sp-tile")!;
    expect(kvTile.querySelector("b")!.textContent).toBe("13%");
    expect(kvTile.querySelector("small")).toBeNull();
    const slotsTile = [...container.querySelectorAll(".sp-tile")].find((el) => el.querySelector("span")?.textContent === "Slots");
    expect(slotsTile?.querySelector("b")?.textContent).toBe("4 running");
  });
});
