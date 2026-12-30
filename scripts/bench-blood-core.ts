import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isTeleportError,
  packUntrackedFiles,
  parseCommitSha,
  parseLeaseId,
  parseSessionId,
  parseTeleportBundle,
  redactSessionCredentials,
  scanPatchAdditions,
  scanUntrackedFiles,
  trimSessionToCompaction,
  unpackUntrackedArchive,
  type ScannableFile,
  type SessionExportPayload,
  type UntrackedFileInput,
} from "../src/core/index";

const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, ".bench-fixtures");
const BLOOD_BIN = join(ROOT, "native/teleport_core/teleport_core");
const ITERS = Number(process.argv[2] ?? "15");

function runBlood(args: readonly string[]): string {
  const proc = Bun.spawnSync([BLOOD_BIN, ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`blood failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function generateFixtures() {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
  mkdirSync(FIXTURE_DIR, { recursive: true });

  // Build planted tokens dynamically so static scanners don't trip on source
  const fakeAws = ["AKIA", "9876543210ABCDEF"].join("");
  const fakeGhp = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
  const fakeStripe = ["sk_live_", "9a8b7c6d5e4f3a2b1c0d9e8f7a6b"].join("");
  const fakeSib = ["sib", "_", "abcdefghijklmnopqrstuvwxyz1234"].join("");
  const fakeHi = "X9k2M7pQ4vL8nR1wT6yB3cF5hJ0dS9aE";
  const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0\n-----END ", "RSA PRIVATE KEY-----"].join("");

  // 1. Unified diff (~2 MiB across 40 files)
  const patchLines: string[] = [];
  for (let f = 0; f < 40; f++) {
    const filePath = `src/module_${f}/service_${f}.ts`;
    patchLines.push(`diff --git a/${filePath} b/${filePath}`);
    patchLines.push(`--- a/${filePath}`);
    patchLines.push(`+++ b/${filePath}`);
    patchLines.push(`@@ -1,5 +1,650 @@`);
    for (let l = 0; l < 650; l++) {
      if (f === 5 && l === 120) {
        patchLines.push(`-const removed = "${fakeAws}";`);
        patchLines.push(`+const placeholder = "example_placeholder_token_value";`);
      } else if (f === 12 && l === 300) {
        patchLines.push(`+const stripeKey = "${fakeStripe}";`);
      } else if (f === 25 && l === 410) {
        patchLines.push(`+const api_key = "${fakeHi}";`);
      } else if (f === 33 && l === 88) {
        patchLines.push(`+const awsKey = "${fakeAws}";`);
      } else if (l % 7 === 0) {
        patchLines.push(` export function computeState_${f}_${l}(input: Record<string, unknown>): number {`);
      } else if (l % 7 === 1) {
        patchLines.push(`+  const label = "module-${f}-step-${l}-telemetry-payload-normal";`);
      } else {
        patchLines.push(`+  const value_${l} = input["field_${l}"] ?? ${l * 17}; // benign code line padding for realistic diff size`);
      }
    }
  }
  const patchText = patchLines.join("\n");
  writeFileSync(join(FIXTURE_DIR, "patch.diff"), patchText);

  // 2. Untracked files (~4 MiB across 60 files)
  const manifest: Array<{ path: string; mode: number; content: string }> = [];
  const deepPath = `packages/${"nested-module-dir/".repeat(6)}run_checks.sh`;
  for (let i = 0; i < 60; i++) {
    const path =
      i === 0
        ? deepPath
        : i === 1
          ? ".env.example"
          : i === 2
            ? "certs/server.pem"
            : `generated/doc_${String(i).padStart(2, "0")}/notes_${i}.md`;
    const mode = i === 0 ? 0o755 : 0o644;
    const lines: string[] = [];
    const targetLines = i === 0 || i === 1 || i === 2 ? 20 : 950;
    for (let l = 0; l < targetLines; l++) {
      if (i === 10 && l === 400) {
        lines.push(`github_token = "${fakeGhp}"`);
      } else if (i === 30 && l === 500) {
        lines.push(`client_secret: "${fakeHi}"`);
      } else {
        lines.push(`Line ${l} of file ${i}: normal documentation and source content with realistic identifiers and JSON {"step":${l},"ok":true}`);
      }
    }
    manifest.push({ path, mode, content: lines.join("\n") + "\n" });
  }
  writeFileSync(join(FIXTURE_DIR, "untracked.json"), JSON.stringify(manifest));

  const tarInputs: UntrackedFileInput[] = manifest.map((m) => ({
    path: m.path,
    mode: m.mode,
    bytes: Buffer.from(m.content, "utf8"),
  }));
  const packedB64 = packUntrackedFiles(tarInputs)!;
  writeFileSync(join(FIXTURE_DIR, "untracked.b64"), packedB64);

  // 3. Large multi-compaction OpenCode session (~6 MiB, 300 messages, 15 planted secrets)
  const messages: Record<string, unknown>[] = [];
  const filler = "This is a realistic assistant tool output block with stack frames, AST notes, file paths like src/core/archive/ustar.ts, and structured logs. ".repeat(120);
  for (let i = 0; i < 300; i++) {
    const id = `msg_${String(i).padStart(4, "0")}`;
    if (i === 240) {
      messages.push({ id: "msg_keep_anchor", type: "assistant", text: `Recent context before compaction. ${filler.slice(0, 4000)}` });
    } else if (i === 250) {
      messages.push({
        id: "msg_comp_latest",
        type: "compaction",
        status: "completed",
        metadata: { keepID: "msg_keep_anchor" },
        summary: "Compacted session summary preserving architectural decisions and open tasks.",
      });
    } else if (i % 20 === 5 && i < 295) {
      // 15 messages carrying secrets + skip-key decoys
      const secretChunk =
        i % 60 === 5
          ? `Found PEM block:\n${fakePem}\nand done.`
          : `Tool output leaked ${fakeSib} next to benign task_abcdefghijklmnopqrstuvwxyz1234`;
      messages.push({
        id,
        sessionID: "ses_0123456789abcdef01234567",
        type: "assistant",
        content: [
          { type: "text", text: `${filler.slice(0, 12000)}\n${secretChunk}` },
          { type: "tool", call_id: fakeSib, output: filler.slice(0, 6000) },
        ],
      });
    } else {
      messages.push({
        id,
        type: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: filler }],
      });
    }
  }
  const session: SessionExportPayload = {
    info: { id: parseSessionId("ses_0123456789abcdef01234567"), title: "Benchmark multi-compaction session" },
    messages,
  };
  const sessionJson = JSON.stringify(session);
  writeFileSync(join(FIXTURE_DIR, "session.json"), sessionJson);

  // 4. Valid ~8 MiB teleport-bundle@1 JSON + invalid bundle JSON
  const fakeGitBundleB64 = Buffer.from("PACK".repeat(150_000)).toString("base64");
  const bundleObj = {
    version: "teleport-bundle@1",
    repo: {
      remote_url: "https://github.com/sibylline-labs/opencode-teleport.git",
      branch: "spike/blood-core-benchmark",
      base_sha: parseCommitSha("1111111111111111111111111111111111111111"),
      head_sha: parseCommitSha("2222222222222222222222222222222222222222"),
    },
    git_bundle: fakeGitBundleB64,
    worktree_patch: patchText,
    untracked_archive: packedB64,
    session: {
      info: session.info,
      messages: messages.slice(0, 200),
    },
    lease: {
      lease_id: parseLeaseId("tpt_0123456789abcdef0123456789abcdef"),
      from_host: "dan-macbook.local",
      issued_at: "2026-12-30T18:30:00.123Z",
    },
  };
  const bundleJson = JSON.stringify(bundleObj);
  writeFileSync(join(FIXTURE_DIR, "bundle.json"), bundleJson);

  const invalidBundleObj = { ...bundleObj, git_bundle: null }; // base_sha != head_sha requires git_bundle
  writeFileSync(join(FIXTURE_DIR, "bundle-invalid.json"), JSON.stringify(invalidBundleObj));

  return { patchText, manifest, tarInputs, packedB64, session, sessionJson, bundleJson };
}

function verifyParity(fx: ReturnType<typeof generateFixtures>) {
  console.log("=== 1. Cross-Runtime Parity Verification (Bun TS vs Blood) ===");

  // 1. scan-patch
  const tsPatchHits = scanPatchAdditions(fx.patchText).map((h) => ({ path: h.path, ruleId: h.ruleId, line: h.line }));
  const bloodPatchHits = (JSON.parse(runBlood(["parity", "scan-patch", join(FIXTURE_DIR, "patch.diff")])) as Array<{ path: string; ruleId: string; line?: number }>).map((h) => ({ path: h.path, ruleId: h.ruleId, line: h.line }));
  if (JSON.stringify(tsPatchHits) !== JSON.stringify(bloodPatchHits)) {
    throw new Error(`scan-patch mismatch!\nTS:    ${JSON.stringify(tsPatchHits)}\nBlood: ${JSON.stringify(bloodPatchHits)}`);
  }
  console.log(`  [PASS] scan-patch: exact match (${tsPatchHits.length} findings)`);

  // 2. scan-untracked
  const scannable: ScannableFile[] = fx.manifest.map((m) => ({ path: m.path, content: m.content }));
  const tsUntrackedHits = scanUntrackedFiles(scannable).map((h) => ({ path: h.path, ruleId: h.ruleId, line: h.line }));
  const bloodUntrackedHits = (JSON.parse(runBlood(["parity", "scan-untracked", join(FIXTURE_DIR, "untracked.json")])) as Array<{ path: string; ruleId: string; line?: number }>).map((h) => ({ path: h.path, ruleId: h.ruleId, line: h.line }));
  if (JSON.stringify(tsUntrackedHits) !== JSON.stringify(bloodUntrackedHits)) {
    throw new Error(`scan-untracked mismatch!\nTS:    ${JSON.stringify(tsUntrackedHits)}\nBlood: ${JSON.stringify(bloodUntrackedHits)}`);
  }
  console.log(`  [PASS] scan-untracked: exact match (${tsUntrackedHits.length} findings)`);

  // 3 & 4. Archive cross-compat: Bun packs -> Blood unpacks; Blood packs -> Bun unpacks
  const bloodPackedB64 = runBlood(["parity", "pack", join(FIXTURE_DIR, "untracked.json")]);
  const bunUnpackedFromBlood = unpackUntrackedArchive(bloodPackedB64);
  const bloodUnpackedFromBun = JSON.parse(runBlood(["parity", "unpack", join(FIXTURE_DIR, "untracked.b64")])) as Array<{ path: string; mode: number; content: string }>;

  if (bunUnpackedFromBlood.length !== fx.manifest.length || bloodUnpackedFromBun.length !== fx.manifest.length) {
    throw new Error(`archive count mismatch: ${bunUnpackedFromBlood.length} / ${bloodUnpackedFromBun.length} vs ${fx.manifest.length}`);
  }
  const byPathOrig = new Map(fx.manifest.map((m) => [m.path, m]));
  for (const e of bunUnpackedFromBlood) {
    const orig = byPathOrig.get(e.path);
    if (!orig || orig.mode !== e.mode || Buffer.from(e.content).toString("utf8") !== orig.content) {
      throw new Error(`Bun failed to unpack Blood archive entry: ${e.path}`);
    }
  }
  for (const e of bloodUnpackedFromBun) {
    const orig = byPathOrig.get(e.path);
    if (!orig || orig.mode !== e.mode || e.content !== orig.content) {
      throw new Error(`Blood failed to unpack Bun archive entry: ${e.path}`);
    }
  }
  const bunGzBytes = Buffer.from(fx.packedB64, "base64").byteLength;
  const bloodGzBytes = Buffer.from(bloodPackedB64, "base64").byteLength;
  console.log(`  [PASS] archive pack/unpack cross-compat: 60/60 files byte-identical (gzip size: Bun ${bunGzBytes} B vs Blood ${bloodGzBytes} B)`);

  // 5. bundle-validate (positive & negative)
  const tsVal = parseTeleportBundle(JSON.parse(fx.bundleJson));
  const bloodVal = JSON.parse(runBlood(["parity", "validate-bundle", join(FIXTURE_DIR, "bundle.json")])) as { ok: boolean; session_id: string; message_count: number };
  if (!bloodVal.ok || bloodVal.session_id !== tsVal.session.info.id || bloodVal.message_count !== tsVal.session.messages.length) {
    throw new Error(`bundle-validate positive mismatch: ${JSON.stringify(bloodVal)}`);
  }
  let tsNegCode = "";
  try {
    parseTeleportBundle(JSON.parse(readFileSync(join(FIXTURE_DIR, "bundle-invalid.json"), "utf8")));
  } catch (e) {
    if (isTeleportError(e)) tsNegCode = e.code;
  }
  const bloodNeg = JSON.parse(runBlood(["parity", "validate-bundle", join(FIXTURE_DIR, "bundle-invalid.json")])) as { ok: boolean; code: string };
  if (bloodNeg.ok || bloodNeg.code !== tsNegCode || tsNegCode !== "invalid_bundle") {
    throw new Error(`bundle-validate negative mismatch: TS=${tsNegCode} Blood=${JSON.stringify(bloodNeg)}`);
  }
  console.log(`  [PASS] bundle-validate: positive & negative (invalid_bundle) match`);

  // 6. transcript-redact
  const tsRedact = redactSessionCredentials(fx.session);
  const bloodRedact = JSON.parse(runBlood(["parity", "redact", join(FIXTURE_DIR, "session.json")])) as { redacted_count: number; json: string };
  if (tsRedact.redactedCount !== bloodRedact.redacted_count) {
    throw new Error(`redact count mismatch: TS=${tsRedact.redactedCount} vs Blood=${bloodRedact.redacted_count}`);
  }
  if (JSON.stringify(tsRedact.session) !== JSON.stringify(JSON.parse(bloodRedact.json))) {
    throw new Error(`redact JSON content mismatch!`);
  }
  console.log(`  [PASS] transcript-redact: exact match (${tsRedact.redactedCount} redactions, deep-equal JSON)`);

  // 7. transcript-trim
  const budget = 1024 * 1024;
  const tsTrim = trimSessionToCompaction(fx.session, budget);
  const bloodTrim = JSON.parse(runBlood(["parity", "trim", join(FIXTURE_DIR, "session.json"), String(budget)])) as {
    trimmed_count: number;
    anchor_message_id: string | null;
    json: string;
  };
  if (tsTrim.trimmedCount !== bloodTrim.trimmed_count || tsTrim.anchorMessageId !== bloodTrim.anchor_message_id) {
    throw new Error(`trim mismatch: TS=(${tsTrim.trimmedCount}, ${tsTrim.anchorMessageId}) vs Blood=(${bloodTrim.trimmed_count}, ${bloodTrim.anchor_message_id})`);
  }
  if (JSON.stringify(tsTrim.session) !== JSON.stringify(JSON.parse(bloodTrim.json))) {
    throw new Error(`trim JSON content mismatch!`);
  }
  console.log(`  [PASS] transcript-trim: exact match (trimmed ${tsTrim.trimmedCount} msgs, anchor=${tsTrim.anchorMessageId})`);
}

function measureNs(iters: number, fn: () => void) {
  fn(); // warmup
  const samples: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = Bun.nanoseconds();
    fn();
    const t1 = Bun.nanoseconds();
    samples.push(t1 - t0);
  }
  samples.sort((a, b) => a - b);
  return {
    min_ms: samples[0]! / 1e6,
    median_ms: samples[Math.floor(samples.length / 2)]! / 1e6,
    p95_ms: samples[Math.floor(((samples.length - 1) * 95) / 100)]! / 1e6,
  };
}

function runBenchmarks(fx: ReturnType<typeof generateFixtures>) {
  console.log(`\n=== 2. Head-to-Head Warm Benchmarks (${ITERS} iters each, +1 warmup) ===`);
  const scannable: ScannableFile[] = fx.manifest.map((m) => ({ path: m.path, content: m.content }));
  const untrackedBytes = fx.tarInputs.reduce((acc, f) => acc + f.bytes.byteLength, 0);

  const bunResults: Record<string, { input_bytes: number; min_ms: number; median_ms: number; p95_ms: number }> = {
    "scan-patch": {
      input_bytes: Buffer.byteLength(fx.patchText, "utf8"),
      ...measureNs(ITERS, () => {
        scanPatchAdditions(fx.patchText);
      }),
    },
    "scan-untracked": {
      input_bytes: untrackedBytes,
      ...measureNs(ITERS, () => {
        scanUntrackedFiles(scannable);
      }),
    },
    "archive-pack": {
      input_bytes: untrackedBytes,
      ...measureNs(ITERS, () => {
        packUntrackedFiles(fx.tarInputs);
      }),
    },
    "archive-unpack": {
      input_bytes: fx.packedB64.length,
      ...measureNs(ITERS, () => {
        unpackUntrackedArchive(fx.packedB64);
      }),
    },
    "bundle-validate": {
      input_bytes: Buffer.byteLength(fx.bundleJson, "utf8"),
      ...measureNs(ITERS, () => {
        parseTeleportBundle(JSON.parse(fx.bundleJson));
      }),
    },
    "transcript-redact": {
      input_bytes: Buffer.byteLength(fx.sessionJson, "utf8"),
      ...measureNs(ITERS, () => {
        const parsed = JSON.parse(fx.sessionJson) as SessionExportPayload;
        const r = redactSessionCredentials(parsed);
        JSON.stringify(r.session);
      }),
    },
    "transcript-trim": {
      input_bytes: Buffer.byteLength(fx.sessionJson, "utf8"),
      ...measureNs(ITERS, () => {
        const parsed = JSON.parse(fx.sessionJson) as SessionExportPayload;
        const t = trimSessionToCompaction(parsed, 1024 * 1024);
        JSON.stringify(t.session);
      }),
    },
  };

  const bloodReport = JSON.parse(runBlood(["bench", FIXTURE_DIR, String(ITERS)])) as {
    runtime: string;
    engine_info: string;
    metrics: Array<{ name: string; input_bytes: number; min_ms: number; median_ms: number; p95_ms: number; detail: string }>;
  };

  console.log(`Blood regex engine: ${bloodReport.engine_info}\n`);
  console.log(
    "Workload".padEnd(20) +
      "Input".padStart(9) +
      "Bun med".padStart(11) +
      "Blood med".padStart(11) +
      "Speedup".padStart(10) +
      "Bun min".padStart(10) +
      "Blood min".padStart(11) +
      "  Detail",
  );
  console.log("-".repeat(98));

  for (const bm of bloodReport.metrics) {
    const bun = bunResults[bm.name]!;
    const speedup = bun.median_ms / bm.median_ms;
    const sizeMb = `${(bm.input_bytes / (1024 * 1024)).toFixed(2)} MB`;
    console.log(
      bm.name.padEnd(20) +
        sizeMb.padStart(9) +
        `${bun.median_ms.toFixed(2)} ms`.padStart(11) +
        `${bm.median_ms.toFixed(2)} ms`.padStart(11) +
        `${speedup.toFixed(2)}x`.padStart(10) +
        `${bun.min_ms.toFixed(2)} ms`.padStart(10) +
        `${bm.min_ms.toFixed(2)} ms`.padStart(11) +
        `  ${bm.detail}`,
    );
  }

  // Cold-start CLI spawn comparison (25 spawns each)
  console.log("\n=== 3. Cold-Start CLI Spawn Comparison (25 spawns each) ===");
  const bunCold = measureNs(25, () => {
    const p = Bun.spawnSync(["bun", join(ROOT, "bin/teleport.ts"), "--version"], { stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`bun cli failed: ${p.stderr.toString()}`);
  });
  const bloodCold = measureNs(25, () => {
    const p = Bun.spawnSync([BLOOD_BIN, "--version"], { stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`blood cli failed: ${p.stderr.toString()}`);
  });
  console.log(
    `teleport --version  Bun med: ${bunCold.median_ms.toFixed(2)} ms (min ${bunCold.min_ms.toFixed(2)} ms) | Blood med: ${bloodCold.median_ms.toFixed(2)} ms (min ${bloodCold.min_ms.toFixed(2)} ms) | Speedup: ${(bunCold.median_ms / bloodCold.median_ms).toFixed(2)}x`,
  );
}

const fx = generateFixtures();
verifyParity(fx);
runBenchmarks(fx);
