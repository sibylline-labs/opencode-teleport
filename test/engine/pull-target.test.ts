import { describe, expect, test } from "bun:test";
import { isTeleportError } from "../../src/core/index";
import { resolvePullTarget } from "../../src/engine/pull-target";

const LEASE = { transport: "rex", url: "rex://devbox", directory: "/remote", rexHost: "devbox" } as const;

describe("resolvePullTarget for a Rex host", () => {
  // admits: algorithmic: the lease has to supply whatever the flags leave out, or the pull goes to the wrong machine or directory
  test("flags beat the lease field by field", () => {
    expect(resolvePullTarget(undefined, LEASE)).toEqual({ url: "", directory: "/remote", transport: "rex", rexHost: "devbox" });
    expect(resolvePullTarget({ transport: "rex", rexHost: "other" }, LEASE)).toEqual({
      url: "",
      directory: "/remote",
      transport: "rex",
      rexHost: "other",
    });
  });

  // admits: algorithmic: a rex pull with no host has nowhere to go and must be refused rather than resolved
  test("refuses a rex pull that names no host", () => {
    let err: unknown;
    try {
      resolvePullTarget({ transport: "rex" }, null);
    } catch (e) {
      err = e;
    }
    expect(isTeleportError(err) && err.code).toBe("config_missing");
  });
});
