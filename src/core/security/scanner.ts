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

function matchContentRules(line: string): { readonly ruleId: string; readonly reason: string }[] {
  // UTF-16 text puts a NUL beside every ASCII character, so also match with the NULs dropped
  const views = line.includes("\0") ? [line, line.replaceAll("\0", "")] : [line];
  const hits = SECRET_CONTENT_RULES.filter((rule) => views.some((view) => rule.pattern.test(view))).map(
    ({ id, reason }) => ({ ruleId: id, reason }),
  );
  if (views.some(hasHighEntropySecretAssignment)) {
    hits.push({ ruleId: "high-entropy-secret", reason: "High-entropy credential assignment detected" });
  }
  return hits;
}

/** The path as an error may show it: a name that holds a secret is itself a secret value. */
export function redactSecretPath(path: string): string {
  const { normalized } = normalizePath(path);
  if (matchContentRules(normalized).length === 0) return normalized;
  const masked = normalized
    .split("/")
    .map((segment) => (matchContentRules(segment).length > 0 ? "[redacted]" : segment))
    .join("/");
  return matchContentRules(masked).length > 0 ? "[redacted]" : masked;
}

/** Applies the filename rules to a path, and the content rules too, since the path itself is sent. */
export function scanFilenameForSecrets(path: string): RejectedSecretItem[] {
  const { normalized, baseName } = normalizePath(path);
  const shown = redactSecretPath(path);
  return [
    ...SECRET_FILENAME_RULES.filter((rule) => rule.test(normalized, baseName)).map(({ id, reason }) => ({
      path: shown, ruleId: id, reason,
    })),
    ...matchContentRules(normalized).map(({ ruleId, reason }) => ({
      path: shown, ruleId, reason: `${reason} in the file path`,
    })),
  ];
}

export function scanTextForSecrets(path: string, text: string): RejectedSecretItem[] {
  return text.split(/\r?\n/).flatMap((line, idx) =>
    matchContentRules(line).map((hit) => ({ path: redactSecretPath(path), ...hit, line: idx + 1 })),
  );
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
        path: redactSecretPath(
          rawLine.startsWith("* Unmerged path ") ? rawLine.slice("* Unmerged path ".length) : currentPath,
        ),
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
