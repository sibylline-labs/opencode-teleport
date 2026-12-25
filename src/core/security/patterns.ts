export interface SecretFilenameRule {
  readonly id: string;
  readonly reason: string;
  readonly test: (normalizedPath: string, baseName: string) => boolean;
}

export interface SecretContentRule {
  readonly id: string;
  readonly reason: string;
  readonly pattern: RegExp;
}

const ALLOWED_DOTENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

export const SECRET_FILENAME_RULES: readonly SecretFilenameRule[] = [
  {
    id: "dotenv-file",
    reason: "Environment secret file is refused by default",
    test: (_path, base) =>
      (base === ".env" || base.startsWith(".env.")) && !ALLOWED_DOTENV_TEMPLATES.has(base),
  },
  {
    id: "secret-env-file",
    reason: "Secret env file (.secret.env) is refused",
    test: (_path, base) => base === ".secret.env" || base.endsWith(".secret.env"),
  },
  {
    id: "dev-credentials-file",
    reason: "Local credential store (.dev-credentials / .dev.vars) is refused",
    test: (_path, base) =>
      base === ".dev-credentials" || base === ".dev.vars" || base.startsWith(".dev.vars."),
  },
  {
    id: "private-key-file",
    reason: "Private key or certificate bundle filename is refused",
    test: (_path, base) =>
      /\.(?:pem|key|p12|pfx|jks)$/i.test(base) ||
      /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.priv)?$/i.test(base),
  },
  {
    id: "credential-config-file",
    reason: "Package/cloud credential file is refused",
    test: (_path, base) =>
      base === ".npmrc" ||
      base === ".netrc" ||
      base === ".pypirc" ||
      base === "credentials.json" ||
      /^service[-_]account.*\.json$/i.test(base) ||
      /kubeconfig/i.test(base),
  },
];

export const SECRET_CONTENT_RULES: readonly SecretContentRule[] = [
  {
    id: "pem-private-key",
    reason: "PEM private key header detected",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    id: "aws-access-key",
    reason: "AWS access key ID detected",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: "github-token",
    reason: "GitHub personal/app token detected",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    id: "gitlab-token",
    reason: "GitLab access token detected",
    pattern: /\bgl(?:pat|dt|rt|ptt|soat)-[A-Za-z0-9_-]{20,}/,
  },
  {
    id: "anthropic-api-key",
    reason: "Anthropic API key detected",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  },
  {
    id: "openai-api-key",
    reason: "OpenAI-style API key detected",
    pattern: /\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{24,}\b/,
  },
  {
    id: "stripe-live-key",
    reason: "Stripe live secret key detected",
    pattern: /\b(?:sk|rk)_live_[0-9A-Za-z]{24,}\b/,
  },
  {
    id: "slack-token",
    reason: "Slack API token detected",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    id: "linear-api-key",
    reason: "Linear API key detected",
    pattern: /\blin_api_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "google-api-key",
    reason: "Google API key detected",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    id: "npm-token",
    reason: "npm authentication token detected",
    pattern: /\bnpm_[A-Za-z0-9]{36}\b/,
  },
];
