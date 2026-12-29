import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execGit } from "../../src/git/index";

/** One origin with a commit, and a clone of it for each of two machines: `local` and `remote`, under `root`. */
export async function makeClonePair(root: string): Promise<{ readonly local: string; readonly remote: string }> {
  const [origin, local, remote] = [join(root, "origin.git"), join(root, "local"), join(root, "remote")];
  await execGit(["init", "--bare", "-b", "main", origin], { cwd: root });
  await execGit(["clone", origin, local], { cwd: root });
  writeFileSync(join(local, "app.ts"), "export const version = 1;\n");
  const identity = ["-c", "user.email=dev@example.com", "-c", "user.name=Dev"];
  await execGit(["add", "."], { cwd: local });
  await execGit([...identity, "commit", "-m", "initial commit"], { cwd: local });
  await execGit(["push", "-u", "origin", "main"], { cwd: local });
  await execGit(["clone", origin, remote], { cwd: root });
  return { local, remote };
}
