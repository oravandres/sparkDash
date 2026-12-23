/**
 * Shell programs the dashboard runs on a Spark to start / stop a user-registered
 * LLM. Inputs are pre-validated (see validate.js), so they are embedded in single
 * quotes; the whole program is shipped base64-encoded, which sidesteps any
 * quoting differences between the remote login shell and ours.
 *
 * START runs the user's script DETACHED (setsid) with output going to a log file
 * on the Spark, then streams that file. Closing the browser, restarting
 * sparkDash or dropping SSH therefore never kills the model, and a later job can
 * re-attach to the same log. STOP runs the user's stop script attached (and kills
 * it if the controlling connection disappears).
 *
 * Safety checks run on the Spark before anything executes: the directory must
 * resolve inside the user's home and not be world-writable, and the script must
 * be a regular, non-symlink file owned by the user and not world-writable.
 *
 * Protocol: the final line of a job is `__SDEXIT__<nonce>:<code>` where the nonce
 * is random per job, so script output can not forge the end of a job.
 */

export const EXIT_MARKER = "__SDEXIT__";
export const LOG_DIR = '$HOME/.cache/sparkdash/llm';
export const LOG_MAX_BYTES = 32 * 1024 * 1024;
export const LOG_KEEP_BYTES = 8 * 1024 * 1024;

const NONCE_RE = /^[0-9a-f]{8,64}$/;

/** The line prefix that carries the exit code of a job. */
export function exitPrefix(nonce) {
  return `${EXIT_MARKER}${nonce}:`;
}

function assertNonce(nonce) {
  if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) throw new Error("invalid job nonce");
}

function dirExpr(dir) {
  return dir.startsWith("~/") ? `"$HOME"/'${dir.slice(2)}'` : `'${dir}'`;
}

function wrap(program) {
  const b64 = Buffer.from(program, "utf8").toString("base64");
  return `bash -c "$(printf %s '${b64}' | base64 -d)"`;
}

function markerFn(nonce) {
  // Leading newline: guarantees the marker starts a line even when the log ended mid-line.
  return `mark() { printf '\\n%s%s:%s\\n' '${EXIT_MARKER}' '${nonce}' "$1"; }`;
}

const PERL_FOLLOW = String.raw`
use strict;
my ($from, $file) = @ARGV;
binmode(STDOUT); $| = 1;
my ($fh, $dev, $ino, $pos, $opened) = (undef, -1, -1, 0, 0);
my $seek_tail = sub {
  my ($f, $size, $want) = @_;
  return $size if $want <= 0;
  my ($off, $nl) = ($size, 0);
  while ($off > 0) {
    my $len = $off < 65536 ? $off : 65536;
    sysseek($f, $off - $len, 0);
    my $got = sysread($f, my $buf, $len);
    if (!defined($got)) { next if $!{EINTR}; last; }
    last if $got == 0;
    $off -= $len;
    my $i = $got;
    $i-- if $off + $got == $size && $i > 0 && substr($buf, $i - 1, 1) eq "\n";
    while ($i > 0) {
      $i = rindex($buf, "\n", $i - 1);
      last if $i < 0;
      return $off + $i + 1 if ++$nl >= $want;
    }
  }
  return 0;
};
my $open_log = sub {
  my ($initial) = @_;
  open(my $f, "<:raw", $file) or return 0;
  my @st = stat($f) or do { close($f); return 0; };
  ($fh, $dev, $ino) = ($f, $st[0], $st[1]);
  $pos = ($initial && $from ne "+1") ? $seek_tail->($fh, $st[7], $from =~ /^(\d+)$/ ? int($1) : 500) : 0;
  sysseek($fh, $pos, 0);
  $opened = 1;
  return 1;
};
my $read_eof = sub {
  while (1) {
    my $n = sysread($fh, my $buf, 65536);
    if (!defined($n)) { next if $!{EINTR}; last; }
    last if $n == 0;
    $pos += $n;
    for (my $w = 0; $w < $n; ) {
      my $m = syswrite(STDOUT, $buf, $n - $w, $w);
      if (!defined($m)) { next if $!{EINTR}; exit 1; }
      exit 1 if $m == 0;
      $w += $m;
    }
  }
};
my $drain = sub {
  if (!$fh) { $open_log->(!$opened) or return; }
  $read_eof->();
  my @pst = stat($file);
  if (@pst && ($pst[0] != $dev || $pst[1] != $ino)) {
    $read_eof->();
    close($fh); $fh = undef;
    $open_log->(0) && $read_eof->();
    return;
  }
  my @fst = stat($fh);
  if (@fst && $fst[7] < $pos) {
    $pos = 0;
    sysseek($fh, 0, 0);
    $read_eof->();
  }
};
my ($rin, $done, $eof) = ("", 0, 0);
vec($rin, fileno(STDIN), 1) = 1;
while (!$eof) {
  $drain->();
  my $rout = $rin;
  if (select($rout, undef, undef, 0.1) > 0) {
    my $n = sysread(STDIN, my $buf, 64);
    if (!defined($n)) { next if $!{EINTR}; $eof = 1; }
    elsif ($n == 0) { $eof = 1; }
    elsif (index($buf, "D") >= 0) { $done = 1; }
  }
}
exit 2 unless $done;
$drain->();
`;

const HELPERS = `
# Start time of a pid (guards against pid reuse) and its parent pid. /proc where it exists
# (Linux); ps elsewhere (macOS has no /proc, and its ps prints a date for the start time).
if [ -r /proc/self/stat ]; then
  pstart() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
  ppidof() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f2; }
else
  pstart() { LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//; s/ *$//'; }
  ppidof() { ps -o ppid= -p "$1" 2>/dev/null | tr -d ' '; }
fi
# GNU stat first, BSD stat (macOS) second.
fmode() { stat -c %a -- "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }
fowner() { stat -c %u -- "$1" 2>/dev/null || stat -f %u "$1" 2>/dev/null; }
fsize() { stat -c %s -- "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null; }
# Run a command as the leader of a new session; $! of "newsid ... &" is that leader's pid.
# macOS has no setsid(1): perl's POSIX::setsid does the same and then execs the command.
newsid() {
  if command -v setsid >/dev/null 2>&1; then exec setsid "$@"; fi
  exec perl -MPOSIX -e 'POSIX::setsid(); exec { $ARGV[0] } @ARGV or die "exec: $!"' "$@"
}
# pid file holds "<pid> <starttime>" of the setsid leader.
loadpid() {
  PID=0; PST=
  { read -r PID PST < "$P"; } 2>/dev/null
  case "$PID" in ''|*[!0-9]*) PID=0; PST= ;; esac
}
# Is anything from the detached start script still alive? setsid makes $PID the leader of
# its own process group, so the group outlives a wrapper that was killed while the model
# server it launched keeps running. While the leader pid exists its start time must match
# the recorded one (a reused pid is not ours); once it is gone only the group counts (the
# kernel never hands out a pid that is still a live group id).
alive() {
  [ "\${PID:-0}" != 0 ] || return 1
  if kill -0 "$PID" 2>/dev/null; then
    [ -z "$PST" ] && return 0
    [ "$(pstart "$PID")" = "$PST" ]
    return
  fi
  kill -0 -- "-$PID" 2>/dev/null
}
watch_life() {
  while alive; do
    [ "$(ppidof $$)" = "$P0" ] || return 1
    [ -n "$1" ] && { printf . || return 1; }
    sleep 1
  done
}
# $1: "+1" (from start) or "500" (last 500 lines). A lifetime monitor follows the whole
# script group, not just its leader. GNU tail drains after that monitor exits; on BSD/macOS
# (no tail --pid), perl gates its final drain on the monitor's pipe EOF instead of a fixed sleep.
follow() {
  P0=$(ppidof $$)
  if tail --pid=$$ -n 0 /dev/null >/dev/null 2>&1; then
    ( watch_life ) &
    W=$!
    tail --pid="$W" -n "$1" -F "$L" 2>/dev/null &
    T=$!
    trap 'kill "$T" "$W" 2>/dev/null' EXIT
    if ! wait "$T"; then
      kill "$W" 2>/dev/null
      wait "$W" 2>/dev/null
      exit 1
    fi
    wait "$W" || exit 0
    trap - EXIT
  elif command -v perl >/dev/null 2>&1; then
    ( watch_life 1 && printf D ) | perl -e '${PERL_FOLLOW}' "$1" "$L"
    RC=$?
    [ "$RC" -eq 2 ] && exit 0
    [ "$RC" -eq 0 ] || exit 1
  else
    ( watch_life ) &
    W=$!
    tail -n "$1" -F "$L" 2>/dev/null &
    T=$!
    trap 'kill "$T" "$W" 2>/dev/null' EXIT
    if ! wait "$W"; then kill "$T" 2>/dev/null; wait "$T" 2>/dev/null; exit 0; fi
    kill "$T" 2>/dev/null
    wait "$T" 2>/dev/null
    trap - EXIT
  fi
  alive || rm -f "$P"
}
# World-writable? (also true when the mode cannot be read)
wwrite() { m=$(fmode "$1") || return 0; [ $(( 8#\${m: -1} & 2 )) -ne 0 ]; }
# Run inside the launcher directory. $1: script file name.
check_script() {
  H=$(cd "$HOME" 2>/dev/null && pwd -P) || { echo "[sparkdash] cannot resolve the home directory"; return 1; }
  D=$(pwd -P)
  case "$D/" in "$H"/*) ;; *) echo "[sparkdash] refusing: $D is not inside $H"; return 1 ;; esac
  if wwrite .; then echo "[sparkdash] refusing: directory $D is world-writable"; return 1; fi
  if [ ! -f "./$1" ] || [ -L "./$1" ]; then echo "[sparkdash] $1 not found in $D (must be a regular file)"; return 2; fi
  [ "$(fowner "./$1")" = "$(id -u)" ] || { echo "[sparkdash] refusing: $1 is not owned by $(id -un)"; return 1; }
  if wwrite "./$1"; then echo "[sparkdash] refusing: $1 is world-writable"; return 1; fi
  return 0
}
`;

function paths(id, nonce) {
  return [
    `LD="${LOG_DIR}"; mkdir -p "$LD" || exit 1`,
    `L="$LD/${id}.log"; X="$LD/${id}.exit"; P="$LD/${id}.pid"`,
    markerFn(nonce),
    HELPERS,
    "loadpid",
  ].join("\n");
}

// Runs as the detached wrapper: janitor that keeps the log bounded, then the script.
const WRAPPER = `
W=$$
[ -p "$4" ] || mkfifo "$4" 2>/dev/null
(
  while kill -0 $W 2>/dev/null; do
    read -t 15 <>"$4"
    s=$(stat -c %s -- "$3" 2>/dev/null || stat -f %z "$3" 2>/dev/null || echo 0)
    if [ "$s" -gt ${LOG_MAX_BYTES} ]; then
      tail -c ${LOG_KEEP_BYTES} "$3" > "$3.cut" && cat "$3.cut" > "$3"
      rm -f "$3.cut"
    fi
  done
) &
J=$!
if [ -x "./$1" ]; then "./$1"; else bash "./$1"; fi
echo $? > "$2"
kill $J 2>/dev/null
rm -f "$4"
`;

export function buildStartCommand({ id, dir, script, nonce }) {
  assertNonce(nonce);
  const program = `
${paths(id, nonce)}
cd ${dirExpr(dir)} 2>/dev/null || { echo "[sparkdash] cannot open directory ${dir}"; mark 127; exit 0; }
check_script '${script}'; RC=$?
if [ $RC -ne 0 ]; then [ $RC -eq 2 ] && RC=127 || RC=126; mark $RC; exit 0; fi
WRAP=$(cat <<'SDWRAP_EOF'
${WRAPPER}
SDWRAP_EOF
)
ATTACH=
# Serialize "alive? else launch" so two starts can never both launch. The launch section
# survives the watching ssh going away (HUP/PIPE caught, not ignored: handlers reset on exec).
exec 9>"$LD/${id}.lock"
if command -v flock >/dev/null 2>&1; then
  flock -w 30 9 || { echo "[sparkdash] another start for this model is in progress; try again"; mark 1; exit 0; }
fi
trap : HUP PIPE
loadpid
if alive; then
  echo "[sparkdash] already running (pid $PID); not starting a second copy. Showing its output"
  ATTACH=1
else
  rm -f "$X" "$P"; : > "$L"
  echo "[sparkdash] starting ${dir}/${script} as $(id -un)" >> "$L"
  newsid bash -c "$WRAP" _ '${script}' "$X" "$L" "$LD/${id}.fifo" >> "$L" 2>&1 < /dev/null 9>&- &
  PID=$!
  PST=$(pstart "$PID")
  echo "$PID $PST" > "$P"
fi
exec 9>&-
trap - HUP PIPE
if [ -z "$ATTACH" ]; then FROM="+1"; else FROM="500"; fi
follow "$FROM"
C=$(cat "$X" 2>/dev/null); case "$C" in ''|*[!0-9]*) C=-1 ;; esac
mark "$C"
`;
  return wrap(program);
}

/** Show the log of an already-running start script (or the last run's log). */
export function buildAttachCommand({ id, nonce }) {
  assertNonce(nonce);
  const program = `
${paths(id, nonce)}
if [ ! -f "$L" ]; then echo "[sparkdash] no output recorded yet for this model"; mark -1; exit 0; fi
if alive; then
  follow 500
else
  tail -n 500 "$L"
fi
C=$(cat "$X" 2>/dev/null); case "$C" in ''|*[!0-9]*) C=-1 ;; esac
mark "$C"
`;
  return wrap(program);
}

export function buildStopCommand({ id, dir, script, nonce }) {
  assertNonce(nonce);
  const program = `
${markerFn(nonce)}
${HELPERS}
cd ${dirExpr(dir)} 2>/dev/null || { echo "[sparkdash] cannot open directory ${dir}"; mark 127; exit 0; }
check_script '${script}'; RC=$?
if [ $RC -ne 0 ]; then [ $RC -eq 2 ] && RC=127 || RC=126; mark $RC; exit 0; fi
echo "[sparkdash] running ${dir}/${script} as $(id -un)"
P0=$(ppidof $$)
newsid bash -c 'if [ -x "./$1" ]; then "./$1"; else bash "./$1"; fi' _ '${script}' < /dev/null &
SP=$!
while kill -0 "$SP" 2>/dev/null; do
  if [ "$(ppidof $$)" != "$P0" ]; then
    # The controlling connection is gone (cancelled / timed out): do not leave stop.sh running.
    kill -TERM -- "-$SP" 2>/dev/null; sleep 3; kill -KILL -- "-$SP" 2>/dev/null
    exit 0
  fi
  sleep 0.5
done
wait "$SP"; RC=$?
if [ "$RC" = 0 ]; then
  # A start script still waiting for readiness would keep the card "running" after the stop
  # script removed what it was waiting for: end the whole detached start group as well.
  P="$HOME/.cache/sparkdash/llm/${id}.pid"; loadpid
  if alive; then
    kill -TERM -- "-$PID" 2>/dev/null
    n=0; while alive && [ $n -lt 10 ]; do sleep 0.5; n=$((n+1)); done
    alive && kill -KILL -- "-$PID" 2>/dev/null
  fi
  alive || rm -f "$P"
fi
mark "$RC"
`;
  return wrap(program);
}

/** One line per launcher id: "<id> RUNNING|STOPPED". */
export function buildStatusCommand(ids) {
  const body = ids
    .map(
      (id) =>
        `P="$HOME/.cache/sparkdash/llm/${id}.pid"; loadpid; if alive; then echo "${id} RUNNING"; else echo "${id} STOPPED"; fi`
    )
    .join("\n");
  return wrap(`${HELPERS}\n${body || "true"}`);
}
