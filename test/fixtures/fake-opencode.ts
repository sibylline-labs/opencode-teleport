import type { SessionExportPayload } from "../../src/core/index";
import { createTeleportPlugin } from "../../src/plugin/index";

type RpcHandler = (input: unknown, ctx: { error: (tag: string, message: string, data: unknown) => unknown }) => Promise<unknown>;

export interface FakeOpencode {
  readonly url: string;
  readonly password: string;
  readonly sessions: Map<string, SessionExportPayload>;
  readonly prompts: string[];
  /** Requests as `METHOD /path`, in order. */
  readonly requests: string[];
  stop(): Promise<void>;
}

/** An in-memory `opencode serve` for one repository, running this package's real plugin RPC handlers. */
export async function startFakeOpencode(options: {
  readonly directory: string;
  readonly password: string;
  readonly active?: readonly string[];
  /** Held before a request is answered, so a test can act while it is in flight. */
  readonly before?: (path: string) => Promise<void>;
  /** Answers `status` as a plugin from before it reported a workspace fingerprint. */
  readonly olderPlugin?: boolean;
  /** Receives what the plugin emits to its TUI. */
  readonly onEvent?: (name: string, data: unknown) => void;
}): Promise<FakeOpencode> {
  let rpc: Record<string, RpcHandler> = {};
  const registration = { events: { emit: async (name: string, data: unknown) => options.onEvent?.(name, data) }, dispose: async () => {} };
  const setup = createTeleportPlugin().setup as unknown as (ctx: unknown) => Promise<unknown>;
  await setup({
    options: {},
    location: { directory: options.directory },
    session: { hook: async () => registration },
    rpc: {
      register: async (_contract: unknown, handlers: Record<string, RpcHandler>) => {
        rpc = handlers;
        return registration;
      },
    },
  });

  const sessions = new Map<string, SessionExportPayload>();
  const prompts: string[] = [];
  const requests: string[] = [];
  const expectedAuth = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      requests.push(`${req.method} ${path}`);
      if (path === "/health") return new Response("ok");
      if (req.headers.get("authorization") !== expectedAuth) return new Response("unauthorized", { status: 401 });
      await options.before?.(path);
      if (path === "/api/session") {
        const data = [...sessions.values()].map(({ info }) => ({ location: { directory: options.directory }, ...info }));
        return Response.json({ data });
      }
      if (path === "/api/session/active") {
        return Response.json({ data: Object.fromEntries((options.active ?? []).map((id) => [id, { type: "running" }])) });
      }
      if (path === "/api/experimental/session/import") {
        const body = (await req.json()) as SessionExportPayload;
        const id = body.info.id;
        if (sessions.has(id)) return new Response("exists", { status: 409 });
        sessions.set(id, { info: body.info, messages: body.messages });
        return Response.json({ data: { id } });
      }
      const call = /^\/api\/rpc\/opencode-teleport\/(\w+)$/.exec(path);
      if (call !== null) {
        // The real server reads `location[directory]` here and falls back to its own directory without it.
        const directory = new URL(req.url).searchParams.get("location[directory]");
        if (directory !== options.directory) return Response.json({ message: "not a git repository" }, { status: 400 });
        const { input } = (await req.json()) as { input: unknown };
        const fail = (_tag: string, message: string, data: unknown): unknown => ({ rpcError: { message, data } });
        const output = (await rpc[call[1]!]!(input, { error: fail })) as Record<string, unknown>;
        if (options.olderPlugin === true) delete output["fingerprint"];
        return "rpcError" in output
          ? Response.json(output["rpcError"], { status: 422 })
          : Response.json({ output });
      }
      const session = /^\/api\/(?:experimental\/)?session\/(ses_\w+)(?:\/(\w+))?$/.exec(path);
      const found = session !== null ? sessions.get(session[1]!) : undefined;
      if (session === null || found === undefined) return new Response("SessionNotFoundError", { status: 404 });
      if (req.method === "DELETE") {
        sessions.delete(session[1]!);
        return Response.json({});
      }
      if (session[2] === "export") return Response.json({ data: found });
      if (session[2] === "prompt") prompts.push(((await req.json()) as { text: string }).text);
      return Response.json({ interrupted: false });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    password: options.password,
    sessions,
    prompts,
    requests,
    stop: () => server.stop(true),
  };
}
