import { TeleportError, type RejectedSecretItem } from "../errors/teleport-error";
import { hasHighEntropySecretAssignment } from "./entropy";
import { SECRET_CONTENT_RULES, SECRET_FILENAME_RULES } from "./patterns";

export interface ScannableFile {
  readonly path: string;
  readonly content: string;
}

function normalizePath(path: string): { readonly normalized: string; readonly baseName: string } {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1] ?? normalized;
  return { normalized, baseName };
}

export function scanFilenameForSecrets(path: string): RejectedSecretItem[] {
  const { normalized, baseName } = normalizePath(path);
  const hits: RejectedSecretItem[] = [];
  for (const rule of SECRET_FILENAME_RULES) {
    if (rule.test(normalized, baseName)) {
      hits.push({ path: normalized, ruleId: rule.id, reason: rule.reason });
    }
  }
  return hits;
}

export function scanTextForSecrets(path: string, text: string): RejectedSecretItem[] {
  const { normalized } = normalizePath(path);
  const hits: RejectedSecretItem[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineText = lines[idx] ?? "";
    const lineNum = idx + 1;
    for (const rule of SECRET_CONTENT_RULES) {
      if (rule.pattern.test(lineText)) {
        const key = `${rule.id}:${lineNum}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ path: normalized, ruleId: rule.id, reason: rule.reason, line: lineNum });
        }
      }
    }
    if (hasHighEntropySecretAssignment(lineText)) {
      const key = `high-entropy-secret:${lineNum}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({
          path: normalized,
          ruleId: "high-entropy-secret",
          reason: "High-entropy credential assignment detected",
          line: lineNum,
        });
      }
    }
  }
  return hits;
}

export function scanUntrackedFiles(files: readonly ScannableFile[]): RejectedSecretItem[] {
  const findings: RejectedSecretItem[] = [];
  for (const file of files) {
    findings.push(...scanFilenameForSecrets(file.path));
    findings.push(...scanTextForSecrets(file.path, file.content));
  }
  return findings;
}

export function scanPatchAdditions(patch: string): RejectedSecretItem[] {
  if (patch.length === 0) return [];
  const findings: RejectedSecretItem[] = [];
  let currentPath = "<patch>";
  let currentLine = 0;

  for (const rawLine of patch.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      currentPath = rawLine.slice("+++ b/".length);
      findings.push(...scanFilenameForSecrets(currentPath));
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = /\+(\d+)/.exec(rawLine);
      currentLine = match?.[1] !== undefined ? Number.parseInt(match[1], 10) - 1 : 0;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      currentLine += 1;
      const added = rawLine.slice(1);
      for (const hit of scanTextForSecrets(currentPath, added)) {
        findings.push({
          path: currentPath,
          ruleId: hit.ruleId,
          reason: hit.reason,
          line: currentLine,
        });
      }
    } else if (!rawLine.startsWith("-")) {
      currentLine += 1;
    }
  }
  return findings;
}

export function assertNoSecrets(findings: readonly RejectedSecretItem[]): void {
  if (findings.length === 0) return;
  const uniquePaths = [...new Set(findings.map((f) => f.path))];
  const uniqueRules = [...new Set(findings.map((f) => f.ruleId))];
  throw new TeleportError(
    "secret_detected",
    `Refused transfer: secret scanner flagged ${findings.length} finding(s) in ${uniquePaths.join(", ")} (${uniqueRules.join(", ")}).`,
    { rejected: { secrets: findings } },
  );
}
