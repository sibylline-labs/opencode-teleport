import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isTeleportError, type TeleportError } from "../../src/core/index";
import { captureWorkspace, execGit } from "../../src/git/index";

// Built at runtime so no key-shaped literal is ever committed
const FAKE_KEY = ["AKIA", "9876543210ABCDEF"].join("");
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Repo {
  readonly dir: string;
  readonly git: (...argv: string[]) => Promise<string>;
  readonly write: (path: string, content: string | Uint8Array) => void;
  readonly commit: (message: string) => Promise<void>;
}

/** A clone whose `main` is pushed, holding one file of each kind the scan has to handle. */
async function createPushedRepo(): Promise<Repo> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tpt-scan-")));
  tempDirs.push(root);
  const dir = join(root, "local");
  await execGit(["init", "--bare", "-b", "main", "origin.git"], { cwd: root });
  await execGit(["clone", "origin.git", "local"], { cwd: root });

  const git = async (...argv: string[]): Promise<string> => (await execGit(argv, { cwd: dir })).stdout;
  const write = (path: string, content: string | Uint8Array): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = async (message: string): Promise<void> => {
    await git("add", "--all");
    await git("commit", "-m", message);
  };

  await git("config", "user.email", "dev@example.com");
  await git("config", "user.name", "Dev");
  write(".gitattributes", "nodiff.txt -diff\nmarked.txt binary\n");
  for (const name of ["app.ts", "nodiff.txt", "marked.txt", "café notes.txt"]) write(name, "original\n");
  write("fixture.txt", `sample = ${FAKE_KEY}\none\ntwo\n`);
  write("id.pem", Buffer.from([0x00, 0x01, 0x02]));
  write("logo.png", Buffer.from([...PNG, 0x01]));
  await commit("initial");
  await git("push", "-u", "origin", "main");
  return { dir, git, write, commit };
}

async function captureError(cwd: string): Promise<TeleportError> {
  try {
    await captureWorkspace({ cwd });
  } catch (err) {
    if (isTeleportError(err)) return err;
    throw err;
  }
  throw new Error("capture returned a bundle");
}

interface RefusedCase {
  readonly name: string;
  readonly path: string;
  readonly ruleId: string;
  readonly arrange: (repo: Repo) => Promise<void>;
}

const REFUSED: readonly RefusedCase[] = [
  {
    name: "an edit to a text file marked -diff",
    path: "nodiff.txt",
    ruleId: "aws-access-key",
    arrange: async ({ write }) => write("nodiff.txt", `original\nkey = ${FAKE_KEY}\n`),
  },
  {
    name: "a staged edit to a text file marked binary, reverted in the worktree",
    path: "marked.txt",
    ruleId: "aws-access-key",
    arrange: async ({ write, git }) => {
      write("marked.txt", `original\nkey = ${FAKE_KEY}\n`);
      await git("add", "marked.txt");
      write("marked.txt", "original\n");
    },
  },
  {
    name: "an edit to a tracked binary key file",
    path: "id.pem",
    ruleId: "private-key-file",
    arrange: async ({ write }) => write("id.pem", Buffer.from([0x00, 0x03, 0x04])),
  },
  {
    name: "a UTF-16 text edit",
    path: "app.ts",
    ruleId: "aws-access-key",
    arrange: async ({ write }) => write("app.ts", Buffer.from(`one\nkey = ${FAKE_KEY}\n`, "utf16le")),
  },
  {
    name: "an unpushed commit",
    path: "src/config.ts",
    ruleId: "aws-access-key",
    arrange: async ({ write, commit }) => {
      write("src/config.ts", `export const key = "${FAKE_KEY}";\n`);
      await commit("add config");
    },
  },
  {
    name: "an unpushed commit to a file marked -diff",
    path: "nodiff.txt",
    ruleId: "aws-access-key",
    arrange: async ({ write, commit }) => {
      write("nodiff.txt", `key = ${FAKE_KEY}\n`);
      await commit("edit");
    },
  },
  {
    name: "a key one unpushed commit adds and the next removes",
    path: "app.ts",
    ruleId: "aws-access-key",
    arrange: async ({ write, commit }) => {
      write("app.ts", `key = ${FAKE_KEY}\n`);
      await commit("add");
      write("app.ts", "original\n");
      await commit("remove");
    },
  },
  {
    name: "an empty secret file one unpushed commit adds and the next deletes",
    path: "deploy/.env",
    ruleId: "dotenv-file",
    arrange: async ({ write, commit, git }) => {
      write("deploy/.env", "");
      await commit("add");
      await git("rm", "deploy/.env");
      await commit("remove");
    },
  },
  {
    name: "a key only a merge commit introduces",
    path: "app.ts",
    ruleId: "aws-access-key",
    arrange: async ({ write, commit, git }) => {
      await git("checkout", "-b", "side");
      write("side.txt", "side\n");
      await commit("side");
      await git("checkout", "main");
      write("main.txt", "main\n");
      await commit("main");
      await git("merge", "--no-commit", "side");
      write("app.ts", `key = ${FAKE_KEY}\n`);
      await commit("merge side");
    },
  },
  {
    name: "an unpushed commit message",
    path: "commit metadata",
    ruleId: "aws-access-key",
    arrange: async ({ git }) => {
      await git("commit", "--allow-empty", "-m", `rotate ${FAKE_KEY}`);
    },
  },
  {
    name: "an unpushed commit's author",
    path: "commit metadata",
    ruleId: "aws-access-key",
    arrange: async ({ git }) => {
      await git("commit", "--allow-empty", "--author", `${FAKE_KEY} <dev@example.com>`, "-m", "empty");
    },
  },
  {
    name: "a key in an untracked file's name",
    path: "notes/[redacted]",
    ruleId: "aws-access-key",
    arrange: async ({ write }) => write(`notes/${FAKE_KEY}.pem`, "x\n"),
  },
  {
    name: "a key in a path one unpushed commit adds",
    path: "[redacted]/a.txt",
    ruleId: "aws-access-key",
    arrange: async ({ write, commit }) => {
      write(`${FAKE_KEY}/a.txt`, "x\n");
      await commit("add");
    },
  },
];

describe("secret scan covers everything a capture sends", () => {
  // admits: boundary-io: real git decides what lands in a binary patch, a bundle or a merge; each case once left the machine unscanned or could
  test.each(REFUSED.map((c) => [c.name, c] as const))("refuses %s", async (_name, { arrange, path, ruleId }) => {
    const repo = await createPushedRepo();
    await arrange(repo);

    const err = await captureError(repo.dir);
    expect(err.code).toBe("secret_detected");
    expect(err.details?.rejected?.secrets).toContainEqual(expect.objectContaining({ path, ruleId }));
    expect(err.message).toContain(path);
    expect(JSON.stringify(err)).not.toContain(FAKE_KEY);
  });

  // admits: boundary-io: a scan that reads binary data as text must not refuse real images, Latin-1 text, merges, or edits beside a key the remote already has
  test("still captures binary, non-UTF-8, merged and already-pushed content with no new secret", async () => {
    const { dir, git, write, commit } = await createPushedRepo();
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);

    await git("checkout", "-b", "side");
    write("logo.png", Buffer.from([...PNG, 0x02, 0x0a, 0x00, 0xff]));
    write("app.ts", latin1);
    await commit("side");
    await git("checkout", "main");
    write("fixture.txt", `sample = ${FAKE_KEY}\none edited\ntwo\n`);
    await commit("edit beside a pushed key");
    await git("mv", "fixture.txt", "renamed.txt");
    await commit("rename a file with a pushed key");
    await git("merge", "--no-edit", "side");

    write("logo.png", Buffer.from([...PNG, 0x03, 0x0a, 0x00, 0xfe]));
    write("café notes.txt", latin1);
    write("renamed.txt", `sample = ${FAKE_KEY}\none edited\ntwo edited\n`);

    const captured = await captureWorkspace({ cwd: dir });
    expect(captured.git_bundle).not.toBeNull();
    expect(captured.worktree_patch).toContain("GIT binary patch");
  });

  // admits: boundary-io: commits already on a remote are in base..HEAD after such a merge, and rewriting them is not an option
  test("captures a pushed branch that merged a pushed main holding a flagged file", async () => {
    const { dir, git, write, commit } = await createPushedRepo();
    await git("checkout", "-b", "feat");
    write("feat.txt", "feat\n");
    await commit("feat");
    await git("push", "-u", "origin", "feat");
    await git("checkout", "main");
    write(".npmrc", `key = ${FAKE_KEY}\n`);
    await commit("main");
    await git("push");
    await git("checkout", "feat");
    await git("merge", "--no-edit", "main");

    expect((await captureWorkspace({ cwd: dir })).git_bundle).not.toBeNull();
  });

  // admits: boundary-io: git pairs renames differently for text and binary diffs, which must not read as a file changing during capture
  test("captures a rename that changes line endings beside a non-UTF-8 edit", async () => {
    const { dir, git, write, commit } = await createPushedRepo();
    await git("config", "core.autocrlf", "false");
    const lines = Array.from({ length: 40 }, (_, i) => `line number ${i}`);
    write("lf.txt", `${lines.join("\n")}\n`);
    await commit("add");
    await git("mv", "lf.txt", "crlf.txt");
    write("crlf.txt", `${lines.join("\r\n")}\r\n`);
    write("app.ts", Buffer.from([0x63, 0xe9, 0x0a]));
    await git("add", "--all");

    expect((await captureWorkspace({ cwd: dir })).worktree_patch).toContain("GIT binary patch");
  });

  // admits: boundary-io: user git config changes diff prefixes, blank context lines and rename detection, any of which could hide a line from the parser
  test("refuses a secret whatever the user's diff config", async () => {
    const { dir, git, write } = await createPushedRepo();
    for (const key of ["diff.noprefix", "diff.mnemonicPrefix", "diff.suppressBlankEmpty"]) await git("config", key, "true");
    await git("config", "color.ui", "always");
    write("app.ts", "original\n\n\n");
    await git("commit", "-am", "blank lines");
    write("app.ts", `first\noriginal\n\n\nkey = ${FAKE_KEY}\n`);

    const err = await captureError(dir);
    expect(err.details?.rejected?.secrets).toEqual([
      expect.objectContaining({ path: "app.ts", ruleId: "aws-access-key", line: 5 }),
    ]);
  });

  // admits: boundary-io: git prints unresolved conflicts as combined diffs the scan cannot attribute, so they must be refused and not passed over
  test("refuses an unresolved merge conflict it cannot classify", async () => {
    const { dir, git, write, commit } = await createPushedRepo();
    await git("checkout", "-b", "side");
    write("app.ts", "side\n");
    await commit("side");
    await git("checkout", "main");
    write("app.ts", "main\n");
    await commit("main");
    await execGit(["merge", "side"], { cwd: dir, allowNonZero: true });

    const err = await captureError(dir);
    expect(err.code).toBe("secret_detected");
    expect(err.details?.rejected?.secrets).toContainEqual(
      expect.objectContaining({ path: "app.ts", ruleId: "unscannable-content" }),
    );
  });

  // admits: boundary-io: a file that changes between the diff that is sent and the diff that is scanned would leave unscanned; a filter with changing output reproduces it
  test("refuses when a file changes between the sent patch and its scan", async () => {
    const { dir, git, write } = await createPushedRepo();
    await git("config", "filter.moving.clean", "cat; echo x >> .git/runs; wc -l < .git/runs");
    write(".git/info/attributes", "app.ts filter=moving\n");
    write("app.ts", "edited\n");

    const err = await captureError(dir);
    expect(err.code).toBe("git_error");
    expect(err.message).toContain("changed while");
  });
});
