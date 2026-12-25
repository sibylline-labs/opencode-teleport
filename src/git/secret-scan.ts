import {
  scanFilenameForSecrets, scanPatchAdditions, scanTextForSecrets, TeleportError,
  type CommitSha, type RejectedSecretItem,
} from "../core/index";
import { execGit } from "./exec";

/** Options every sent and scanned diff shares, so user git config cannot change what either one shows. */
const DIFF_FORMAT_ARGS = [
  "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--full-index",
  "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/",
] as const;
export const DIFF_BASE_ARGS = ["diff", "--binary", ...DIFF_FORMAT_ARGS] as const;

const RAW_PATHS_ARGS = ["--raw", "-z", "--no-renames"] as const;
const COMMITS_PER_CALL = 200;

async function gitText(cwd: string, argv: readonly string[], stdin?: string): Promise<string> {
  return (await execGit(argv, stdin === undefined ? { cwd } : { cwd, stdin })).stdout;
}

/** Applies the filename rules to every path a NUL-separated `--raw` listing adds or changes. */
function scanRawPaths(raw: string): RejectedSecretItem[] {
  const findings: RejectedSecretItem[] = [];
  const tokens = raw.split("\0");
  let origin = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith(":")) {
      if (token.length > 0) origin = ` in unpushed commit ${token.trim().slice(0, 12)}`;
      continue;
    }
    const path = tokens[++i];
    if (path === undefined) throw new TeleportError("git_error", "Unable to read the list of changed paths.");
    if (token.endsWith(" D")) continue;
    findings.push(...scanFilenameForSecrets(path).map((hit) => ({ ...hit, reason: hit.reason + origin })));
  }
  return findings;
}

/** Every content id a patch names. How git pairs renames differs between text and binary diffs; this does not. */
function contentIds(patch: string): string {
  const ids = new Set<string>();
  for (const line of patch.split("\n")) {
    const match = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
    for (const id of match?.slice(1) ?? []) if (!/^0+$/.test(id)) ids.add(id);
  }
  return [...ids].sort().join(" ");
}

/**
 * Scans the change `sentPatch` carries, where `range` is the diff arguments that produced it. The
 * same diff is read again as text, because a binary patch hides its content and its filenames.
 */
export async function scanSentPatch(
  cwd: string,
  range: readonly string[],
  sentPatch: string,
): Promise<RejectedSecretItem[]> {
  // An empty patch is read again too: a change since then can show in the context of a later patch
  const text = await gitText(cwd, [...DIFF_BASE_ARGS, "--text", ...range]);
  const paths = await gitText(cwd, ["diff", ...RAW_PATHS_ARGS, ...range]);
  // Equal content ids mean the scanned text is what is sent
  if (contentIds(text) !== contentIds(sentPatch)) {
    throw new TeleportError("git_error", "Tracked files changed while they were being captured; retry.", { path: cwd });
  }
  return [...scanRawPaths(paths), ...scanPatchAdditions(text)];
}

function findingKey(item: RejectedSecretItem): string {
  return `${item.path}\0${item.ruleId}\0${item.line ?? ""}`;
}

/** Whether a merge adds `path`, or puts a line in it that no parent has. */
async function mergeAddsTo(cwd: string, merge: string, parentCount: number, path: string): Promise<boolean> {
  const combined = ["diff-tree", "--no-commit-id", "-c", "-r", "-p", "--text", "--no-renames", "--no-color", "--no-textconv"];
  const patch = await gitText(cwd, ["--literal-pathspecs", ...combined, merge, "--", path]);
  const hunks = patch.search(/^@@@/m);
  const header = hunks === -1 ? patch : patch.slice(0, hunks);
  if (/^new file mode /m.test(header)) return true;
  // One mark column per parent, all "+" on a line none of them has
  return hunks !== -1 && patch.slice(hunks).split("\n").some((line) => line.startsWith("+".repeat(parentCount)));
}

/**
 * What a merge itself introduces. A content finding counts when it is new against every parent, and a
 * filename finding when the merge adds to that file: a clean merge of edits both sides made does not.
 */
async function scanMerge(cwd: string, merge: string, parents: readonly string[]): Promise<RejectedSecretItem[]> {
  const findings: RejectedSecretItem[] = [];
  const changed = await gitText(cwd, ["diff-tree", "--no-commit-id", "-c", "-r", "--name-only", "-z", merge]);
  for (const path of changed.split("\0").filter((entry) => entry.length > 0)) {
    const hits = scanFilenameForSecrets(path);
    if (hits.length > 0 && (await mergeAddsTo(cwd, merge, parents.length, path))) findings.push(...hits);
  }

  let common: RejectedSecretItem[] | null = null;
  for (const parent of parents) {
    const text = await gitText(cwd, ["diff-tree", "-r", "-p", "--text", ...DIFF_FORMAT_ARGS, parent, merge]);
    // A filename finding is the only kind with no line, apart from content that cannot be read
    const found = scanPatchAdditions(text).filter((hit) => hit.line !== undefined || hit.ruleId === "unscannable-content");
    const keys = new Set(found.map(findingKey));
    common = common === null ? found : common.filter((item) => keys.has(findingKey(item)));
    if (common.length === 0) break;
  }
  findings.push(...(common ?? []));
  return findings.map((hit) => ({ ...hit, reason: `${hit.reason} in unpushed commit ${merge.slice(0, 12)}` }));
}

/**
 * Scans the metadata, paths and file versions of every commit up to `headSha` that no remote-tracking
 * ref holds, including ones a later commit undoes. The bundle's base plays no part: a patch shows lines
 * from older commits too, and a base is not proof that anyone else has them.
 */
export async function scanUnpushedCommits(cwd: string, headSha: CommitSha): Promise<RejectedSecretItem[]> {
  const listed = await gitText(cwd, ["rev-list", "--parents", headSha, "--not", "--remotes"]);
  const commits = listed.split("\n").filter((line) => line.length > 0).map((line) => line.split(" "));
  const findings: RejectedSecretItem[] = [];

  for (let i = 0; i < commits.length; i += COMMITS_PER_CALL) {
    const batch = commits.slice(i, i + COMMITS_PER_CALL);
    const toStdin = (ids: readonly string[]): string => ids.map((id) => `${id}\n`).join("");
    const single = toStdin(batch.filter((ids) => ids.length <= 2).map((ids) => ids[0]!));
    const merges = batch.filter((ids) => ids.length > 2);

    // Raw objects, so the author, signed tags and undecoded messages are covered
    const objects = await gitText(cwd, ["cat-file", "--batch"], toStdin(batch.map((ids) => ids[0]!)));
    const [, ...parts] = objects.split(/^([0-9a-f]{40}) commit \d+$/m);
    for (let p = 0; p < parts.length; p += 2) {
      const origin = ` in unpushed commit ${parts[p]!.slice(0, 12)}`;
      const hits = scanTextForSecrets("commit metadata", parts[p + 1]!);
      findings.push(...hits.map(({ path, ruleId, reason }) => ({ path, ruleId, reason: reason + origin })));
    }

    if (single.length > 0) {
      const diffTree = ["diff-tree", "--stdin", "--root", "-r"];
      findings.push(...scanRawPaths(await gitText(cwd, [...diffTree, ...RAW_PATHS_ARGS], single)));
      findings.push(...scanPatchAdditions(await gitText(cwd, [...diffTree, "-p", "--text", ...DIFF_FORMAT_ARGS], single)));
    }
    if (merges.length > 0) {
      // `-c` lists only merges with a file that differs from every parent; the rest add nothing
      const changed = await gitText(cwd, ["diff-tree", "--stdin", "-c", "-r", "--name-only", "-z"], toStdin(merges.map((ids) => ids[0]!)));
      const own = new Set(changed.split("\0"));
      for (const [merge, ...parents] of merges) {
        if (own.has(merge!)) findings.push(...(await scanMerge(cwd, merge!, parents)));
      }
    }
  }
  return findings;
}
