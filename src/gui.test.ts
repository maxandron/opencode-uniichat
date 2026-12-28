// Runs the Desktop plugin (gui/init.tsx) against a stand-in for Desktop's Psychoscript host: the host
// compiles .tsx with `__rune_jsx`, gives CommonJS `require`/`module`, a `task` scheduler, and services.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Node = { tag: string; props: Record<string, any>; children: any[] };
const FRAG = Symbol("frag");
const jsx = (tag: any, props: Record<string, any> | null, ...children: any[]): any =>
  typeof tag === "function" ? tag({ ...props, children }) : { tag: tag === FRAG ? "fragment" : tag, props: props ?? {}, children: children.flat(Infinity) };

const source = readFileSync(join(import.meta.dir, "..", "gui", "init.tsx"), "utf8");
const code = new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "__rune_jsx", jsxFragmentFactory: "__rune_frag" } } }).transformSync(source);

type Reply = { ok: boolean; status: number; json?: unknown; text: string; error?: string };
function host(answer: (method: string, input: any) => Reply) {
  const calls: { method: string; input: any; options: any }[] = [];
  const layout: string[] = [];
  const specs: Record<string, any> = {};
  const pending = new Set<Promise<unknown>>();
  const controller = new AbortController();
  const task = {
    signal: controller.signal,
    spawn: (f: () => unknown) => { const p = Promise.resolve().then(f); pending.add(p); p.finally(() => pending.delete(p)); },
    defer: (f: () => unknown) => queueMicrotask(() => void f()),
    wait: () => new Promise<number>((resolve) => setTimeout(() => resolve(0), 5)),
  };
  let redraws = 0;
  const services: Record<string, any> = {
    Server: {
      RpcAsync: async (rpcId: string, method: string, input: any, options: any) => {
        expect(rpcId).toBe("uniichat");
        calls.push({ method, input, options });
        return answer(method, input);
      },
    },
    Sessions: { Get: (id: string, server?: string) => ({ id, serverId: server ?? "remote-1", directory: "/work/app" }) },
    Servers: { Current: () => "local" },
    Layout: {
      OpenPanel: (id: string) => layout.push(`open:${id}`),
      TogglePanel: (id: string) => layout.push(`toggle:${id}`),
      PanelState: () => "closed",
    },
  };
  const ctx = {
    id: "uniichat",
    GetService: (name: string) => services[name],
    CreateSignal: () => { let version = 0; return { Fire: () => { version++; redraws++; }, Version: () => version, Connect() {}, Once() {}, Wait() {} }; },
    AddPanel: (spec: any) => { specs.panel = spec; },
    AddCommand: (spec: any) => { specs.command = spec; },
    AddMenuItem: (spec: any) => { specs.menu = spec; },
    AddSlot: (spec: any) => { specs.slot = spec; },
  };
  const module = { exports: undefined as any };
  const require = (id: string) => {
    expect(id).toBe("@opencode/plugin");
    return { defineWindow: (setup: (ctx: unknown) => void) => ({ setup }) };
  };
  new Function("require", "module", "exports", "task", "__rune_jsx", "__rune_frag", code)(require, module, module.exports, task, jsx, FRAG);
  module.exports.setup(ctx);
  const settle = async () => { for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 1)); } };
  return { calls, layout, specs, settle, stop: () => controller.abort(), redraws: () => redraws };
}

const all = (node: any): Node[] => !node || typeof node !== "object" ? [] : [node, ...(node.children ?? []).flatMap(all)];
const texts = (node: any) => all(node).flatMap((n) => n.tag === "text" ? n.children.filter((c: unknown) => typeof c === "string" || typeof c === "number") : []).join(" | ");
const find = (node: any, pred: (n: Node) => boolean) => all(node).find(pred);

const status = {
  on: true,
  chat: { T: 1234, viewBytes: 4567, compViewBytes: 100, lines: 2, inFlight: 1, pending: 2, failed: 0, total: { calls: 3, ms: 4000 }, damaged: 2 },
  lastTurn: { input: 1500, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.034, ms: 8000 },
  plugin: { version: "0.2.17", update: "0.2.18" },
};
const ok = (output: unknown): Reply => ({ ok: true, status: 200, json: { output }, text: "" });

test("the panel loads a session's status and view from its own server, and zooms on a record", async () => {
  const h = host((method, input) => method === "status" ? ok(status)
    : method === "view" ? ok(["5+1|one message", "a plain line"])
    : method === "archive" ? ok(input.name ? "transcript" : "work: [explore-1] report")
    : ok({}));
  const props = { sessionId: "ses_a", directory: "/work/app", active: true, placement: "side", width: 400, height: 800 };
  expect(texts(h.specs.panel.render({}, props))).toBe("Memory | The context your agent sees | Select a record to explore · Esc to go back");
  await h.settle();
  const view = h.specs.panel.render({}, props);
  expect(h.calls.slice(0, 2).map((c) => [c.method, c.input, c.options.server, c.options.directory])).toEqual([
    ["status", { sessionID: "ses_a" }, "remote-1", "/work/app"],
    ["view", { sessionID: "ses_a" }, "remote-1", "/work/app"],
  ]);
  expect(texts(view)).toContain("Enabled");
  expect(texts(view)).toContain("4.6 KB");
  expect(texts(view)).toContain("1,234");
  expect(texts(view)).toContain("Compacting memory · 1 active · 2 queued");
  expect(texts(view)).toContain("UniiChat v0.2.18 is available");
  expect(texts(view)).toContain("2 damaged summaries");
  const list = find(view, (n) => n.tag === "virtualList")!;
  expect(list.props.count).toBe(2);
  expect(texts(list.props.renderRow(1))).toBe("a plain line");
  const row = list.props.renderRow(0);
  expect(texts(row)).toBe("5 | +1 | one message");
  row.props.onPress({ kind: "press" });
  await h.settle();
  expect(h.calls.find((c) => c.method === "archive")!.input).toEqual({ sessionID: "ses_a", id: 5, n: 1 });
  const zoomed = h.specs.panel.render({}, props);
  expect(texts(zoomed)).toContain("work: [explore-1] report");
  const transcript = find(zoomed, (n) => n.tag === "button" && n.props.text === "Open explore-1 transcript")!;
  transcript.props.onPress({ kind: "press" });
  await h.settle();
  expect(h.calls.filter((c) => c.method === "archive").at(-1)!.input).toEqual({ sessionID: "ses_a", name: "explore-1" });
  expect(texts(h.specs.panel.render({}, props))).toContain("transcript");
  // Esc goes back one level at a time.
  const frame = find(h.specs.panel.render({}, props), (n) => n.tag === "frame" && !!n.props.onKey)!;
  expect(frame.props.keys).toEqual(["Escape"]);
  frame.props.onKey({ kind: "key-down", keyName: "Escape" });
  frame.props.onKey({ kind: "key-down", keyName: "Escape" });
  expect(find(h.specs.panel.render({}, props), (n) => n.tag === "virtualList")).toBeDefined();
  h.stop();
});

test("toggle, repair and failures go through the RPC and show their outcome", async () => {
  let fail = false;
  const h = host((method) => fail ? { ok: false, status: 500, json: { error: { message: "RPC is unavailable: uniichat" } }, text: "" }
    : method === "status" ? ok(status) : method === "view" ? ok([]) : method === "repair" ? ok({ dropped: 2, leaves: 5 }) : ok({ on: false }));
  const props = { sessionId: "ses_b", directory: "/w", active: true, placement: "side", width: 400, height: 800 };
  h.specs.panel.render({}, props);
  await h.settle();
  const view = h.specs.panel.render({}, props);
  find(view, (n) => n.tag === "button" && n.props.text === "Turn off")!.props.onPress({ kind: "press" });
  await h.settle();
  expect(h.calls.find((c) => c.method === "set")!.input).toEqual({ sessionID: "ses_b", on: false });
  find(h.specs.panel.render({}, props), (n) => n.tag === "button" && n.props.text === "Repair")!.props.onPress({ kind: "press" });
  await h.settle();
  expect(texts(h.specs.panel.render({}, props))).toContain("Dropped 2 damaged summaries; rebuilding them from the log (5 messages; the next prompt waits for them).");
  expect(texts(h.specs.panel.render({}, props))).toContain("Send a message to begin building context.");
  fail = true;
  await h.settle();
  expect(texts(h.specs.panel.render({}, props))).toContain("RPC is unavailable: uniichat");
  h.stop();
});

test("the header indicator, command and menu open the panel; the indicator uses the header's server", async () => {
  const h = host((method) => method === "status" ? ok(status) : ok([]));
  expect(h.specs.slot.at).toBe("session.header");
  expect(h.specs.slot.render({}, { active: false, sessionId: "ses_c" })).toBeNull();
  h.specs.slot.render({}, { sessionId: "ses_c", server: "remote-2", directory: "/d", active: true });
  await h.settle();
  const pill = h.specs.slot.render({}, { sessionId: "ses_c", server: "remote-2", directory: "/d", active: true });
  expect(h.calls[0]!.options.server).toBe("remote-2");
  expect(h.calls.every((c) => c.method === "status")).toBe(true);
  expect(all(pill).filter((n) => n.tag === "badge").map((n) => n.props.text)).toEqual(["repair", "update"]);
  const button = find(pill, (n) => n.tag === "pill")!;
  expect(button.props.text).toBe("UniiChat 4.6 KB");
  button.props.onPress({ kind: "press" });
  h.specs.command.run();
  h.specs.menu.run("ses_c");
  expect(h.layout).toEqual(["open:memory", "toggle:memory", "open:memory"]);
  expect(h.specs.command.slash).toEqual({ name: "unii" });
  h.stop();
});
