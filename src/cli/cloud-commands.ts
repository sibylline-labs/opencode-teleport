import {
  deleteCloudCredential,
  loginToCloud,
  readCloudCredentialSummary,
  type CloudFetch,
} from "../transport/index";
import type { ParsedCliArgs } from "./args";
import { resolveCloudApiUrl } from "./config";
import { formatCloudLoginResult } from "./output";

export interface CloudCommandIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly env: Record<string, string | undefined>;
  readonly isTTY: boolean;
  readonly fetchFn?: CloudFetch;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
}

export async function runCloudAuthCommand(
  args: ParsedCliArgs,
  localDir: string,
  io: CloudCommandIo,
): Promise<number> {
  const apiUrl = resolveCloudApiUrl(args, localDir, io.env);

  if (args.command === "login") {
    const summary = await loginToCloud({
      apiUrl,
      ...(args.deviceName !== undefined ? { deviceName: args.deviceName } : {}),
      openBrowser: io.isTTY && !args.noBrowser && !args.json,
      env: io.env,
      ...(io.fetchFn !== undefined ? { fetchFn: io.fetchFn } : {}),
      ...(io.sleepFn !== undefined ? { sleepFn: io.sleepFn } : {}),
      ...(io.nowFn !== undefined ? { nowFn: io.nowFn } : {}),
      onPrompt: (prompt) => {
        if (args.json) return;
        const url = prompt.verificationUriComplete ?? prompt.verificationUri;
        io.stderr(`Open ${url} to approve sign-in.`);
        io.stderr(`Verification code: ${prompt.userCode}`);
      },
    });
    io.stdout(formatCloudLoginResult(summary, args.json));
    return 0;
  }

  if (args.command === "logout") {
    const removed = deleteCloudCredential(apiUrl, io.env);
    if (args.json) {
      io.stdout(JSON.stringify({ apiUrl, removed }, null, 2));
    } else {
      io.stdout(removed ? `Signed out of ${apiUrl}.` : `No saved credential found for ${apiUrl}.`);
    }
    return 0;
  }

  const summary = readCloudCredentialSummary(apiUrl, io.env);
  if (summary === null) {
    if (args.json) {
      io.stdout(JSON.stringify({ apiUrl, authenticated: false }, null, 2));
    } else {
      io.stdout(`Not signed in to ${apiUrl}. Run 'teleport login'.`);
    }
    return 2;
  }
  io.stdout(formatCloudLoginResult(summary, args.json));
  return 0;
}
