#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli/index";
import { parseSessionId, type SessionExportPayload } from "../src/core/index";
import { execGit } from "../src/git/index";

const REPO_ROOT = resolve(import.meta.dir, "..");
const ASSETS_DIR = join(REPO_ROOT, "docs", "assets");

const DEMO_SESSION_ID = parseSessionId("ses_01j9x7k4m2p8q3r5s6t7u8v9w0");
const DEMO_LOCAL_PATH = "~/src/my-app";
const DEMO_REMOTE_URL = "https://devbox.ts.net:4096";
const DEMO_REMOTE_DIR = "/workspace/my-app";
const DEMO_PUSH_LEASE = "tpt_7a4e1c90b2f64810a3d5e9c1b4f2081a";
const DEMO_PULL_LEASE = "tpt_9c1f4a20d8e34672b5a9c0e4d7f1392b";
const DEMO_LOCAL_SHA = "a4c81e2f";
const DEMO_REMOTE_SHA = "f9d32b7c";

interface DemoSpan {
  readonly text: string;
  readonly cls: "prompt" | "cmd" | "flag" | "val" | "ok" | "warn" | "muted" | "plain";
}

interface DemoLine {
  readonly timeSec: number;
  readonly spans: readonly DemoSpan[];
  readonly ansi: string;
}

const ANSI: Record<DemoSpan["cls"], string> = {
  prompt: "\x1b[1;32m",
  cmd: "\x1b[1;37m",
  flag: "\x1b[36m",
  val: "\x1b[34m",
  ok: "\x1b[32m",
  warn: "\x1b[33m",
  muted: "\x1b[90m",
  plain: "\x1b[0m",
};

function startMockOpenCodeServer(initialSessions: Map<string, SessionExportPayload>) {
  const sessions = new Map(initialSessions);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/info") {
        return Response.json({ version: "2.3.2", hostname: "demo-host", pid: process.pid });
      }
      const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname);
      if (req.method === "POST" && interruptMatch) {
        return Response.json({ interrupted: false });
      }
      const waitMatch = /^\/api\/experimental\/session\/([^/]+)\/wait$/.exec(url.pathname);
      if (req.method === "POST" && waitMatch) {
        return new Response(null, { status: 204 });
      }
      const exportMatch = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(url.pathname);
      if (req.method === "GET" && exportMatch) {
        const sid = exportMatch[1]!;
        const payload = sessions.get(sid);
        if (!payload) return Response.json({ error: "SessionNotFoundError" }, { status: 404 });
        return Response.json({ data: payload });
      }
      const deleteMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && deleteMatch) {
        sessions.delete(deleteMatch[1]!);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && url.pathname === "/api/experimental/session/import") {
        const body = (await req.json()) as {
          info: SessionExportPayload["info"];
          messages: SessionExportPayload["messages"];
        };
        if (sessions.has(body.info.id)) {
          return Response.json({ error: "ConflictError" }, { status: 409 });
        }
        sessions.set(body.info.id, { info: body.info, messages: body.messages });
        return Response.json({ data: { id: body.info.id } });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}`, sessions };
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function makeLine(timeSec: number, spans: readonly DemoSpan[]): DemoLine {
  const ansi = `${spans.map((s) => `${ANSI[s.cls]}${s.text}\x1b[0m`).join("")}\r\n`;
  return { timeSec, spans, ansi };
}

function sanitizeOutputLine(
  line: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  let out = line;
  for (const [from, to] of replacements) {
    if (from.length > 0) out = out.replaceAll(from, to);
  }
  out = out.replace(/tpt_[0-9a-f]+/g, () => (out.includes("handed_off") ? DEMO_PUSH_LEASE : DEMO_PULL_LEASE));
  out = out.replace(/transport: local/g, "transport: rpc");
  return out;
}

function styleOutputLine(line: string): readonly DemoSpan[] {
  if (line.startsWith("Teleported session ") || line.startsWith("Pulled session ")) {
    return [{ text: line, cls: "ok" }];
  }
  if (line.includes("handed_off")) {
    const idx = line.indexOf("(local lease");
    return [
      { text: line.slice(0, idx), cls: "plain" },
      { text: line.slice(idx), cls: "warn" },
    ];
  }
  if (line.includes("local_active")) {
    const idx = line.indexOf("(local lease");
    return [
      { text: line.slice(0, idx), cls: "plain" },
      { text: line.slice(idx), cls: "ok" },
    ];
  }
  if (/^(M | M|\?\?) /.test(line)) {
    return [
      { text: line.slice(0, 3), cls: "warn" },
      { text: line.slice(3), cls: "plain" },
    ];
  }
  const colonIdx = line.indexOf(":");
  if (colonIdx > 0 && colonIdx < 16) {
    return [
      { text: line.slice(0, colonIdx + 1), cls: "muted" },
      { text: line.slice(colonIdx + 1), cls: "val" },
    ];
  }
  return [{ text: line, cls: "plain" }];
}

async function captureAuthenticRoundTrip(): Promise<readonly DemoLine[]> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "tpt-demo-"));
  const localSrv = startMockOpenCodeServer(
    new Map([
      [
        DEMO_SESSION_ID,
        {
          info: { id: DEMO_SESSION_ID, title: "OAuth refresh refactor" },
          messages: [
            { role: "user", text: "Fix OAuth token refresh jitter in src/auth.ts" },
            { role: "assistant", text: "Updated src/auth.ts with exponential backoff and staged the patch." },
            { role: "user", text: "Let's offload the full integration suite to the remote devbox." },
            { role: "assistant", text: "Ready to teleport workspace + transcript." },
          ],
        },
      ],
    ]),
  );
  const remoteSrv = startMockOpenCodeServer(new Map());

  try {
    const origin = join(root, "origin.git");
    const local = join(root, "local");
    const remote = join(root, "remote");
    mkdirSync(origin, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], { cwd: origin });
    await execGit(["clone", origin, local], { cwd: root });
    await execGit(["config", "user.email", "dev@example.com"], { cwd: local });
    await execGit(["config", "user.name", "Dev"], { cwd: local });
    mkdirSync(join(local, "src"), { recursive: true });
    mkdirSync(join(local, "notes"), { recursive: true });
    writeFileSync(join(local, "src/auth.ts"), "export const refresh = () => 1;\n");
    writeFileSync(join(local, "README.md"), "# my-app\n");
    await execGit(["add", "."], { cwd: local });
    await execGit(["commit", "-m", "initial"], { cwd: local });
    await execGit(["push", "-u", "origin", "main"], { cwd: local });

    await execGit(["clone", origin, remote], { cwd: root });
    await execGit(["config", "user.email", "dev@example.com"], { cwd: remote });
    await execGit(["config", "user.name", "Dev"], { cwd: remote });

    await execGit(["checkout", "-b", "feat/oauth-refresh"], { cwd: local });
    writeFileSync(join(local, "src/auth.ts"), "export const refresh = () => 2;\n");
    await execGit(["add", "src/auth.ts"], { cwd: local });
    writeFileSync(join(local, "README.md"), "# my-app\n\nOAuth refresh WIP.\n");
    writeFileSync(join(local, "notes/todo.md"), "- verify token jitter\n");

    const localHeadShort = (await execGit(["rev-parse", "--short=8", "HEAD"], { cwd: local })).stdout.trim();
    const statusBefore = (await execGit(["status", "--short", "-uall"], { cwd: local })).stdout
      .trimEnd()
      .split("\n");

    const statusOut: string[] = [];
    const statusCode = await runCli(["status", "--dir", local], {
      stdout: (l) => statusOut.push(l),
      stderr: () => {},
      env: {},
    });
    if (statusCode !== 0) throw new Error(`teleport status failed (${statusCode})`);

    const pushOut: string[] = [];
    const pushCode = await runCli(
      [
        "push",
        "--session",
        DEMO_SESSION_ID,
        "--dir",
        local,
        "--server",
        localSrv.url,
        "--remote",
        remoteSrv.url,
        "--remote-dir",
        remote,
        "--transport",
        "local",
      ],
      { stdout: (l) => pushOut.push(l), stderr: () => {}, env: {} },
    );
    if (pushCode !== 0) throw new Error(`teleport push failed (${pushCode})`);

    // Remote agent commits only src/jitter.ts (preserving staged src/auth.ts & unstaged README.md) and adds two turns
    writeFileSync(join(remote, "src/jitter.ts"), "export const jitterMs = 250;\n");
    await execGit(["add", "src/jitter.ts"], { cwd: remote });
    await execGit(["commit", "-m", "feat: add oauth refresh jitter", "--", "src/jitter.ts"], { cwd: remote });
    rmSync(join(remote, "notes/todo.md"));
    mkdirSync(join(remote, "notes"), { recursive: true });
    writeFileSync(join(remote, "notes/remote-review.md"), "all integration tests green\n");
    const remoteHeadShort = (await execGit(["rev-parse", "--short=8", "HEAD"], { cwd: remote })).stdout.trim();
    const remoteSession = remoteSrv.sessions.get(DEMO_SESSION_ID)!;
    remoteSrv.sessions.set(DEMO_SESSION_ID, {
      info: remoteSession.info,
      messages: [
        ...remoteSession.messages,
        { role: "user", text: "Run the integration suite on the devbox" },
        { role: "assistant", text: "Added src/jitter.ts; 42/42 integration tests pass." },
      ],
    });

    const pullOut: string[] = [];
    const pullCode = await runCli(
      ["pull", "--session", DEMO_SESSION_ID, "--dir", local, "--server", localSrv.url],
      { stdout: (l) => pullOut.push(l), stderr: () => {}, env: {} },
    );
    if (pullCode !== 0) throw new Error(`teleport pull failed (${pullCode})`);

    const statusAfter = (await execGit(["status", "--short", "-uall"], { cwd: local })).stdout
      .trimEnd()
      .split("\n");

    const replacements: ReadonlyArray<readonly [string, string]> = [
      [local, DEMO_LOCAL_PATH],
      [remote, DEMO_REMOTE_DIR],
      [remoteSrv.url, DEMO_REMOTE_URL],
      [localHeadShort, DEMO_LOCAL_SHA],
      [remoteHeadShort, DEMO_REMOTE_SHA],
    ];

    const lines: DemoLine[] = [];
    let t = 0.4;

    lines.push(
      makeLine(t, [
        { text: "$ ", cls: "prompt" },
        { text: "git status -s", cls: "cmd" },
      ]),
    );
    t += 0.5;
    for (const row of statusBefore) {
      lines.push(makeLine(t, styleOutputLine(row)));
      t += 0.15;
    }

    t += 0.5;
    lines.push(
      makeLine(t, [
        { text: "$ ", cls: "prompt" },
        { text: "teleport status", cls: "cmd" },
      ]),
    );
    t += 0.5;
    for (const raw of statusOut.join("\n").split("\n")) {
      lines.push(makeLine(t, styleOutputLine(sanitizeOutputLine(raw, replacements))));
      t += 0.15;
    }

    t += 0.7;
    lines.push(
      makeLine(t, [
        { text: "$ ", cls: "prompt" },
        { text: "teleport push ", cls: "cmd" },
        { text: "--session ", cls: "flag" },
        { text: `${DEMO_SESSION_ID} `, cls: "val" },
        { text: "--remote ", cls: "flag" },
        { text: DEMO_REMOTE_URL, cls: "val" },
      ]),
    );
    t += 0.8;
    for (const raw of pushOut.join("\n").split("\n")) {
      lines.push(makeLine(t, styleOutputLine(sanitizeOutputLine(raw, replacements))));
      t += 0.18;
    }

    t += 1.0;
    lines.push(
      makeLine(t, [
        { text: "# ... remote devbox runs tests, commits src/jitter.ts & appends 2 turns ...", cls: "muted" },
      ]),
    );

    t += 1.0;
    lines.push(
      makeLine(t, [
        { text: "$ ", cls: "prompt" },
        { text: "teleport pull ", cls: "cmd" },
        { text: "--session ", cls: "flag" },
        { text: DEMO_SESSION_ID, cls: "val" },
      ]),
    );
    t += 0.8;
    for (const raw of pullOut.join("\n").split("\n")) {
      lines.push(makeLine(t, styleOutputLine(sanitizeOutputLine(raw, replacements))));
      t += 0.18;
    }

    t += 0.6;
    lines.push(
      makeLine(t, [
        { text: "$ ", cls: "prompt" },
        { text: "git status -s", cls: "cmd" },
      ]),
    );
    t += 0.4;
    for (const row of statusAfter) {
      lines.push(makeLine(t, styleOutputLine(row)));
      t += 0.15;
    }

    return lines;
  } finally {
    localSrv.server.stop(true);
    remoteSrv.server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

function renderCast(lines: readonly DemoLine[]): string {
  const header = JSON.stringify({
    version: 2,
    width: 120,
    height: lines.length + 2,
    title: "opencode-teleport: local -> remote -> local",
    env: { TERM: "xterm-256color", SHELL: "/bin/zsh" },
  });
  const events = lines.map((l) => JSON.stringify([Number(l.timeSec.toFixed(2)), "o", l.ansi]));
  return `${header}\n${events.join("\n")}\n`;
}

function renderSvg(lines: readonly DemoLine[]): string {
  const width = 960;
  const lineHeight = 20;
  const topPad = 62;
  const bottomPad = 28;
  const height = topPad + lines.length * lineHeight + bottomPad;
  const totalSec = 16;

  const keyframes = lines
    .map((line, idx) => {
      const startPct = Math.min(82, (line.timeSec / totalSec) * 100);
      const showPct = Math.min(84, startPct + 1.2);
      return [
        `@keyframes reveal-${idx} {`,
        `  0%, ${startPct.toFixed(2)}% { opacity: 0; }`,
        `  ${showPct.toFixed(2)}%, 96% { opacity: 1; }`,
        `  100% { opacity: 0; }`,
        `}`,
        `.l-${idx} { animation: reveal-${idx} ${totalSec}s linear infinite; }`,
      ].join("\n");
    })
    .join("\n");

  const textRows = lines
    .map((line, idx) => {
      const y = topPad + idx * lineHeight;
      const tspans = line.spans
        .map((s) => `<tspan class="c-${s.cls}">${escapeXml(s.text)}</tspan>`)
        .join("");
      return `    <text x="24" y="${y}" class="row l-${idx}" xml:space="preserve">${tspans}</text>`;
    })
    .join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="OpenCode Teleport local to remote to local terminal demo">
  <title>opencode-teleport: local -&gt; remote -&gt; local demo</title>
  <style>
    .bg { fill: #0d1117; stroke: #30363d; stroke-width: 1; }
    .bar { fill: #161b22; }
    .title { font: 600 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; fill: #8b949e; }
    .badge-bg { fill: #1f2937; stroke: #30363d; stroke-width: 1; }
    .badge-txt { font: 500 11px 'JetBrains Mono', 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace; fill: #79c0ff; }
    .row { font: 400 12.5px 'JetBrains Mono', 'SFMono-Regular', ui-monospace, Menlo, Consolas, monospace; }
    .c-prompt { fill: #3fb950; font-weight: 700; }
    .c-cmd { fill: #f0f6fc; font-weight: 600; }
    .c-flag { fill: #79c0ff; }
    .c-val { fill: #a5d6ff; }
    .c-ok { fill: #3fb950; }
    .c-warn { fill: #d29922; }
    .c-muted { fill: #8b949e; }
    .c-plain { fill: #c9d1d9; }
${keyframes}
    @media (prefers-reduced-motion: reduce) {
      .row { animation: none !important; opacity: 1 !important; }
    }
  </style>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" class="bg"/>
  <path d="M1 12C1 5.925 5.925 1 12 1H${width - 12}C${width - 5.925} 1 ${width - 1} 5.925 ${width - 1} 12V36H1V12Z" class="bar"/>
  <line x1="1" y1="36" x2="${width - 1}" y2="36" stroke="#30363d" stroke-width="1"/>
  <circle cx="22" cy="18.5" r="5.5" fill="#ff5f56"/>
  <circle cx="40" cy="18.5" r="5.5" fill="#ffbd2e"/>
  <circle cx="58" cy="18.5" r="5.5" fill="#27c93f"/>
  <text x="${width / 2}" y="22.5" text-anchor="middle" class="title">opencode-teleport — local ↔ remote round-trip</text>
  <rect x="${width - 146}" y="8" width="130" height="20" rx="10" class="badge-bg"/>
  <text x="${width - 81}" y="22" text-anchor="middle" class="badge-txt">teleport-bundle@1</text>
  <g>
${textRows}
  </g>
</svg>
`;
}

async function main(): Promise<void> {
  mkdirSync(ASSETS_DIR, { recursive: true });
  const lines = await captureAuthenticRoundTrip();
  writeFileSync(join(ASSETS_DIR, "demo.cast"), renderCast(lines), "utf8");
  writeFileSync(join(ASSETS_DIR, "demo.svg"), renderSvg(lines), "utf8");
  process.stdout.write(`Generated docs/assets/demo.svg and docs/assets/demo.cast (${lines.length} frames)\n`);
}

await main();
