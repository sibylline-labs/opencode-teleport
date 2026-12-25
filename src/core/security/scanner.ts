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
    // UTF-16 text puts a NUL beside every ASCII character, so also match with the NULs dropped
    const views = lineText.includes("\0") ? [lineText, lineText.replaceAll("\0", "")] : [lineText];
    for (const rule of SECRET_CONTENT_RULES) {
      if (views.some((view) => rule.pattern.test(view))) {
        const key = `${rule.id}:${lineNum}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ path: normalized, ruleId: rule.id, reason: rule.reason, line: lineNum });
        }
      }
    }
    if (views.some(hasHighEntropySecretAssignment)) {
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

const HUNK_HEADER_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const COMMIT_LINE_RE = /^[0-9a-f]{40}$/;
/** What git prints in place of a two-way text hunk: a binary change, or an unresolved merge. */
const UNSCANNABLE_LINE_RE = /^(?:GIT binary patch$|Binary files |@@@ |\* Unmerged path )/;

function parseNewPath(header: string): string | null {
  const name = header.slice("+++ ".length).replace(/\t$/, "").replace(/^"(.*)"$/, "$1");
  return name === "/dev/null" ? null : name.replace(/^b\//, "");
}

/**
 * Scans the added lines of a two-way patch, or of `git diff-tree --stdin` output, where a bare
 * commit id introduces each commit's patch. Content it cannot read is itself a finding.
 */
export function scanPatchAdditions(patch: string): RejectedSecretItem[] {
  const findings: RejectedSecretItem[] = [];
  let currentPath = "<patch>";
  let currentLine = 0;
  let origin = "";
  // Lines the open hunk still owes: inside one, a line is content however much it looks like a header
  let oldLeft = 0;
  let newLeft = 0;

  for (const rawLine of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = rawLine[0];
      if (mark === "\\") continue;
      if (mark !== "+") oldLeft -= 1;
      if (mark === "-") continue;
      newLeft -= 1;
      currentLine += 1;
      if (mark !== "+") continue;
      for (const hit of scanTextForSecrets(currentPath, rawLine.slice(1))) {
        findings.push({ ...hit, reason: hit.reason + origin, line: currentLine });
      }
      continue;
    }

    const hunk = HUNK_HEADER_RE.exec(rawLine);
    if (hunk !== null) {
      oldLeft = Number(hunk[1] ?? 1);
      currentLine = Number(hunk[2]) - 1;
      newLeft = Number(hunk[3] ?? 1);
    } else if (rawLine.startsWith("+++ ")) {
      const path = parseNewPath(rawLine);
      if (path === null) continue;
      currentPath = path;
      findings.push(...scanFilenameForSecrets(path).map((hit) => ({ ...hit, reason: hit.reason + origin })));
    } else if (COMMIT_LINE_RE.test(rawLine)) {
      origin = ` in unpushed commit ${rawLine.slice(0, 12)}`;
    } else if (UNSCANNABLE_LINE_RE.test(rawLine)) {
      findings.push({
        path: rawLine.startsWith("* Unmerged path ") ? rawLine.slice("* Unmerged path ".length) : currentPath,
        ruleId: "unscannable-content",
        reason: `Change cannot be read as text (binary data or an unresolved merge)${origin}`,
      });
    }
  }
  return findings;
}

export function assertNoSecrets(reported: readonly RejectedSecretItem[]): void {
  if (reported.length === 0) return;
  // One change can be seen in several patches
  const findings = [...new Map(reported.map((f) => [JSON.stringify([f.path, f.ruleId, f.line, f.reason]), f])).values()];
  const uniquePaths = [...new Set(findings.map((f) => f.path))];
  const uniqueRules = [...new Set(findings.map((f) => f.ruleId))];
  throw new TeleportError(
    "secret_detected",
    `Refused transfer: secret scanner flagged ${findings.length} finding(s) in ${uniquePaths.join(", ")} (${uniqueRules.join(", ")}).`,
    { rejected: { secrets: findings } },
  );
}
