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

/** Extract up to MAX_CALC_LINES `CALC:` lines from visible text plus sanitized surrounding notes. */
export function extractCalcRequests(visibleText) {
  const results = [];
  const noteLines = [];
  let seen = 0;
  for (const line of String(visibleText ?? "").split(/\r?\n/)) {
    const m = line.match(CALC_LINE_RE);
    if (m) {
      if (seen < MAX_CALC_LINES) {
        const res = evaluateCalcExpression(m[1]);
        if (res) results.push(res);
      }
      seen += 1;
    } else noteLines.push(line);
  }
  return { results, notes: sanitizeCarryText(noteLines.join("\n")) };
}

export function buildAssistedFirstPrompt(basePrompt) {
  return (
    `${basePrompt}\n\n` +
    "Optional arithmetic helper (only if exact numeric computation is needed before choosing): " +
    "instead of 'Answer: <letter>', end with brief scratch notes and up to 4 lines formatted as " +
    "'CALC: <expression>' using only numbers, parentheses, scientific notation, +, -, *, /, and ^ (or **). " +
    "You will then receive the computed values to give your final 'Answer: <letter>'. " +
    "Otherwise, end directly with 'Answer: <letter>'."
  );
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
