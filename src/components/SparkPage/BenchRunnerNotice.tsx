import { useTranslation } from "react-i18next";
import type { BenchRunnerStatus } from "../../api/types";

export function isRunnerUnavailableError(err: unknown): err is Error & { code?: string; status?: number } {
  return Boolean(err && typeof err === "object" && (err as { code?: unknown }).code === "RUNNER_UNAVAILABLE");
}

export function markRunnerDisconnected(
  prev: BenchRunnerStatus | null,
  sparkId: string,
  message: string
): BenchRunnerStatus {
  return prev
    ? { ...prev, connected: false, stale: true, error: message }
    : { mode: "remote", id: sparkId, connected: false, stale: true, error: message, lastSyncAt: null };
}

export function BenchRunnerNotice({ runner }: { runner: BenchRunnerStatus | null }) {
  const { t } = useTranslation("benchmarks");
  if (runner?.mode !== "remote") return null;
  if (!runner.connected) {
    return (
      <p className="bench-sheet__error" role="alert">
        {t("dialog.runnerDisconnected", { id: runner.id })}
      </p>
    );
  }
  if (runner.stale) {
    return (
      <p className="bench-sheet__error" role="alert">
        {t("dialog.runnerStale", { id: runner.id })}
      </p>
    );
  }
  return (
    <p className="bench-sheet__hint" role="status">
      {t("dialog.runnerConnected", { id: runner.id })}
    </p>
  );
}
