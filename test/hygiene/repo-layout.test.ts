// admits: boundary-io: enforces <= 300 LOC/file, plane layout, docs/ERRORS.md parity, and public repo text hygiene across the filesystem
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SRC_ROOT = join(REPO_ROOT, "src");
const MAX_SRC_LINES = 300;

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("repository layout and contributor hygiene", () => {
  // admits: boundary-io: checks required OSS docs and AGENTS.md symlink on disk; TS and AST rules cannot inspect doc tree presence
  test("required documentation and AGENTS.md symlink exist", () => {
    const required = [
      "README.md",
      "LICENSE",
      "CLAUDE.md",
      "AGENTS.md",
      "docs/README.md",
      "docs/ARCHITECTURE.md",
      "docs/ERRORS.md",
      "docs/ECOSYSTEM-SUBMISSIONS.md",
      "docs/assets/demo.svg",
      "docs/assets/demo.cast",
      "docs/dev/LAYOUT.md",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
    ];
    for (const rel of required) {
      expect(existsSync(join(REPO_ROOT, rel))).toBe(true);
    }
    const stat = lstatSync(join(REPO_ROOT, "AGENTS.md"));
    expect(stat.isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(REPO_ROOT, "AGENTS.md"))).toBe("CLAUDE.md");
  });

  // admits: boundary-io: enforces <= 300 LOC/file ceiling and plane-directory partitioning across src/ on disk; TS/AST rules cannot count file lines
  test("src/ has no flat feature monoliths and every src/**/*.ts file stays <= 300 lines", () => {
    if (!existsSync(SRC_ROOT)) return;
    const topFiles = readdirSync(SRC_ROOT, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
    expect(topFiles.filter((f) => f !== "index.ts")).toEqual([]);

    const violations: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const lines = readFileSync(file, "utf8").split("\n").length;
      if (lines > MAX_SRC_LINES) {
        violations.push(`${relative(REPO_ROOT, file)}: ${lines} lines (> ${MAX_SRC_LINES})`);
      }
    }
    expect(violations).toEqual([]);
  });

  // admits: boundary-io: pins cross-file parity between TELEPORT_ERROR_CATALOG keys and docs/ERRORS.md headings; TS cannot validate markdown docs
  test("every TeleportErrorCode in src/core/errors/catalog.ts has a docs/ERRORS.md heading", async () => {
    const catalogPath = join(SRC_ROOT, "core/errors/catalog.ts");
    if (!existsSync(catalogPath)) return;
    const mod = (await import(catalogPath)) as { TELEPORT_ERROR_CATALOG: Record<string, unknown> };
    const errorsDoc = readFileSync(join(REPO_ROOT, "docs/ERRORS.md"), "utf8");
    const missing = Object.keys(mod.TELEPORT_ERROR_CATALOG).filter(
      (code) => !errorsDoc.includes(`## \`${code}\``),
    );
    expect(missing).toEqual([]);
  });

  // admits: boundary-io: guards public MIT repo files against accidental internal tracker keys across source, docs, scripts, and workflows
  test("public repository contains no internal tracker keys in tracked source or docs", () => {
    const trackerRe = /\b(?:SKW|ENG|HYP|OPS|SUM)-\d+\b/;
    const dirsToCheck = ["src", "bin", "docs", "rules", "rule-tests", "scripts", "test"];
    const rootFiles = [
      "README.md",
      "CLAUDE.md",
      "package.json",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
    ];
    const hits: string[] = [];

    const checkFile = (full: string) => {
      const rel = relative(REPO_ROOT, full);
      if (rel === "test/hygiene/repo-layout.test.ts") return;
      const content = readFileSync(full, "utf8");
      if (trackerRe.test(content)) {
        hits.push(rel);
      }
    };

    for (const rel of rootFiles) {
      const full = join(REPO_ROOT, rel);
      if (existsSync(full)) checkFile(full);
    }
    for (const dir of dirsToCheck) {
      const fullDir = join(REPO_ROOT, dir);
      if (!existsSync(fullDir)) continue;
      for (const entry of readdirSync(fullDir, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const parent = entry.parentPath ?? fullDir;
        checkFile(join(parent, entry.name));
      }
    }
    expect(hits).toEqual([]);
  });

  // admits: boundary-io: enforces OIDC trusted publishing without long-lived npm tokens in .github/workflows/release.yml
  test("release workflow uses OIDC trusted publishing with --ignore-scripts and zero npm tokens", () => {
    const releaseYml = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
    const parsed = Bun.YAML.parse(releaseYml) as {
      jobs?: {
        npm?: {
          permissions?: Record<string, string>;
          steps?: Array<{ with?: Record<string, unknown>; run?: string }>;
        };
      };
    };
    expect(parsed.jobs?.npm?.permissions?.["id-token"]).toBe("write");
    const npmSteps = parsed.jobs?.npm?.steps ?? [];
    expect(npmSteps.some((s) => s.with !== undefined && "registry-url" in s.with)).toBe(false);
    expect(npmSteps.some((s) => (s.run ?? "").includes("npm publish --access public --ignore-scripts"))).toBe(true);
    expect(releaseYml).not.toContain("NPM_TOKEN");
    expect(releaseYml).not.toContain("NODE_AUTH_TOKEN");
  });
});
