/**
 * Standalone sparkDash remote benchmark runner entrypoint (Sparky).
 *
 * Start under user systemd with cwd at the pinned sparkDash release:
 *   node server/benchRunner.js
 *
 * Sets SPARKDASH_BENCH_RUNNER_MODE=1 before dynamically importing benchmark managers
 * so module-level config/ singletons are never initialized on Sparky.
 */
import { pathToFileURL } from "node:url";

async function main() {
  process.env.SPARKDASH_BENCH_RUNNER_MODE = "1";
  const { createBenchRunnerServer, parseRunnerConfig, pinRunnerUpstream } = await import("./benchRunnerServer.js");
  const cfg = parseRunnerConfig(process.env);
  pinRunnerUpstream(cfg.targetHost, cfg.targetPort);
  const runner = createBenchRunnerServer(cfg);
  await runner.listen(cfg.socketPath);
  console.log(
    `[benchRunner] id=${cfg.runnerId} displayPort=${cfg.displayPort} listening on ${cfg.socketPath}`
  );

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[benchRunner] ${signal} received, shutting down…`);
    runner
      .close("Interrupted — benchmark runner shutting down")
      .finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((err) => {
    console.error(`[benchRunner] ${err?.message || err}`);
    process.exit(1);
  });
}
