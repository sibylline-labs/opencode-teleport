import { TeleportError } from "../core/index";

export interface GitExecOptions {
  readonly cwd: string;
  readonly stdin?: string | Uint8Array;
  readonly allowNonZero?: boolean;
}

export interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutBytes: Uint8Array;
}

export async function execGit(argv: readonly string[], options: GitExecOptions): Promise<GitExecResult> {
  const stdinBytes =
    options.stdin === undefined
      ? undefined
      : typeof options.stdin === "string"
        ? Buffer.from(options.stdin, "utf8")
        : options.stdin;

  const proc = Bun.spawn(["git", ...argv], {
    cwd: options.cwd,
    stdin: stdinBytes !== undefined ? stdinBytes : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      // A replace ref is local: a bundle packs the real object, so every read must see that one
      GIT_NO_REPLACE_OBJECTS: "1",
      LC_ALL: "C",
    },
  });

  const [stdoutBuf, stderrBuf, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).arrayBuffer(),
    proc.exited,
  ]);

  const stdoutBytes = new Uint8Array(stdoutBuf);
  const stdout = Buffer.from(stdoutBytes).toString("utf8");
  const stderr = Buffer.from(stderrBuf).toString("utf8");

  if (exitCode !== 0 && !options.allowNonZero) {
    const firstErrLine = stderr.trim().split("\n")[0] ?? `exit code ${exitCode}`;
    throw new TeleportError("git_error", `git ${argv[0] ?? ""} failed: ${firstErrLine}`, {
      path: options.cwd,
      reason: argv[0] ?? "git",
    });
  }

  return { exitCode, stdout, stderr, stdoutBytes };
}
