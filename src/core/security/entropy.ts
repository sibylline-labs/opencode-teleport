export const HIGH_ENTROPY_THRESHOLD = 3.5;
export const MIN_SECRET_VALUE_LENGTH = 20;

const SECRET_ASSIGNMENT_RE =
  /(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|bearer)\s*[:=]\s*["']?([A-Za-z0-9+/=_-]{20,})["']?/gi;

const PLACEHOLDER_RE = /^(?:example|sample|placeholder|changeme|your[_-]|dummy|test[_-]|xxx+|000+|111+)/i;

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

export function hasHighEntropySecretAssignment(line: string): boolean {
  SECRET_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null = SECRET_ASSIGNMENT_RE.exec(line);
  while (match !== null) {
    const candidate = match[1];
    if (
      candidate !== undefined &&
      candidate.length >= MIN_SECRET_VALUE_LENGTH &&
      !PLACEHOLDER_RE.test(candidate) &&
      shannonEntropy(candidate) >= HIGH_ENTROPY_THRESHOLD
    ) {
      return true;
    }
    match = SECRET_ASSIGNMENT_RE.exec(line);
  }
  return false;
}
