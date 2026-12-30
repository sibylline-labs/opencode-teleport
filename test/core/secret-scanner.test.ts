import { describe, expect, test } from "bun:test";
import {
  assertNoSecrets,
  isTeleportError,
  scanFilenameForSecrets,
  scanPatchAdditions,
  scanUntrackedFiles,
  shannonEntropy,
} from "../../src/core/index";

describe("core secret scanner", () => {
  // admits: algorithmic: filename rules must block .env/.secret.env/.dev-credentials/keys while permitting safe .env.example templates
  test("blocks sensitive filenames and allows .env.example templates", () => {
    expect(scanFilenameForSecrets(".env").map((f) => f.ruleId)).toContain("dotenv-file");
    expect(scanFilenameForSecrets("config/.env.production").map((f) => f.ruleId)).toContain("dotenv-file");
    expect(scanFilenameForSecrets(".secret.env").map((f) => f.ruleId)).toContain("secret-env-file");
    expect(scanFilenameForSecrets(".dev-credentials").map((f) => f.ruleId)).toContain("dev-credentials-file");
    expect(scanFilenameForSecrets("certs/server.pem").map((f) => f.ruleId)).toContain("private-key-file");
    expect(scanFilenameForSecrets(".env.example")).toEqual([]);
    expect(scanFilenameForSecrets("src/app.ts")).toEqual([]);
  });

  // admits: algorithmic: content regexes and Shannon entropy must flag real credential shapes and never echo raw secret values in findings or errors
  test("detects provider keys and high-entropy assignments without echoing secret text", () => {
    const awsKey = ["AKIA", "9876543210ABCDEF"].join("");
    const ghToken = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const highEntropy = ["X9k2M7pQ4vL8nR1wT6yB3cF5hJ0dS9aE"].join("");

    const findings = scanUntrackedFiles([
      { path: "notes.txt", content: `aws=${awsKey}\ngh=${ghToken}\napi_key = "${highEntropy}"\n` },
    ]);

    const ruleIds = findings.map((f) => f.ruleId);
    expect(ruleIds).toContain("aws-access-key");
    expect(ruleIds).toContain("github-token");
    expect(ruleIds).toContain("high-entropy-secret");

    let caught: unknown;
    try {
      assertNoSecrets(findings);
    } catch (err) {
      caught = err;
    }
    expect(isTeleportError(caught)).toBe(true);
    const serialized = JSON.stringify(caught);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain(ghToken);
    expect(serialized).not.toContain(highEntropy);
  });

  // admits: algorithmic: patch addition scanner must inspect added (+) lines and ignore deleted (-) lines and normal placeholder examples
  test("scans unified diff additions while ignoring removed lines and placeholders", () => {
    const stripeKey = ["sk_live_", "9a8b7c6d5e4f3a2b1c0d9e8f7a6b"].join("");
    const removedKey = ["AKIA", "0000111122223333"].join("");
    const patch = [
      "diff --git a/src/cfg.ts b/src/cfg.ts",
      "--- a/src/cfg.ts",
      "+++ b/src/cfg.ts",
      "@@ -1,2 +1,3 @@",
      `-const old = "${removedKey}";`,
      '+const placeholder = "example_placeholder_token_value";',
      `+const key = "${stripeKey}";`,
    ].join("\n");

    const hits = scanPatchAdditions(patch);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.ruleId).toBe("stripe-live-key");
    expect(hits[0]?.path).toBe("src/cfg.ts");
    expect(hits[0]?.line).toBe(2);
    expect(shannonEntropy("aaaaaaaaaa")).toBe(0);
    expect(shannonEntropy("aB3dE5fG7hI9jK1lM3nO")).toBeGreaterThan(3.5);
  });

  // admits: algorithmic: inside a hunk only the line counts separate content from headers; an added line starting with "++" was once read as a header and skipped
  test("scans added lines that look like file headers", () => {
    const awsKey = ["AKIA", "9876543210ABCDEF"].join("");
    const patch = [
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1,2 @@",
      "-old",
      `+++ b/${awsKey}`,
      `+++ ${awsKey}`,
      "\\ No newline at end of file",
    ].join("\n");

    const hits = scanPatchAdditions(patch);
    expect(hits.map(({ path, ruleId, line }) => ({ path, ruleId, line }))).toEqual([
      { path: "notes.txt", ruleId: "aws-access-key", line: 1 },
      { path: "notes.txt", ruleId: "aws-access-key", line: 2 },
    ]);
  });
});
