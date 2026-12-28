// UniiChat for OpenCode Desktop (2.6+): a Psychoscript window plugin (ADR-0074). Desktop compiles this
// file itself; it talks to the UniiChat server plugin over its RPC (`uniichat`, see src/rpc.ts).
const plugin = require("@opencode/plugin");

type Usage = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number; ms?: number };
type Status = {
  on: boolean;
  chat: {
    T: number; viewBytes: number; compViewBytes: number; lines: number;
    inFlight: number; pending: number; failed: number; lastError?: string;
    last?: { ms: number }; total: { calls: number; ms: number }; damaged: number;
  } | null;
  lastTurn: Usage | null;
  plugin: { version: string; update?: string };
};
type Level = { title: string; lines: string[] } | { title: string; text: string };
type Memory = {
  server: string; sessionId: string; directory?: string;
  status?: Status; lines: string[]; error?: string; actionError?: string; repaired?: string;
  stack: Level[]; busy: boolean; details: boolean;
  generation: number; panelSeen: number; headerSeen: number; polling: boolean;
};

const PANEL_MS = 2000;
const HEADER_MS = 5000;
const SEEN_MS = 12000;

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;
const count = (value: number) => value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(1)}k` : String(Math.round(value));
const RECORD = /^(\d+)\+(\d+)\|([\s\S]*)$/;

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Servers = ctx.GetService("Servers");
  const Layout = ctx.GetService("Layout");
  const redraw = ctx.CreateSignal<[]>();
  const memories = new Map<string, Memory>();

  // A session's state, kept per server + session so two servers' sessions never mix.
  function memory(sessionId: string, server?: string, directory?: string): Memory {
    const session = Sessions.Get(sessionId, server);
    const owner = server ?? session?.serverId ?? Servers.Current() ?? "local";
    const key = `${owner}\n${sessionId}`;
    let m = memories.get(key);
    if (!m) {
      m = { server: owner, sessionId, lines: [], stack: [], busy: false, details: false, generation: 0, panelSeen: 0, headerSeen: 0, polling: false };
      memories.set(key, m);
    }
    m.directory = directory ?? session?.directory ?? m.directory;
    return m;
  }
  const changed = (m: Memory) => { m.generation++; redraw.Fire(); };

  async function call<T>(m: Memory, method: string, input: Record<string, unknown> = {}): Promise<T> {
    const response = await Server.RpcAsync<unknown>("uniichat", method, { sessionID: m.sessionId, ...input }, { server: m.server, directory: m.directory, timeout: 30 });
    const body = response.json as { output?: unknown; error?: { message?: string } | string; message?: string } | undefined;
    if (!response.ok) {
      const error = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
      throw new Error(error ?? response.error ?? (response.text || `HTTP ${response.status}`));
    }
    return (body !== null && typeof body === "object" && !Array.isArray(body) && "output" in body ? body.output : body) as T;
  }

  async function refresh(m: Memory, withLines: boolean) {
    try {
      const [status, lines] = await Promise.all([
        call<Status>(m, "status"),
        withLines ? call<string[]>(m, "view") : Promise.resolve(m.lines),
      ]);
      m.status = status;
      m.lines = lines;
      m.error = undefined;
    } catch (error) {
      m.error = message(error);
    }
    changed(m);
  }

  // One sequential poller per session while its panel or header indicator shows: never overlapping requests.
  function watch(m: Memory) {
    if (m.polling) return;
    m.polling = true;
    task.spawn(async () => {
      try {
        while (!task.signal.aborted) {
          const now = Date.now();
          const panel = now - m.panelSeen < SEEN_MS;
          if (!panel && now - m.headerSeen >= SEEN_MS) break;
          await refresh(m, panel);
          await task.wait((panel ? PANEL_MS : HEADER_MS) / 1000);
        }
      } finally { m.polling = false; }
    });
  }

  async function act(m: Memory, run: () => Promise<void>) {
    if (m.busy) return;
    m.busy = true; m.actionError = undefined; changed(m);
    try { await run(); } catch (error) { m.actionError = message(error); }
    m.busy = false; changed(m);
  }
  const toggle = (m: Memory) => act(m, async () => {
    await call(m, "set", { on: !(m.status?.on ?? false) });
    await refresh(m, true);
  });
  const repair = (m: Memory) => act(m, async () => {
    m.repaired = undefined;
    const result = await call<{ dropped: number; leaves: number }>(m, "repair");
    m.repaired = result.dropped === 0 ? "No damaged summaries found."
      : `Dropped ${result.dropped} damaged summaries; rebuilding them from the log${result.leaves ? ` (${result.leaves} messages; the next prompt waits for them)` : ""}.`;
    await refresh(m, true);
  });
  const open = (m: Memory, input: { id: number; n: number } | { name: string }) => act(m, async () => {
    const text = await call<string>(m, "archive", input);
    const title = "name" in input ? input.name : input.n === 1 ? `Message ${input.id}` : `${input.id}+${input.n}`;
    m.stack = [...m.stack, "n" in input && input.n > 1 ? { title, lines: text.split("\n").filter(Boolean) } : { title, text: text || "(empty)" }];
  });
  const back = (m: Memory) => { if (m.stack.length && !m.busy) { m.stack = m.stack.slice(0, -1); m.actionError = undefined; changed(m); } };
  const home = (m: Memory) => { m.stack = []; m.actionError = undefined; changed(m); };

  const stat = (label: string, value: string | JSX.Element) => <col gap={4} grow={1}>
    <text size={11} color="text-weak">{label}</text>
    {typeof value === "string" ? <text weight="medium" tabular>{value}</text> : value}
  </col>;

  function header(m: Memory) {
    const s = m.status;
    const on = s?.on ?? false;
    return <row align="center" gap={10}>
      <col grow={1} gap={2}>
        <text size={15} weight="semibold">Memory</text>
        <text size={11} color="text-weak">{s ? `The context your agent sees · v${s.plugin.version}` : "The context your agent sees"}</text>
      </col>
      <button size="small" variant={on ? "neutral" : "primary"} text={on ? "Turn off" : "Enable"} loading={m.busy} disabled={!s || m.busy} onPress={() => void toggle(m)} />
    </row>;
  }

  function stats(m: Memory) {
    const s = m.status!;
    const on = s.on;
    const chat = s.chat;
    const usage = s.lastTurn;
    return <col gap={10}>
      <row gap={12} py={10}>
        {stat("Status", <row gap={6} align="center">
          <box w={7} h={7} radius={4} fill={on ? "status-success" : "icon-weaker"} />
          <text weight="medium">{on ? "Enabled" : "Off"}</text>
        </row>)}
        {stat("Context", kb(chat?.viewBytes ?? 0))}
        {stat("Records", (chat?.T ?? 0).toLocaleString())}
      </row>
      <collapsible title="Usage & compaction" size="small" ghost open={m.details} onToggle={() => { m.details = !m.details; changed(m); }}>
        <col gap={6} py={6}>
          {usage ? <>
            <row><text color="text-weak" w={110}>Last turn</text><text tabular>{`${count(usage.input)} in · ${count(usage.output)} out`}</text></row>
            <row><text color="text-weak" w={110}>Cache</text><text tabular>{`${count(usage.cacheRead)} read · ${count(usage.cacheWrite)} write`}</text></row>
            <row><text color="text-weak" w={110}>Cost</text><text tabular>{`$${usage.cost.toFixed(2)}`}</text></row>
            {usage.ms !== undefined && <row><text color="text-weak" w={110}>Duration</text><text tabular>{`${(usage.ms / 1000).toFixed(1)} s`}</text></row>}
          </> : <text color="text-weak">No completed turn yet.</text>}
          {chat && <>
            <row><text color="text-weak" w={110}>Compactions</text><text tabular>{`${chat.total.calls.toLocaleString()} calls · ${(chat.total.ms / 1000).toFixed(1)} s`}</text></row>
            <row><text color="text-weak" w={110}>Failures</text><text tabular>{String(chat.failed)}</text></row>
          </>}
        </col>
      </collapsible>
      {chat && chat.inFlight + chat.pending > 0 && <text size={12} color="text-weak">{`Compacting memory · ${chat.inFlight} active · ${chat.pending} queued`}</text>}
      {s.plugin.update && <frame pad={10} radius={8} fill="status-info-bg" role="status">
        <text size={12}>{`UniiChat v${s.plugin.update} is available. Run \`opencode plugin update\`, then restart OpenCode.`}</text>
      </frame>}
      {chat && chat.damaged > 0 && <frame pad={10} radius={8} fill="status-warning-bg" role="status">
        <col gap={8}>
          <text size={12}>{`${chat.damaged.toLocaleString()} damaged summaries: placeholders from a compaction bug fixed in v0.2.4, or clipped copies saved when the model returned no text. Repairing rebuilds them from the intact log.`}</text>
          <row><button size="small" text="Repair" loading={m.busy} disabled={m.busy} onPress={() => void repair(m)} /></row>
        </col>
      </frame>}
      {m.repaired && <text size={12} color="text-weak" role="status">{m.repaired}</text>}
      {chat?.lastError && <text size={12} color="status-danger" role="alert" selectable>{chat.lastError}</text>}
    </col>;
  }

  function record(m: Memory, line: string, index: number) {
    const match = RECORD.exec(line);
    if (!match) return <box key={`p${index}`} py={8}><text wrap selectable>{line}</text></box>;
    const [, id, n, text] = match;
    return <row key={`r${index}`} gap={12} px={8} py={12} radius={6} hover="surface-hover" press="surface-press" cursor="pointer"
      role="button" label={`Open ${id}+${n}`} focusable disabled={m.busy} onPress={() => void open(m, { id: Number(id), n: Number(n) })}>
      <col minW={48} gap={2}>
        <text size={11} color="text-weak" tabular>{id!}</text>
        <text size={11} color="text-weaker" tabular>{`+${n}`}</text>
      </col>
      <text grow={1} wrap lineHeight={1.6}>{text!}</text>
    </row>;
  }

  function content(m: Memory) {
    const level: Level = m.stack.at(-1) ?? { title: "Live view", lines: m.lines };
    if ("text" in level) {
      const agent = /^work: \[([^\]\s]+)\]/.exec(level.text)?.[1];
      return <col grow={1} scrollY gap={12}>
        <text wrap selectable lineHeight={1.7}>{level.text}</text>
        {agent && <row><button size="small" text={`Open ${agent} transcript`} loading={m.busy} disabled={m.busy} onPress={() => void open(m, { name: agent })} /></row>}
      </col>;
    }
    if (!level.lines.length) {
      return <col grow={1} center gap={6} px={24}>
        <text weight="semibold">No memory yet</text>
        <text color="text-weak" textAlign="center" wrap>{m.status?.on ? "Send a message to begin building context." : "Enable UniiChat to keep a compact, browsable memory of this session."}</text>
      </col>;
    }
    const lines = level.lines;
    return <box grow={1}>
      <virtualList count={lines.length} estimatedRowHeight={56} version={`${m.generation}:${m.stack.length}:${m.busy}`}
        rowKey={(i) => `${m.stack.length}:${i}`} renderRow={(i) => record(m, lines[i]!, i)} />
    </box>;
  }

  function panel(m: Memory) {
    const title = m.stack.at(-1)?.title ?? "Live view";
    const error = m.actionError ?? m.error;
    return <frame grow={1} h="full" pad={18} keys={["Escape"]} onKey={() => back(m)}>
      <col grow={1} gap={14}>
        {header(m)}
        {m.status && <><divider />{stats(m)}<divider /></>}
        {error && <text size={12} color="status-danger" role="alert" selectable>{error}</text>}
        {!m.status && !m.error ? <col grow={1} center><loader /></col> : <>
          <row align="center" gap={8}>
            <button size="small" variant="ghost" icon="arrow-left" text="Back" disabled={!m.stack.length || m.busy} onPress={() => back(m)} />
            <text grow={1} size={12} color="text-weak" truncate>{title}</text>
            {m.stack.length > 0 && <button size="small" variant="ghost-muted" text="Live view" disabled={m.busy} onPress={() => home(m)} />}
          </row>
          {content(m)}
        </>}
        <text size={11} color="text-weaker">Select a record to explore · Esc to go back</text>
      </col>
    </frame>;
  }

  ctx.AddPanel({
    id: "memory",
    title: "UniiChat",
    description: "The compacted memory your agent sees",
    icon: "brain",
    fallback: true,
    mobile: { title: "UniiChat", order: 50, kind: "drawer", icon: "brain" },
    render: (_view, props) => {
      redraw.Version();
      const m = memory(props.sessionId, undefined, props.directory);
      m.panelSeen = Date.now();
      if (!m.polling) task.defer(() => watch(m));
      return panel(m);
    },
  });

  ctx.AddCommand({
    id: "memory",
    title: "Open UniiChat memory",
    group: "UniiChat",
    slash: { name: "unii" },
    requiresSession: true,
    run: () => { Layout.TogglePanel("memory"); },
  });

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "memory",
    title: "UniiChat memory",
    icon: "brain",
    opened: (sessionId) => Layout.PanelState("memory", sessionId) !== "closed",
    run: () => { Layout.OpenPanel("memory"); },
  });

  ctx.AddSlot({
    id: "indicator",
    at: "session.header",
    render: (_view, props) => {
      redraw.Version();
      if (!props.sessionId || props.active === false) return null;
      const m = memory(props.sessionId, props.server, props.directory);
      m.headerSeen = Date.now();
      if (!m.polling) task.defer(() => watch(m));
      const s = m.status;
      const on = s?.on ?? false;
      const text = m.error ? "UniiChat !" : on ? `UniiChat ${kb(s?.chat?.viewBytes ?? 0)}` : "UniiChat";
      return <row gap={6} align="center">
        <pill text={text} icon="brain" tone={m.error ? "danger" : on ? "success" : undefined} onPress={() => Layout.OpenPanel("memory")} />
        {s?.chat?.damaged ? <badge text="repair" variant="warning" /> : null}
        {s?.plugin.update ? <badge text="update" variant="accent" /> : null}
      </row>;
    },
  });
});
