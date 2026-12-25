import { describe, expect, test } from "bun:test";
import {
  assertNoSecrets,
  isTeleportError,
  scanFilenameForSecrets,
  scanPatchAdditions,
  scanTextForSecrets,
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

  // admits: algorithmic: telling a name from a value rests on word shape plus the code around it; either alone refuses ordinary code or lets a passphrase through
  test("allows names after a credential key and refuses values, quoted or not", () => {
    const random = ["X9k2M7pQ4vL8nR1w", "T6yB3cF5hJ0dS9aE"].join("");
    const base32 = ["JBSWY3DPEHPK3PXP", "MZXW6YTBOI5GQ2LK"].join("");
    const words = ["violet", "jumping", "walrus", "kitchen"];
    const snake = words.join("_");
    const camel = ["Violet", "Jumping", "Walrus", "Kitchen"].join("");
    const flagged = (line: string): boolean =>
      scanTextForSecrets("f", line).some((hit) => hit.ruleId === "high-entropy-secret");

    const code = [
      "const accessToken = getAccessTokenFromRequest(req);",
      "access_token = get_access_token_from_request(req)",
      "const accessToken = getOAuth2AccessTokenFromRequest<Claims>(req);",
      "this.accessToken = credentialProviderResponse.token;",
      "const refreshToken = previousSessionRefreshToken",
      "  password: hashedPasswordFromDatabase,",
      "  accessToken: AccessTokenProviderOptions;",
      "login(user, password=hashed_password_from_database)",
      "client_secret = DEFAULT_CLIENT_SECRET_VALUES[env];",
      "fetchUser({ accessToken: currentSessionAccessToken, id });",
      "fetchUser({ accessToken: currentSessionAccessToken });",
      '  "password": "^(?=.*[A-Z])[A-Za-z0-9]{12,}$",',
      '  "client_secret": "${CLIENT_SECRET_FROM_ENVIRONMENT}",',
      '  "api_key": "your_api_key_goes_right_here",',
      '  "password": hashed_password_from_database,',
      "accessToken := getAccessTokenFromRequest(r)",
      "accessToken := previousSessionRefreshToken",
      "users.map(password => hashedPasswordFromDatabase)",
      "user = { :password => hashed_password_from_database }",
      "const password = `${generatedPasswordPrefix}-${suffix}`;",
    ];
    expect(code.filter(flagged)).toEqual([]);

    const secrets = [
      `API_KEY=${random}`,
      `api_key: ${random}`,
      `api_key: ${random}, # rotated`,
      `const apiKey = "${random}";`,
      `const apiKey = ${random};`,
      `const password = "${snake}";`,
      `const password = '${camel}'.trim();`,
      `PASSWORD=${snake}`,
      `password: ${snake}`,
      `password = ${camel}`,
      `password: ${words.join("-")}`,
      `password: ${snake} (rotate monthly)`,
      `login (password: ${snake})`,
      `Server=db;Password=${camel};Port=1`,
      `connect(token) // secret: ${base32}`,
      `const accessToken = getAccessTokenFromRequest(req); // password: ${random}`,
      `  "api_key": "${random}",`,
      `{'api_key':'${random}'}`,
      `apiKey := "${random}"`,
      `:api_key => "${random}"`,
      `const apiKey = \`${random}\`;`,
      `  "password": "${snake}",`,
      `"password": ${snake}`,
      `apiKey := ${random}`,
      `PASSWORD:=${snake}`,
      `"password": "test_secret=${random}"`,
      `update(password => storedAccountPassword = "${random}")`,
    ];
    expect(secrets.filter((line) => !flagged(line))).toEqual([]);
  });
});
