export const HIGH_ENTROPY_THRESHOLD = 3.5;
export const MIN_SECRET_VALUE_LENGTH = 20;

/**
 * The value is a capped lookahead, so an assignment inside or right after a skipped value is still read.
 * `:=` needs a space or quote after it: in `KEY:=value` the second `=` is read as part of the value.
 */
const SECRET_ASSIGNMENT_RE =
  /(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|bearer)["']?(\s*(?::=(?=[\s"'`])|=>|[:=])\s*)(["'`]?)(?=([A-Za-z0-9+/=_-]{20,1024}))/gi;

const PLACEHOLDER_RE = /^(?:example|sample|placeholder|changeme|your[_-]|dummy|test[_-]|xxx+|000+|111+)/i;

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORD_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const MIN_AVERAGE_WORD_LENGTH = 3.5;
const MAX_WORD_LENGTH = 16;

/** Go and Ruby assignments, and arrow functions. */
const CODE_OPERATOR_RE = /^\s+(?::=|=>)\s+$/;
const DECLARED_RE = /\b(?:(?:const|let|var)\s+|(?:this|self)\.)\w*$/;
const CALL_RE = /^(?:<[^<>]*>)?\(/;
const NAME_END_RE = /^(?:[,;[]|\??\.[A-Za-z_]|\s*\})/;

export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Whether `value` is an identifier made of words, like `getOAuth2AccessToken`. Random text changes case
 * too often, or breaks into digits more than once.
 */
export function readsAsWords(value: string): boolean {
  if (!IDENTIFIER_RE.test(value) || !/[a-z_]/.test(value)) return false;
  const words = value.match(WORD_RE) ?? [];
  const length = words.reduce((sum, word) => sum + word.length, 0);
  return (
    words.length > 1 &&
    words.filter((word) => /\d/.test(word)).length <= 1 &&
    length / words.length >= MIN_AVERAGE_WORD_LENGTH &&
    words.every((word) => word.length <= MAX_WORD_LENGTH)
  );
}

/**
 * Whether an unquoted value is a name in code. A passphrase in a `.env` or YAML file can read as words
 * too, so the text around it must also be something code has and those files do not.
 */
function isNameInCode(value: string, before: string, operator: string, after: string): boolean {
  if (!readsAsWords(value)) return false;
  if (CALL_RE.test(after) || DECLARED_RE.test(before) || CODE_OPERATOR_RE.test(operator)) return true;
  // `password=name)` is a keyword argument; `Password=value;` is a connection string
  return /\s$/.test(operator) ? NAME_END_RE.test(after) : operator === "=" && after.startsWith(")");
}

export function hasHighEntropySecretAssignment(line: string): boolean {
  for (const match of line.matchAll(SECRET_ASSIGNMENT_RE)) {
    const [text, operator = "", quote = "", candidate = ""] = match;
    if (PLACEHOLDER_RE.test(candidate) || shannonEntropy(candidate) < HIGH_ENTROPY_THRESHOLD) continue;
    const before = line.slice(0, match.index);
    const after = line.slice(match.index + text.length + candidate.length);
    if (quote === "" && isNameInCode(candidate, before, operator, after)) continue;
    return true;
  }
  return false;
}
