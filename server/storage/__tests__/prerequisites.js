import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const hasCmd = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;

export const REAL_PERL = (() => {
  try {
    return execFileSync("sh", ["-c", "command -v perl"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
})();

export const hasPerl = Boolean(REAL_PERL);
export const hasGetent = hasCmd("getent");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-probe-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const hasGnuFindPrintf = withTempDir((dir) => spawnSync("find", [dir, "-maxdepth", "0", "-printf", ""], { stdio: "ignore" }).status === 0);

export const hasGnuScanTools = withTempDir((dir) => {
  const ok = spawnSync(
    "sh",
    [
      "-c",
      'du -a -x -B1 --max-depth=0 --null -- "$1" >/dev/null 2>&1 && printf "1\\0" | sort -z >/dev/null 2>&1 && printf "1\\0" | head -z -n 1 >/dev/null 2>&1',
      "probe-scan",
      dir,
    ],
    { stdio: "ignore" }
  );
  return ok.status === 0;
});

export const hasGnuParallelScanTools =
  hasPerl &&
  hasGnuScanTools &&
  hasGnuFindPrintf &&
  withTempDir((dir) => {
    const ok = spawnSync(
      "sh",
      [
        "-c",
        'stat -c %d -- "$1" >/dev/null 2>&1 && printf "a\\0" | sed -z "s/^/T/" >/dev/null 2>&1 && xargs -0 -r -a /dev/null true >/dev/null 2>&1',
        "probe-par-scan",
        dir,
      ],
      { stdio: "ignore" }
    );
    return ok.status === 0;
  });

export const hasLinuxDelete =
  process.platform === "linux" &&
  hasPerl &&
  fs.existsSync("/proc/sys/kernel/random/uuid") &&
  fs.existsSync("/proc/self/fd") &&
  withTempDir((dir) => {
    const f = path.join(dir, "x");
    fs.writeFileSync(f, "x");
    return spawnSync("rm", ["-rf", "--one-file-system", "--", f], { stdio: "ignore" }).status === 0 && !fs.existsSync(f);
  });

export const skipGnuFindPrintf = !hasGnuFindPrintf && "needs GNU find -printf";
export const skipGnuScan = !hasGnuScanTools && "needs GNU du/sort/head (--null/-z)";
export const skipGnuParallelScan = !hasGnuParallelScanTools && "needs perl and GNU find/stat/du/sed/xargs/sort";
export const skipLinuxDelete = !hasLinuxDelete && "needs Linux /proc, perl and GNU rm --one-file-system";
