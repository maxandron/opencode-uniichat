import { Cause, Data, Deferred, Effect, Exit, Fiber, Option, Semaphore } from "effect";
import type * as compactor from "./compactor.ts";
import * as record from "./record.ts";
import * as tree from "./tree.ts";
import * as view from "./view.ts";
import * as prompts from "./prompts.ts";
import * as repairs from "./repair.ts";
import { WorkQueue, isPrefix } from "./queue.ts";
import { Store, chatDir, type Loaded, type StoreError } from "./store.ts";

export interface Item {
  kind: record.Kind;
  text: string;
  date: number;
  src: string;
  files?: readonly { name: string; mime: string; data?: Uint8Array }[];
}
export interface Deps {
  /** The integration whose compactor the chat keeps, for the log. */
  owner?: string;
  compact: (input: compactor.Input) => Effect.Effect<compactor.Output, unknown>;
}
export class ChatError extends Data.TaggedError("ChatError")<{ message: string }> {}
export interface ToolResult {
  text: string;
  files?: { mime: string; data: Uint8Array }[];
}
// OpenCode's generate API reports no token usage, so compaction calls are counted and timed only.
type Usage = { calls: number; ms: number };
const emptyUsage = (): Usage => ({ calls: 0, ms: 0 });
// A compaction call that hangs (no response, stalled stream) must not block awaitSummarized forever.
// `tries` bounds the recipe's "Too long" loop and the empty replies before a node is clipped
// (ADR-0070). `turnWaitMs` bounds how long a turn waits for summaries (ADR-0072). All are set from
// the plugin options.
export const COMPACTION = { timeoutMs: 4 * 60_000, tries: 5, turnWaitMs: 10 * 60_000 };

/**
 * `self`, or `orElse` once `ms` pass, without waiting for `self` to stop: Effect's own timeout
 * returns only after the loser's interruption ends, and a finalizer that never ends (a hung session
 * delete, say) would hold it forever. The loser is interrupted in the background (ADR-0072).
 */
export function cutLoose<A, E, B, E2>(self: Effect.Effect<A, E>, ms: number, orElse: () => Effect.Effect<B, E2>): Effect.Effect<A | B, E | E2> {
  return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const fiber = yield* Effect.forkDetach(Effect.interruptible(self));
    const stop = Effect.forkDetach(Fiber.interrupt(fiber)).pipe(Effect.asVoid);
    const done = yield* restore(Effect.raceFirst(
      Fiber.await(fiber).pipe(Effect.map(Option.some)),
      Effect.sleep(ms).pipe(Effect.as(Option.none())),
    )).pipe(Effect.onInterrupt(() => stop));
    if (Option.isSome(done)) return yield* done.value;
    yield* stop;
    return yield* restore(orElse());
  }));
}
const key = (ref: tree.Ref) => `${ref[0]}:${ref[1]}`;
function extension(mime: string): string {
  const type = mime.split(";")[0]!.trim().toLowerCase();
  const known: Record<string, string> = { "image/jpeg": "jpg", "image/svg+xml": "svg", "text/plain": "txt", "text/markdown": "md", "audio/mpeg": "mp3", "application/octet-stream": "bin" };
  return known[type] ?? (type.split("/")[1]?.split("+").at(-1)?.replace(/[^a-z0-9]/g, "") || "bin");
}

export class Chat {
  private readonly mutex = Semaphore.makeUnsafe(1);
  private readonly records = new Map<number, record.LogRecord>();
  private readonly src = new Map<string, number>();
  private readonly agentSrc = new Map<string, Map<string, number>>();
  private readonly texts = new Map<string, string>();
  private readonly unpersisted = new Map<string, { ref: tree.Ref; text: string }>();
  private readonly agents: Map<string, record.LogRecord[]>;
  private readonly names = new Map<string, string>();
  private queue: WorkQueue;
  // Rewind points, one per epoch; a build started in an older epoch is dropped if it covers one.
  private readonly cuts: number[] = [];
  private chat: view.View;
  private comp: view.View;
  private systemText: string | undefined;
  private tools: compactor.Input["tools"] | undefined;
  private changed = Deferred.makeUnsafe<void>();
  private readonly writes = new Set<{ lines: string[]; started: Deferred.Deferred<void> }>();
  private last: { ms: number } | undefined;
  private total = emptyUsage();
  private lastError: string | undefined;
  private T: number;
  private pending: number;
  // Damaged nodes found by the last scan (see repair.ts); undefined until scanned.
  private damage: Set<string> | undefined;
  // Set when a newer copy of the plugin takes the chat over (see `get`): nothing more is written.
  private closed = false;
  /** `/unii repair` is waiting for in-flight builds to land: start no new ones. */
  private holding = false;
  // How many times each node's compaction returned no text, and the nodes being saved as their
  // source clipped after too many (see `compact`, ADR-0070).
  private readonly empties = new Map<string, number>();
  private readonly clipping = new Set<string>();
  private readonly lookup: view.Lookup = (l, i) => this.texts.get(key([l, i]));

  private constructor(private readonly store: Store, private readonly deps: Deps, loaded: Loaded) {
    for (const rec of loaded.records) {
      this.records.set(rec.i, rec);
      if (!this.src.has(rec.src)) this.src.set(rec.src, rec.i);
    }
    this.T = loaded.records.length ? loaded.records.at(-1)!.i + 1 : 0;
    for (const node of loaded.nodes) this.texts.set(key([node.l, node.i]), node.text);
    this.queue = WorkQueue.restore(this.T, loaded.nodes.map((node) => [node.l, node.i]));
    this.pending = this.T - new Set(loaded.nodes.filter((node) => node.l === 0).map((node) => node.i)).size;
    this.chat = view.createView(loaded.view ?? [], loaded.batch.chat, this.lookup);
    this.comp = view.createView(loaded.compView ?? [], loaded.batch.compaction, this.lookup);
    this.systemText = loaded.system;
    this.agents = loaded.agents;
    for (const [name, records] of this.agents) {
      this.agentSrc.set(name, new Map(records.map((rec) => [rec.src, rec.i])));
      const child = records[0]?.src.split(":")[0];
      if (child) this.names.set(child, name);
    }
  }

  static open = Effect.fn("Chat.open")(function* (dir: string, deps: Deps): Effect.fn.Return<Chat, StoreError> {
    const store = yield* Store.open(dir);
    const chat = new Chat(store, deps, yield* store.load());
    yield* chat.recoverViews();
    return chat;
  });

  private recoverViews() {
    const self = this;
    return Effect.gen(function* () {
      const end = (v: view.View) => v.lines.length ? tree.last(...v.lines.at(-1)!) + 1 : 0;
      const chatEnd = end(self.chat);
      const compEnd = end(self.comp);
      if (chatEnd === self.T && compEnd === self.T) return;
      // Replay only missing appends. Keep the saved prefix unchanged.
      if (chatEnd === compEnd) {
        for (let T = chatEnd + 1; T <= self.T; T++) view.step(self.chat, self.comp, T, self.lookup);
      } else {
        for (let T = chatEnd + 1; T <= self.T; T++) view.append(self.chat, T, self.lookup);
        for (let T = compEnd + 1; T <= self.T; T++) view.append(self.comp, T, self.lookup, view.COMPACTION_BUDGET);
      }
      yield* self.saveViews();
    });
  }

  // The caller holds the mutex.
  private live() {
    return this.closed ? Effect.fail(new ChatError({ message: "UniiChat was updated in this process; this chat moved to the newer copy." })) : Effect.void;
  }

  /** Stop for good: in-flight summaries are dropped and nothing more is written. Waits for any write in progress. */
  close() {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      self.closed = true;
      yield* self.notify();
    }));
  }

  private notify() {
    const old = this.changed;
    this.changed = Deferred.makeUnsafe<void>();
    return Deferred.succeed(old, undefined);
  }

  private refreshSizes() {
    this.chat = view.createView(this.chat.lines, this.chat.pending, this.lookup);
    this.comp = view.createView(this.comp.lines, this.comp.pending, this.lookup);
  }

  private saveViews() {
    return this.store.saveViews(view.serialize(this.chat), view.serialize(this.comp), { chat: this.chat.pending, compaction: this.comp.pending });
  }

  private pages(item: Item, src: ReadonlyMap<string, number>, filePrefix = "") {
    const self = this;
    return Effect.gen(function* () {
      const first = src.get(item.src) ?? src.get(`${item.src}:0`) ?? (filePrefix ? self.agents.get(filePrefix)!.length : self.T);
      let text = item.text;
      for (const [k, file] of (item.files ?? []).entries()) {
        let path: string | undefined;
        if (file.data !== undefined) {
          const name = `${filePrefix ? `${filePrefix}-` : ""}${first}-${k}.${extension(file.mime)}`;
          path = `files/${name}`;
          // A crash can leave a file before its first record is flushed.
          const existing = yield* self.store.readFile(path).pipe(Effect.exit);
          if (Exit.isFailure(existing)) {
            const error = Cause.findErrorOption(existing.cause);
            if (error._tag !== "Some" || (error.value.cause as NodeJS.ErrnoException)?.code !== "ENOENT") {
              return yield* Effect.failCause(existing.cause);
            }
            yield* self.store.saveFile(name, file.data);
          }
        }
        text += `\n${record.fileLine(file.name, file.mime, path)}`;
      }
      return (item.kind === "echo" ? [record.clipEcho(text)] : record.splitText(text)).map((text, k) => ({
        kind: item.kind, text, size: record.utf8Size(text), date: record.formatISODate(item.date),
        src: item.kind === "echo" ? item.src : `${item.src}:${k}`,
      }));
    });
  }

  log(items: readonly Item[]) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      yield* self.live();
      for (const item of items) {
        if (item.kind === "echo" && self.src.has(item.src)) continue;
        const pages = yield* self.pages(item, self.src);
        for (const page of pages) {
          if (self.src.has(page.src)) continue;
          const rec = { ...page, i: self.T };
          yield* self.store.appendRecord(rec);
          self.records.set(rec.i, rec);
          self.src.set(rec.src, rec.i);
          self.T++;
          self.pending++;
          self.queue.append(self.T);
          view.step(self.chat, self.comp, self.T, self.lookup);
          yield* self.saveViews();
          self.queue.retryFailed();
          yield* self.pump();
        }
      }
    }).pipe(Effect.uninterruptible));
  }

  private persist(ref: tree.Ref, text: string) {
    const self = this;
    return Effect.gen(function* () {
      if (self.texts.has(key(ref))) return;
      text = self.unpersisted.get(key(ref))?.text ?? text;
      self.unpersisted.set(key(ref), { ref, text });
      yield* self.store.appendNode({ l: ref[0], i: ref[1], text, size: record.utf8Size(text) });
      self.texts.set(key(ref), text);
      self.unpersisted.delete(key(ref));
      if (ref[0] === 0) self.pending--;
    });
  }

  // The caller holds the mutex. Persist instant nodes before scheduling their parents.
  private pump(retryWrites = true): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (self.closed || self.systemText === undefined || self.tools === undefined) return;
      if (retryWrites) {
        for (const { ref, text } of self.unpersisted.values()) {
          const saved = yield* self.persist(ref, text).pipe(Effect.exit);
          if (Exit.isSuccess(saved)) self.queue.built(ref);
          else self.lastError = Cause.pretty(saved.cause);
        }
        self.refreshSizes();
        yield* self.notify();
      }
      const starts: tree.Ref[] = [];
      while (true) {
        const work = self.queue.drain((ref) => {
          const rec = ref[0] === 0 ? self.records.get(ref[1])! : undefined;
          return rec ? tree.leafText(rec.kind, rec.text) : tree.mergeText(...tree.children(ref).map((child) => self.lookup(...child)!) as [string, string]);
        }, self.holding ? 0 : 8 - self.queue.inFlight.size);
        starts.push(...work.start);
        for (const [ref, text] of work.instant) self.unpersisted.set(key(ref), { ref, text });
        for (const [at, [ref, text]] of work.instant.entries()) {
          const saved = yield* self.persist(ref, text).pipe(Effect.exit);
          if (Exit.isFailure(saved)) {
            for (const [pending] of work.instant.slice(at)) self.queue.failed(pending);
            for (const pending of starts) self.queue.failed(pending);
            self.lastError = Cause.pretty(saved.cause);
            self.refreshSizes();
            yield* self.notify();
            return;
          }
          self.queue.built(ref);
        }
        if (!work.instant.length) break;
        self.refreshSizes();
        yield* self.notify();
      }
      for (const ref of starts) yield* Effect.forkDetach(self.build(ref));
    }).pipe(Effect.uninterruptible);
  }

  private task(ref: tree.Ref) {
    if (ref[0] === 0) {
      const rec = this.records.get(ref[1])!;
      return prompts.leafTask(rec.i, rec.kind, rec.text);
    }
    const [a, b] = tree.children(ref);
    return prompts.mergeTask(tree.name(...a), tree.name(...b), tree.first(...ref), tree.last(...ref), view.renderLine(a, this.lookup(...a)), view.renderLine(b, this.lookup(...b)));
  }

  // A node's source as one line, cut to the node limit: the line of a compaction that returned none.
  private clippedSource(ref: tree.Ref) {
    const source = ref[0] === 0
      ? `${this.records.get(ref[1])!.kind}: ${this.records.get(ref[1])!.text}`
      : tree.children(ref).map((child) => this.lookup(...child)!).join("\n");
    return record.cutUtf8(source.replace(/\s*(\r\n|\r|\n)\s*/g, " "), tree.NODE_LIMIT);
  }

  private compact(ref: tree.Ref): Effect.Effect<string, unknown> {
    const self = this;
    return Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let rendered: ReturnType<typeof view.blocks>;
      let registration: { lines: string[]; started: Deferred.Deferred<void> };
      // Writes waited on for a whole call's time without starting: their cache is not worth more waiting.
      const passed = new Set<{ lines: string[]; started: Deferred.Deferred<void> }>();
      while (true) {
        const lines = view.contextFor(self.comp, ref, self.lookup).map((r) => view.renderLine(r, self.lookup(...r)));
        rendered = view.blocks(lines);
        const markLines = lines.slice(0, rendered.blocks.length * 4);
        const blocker = [...self.writes].find((write) => !passed.has(write) && !Deferred.isDoneUnsafe(write.started) && isPrefix(write.lines, markLines));
        if (blocker) {
          yield* cutLoose(Deferred.await(blocker.started), COMPACTION.timeoutMs, () => Effect.sync(() => { passed.add(blocker); }));
          continue;
        }
        // Do not yield between the prefix check and registration.
        registration = { lines: markLines, started };
        self.writes.add(registration);
        break;
      }
      const system = self.systemText!;
      const tools = self.tools!;
      const first: { role: "user"; parts: { text: string; cache?: boolean }[] } = { role: "user", parts: [
        ...rendered.blocks.map((text, i) => ({ text, ...(i === rendered.blocks.length - 1 ? { cache: true } : {}) })),
        { text: rendered.tail }, { text: self.task(ref), cache: true },
      ] };
      let turns: compactor.Input["turns"] = [first];
      return yield* Effect.gen(function* () {
        let shortest: string | undefined;
        for (let attempt = 0; attempt < COMPACTION.tries; attempt++) {
          const result = yield* cutLoose(
            self.deps.compact({ system, tools, turns, ...(attempt === 0 ? { started } : {}) }),
            COMPACTION.timeoutMs,
            () => Effect.fail(new ChatError({ message: `Compaction call timed out after ${COMPACTION.timeoutMs / 1000}s` })),
          ).pipe(Effect.exit);
          // Release the wait even when a test adapter or failed transport has no headers.
          if (attempt === 0) yield* Deferred.succeed(started, undefined);
          if (Exit.isFailure(result)) {
            if (shortest !== undefined) return shortest;
            return yield* Effect.failCause(result.cause);
          }
          const out = result.value;
          self.last = { ms: out.ms };
          self.total.calls++;
          self.total.ms += out.ms;
          const line = out.text?.trim();
          if (line === undefined) {
            if (shortest !== undefined) return shortest;
            // The model answered with no line (a refusal, or thinking used the whole output limit; tool
            // calls are forbidden, ADR-0067). The transport logs how the response ended. It fails the
            // build like an error, so it is retried the same way (next record, or awaitSummarized's
            // backoff); only after `tries` empty replies does the node become its source
            // clipped, so a refusal never blocks the chat (ADR-0070).
            const empties = (self.empties.get(key(ref)) ?? 0) + 1;
            if (empties < COMPACTION.tries) {
              self.empties.set(key(ref), empties);
              return yield* new ChatError({ message: `Compaction of ${tree.name(...ref)} returned no text (${empties} of ${COMPACTION.tries})` });
            }
            self.empties.delete(key(ref));
            yield* Effect.logWarning(`UniiChat compaction of ${tree.name(...ref)} returned no text ${empties} times; using its source clipped for /unii repair`);
            self.clipping.add(key(ref));
            return self.clippedSource(ref);
          }
          self.empties.delete(key(ref));
          if (shortest === undefined || record.utf8Size(line) < record.utf8Size(shortest)) shortest = line;
          if (record.utf8Size(line) <= 512) return line;
          if (attempt === COMPACTION.tries - 1) break;
          // A retry resends the first request plus a note on the last line only: never a try's words.
          turns = [{ role: "user", parts: [...first.parts, { text: prompts.tooLong(record.utf8Size(line), record.cutUtf8(line, 512)) }] }];
        }
        return shortest!;
      }).pipe(Effect.ensuring(Effect.gen(function* () {
        self.writes.delete(registration);
        yield* Deferred.succeed(started, undefined);
      })));
    });
  }

  private build(ref: tree.Ref): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      const epoch = self.cuts.length;
      const retained = self.unpersisted.get(key(ref));
      const result = yield* (retained ? Effect.succeed(retained.text) : self.compact(ref)).pipe(Effect.exit);
      yield* self.mutex.withPermits(1)(Effect.gen(function* () {
        // The newer copy that took the chat over builds this node again.
        if (self.closed) return;
        if (self.cuts.slice(epoch).some((k) => tree.last(...ref) >= k)) {
          // The records this node summarized were undone while it was being built.
          yield* self.notify();
          return;
        }
        const saved = Exit.isSuccess(result) ? yield* self.persist(ref, result.value).pipe(Effect.exit) : result;
        if (Exit.isSuccess(saved)) {
          self.queue.built(ref);
          // Rescan, so the status shows the clipped node as damage for /unii repair.
          if (self.clipping.delete(key(ref))) self.damage = undefined;
          self.refreshSizes();
          // A retried node succeeded: the error no longer describes the chat's state.
          if (self.queue.failedNodes.size === 0) self.lastError = undefined;
        } else {
          self.queue.failed(ref);
          self.lastError = Cause.pretty(saved.cause);
        }
        yield* self.notify();
        // Other ready work must not wait for a failed node's retry.
        yield* self.pump(false);
      }));
    }).pipe(Effect.catchCause((cause) => Effect.gen(function* () {
      self.lastError = Cause.pretty(cause);
      yield* self.notify();
    })), Effect.uninterruptible);
  }

  // The first record whose message is gone from the session after an undo (the log tail whose
  // sources are absent, after the last record still present); undefined if nothing was undone or
  // no record is present at all (e.g. the session context starts after a checkpoint).
  // Source base of the latest record, undefined for an empty log.
  latestSource(): string | undefined {
    return this.T > 0 ? this.records.get(this.T - 1)!.src.split(":")[0]! : undefined;
  }

  undoneFrom(present: (base: string) => boolean): number | undefined {
    for (let i = this.T - 1; i >= 0; i--) {
      if (present(this.records.get(i)!.src.split(":")[0]!)) return i + 1 < this.T ? i + 1 : undefined;
    }
    return undefined;
  }

  /** Records logged so far. */
  size() { return this.T; }

  /**
   * Stage a fork's copy of this chat in `dir` (ADR-0071): records up to the last one whose source
   * the fork holds (`present`), renamed by `rename`. Every kept record must come from a message the
   * fork holds, or its source could never be matched again (undo, import of earlier turns); otherwise
   * nothing is written and the unmatched source is returned. Subagent logs go along when a kept
   * record holds the agent's report.
   */
  forkCopy(dir: string, rename: ReadonlyMap<string, string>, present: ReadonlySet<string>) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      yield* self.live();
      let keep = 0;
      for (let i = self.T - 1; i >= 0; i--) if (present.has(self.records.get(i)!.src.split(":")[0]!)) { keep = i + 1; break; }
      const agents = new Set<string>();
      for (let i = 0; i < keep; i++) {
        const rec = self.records.get(i)!;
        const base = rec.src.split(":")[0]!;
        if (!present.has(base)) return { keep, unmatched: base };
        const name = rec.kind === "work" ? /^\[([^\]]+)\]/.exec(rec.text)?.[1] : undefined;
        if (name && self.agents.has(name)) agents.add(name);
      }
      if (keep > 0) {
        yield* self.store.copyTo(dir, {
          keep, rename: (base) => rename.get(base), agents: [...agents],
          chat: view.cut(self.chat.lines, keep), comp: view.cut(self.comp.lines, keep),
        });
      }
      return { keep, unmatched: undefined };
    }));
  }

  // Drop records [k, T) from the log, tree and views (OpenCode undo). Returns the dropped src bases.
  rewind(k: number) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      yield* self.live();
      if (!Number.isSafeInteger(k) || k < 0 || k >= self.T) return [] as string[];
      const chat = view.cut(self.chat.lines, k);
      const comp = view.cut(self.comp.lines, k);
      yield* self.store.rewind(k, chat, comp, { chat: false, compaction: false });
      const bases = new Set<string>();
      for (let i = k; i < self.T; i++) {
        const rec = self.records.get(i)!;
        bases.add(rec.src.split(":")[0]!);
        if (self.src.get(rec.src) === i) self.src.delete(rec.src);
        self.records.delete(i);
      }
      for (const [id, node] of [...self.texts.keys()].map((id) => [id, id.split(":").map(Number) as [number, number]] as const)) {
        if (tree.last(...node) >= k) self.texts.delete(id);
      }
      for (const [id, { ref }] of [...self.unpersisted]) if (tree.last(...ref) >= k) self.unpersisted.delete(id);
      self.cuts.push(k);
      self.T = k;
      const built = [...self.texts.keys()].map((id) => id.split(":").map(Number) as unknown as tree.Ref);
      self.queue = WorkQueue.restore(k, built);
      self.pending = k - built.filter((ref) => ref[0] === 0).length;
      self.chat = view.createView(chat, false, self.lookup);
      self.comp = view.createView(comp, false, self.lookup);
      yield* self.notify();
      return [...bases];
    }).pipe(Effect.uninterruptible));
  }

  private scan() {
    const self = this;
    return Effect.gen(function* () {
      const days = yield* self.store.nodeDays();
      const nodes = [...self.texts].map(([id, text]) => {
        const [l, i] = id.split(":").map(Number) as [number, number];
        return { l, i, text, day: days.get(id) };
      });
      return repairs.damaged(nodes, {
        verbatim: (i) => { const rec = self.records.get(i); return rec && tree.leafText(rec.kind, rec.text); },
        clipped: (ref) => ref[0] === 0
          ? (self.records.has(ref[1]) ? self.clippedSource(ref) : undefined)
          : tree.children(ref).every((child) => self.lookup(...child) !== undefined) ? self.clippedSource(ref) : undefined,
      });
    });
  }

  /** How many summaries `/unii repair` would drop and rebuild; scanned once per open and after a repair. */
  damaged() {
    const self = this;
    return Effect.gen(function* () {
      if (self.damage === undefined) self.damage = yield* self.scan();
      return self.damage.size;
    });
  }

  // `/unii repair`: drop the damaged summaries (archived in the store) and rebuild them from the
  // log, live. No build may be in flight while nodes are dropped, so it first holds new builds and
  // waits for the running ones to land.
  repair() {
    const self = this;
    const idle = () => !self.queue.inFlight.size && !self.unpersisted.size;
    return Effect.gen(function* () {
      yield* self.mutex.withPermits(1)(Effect.gen(function* () {
        yield* self.live();
        self.holding = true;
      }));
      while (true) {
        const next = self.changed;
        const ready = yield* self.mutex.withPermits(1)(Effect.gen(function* () {
          yield* self.live();
          if (!idle()) yield* self.pump();
          return idle();
        }));
        if (ready) break;
        yield* Deferred.await(next);
      }
      return yield* self.mutex.withPermits(1)(Effect.gen(function* () {
        yield* self.live();
        const bad = yield* self.scan();
        self.damage = new Set();
        self.holding = false;
        if (bad.size === 0) {
          yield* self.pump();
          return { dropped: 0, leaves: 0, archive: undefined as string | undefined };
        }
        const archive = yield* self.store.dropNodes(bad);
        for (const id of bad) self.texts.delete(id);
        const built = [...self.texts.keys()].map((id) => id.split(":").map(Number) as unknown as tree.Ref);
        self.queue = WorkQueue.restore(self.T, built);
        self.pending = self.T - built.filter((ref) => ref[0] === 0).length;
        self.lastError = undefined;
        self.refreshSizes();
        yield* self.notify();
        yield* self.pump();
        return { dropped: bad.size, leaves: [...bad].filter((id) => id.startsWith("0:")).length, archive };
      }).pipe(Effect.uninterruptible));
    }).pipe(Effect.ensuring(Effect.suspend(() => {
      if (!self.holding) return Effect.void;
      self.holding = false;
      return self.mutex.withPermits(1)(self.pump()).pipe(Effect.ignore);
    })));
  }

  /**
   * Wait until every record logged so far is summarized, or `COMPACTION.turnWaitMs` passes: then the
   * turn goes on with the view as it stands, unbuilt lines shown as not summarized yet (ADR-0072).
   */
  awaitSummarized() {
    const self = this;
    const T = this.T;
    return cutLoose(this.untilSummarized(T), COMPACTION.turnWaitMs, () => Effect.gen(function* () {
      if (self.queue.waitDone(T)) return;
      const message = `UniiChat went on after waiting ${Math.round(COMPACTION.turnWaitMs / 1000)}s for summaries (${self.queue.inFlight.size} running, ${self.queue.failedNodes.size} failed); the view shows the rest as not summarized yet`;
      self.lastError = message;
      yield* Effect.logWarning(message);
    }));
  }

  private untilSummarized(T: number) {
    const self = this;
    return Effect.gen(function* () {
      let delay = 1000;
      yield* self.mutex.withPermits(1)(self.pump());
      // A closed chat never finishes; its caller gets the view as it stands.
      while (!self.closed && !self.queue.waitDone(T)) {
        const next = self.changed;
        if (self.queue.failedNodes.size) {
          const until = (yield* Effect.clockWith((clock) => clock.currentTimeMillis)) + delay;
          while (!self.queue.waitDone(T) && self.queue.failedNodes.size) {
            const notification = self.changed;
            const remaining = until - (yield* Effect.clockWith((clock) => clock.currentTimeMillis));
            if (remaining <= 0) break;
            yield* Effect.raceFirst(Effect.sleep(remaining), Deferred.await(notification));
          }
          if (self.queue.waitDone(T)) return;
          if (!self.queue.failedNodes.size) continue;
          delay = Math.min(delay * 2, 30000);
          yield* self.mutex.withPermits(1)(Effect.gen(function* () {
            self.queue.retryFailed();
            yield* self.pump();
          }));
        } else {
          yield* Deferred.await(next);
        }
      }
    });
  }

  renderView() {
    return view.blocks(this.chat.lines.map((ref) => view.renderLine(ref, this.lookup(...ref))));
  }

  zoom(id: number | string, n?: number): Effect.Effect<ToolResult, ChatError | StoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (typeof id === "string") {
        const records = self.agents.get(id);
        if (!records) return yield* Effect.fail(new ChatError({ message: `Unknown agent: ${id}` }));
        return { text: records.map((rec) => `${rec.i}|${rec.kind}: ${rec.text}`).join("\n") };
      }
      const ref = n === undefined ? undefined : tree.parseZoom(n, id);
      if (!ref || tree.last(...ref) >= self.T) {
        const roots = tree.roots(self.T).map((root) => tree.name(...root)).join(", ");
        return yield* Effect.fail(new ChatError({ message: `No line ${id}+${n ?? "?"}: n is a power of 2, id a multiple of n, inside the chat. The tree's roots: ${roots || "none"}.` }));
      }
      if (n !== 1) return { text: tree.children(ref).map((child) => view.renderLine(child, self.lookup(...child))).join("\n") };
      const rec = self.records.get(id)!;
      const files: { mime: string; data: Uint8Array }[] = [];
      for (const match of rec.text.matchAll(/^\[file: .* (\S+) → (files\/[^\]\n]+)\]$/gm)) {
        files.push({ mime: match[1]!, data: yield* self.store.readFile(match[2]!) });
      }
      return { text: `${rec.kind}: ${rec.text}`, ...(files.length ? { files } : {}) };
    });
  }

  date(id: number): Effect.Effect<ToolResult, ChatError> {
    return Effect.suspend(() => {
      const rec = Number.isSafeInteger(id) ? this.records.get(id) : undefined;
      return rec ? Effect.succeed({ text: record.formatDate(new Date(rec.date).getTime()) }) : Effect.fail(new ChatError({ message: `Unknown message: ${id}` }));
    });
  }

  agentName(childSessionID: string, agentType: string): string {
    const existing = this.names.get(childSessionID);
    if (existing) return existing;
    const recovered = [...this.agents].find(([, records]) => records[0]?.src.startsWith(`${childSessionID}:`));
    const prefix = `${agentType}-`;
    let n = 1 + [...this.agents.keys()].filter((name) => name.startsWith(prefix)).length;
    while (this.agents.has(`${prefix}${n}`)) n++;
    const name = recovered?.[0] ?? `${prefix}${n}`;
    this.names.set(childSessionID, name);
    if (!this.agents.has(name)) {
      this.agents.set(name, []);
      this.agentSrc.set(name, new Map());
    }
    return name;
  }

  logAgent(name: string, items: readonly Item[]) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      yield* self.live();
      if (!self.agents.has(name)) return yield* Effect.fail(new ChatError({ message: `Unknown agent: ${name}` }));
      const records = self.agents.get(name)!;
      const src = self.agentSrc.get(name)!;
      for (const item of items) {
        if (item.kind === "echo" && src.has(item.src)) continue;
        for (const page of yield* self.pages(item, src, name)) {
          if (src.has(page.src)) continue;
          const rec = { ...page, i: records.length };
          yield* self.store.appendAgent(name, rec);
          records.push(rec);
          src.set(rec.src, rec.i);
        }
      }
    }).pipe(Effect.uninterruptible));
  }

  setSystem(text: string) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      yield* self.live();
      yield* self.store.saveSystem(text);
      self.systemText = text;
      yield* self.pump();
      yield* self.notify();
    }).pipe(Effect.uninterruptible));
  }

  system() { return this.systemText; }

  setTools(snapshot: compactor.Input["tools"]) {
    const self = this;
    return this.mutex.withPermits(1)(Effect.gen(function* () {
      self.tools = structuredClone(snapshot);
      yield* self.pump();
      yield* self.notify();
    }).pipe(Effect.uninterruptible));
  }

  hasTools() { return this.tools !== undefined; }

  status() {
    return {
      T: this.T, viewBytes: this.chat.size, compViewBytes: this.comp.size, lines: this.chat.lines.length,
      inFlight: this.queue.inFlight.size, pending: this.pending,
      failed: this.queue.failedNodes.size,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
      ...(this.last === undefined ? {} : { last: { ...this.last } }), total: { ...this.total },
    };
  }
}

// One chat per session in the whole process, across copies of this module. OpenCode loads a new copy
// on a package update or config reload, and a chat opened by an older copy keeps building summaries
// in the background with the older code. So the newest copy takes the chat over: it closes the
// older copy's Chat and opens the chat again from the store. Only plain promises cross copies, since
// each copy may bring its own Effect. Copies before v0.2.7 do not take part (ADR-0068).
interface Entry {
  readonly copy: number;
  /** Settles once the chat is closed and no longer writes. */
  readonly close: () => Promise<void>;
}
interface Shared { copies: number; readonly chats: Map<string, Entry> }
const SHARED = Symbol.for("opencode-uniichat.chats.v1");
const shared = (globalThis as { [SHARED]?: Shared })[SHARED] ??= { copies: 0, chats: new Map() };
const COPY = ++shared.copies;
const local = new Map<string, Deferred.Deferred<Chat, StoreError | ChatError>>();

/**
 * Replace the session's chat with a store published by `publish` (a fork taking over its source's
 * memory, ADR-0071). The registry entry is reserved before anything else runs, so a concurrent `get`
 * waits for the new chat instead of opening the old store; an open chat is closed first. If
 * publishing fails, the entry is released and the next `get` opens the store as it is.
 */
export function replace(sessionID: string, deps: Deps, publish: Effect.Effect<void, StoreError>, dir = chatDir(sessionID)): Effect.Effect<Chat, StoreError | ChatError> {
  return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const entry = shared.chats.get(sessionID);
    if (entry && entry.copy > COPY) {
      return yield* Effect.fail(new ChatError({ message: `UniiChat was updated in this process; chat ${sessionID} is served by the newer copy.` }));
    }
    const loaded = Deferred.makeUnsafe<Chat, StoreError | ChatError>();
    const mine: Entry = {
      copy: COPY,
      close: () => Effect.runPromise(Deferred.await(loaded).pipe(Effect.flatMap((chat) => chat.close()), Effect.ignore)),
    };
    local.set(sessionID, loaded);
    shared.chats.set(sessionID, mine);
    yield* Effect.forkDetach(Deferred.complete(loaded, Effect.gen(function* () {
      if (entry) yield* Effect.promise(() => entry.close().catch(() => undefined));
      yield* publish;
      return yield* Chat.open(dir, deps);
    }).pipe(Effect.tapError(() => Effect.sync(() => {
      if (shared.chats.get(sessionID) === mine) shared.chats.delete(sessionID);
      if (local.get(sessionID) === loaded) local.delete(sessionID);
    })))));
    return yield* restore(Deferred.await(loaded));
  }));
}

export function get(sessionID: string, deps: Deps, dir = chatDir(sessionID)): Effect.Effect<Chat, StoreError | ChatError> {
  return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const entry = shared.chats.get(sessionID);
    const mine = local.get(sessionID);
    if (entry?.copy === COPY && mine) return yield* restore(Deferred.await(mine));
    if (entry && entry.copy > COPY) {
      return yield* Effect.fail(new ChatError({ message: `UniiChat was updated in this process; chat ${sessionID} is served by the newer copy.` }));
    }
    const loaded = Deferred.makeUnsafe<Chat, StoreError | ChatError>();
    local.set(sessionID, loaded);
    // Registered before any yield, so a concurrent get of this copy waits for this open.
    shared.chats.set(sessionID, {
      copy: COPY,
      close: () => Effect.runPromise(Deferred.await(loaded).pipe(Effect.flatMap((chat) => chat.close()), Effect.ignore)),
    });
    if (entry) yield* Effect.logInfo(`UniiChat chat ${sessionID} taken over from an older copy by instance ${deps.owner ?? "?"}`);
    else if (deps.owner) yield* Effect.logInfo(`UniiChat chat ${sessionID} opened by instance ${deps.owner}`);
    yield* Effect.forkDetach(Deferred.complete(loaded, Effect.gen(function* () {
      // The older chat's last write lands before the store is read again.
      if (entry) yield* Effect.promise(() => entry.close().catch(() => undefined));
      return yield* Chat.open(dir, deps);
    })));
    return yield* restore(Deferred.await(loaded));
  }));
}
