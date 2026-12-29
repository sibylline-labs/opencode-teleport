// admits: boundary-io: pins which replies from a tunnelled opencode count as answering; types cannot express the status cut-off
import { expect, test } from "bun:test";
import { probeAnswering } from "../../src/transport/rex-tunnel";

test("any reply below 500 counts as answering; 500 and above, and a closed port, do not", async () => {
  const server = Bun.serve({ port: 0, fetch: (req) => new Response("x", { status: Number(new URL(req.url).pathname.split("/")[1]) }) });
  const at = (status: number) => probeAnswering(`http://127.0.0.1:${server.port}/${status}`);
  try {
    expect(await Promise.all([200, 204, 401, 404, 429, 500, 503].map(at))).toEqual([true, true, true, true, true, false, false]);
  } finally {
    server.stop(true);
  }
  expect(await at(200)).toBe(false);
});
