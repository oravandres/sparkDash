/**
 * Pure, bounded arithmetic calculator and draft sanitizer for opt-in assisted MMLU-Pro retries.
 * Zero eval, zero external I/O, strict length/token/depth/exponent/finiteness bounds.
 */

export const MAX_CALC_LINES = 4;
export const MAX_CARRY_CHARS = 1200;
const MAX_EXPR_CHARS = 160;
const MAX_TOKENS = 64;
const MAX_DEPTH = 16;
const MAX_ABS_EXP = 1000;
const CALC_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?CALC(?:\*\*)?\s*:\s*(.+?)\s*$/i;
const CALC_MARKER_RE =
  /^\s*(?:>\s*)*(?:#{1,6}\s+)?(?:(?:[-*+•]|[*_]{0,2}(?:\(\d{1,3}\)|\d{1,3}[.)])[*_]{0,2})\s+)?[-*]?[*_`]{0,3}CALC[*_`]{0,3}\s*[:\uFF1A]/i;
const MMLUPRO_FINAL_SUFFIX_RE =
  /(?:\r?\n){2}Think it through, then end your reply with a line 'Answer: <letter>'\.[ \t]*\r?\n?$/;
const NUM_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

function tokenize(expr) {
  const tokens = [];
  for (let i = 0; i < expr.length;) {
    const ch = expr[i];
    if (ch === " " || ch === "\t") { i += 1; continue; }
    if (ch === "*" && expr[i + 1] === "*") { tokens.push({ t: "op", v: "^" }); i += 2; }
    else if ("+-*/^()".includes(ch)) { tokens.push({ t: "op", v: ch }); i += 1; }
    else {
      const m = expr.slice(i).match(NUM_RE);
      const num = m ? Number(m[0]) : NaN;
      if (!m || !Number.isFinite(num)) return null;
      tokens.push({ t: "num", v: num });
      i += m[0].length;
    }
    if (tokens.length > MAX_TOKENS) return null;
  }
  return tokens.length ? tokens : null;
}

/**
 * Safely evaluate a pure numeric expression supporting parentheses, scientific notation,
 * +, -, *, /, unary +/-, and right-associative ^ / ** (including fractional powers).
 * Returns `{ expr, value, formatted }` or `null` if invalid/out-of-bounds/non-finite.
 */
export function evaluateCalcExpression(raw) {
  if (typeof raw !== "string") return null;
  let expr = raw.trim();
  if (expr.length >= 2 && expr.startsWith("`") && expr.endsWith("`")) expr = expr.slice(1, -1).trim();
  if (!expr || expr.length > MAX_EXPR_CHARS || /[^0-9.eE+\-*/^() \t]/.test(expr)) return null;
  const tokens = tokenize(expr);
  if (!tokens) return null;

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const parseAdd = (d) => {
    let v = parseMul(d);
    while (v !== null && peek()?.t === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = tokens[pos++].v;
      const r = parseMul(d);
      if (r === null) return null;
      v = op === "+" ? v + r : v - r;
      if (!Number.isFinite(v)) return null;
    }
    return v;
  };
  const parseMul = (d) => {
    let v = parseUnary(d);
    while (v !== null && peek()?.t === "op" && (peek().v === "*" || peek().v === "/")) {
      const op = tokens[pos++].v;
      const r = parseUnary(d);
      if (r === null || (op === "/" && r === 0)) return null;
      v = op === "*" ? v * r : v / r;
      if (!Number.isFinite(v)) return null;
    }
    return v;
  };
  const parseUnary = (d) => {
    if (d > MAX_DEPTH) return null;
    const tok = peek();
    if (tok?.t === "op" && (tok.v === "+" || tok.v === "-")) {
      pos += 1;
      const v = parseUnary(d + 1);
      return v === null ? null : tok.v === "-" ? (v === 0 ? 0 : -v) : v;
    }
    return parsePower(d);
  };
  const parsePower = (d) => {
    let base = parsePrimary(d);
    if (base === null) return null;
    if (peek()?.t === "op" && peek().v === "^") {
      if (d >= MAX_DEPTH) return null;
      pos += 1;
      const exp = parseUnary(d + 1);
      if (exp === null || Math.abs(exp) > MAX_ABS_EXP) return null;
      base = Math.pow(base, exp);
      if (!Number.isFinite(base)) return null;
    }
    return base;
  };
  const parsePrimary = (d) => {
    if (d > MAX_DEPTH) return null;
    const tok = peek();
    if (tok?.t === "num") { pos += 1; return tok.v; }
    if (tok?.t === "op" && tok.v === "(") {
      pos += 1;
      const v = parseAdd(d + 1);
      if (v === null || peek()?.t !== "op" || peek().v !== ")") return null;
      pos += 1;
      return v;
    }
    return null;
  };

  const val = parseAdd(0);
  if (val === null || pos !== tokens.length || !Number.isFinite(val)) return null;
  const value = Object.is(val, -0) ? 0 : val;
  const rounded = Number(value.toPrecision(12));
  return { expr, value, formatted: String(Object.is(rounded, -0) ? 0 : rounded) };
}

/** Strip control chars and `<think>` markers, then bound to the trailing `maxChars`. */
export function sanitizeCarryText(raw, maxChars = MAX_CARRY_CHARS) {
  const clean = String(raw ?? "")
    .replace(/<\/?think>/gi, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return "";
  return clean.length <= maxChars ? clean : `…${clean.slice(-(maxChars - 1)).trimStart()}`;
}

/** Extract up to MAX_CALC_LINES `CALC:` lines from visible text plus sanitized surrounding notes and counts. */
export function extractCalcRequests(visibleText) {
  const results = [];
  const noteLines = [];
  let eligible = 0;
  let seen = 0;
  let rejected = 0;
  for (const line of String(visibleText ?? "").split(/\r?\n/)) {
    const m = line.match(CALC_LINE_RE);
    if (m) {
      if (eligible < MAX_CALC_LINES) {
        const res = evaluateCalcExpression(m[1]);
        if (res) results.push(res);
        else rejected += 1;
      } else {
        rejected += 1;
      }
      eligible += 1;
      seen += 1;
    } else if (CALC_MARKER_RE.test(line)) {
      seen += 1;
      rejected += 1;
    } else {
      noteLines.push(line);
    }
  }
  return { results, notes: sanitizeCarryText(noteLines.join("\n")), seen, rejected };
}

/** Extract hidden `<think>` text left inline inside raw content when no stream reasoning parser split it. */
function extractInlineReasoning(rawAnswer) {
  let s = String(rawAnswer ?? "");
  const parts = [];
  s = s.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    if (inner) parts.push(inner);
    return "";
  });
  const closeIdx = s.toLowerCase().lastIndexOf("</think>");
  if (closeIdx >= 0) {
    if (closeIdx > 0) parts.push(s.slice(0, closeIdx));
    s = s.slice(closeIdx + 8);
  }
  const openIdx = s.toLowerCase().indexOf("<think>");
  if (openIdx >= 0) {
    const tail = s.slice(openIdx + 7);
    if (tail) parts.push(tail);
  }
  return parts.join("\n");
}

/** Count lines carrying a `CALC:` request marker (for diagnosis only; never evaluates). */
export function countCalcMarkers(text) {
  let count = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (CALC_LINE_RE.test(line) || CALC_MARKER_RE.test(line)) count += 1;
  }
  return count;
}

/**
 * Build bounded first-turn diagnostics for an assisted MMLU-Pro retry row.
 * Stores counts and outcome only (never expressions, notes, or reasoning text).
 */
export function buildCalcDiagnostics({ usable, hasFinalAnswer, calc, reasoning = "", rawAnswer = "" }) {
  const seen = calc?.seen ?? 0;
  const rejected = calc?.rejected ?? 0;
  const valid = calc?.results?.length ?? 0;
  let outcome;
  if (!usable) outcome = "blocked";
  else if (seen === 0) outcome = "none";
  else if (valid === 0) outcome = "invalid";
  else if (hasFinalAnswer) outcome = "final";
  else outcome = "executed";
  const streamReasoning = typeof reasoning === "string" ? reasoning : "";
  const inlineReasoning = extractInlineReasoning(rawAnswer);
  const reasoningText = streamReasoning && inlineReasoning
    ? `${streamReasoning}\n${inlineReasoning}`
    : streamReasoning || inlineReasoning;
  return {
    outcome,
    seen,
    rejected,
    ...(reasoningText ? { reasoningSeen: countCalcMarkers(reasoningText.replace(/<\/?think>/gi, "\n")) } : {}),
  };
}

export const CALC_REQUIRED_DIRECTIVE =
  "REQUIRED FIRST-TURN PROTOCOL FOR THIS PROBLEM (overrides any optional instruction above): " +
  "You MUST use the calculator on this first turn even if you feel confident computing mentally. " +
  "Do NOT output 'Answer: <letter>', a final option letter, or a final choice on this turn. " +
  "Output ONLY up to 4 plain lines formatted as 'CALC: <expression>' " +
  "(one expression per line, no markdown fences, no extra prose, and no final answer). " +
  "Each expression must use only pure numbers, parentheses, scientific notation, +, -, *, /, and ^ (or **) — " +
  "no variables, units, or function names. " +
  "After the calculator returns exact values, you will give your final 'Answer: <letter>' on the next turn.";

export function buildAssistedFirstPrompt(basePrompt, { requireCalculator = false } = {}) {
  const stem = String(basePrompt ?? "").replace(MMLUPRO_FINAL_SUFFIX_RE, "");
  const optional =
    `${stem}\n\n` +
    "Think it through, then make ONE of two exclusive choices:\n" +
    "If exact arithmetic is needed before choosing a letter, defer your answer until you receive the computed results and output ONLY up to 4 plain CALC: lines, " +
    "one arithmetic expression per line, using only numbers, parentheses, scientific notation, +, -, *, /, and ^ (or **), " +
    "with no option letters, no 'Answer:' line, no units, no variable assignments or '=', and no markdown, bullets, or numbering. Example:\n" +
    "CALC: (12 + 8) / 5\n" +
    "Otherwise, answer directly without any CALC: lines and end your reply with a line 'Answer: <letter>'.";
  return requireCalculator ? `${optional}\n\n${CALC_REQUIRED_DIRECTIVE}` : optional;
}

export function buildAssistedCalcReservePrompt(basePrompt, results, notes) {
  const calcBlock = results.map((r) => `- ${r.expr} = ${r.formatted}`).join("\n");
  const notesBlock = notes ? `\n\nYour brief prior notes (untrusted draft; verify against the question):\n${notes}` : "";
  return (
    `${basePrompt}\n\nComputed arithmetic results:\n${calcBlock}${notesBlock}\n\n` +
    "Using the question and computed results above, provide only your concise final answer. " +
    "End your reply with a line 'Answer: <letter>'."
  );
}

export function buildAssistedCutoffReservePrompt(basePrompt, draftTail) {
  const notesBlock = draftTail
    ? `\n\nBrief tail of your prior draft notes (untrusted working notes, possibly incomplete; verify against the question):\n${draftTail}`
    : "";
  return (
    `${basePrompt}${notesBlock}\n\n` +
    "Provide only your concise final answer now without restarting a long derivation. " +
    "End your reply with a line 'Answer: <letter>'."
  );
}
