/**
 * The one verification pipeline: `bun scripts/ci.ts [--all | --only <gate,...> | --skip <gate,...> | --list | --help]`.
 * `.github/workflows/ci.yml` runs all gates through it.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export interface GateOutput {
  readonly exitCode: number;
  readonly text: string;
}

interface Context {
  readonly root: string;
  readonly env: Env;
}

async function run({ root, env }: Context, cmd: readonly string[], cwd = root): Promise<GateOutput> {
  try {
    const proc = Bun.spawn([...cmd], { cwd, env: { ...env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, text: stdout + stderr };
  } catch (error) {
    return { exitCode: 127, text: `${cmd[0]}: not runnable (${error instanceof Error ? error.message : String(error)})\n` };
  }
}

async function runSecrets(ctx: Context): Promise<GateOutput> {
  const scratch = mkdtempSync(join(tmpdir(), "opencode-teleport-secrets-"));
  const archive = join(scratch, "head.tar");
  const tree = join(scratch, "tree");
  try {
    mkdirSync(tree, { recursive: true });
    const archived = await run(ctx, ["git", "archive", "--output", archive, "HEAD"]);
    if (archived.exitCode !== 0) return archived;
    const extracted = await run(ctx, ["tar", "-xf", archive, "-C", tree]);
    if (extracted.exitCode !== 0) return { exitCode: extracted.exitCode, text: archived.text + extracted.text };
    const scanned = await run(ctx, ["gitleaks", "dir", tree, "--config", join(ctx.root, ".gitleaks.toml"), "--redact", "--no-banner"]);
    return { exitCode: scanned.exitCode, text: archived.text + extracted.text + scanned.text };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function runNpmPack(ctx: Context): Promise<GateOutput> {
  const packed = await run(ctx, ["npm", "pack", "--dry-run", "--ignore-scripts"]);
  if (packed.exitCode !== 0) return packed;
  const cleanRoom = await run(ctx, [process.execPath, "run", "test:clean-room"]);
  return { exitCode: cleanRoom.exitCode, text: packed.text + cleanRoom.text };
}

const GATES = {
  typecheck: (ctx) => run(ctx, [process.execPath, "run", "typecheck"]),
  lint: (ctx) => run(ctx, [process.execPath, "run", "lint"]),
  "pragma-lint": (ctx) => run(ctx, [process.execPath, "run", "lint:pragma"]),
  test: (ctx) => run(ctx, [process.execPath, "test"]),
  secrets: (ctx) => runSecrets(ctx),
  "npm-pack": (ctx) => runNpmPack(ctx),
} satisfies Record<string, (ctx: Context) => Promise<GateOutput>>;

export type CiGateName = keyof typeof GATES;
export const ALL_CI_GATES = Object.keys(GATES) as readonly CiGateName[];
/** `test` spawns git and live `opencode serve` instances, and `npm-pack` runs a clean-room install test, so both run serially after the light gates. */
const SERIAL: readonly CiGateName[] = ["test", "npm-pack"];

export type ParsedCiArgs =
  | { readonly ok: true; readonly mode: "all" | "only" | "skip" | "list" | "help"; readonly gates: readonly CiGateName[] }
  | { readonly ok: false; readonly error: string };

const USAGE = "usage: bun scripts/ci.ts [--all | --only <gate,...> | --skip <gate,...> | --list | --help]";

export function parseCiArgs(argv: readonly string[]): ParsedCiArgs {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--all")) {
    return { ok: true, mode: "all", gates: ALL_CI_GATES };
  }
  if (argv.length === 1 && argv[0] === "--list") {
    return { ok: true, mode: "list", gates: ALL_CI_GATES };
  }
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { ok: true, mode: "help", gates: ALL_CI_GATES };
  }
  const [flag, value, ...rest] = argv.length === 1 ? (argv[0] ?? "").split(/=(.*)/s, 2) : argv;
  if ((flag !== "--only" && flag !== "--skip") || !value || rest.length > 0) {
    return { ok: false, error: USAGE };
  }
  const names = value.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !(ALL_CI_GATES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    return { ok: false, error: `unknown gate ${unknown.map((name) => `'${name}'`).join(", ")} (expected: ${ALL_CI_GATES.join(", ")})` };
  }
  const mode = flag === "--only" ? "only" : "skip";
  const gates = ALL_CI_GATES.filter((gate) => names.includes(gate) === (mode === "only"));
  return gates.length > 0 ? { ok: true, mode, gates } : { ok: false, error: "no gate left to run" };
}

const gitStatus = (root: string): string => spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: root, encoding: "utf8" }).stdout;

async function runPipeline(gates: readonly CiGateName[], ctx: Context): Promise<number> {
  const before = gitStatus(ctx.root);
  const started = performance.now();
  const failed: CiGateName[] = [];
  const seconds = (since: number): string => `${((performance.now() - since) / 1000).toFixed(2)}s`;
  const runGate = async (gate: CiGateName): Promise<void> => {
    const start = performance.now();
    const { exitCode, text } = await GATES[gate](ctx);
    if (exitCode !== 0) failed.push(gate);
    console.log(`\n━━━ ${gate} (${exitCode === 0 ? "pass" : `FAIL exit=${exitCode}`}, ${seconds(start)})\n${text.trimEnd()}`);
  };
  await Promise.all(gates.filter((gate) => !SERIAL.includes(gate)).map(runGate));
  for (const gate of gates.filter((gate) => SERIAL.includes(gate))) await runGate(gate);

  const dirtied = gitStatus(ctx.root) !== before;
  if (dirtied) console.log("\nci: a gate changed the working tree");
  const notRun = ALL_CI_GATES.filter((gate) => !gates.includes(gate));
  if (notRun.length > 0) console.log(`\nci: not run: ${notRun.join(", ")}`);
  const ok = failed.length === 0 && !dirtied;
  console.log(`\nci: ${ok ? "PASSED" : "FAILED"} (${gates.length} gate(s) in ${seconds(started)}${failed.length > 0 ? `; failed: ${failed.join(", ")}` : ""})`);
  return ok ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseCiArgs(argv);
  if (!parsed.ok) {
    console.error(`ci: ${parsed.error}`);
    return 2;
  }
  if (parsed.mode === "list") {
    console.log(ALL_CI_GATES.join("\n"));
    return 0;
  }
  if (parsed.mode === "help") {
    console.log(`${USAGE}\n\ngates:\n${ALL_CI_GATES.map((gate) => `  - ${gate}${SERIAL.includes(gate) ? " (serial)" : ""}`).join("\n")}`);
    return 0;
  }
  return runPipeline(parsed.gates, { root: join(import.meta.dir, ".."), env: process.env });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
