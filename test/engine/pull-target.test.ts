// admits: boundary-io: pins resolvePullTarget's rex transport branch — rexHost must flow from explicit/lease, transport inferred from rexHost, url not required, and createTransport must yield ByoRexTransport
import { describe, expect, test } from "bun:test";
import { isTeleportError } from "../../src/core/index";
import { resolvePullTarget } from "../../src/engine/pull-target";
import { ByoRexTransport, createTransport } from "../../src/transport/index";

describe("resolvePullTarget – rex transport", () => {
  // admits: boundary-io: explicit rexHost must yield transport: "rex" and url must be empty string (not undefined)
  test("explicit rexHost with no url returns rex target with empty url", () => {
    const target = resolvePullTarget({ rexHost: "m1", directory: "/remote" }, null);
    expect(target.transport).toBe("rex");
    expect(target.rexHost).toBe("m1");
    expect(target.url).toBe("");
  });

  // admits: boundary-io: rexHost from lease must be carried through when explicit target has none
  test("rexHost from lease propagates to returned target", () => {
    const leaseRemote = { transport: "rex" as const, url: "", directory: "/remote", rexHost: "m1" };
    const target = resolvePullTarget({}, leaseRemote);
    expect(target.transport).toBe("rex");
    expect(target.rexHost).toBe("m1");
    expect(target.directory).toBe("/remote");
  });

  // admits: boundary-io: rexHost alone (no explicit transport field) must infer transport: "rex"
  test("rexHost without explicit transport field infers rex transport", () => {
    const target = resolvePullTarget({ rexHost: "m1" }, null);
    expect(target.transport).toBe("rex");
  });

  // admits: boundary-io: explicit rexHost overrides lease rexHost
  test("explicit rexHost takes precedence over lease rexHost", () => {
    const leaseRemote = { transport: "rex" as const, url: "", directory: "/remote", rexHost: "m2" };
    const target = resolvePullTarget({ rexHost: "m1" }, leaseRemote);
    expect(target.rexHost).toBe("m1");
  });

  // admits: boundary-io: missing rexHost for rex transport must throw config_missing not create a broken target
  test("rex transport with no rexHost throws config_missing", () => {
    let err: unknown;
    try {
      resolvePullTarget({ transport: "rex" }, null);
    } catch (e) {
      err = e;
    }
    expect(isTeleportError(err)).toBe(true);
    if (isTeleportError(err)) expect(err.code).toBe("config_missing");
  });

  // admits: boundary-io: createTransport on a rex target must produce ByoRexTransport so the transport chain is complete
  test("createTransport with rex target returns ByoRexTransport", () => {
    const target = resolvePullTarget({ rexHost: "m1", directory: "/remote" }, null);
    const transport = createTransport(target);
    expect(transport).toBeInstanceOf(ByoRexTransport);
  });
});
