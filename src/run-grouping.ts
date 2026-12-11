/**
 * Folding adjacent low-noise rows into one summary (the `groupToolRuns` setting).
 *
 * WHY THIS STATE EXISTS AT ALL
 * ---------------------------
 * Each tool row is an independent transcript entry that knows nothing about its
 * neighbours, but folding is a question about NEIGHBOURS. Their renderers are
 * constructed in transcript order, so recording that order here lets every row
 * decide AT RENDER TIME whether it is hidden, unchanged, or the visible tail of a
 * folded run. That is what makes a settings toggle re-fold existing history with
 * no core rebuild and no core patch.
 */

import type { Config } from "./config.ts";
import type { Count, Painter, Row, RunSummary } from "./row.ts";

export type Outcome = "success" | "failure" | "pending";

/** "other" = visible in the transcript but not ours to fold (user message, excluded tool card). */
type EntryKind = "tool" | "thinking" | "prose" | "other";

type Entry = {
  id: string;
  name: string;
  outcome: Outcome;
  kind: EntryKind;
  cycle: number;
  /** The user expanded this row (Ctrl+O), so it must stay visible. */
  expanded: boolean;
  /** False for rows that are never folded, e.g. assistant prose. */
  foldable: boolean;
  /** A tool call that just finished and keeps its running view for a few seconds (`toolLingerSeconds`). */
  lingering: boolean;
};

type Cycle = { startedAt: number; settledAt?: number };

/** "show" keeps the row as-is, "hide" draws nothing, a summary folds a whole run. */
export type RowView = "show" | "hide" | RunSummary;
type ActivityState = "show" | "hide" | "summary";
/** A run the user opened. Every member id maps to the same object. */
type OpenRun = { members: Entry[]; activity: boolean };
type ViewCache = {
  key: string;
  activity: Map<string, ActivityState>;
  grouped: Map<string, RowView>;
  actions: Map<number, RunSummary>;
};

export class RunGrouping {
  private config: Config;
  private entries: Entry[] = [];
  private byId = new Map<string, Entry>();
  private ownerIds = new WeakMap<object, number>();
  private ownerEntries = new WeakMap<object, Set<string>>();
  /** Message identity per owner. Rebuilt components of one message share it, so they share entries. */
  private messageKeys = new WeakMap<object, string>();
  private nextOwnerId = 1;
  private cycle = 0;
  private cycles = new Map<number, Cycle>();
  private agentActive = false;
  /** Rows the user opened out of a summary by clicking it. They stay out of folds until `close()`. */
  private opened = new Map<string, OpenRun>();
  private version = 0;
  private cache?: ViewCache;

  constructor(config: Config) {
    this.config = config;
  }

  get enabled(): boolean {
    return this.config.get("groupToolRuns");
  }

  /** Start/finish one user-prompt agent cycle without discarding old transcript state. */
  agentStarted(now = Date.now()): void {
    // Replay leaves `cycle` pointing at the next empty slot. A subsequent live
    // interaction can use it directly; consecutive live interactions advance.
    if (this.entries.some((entry) => entry.cycle === this.cycle)) this.cycle++;
    this.cycles.set(this.cycle, { startedAt: now });
    this.agentActive = true;
    this.invalidateViews();
  }

  agentSettled(now = Date.now()): void {
    const cycle = this.cycles.get(this.cycle);
    if (cycle) cycle.settledAt = now;
    this.agentActive = false;
  }

  /** Record the current row state. Re-renders update one stable entry in place. */
  observe(
    id: string,
    name: string,
    outcome: Outcome,
    expanded: boolean,
    foldable = true,
    kind: EntryKind = "tool",
    lingering = false,
  ): void {
    const existing = this.byId.get(id);
    if (!existing) {
      const entry: Entry = { id, name, outcome, kind, cycle: this.cycle, expanded, foldable, lingering };
      this.byId.set(id, entry);
      this.entries.push(entry);
      this.invalidateViews();
      return;
    }
    if (
      existing.name === name &&
      existing.outcome === outcome &&
      existing.expanded === expanded &&
      existing.foldable === foldable &&
      existing.kind === kind &&
      existing.lingering === lingering
    ) return;
    existing.name = name;
    existing.outcome = outcome;
    existing.expanded = expanded;
    existing.foldable = foldable;
    existing.kind = kind;
    existing.lingering = lingering;
    this.invalidateViews();
  }

  /**
   * Record something visible that we never fold or draw (a user message, an
   * excluded tool card). It only exists to cut runs, so no summary jumps over it.
   */
  observeBarrier(id: string): void {
    this.observe(id, "other", "success", false, false, "other");
  }

  /** Observe a thinking block by its message identity and local run index. */
  observeThinking(owner: object, runIndex: number, done: boolean, expanded: boolean, timestamp?: number): void {
    this.identify(owner, timestamp);
    const id = this.thinkingId(owner, runIndex);
    this.rememberOwnerEntry(owner, id);
    this.observe(id, "think", done ? "success" : "pending", expanded, true, "thinking");
  }

  /** Record prose and return its stable id. `stopReason=stop` marks a final answer. */
  observeProse(
    owner: object,
    contentIndex: number,
    signal: {
      stopReason?: string;
      streaming?: boolean;
      timestamp?: number;
    } = {},
  ): string {
    this.identify(owner, signal.timestamp);
    const id = `prose:${this.messageKey(owner)}:${contentIndex}`;
    const isNew = !this.byId.has(id);
    const timestamp = signal.timestamp ?? Date.now();
    if (!this.cycles.has(this.cycle)) {
      this.cycles.set(this.cycle, { startedAt: timestamp });
    }
    this.rememberOwnerEntry(owner, id);
    this.observe(id, "prose", "pending", false, false, "prose");

    const isFinal = signal.stopReason === "stop";
    // session replay has no agent_start/agent_settled events. A newly observed,
    // finalized answer is therefore the only reliable boundary between old user
    // interactions. Advance AFTER assigning the answer so it remains the latest
    // prose of its own cycle; stable ids prevent re-renders from advancing twice.
    if (!this.agentActive && isNew && isFinal && !signal.streaming) {
      this.cycles.get(this.byId.get(id)!.cycle)!.settledAt = timestamp;
      this.cycle++;
    }
    return id;
  }

  /**
   * `undefined` keeps native prose, `null` hides it, and a Row replaces all
   * earlier prose. This is resolved on every render, so a newly streamed block
   * immediately moves the summary forward without rebuilding old components.
   */
  proseView(id: string, painter: Painter, now = Date.now()): Row | null | undefined {
    const entry = this.byId.get(id);
    const state = this.activityState(entry);
    if (state === "show") return undefined;
    if (state === "hide") return null;
    return this.activitySummary(entry!, painter, now);
  }

  /** True when this row owns the single folded-activity replacement. */
  isActivitySummary(id: string): boolean {
    return this.activityState(this.byId.get(id)) === "summary";
  }

  /** Let the host component remove spacer-only output or normalize its summary gap. */
  activityMessageView(owner: object): "normal" | "hidden" | "summary" {
    const ids = this.ownerEntries.get(owner);
    if (!ids) return "normal";
    const states = [...ids].map((id) => this.activityState(this.byId.get(id)));
    if (states.includes("summary")) return "summary";
    return states.length > 0 && states.every((state) => state === "hide") ? "hidden" : "normal";
  }

  thinkingId(owner: object, runIndex: number): string {
    return `think:${this.messageKey(owner)}:${runIndex}`;
  }

  /** Hide a message's leading spacer only when every one of its rows is hidden. */
  showsMessageSpacer(owner: object): boolean {
    const entries = this.ownerEntries.get(owner);
    return !entries || [...entries].some((id) => {
      const entry = this.byId.get(id);
      const activity = this.activityState(entry);
      // A summary row draws its own compact line; unlike native prose it does
      // not need the AssistantMessageComponent's leading blank spacer.
      if (activity !== "show") return false;
      return entry?.kind === "prose" || this.view(id) !== "hide";
    });
  }

  /**
   * The single translation from grouping state to something drawable: the row's
   * own appearance, nothing at all, or the folded run summary.
   *
   * Every feature routes through here, so fold semantics live in exactly one
   * place. `base` is a thunk so an unfolded row is only painted when needed.
   */
  rowFor(id: string, painter: Painter, base: () => Row): Row | null {
    const entry = this.byId.get(id);
    const activity = this.activityState(entry);
    if (activity === "hide") return null;
    if (activity === "summary") return this.activitySummary(entry!, painter);

    const view = this.view(id);
    if (view === "show") return entry ? this.withHeader(entry, base(), painter) : base();
    if (view === "hide") return null;
    return painter.summary(view);
  }

  /**
   * Open the summary this row draws back into separate rows, after a click.
   *
   * Needed because the summary is drawn by ONE member (the tail) and the others
   * draw zero lines: Pi's own click handler would expand only the tail.
   * Returns false when the row draws no summary, so Pi's click still applies.
   */
  open(id: string): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { activity, grouped } = this.views();
    const members = [entry];
    const isActivity = activity.get(id) === "summary";
    if (isActivity) {
      members.unshift(...this.entries.filter((e) => e.cycle === entry.cycle && activity.get(e.id) === "hide"));
    } else if (typeof grouped.get(id) === "object") {
      // A run's hidden members are the contiguous "hide" rows before its tail.
      for (let i = this.entries.indexOf(entry) - 1; i >= 0 && grouped.get(this.entries[i].id) === "hide"; i--) {
        members.unshift(this.entries[i]);
      }
    } else {
      return false;
    }
    const run: OpenRun = { members, activity: isActivity };
    for (const member of members) this.opened.set(member.id, run);
    this.invalidateViews();
    return true;
  }

  /**
   * Fold an opened run back, after a click on its header. `CompactLine` reports
   * `onHeader` only for a row that drew the header, so `id` is that row.
   */
  close(id: string): boolean {
    const run = this.opened.get(id);
    if (!run) return false;
    for (const member of run.members) this.opened.delete(member.id);
    this.invalidateViews();
    return true;
  }

  /** The click handler of a row drawn by `CompactLine`: header folds back, anything else opens. */
  click(id: string, onHeader: boolean): boolean {
    return onHeader ? this.close(id) : this.open(id);
  }

  /** The header of an opened run, on its first member only, while the fold that made it is on. */
  headerFor(id: string, painter: Painter): Row | undefined {
    const entry = this.byId.get(id);
    const run = this.opened.get(id);
    if (!entry || !run || run.members[0].id !== id || !(run.activity ? this.config.get("foldIntermediateActivity") : this.enabled)) {
      return undefined;
    }
    return painter.header();
  }

  private withHeader(entry: Entry, row: Row, painter: Painter): Row {
    const header = this.headerFor(entry.id, painter);
    return header ? { ...row, header } : row;
  }

  view(id: string): RowView {
    return this.views().grouped.get(id) ?? "show";
  }

  /** Collapse every collapsible row before the latest prose into ONE activity summary. */
  private activityState(entry: Entry | undefined): ActivityState {
    return entry ? (this.views().activity.get(entry.id) ?? "show") : "show";
  }

  /** The `activitySummary` mode decides what a folded activity run shows. */
  private activitySummary(entry: Entry, painter: Painter, now = Date.now()): Row {
    const actions = this.views().actions.get(entry.cycle);
    if (this.config.get("activitySummary") === "tools" && actions) return painter.summary(actions);
    const cycle = this.cycles.get(entry.cycle);
    const elapsed = Math.max(0, (cycle?.settledAt ?? now) - (cycle?.startedAt ?? now));
    return painter.labeled({ label: "Worked", details: `for ${formatDuration(elapsed)}` });
  }

  private views(): ViewCache {
    const key = [
      this.version,
      this.config.get("groupToolRuns"),
      this.config.get("thinkingAsToolCall"),
      this.config.get("foldIntermediateActivity"),
      this.config.get("keepActiveToolsExpanded"),
      this.config.get("foldEarlierTurnsOnly"),
    ].join(":");
    if (this.cache?.key === key) return this.cache;

    const activity = new Map<string, ActivityState>();
    const grouped = new Map<string, RowView>();
    const actions = new Map<number, RunSummary>();

    if (this.enabled) {
      for (let first = 0; first < this.entries.length;) {
        if (!this.foldable(this.entries[first])) {
          first++;
          continue;
        }
        let last = first + 1;
        // A new agent cycle (user prompt) also cuts the run.
        while (
          last < this.entries.length &&
          this.foldable(this.entries[last]) &&
          this.entries[last].cycle === this.entries[first].cycle
        ) last++;
        if (last - first > 1) {
          for (let index = first; index < last - 1; index++) grouped.set(this.entries[index].id, "hide");
          grouped.set(this.entries[last - 1].id, summarize(this.entries.slice(first, last)));
        }
        first = last;
      }
    }

    if (this.config.get("foldIntermediateActivity")) {
      const byCycle = new Map<number, Entry[]>();
      for (const entry of this.entries) {
        const entries = byCycle.get(entry.cycle) ?? [];
        entries.push(entry);
        byCycle.set(entry.cycle, entries);
      }
      // With `foldEarlierTurnsOnly`, the latest turn (the newest cycle that has
      // entries) stays open until the next prompt's first row starts a new one.
      const latest = this.config.get("foldEarlierTurnsOnly") ? Math.max(...byCycle.keys()) : undefined;
      for (const [cycleId, entries] of byCycle) {
        if (cycleId === latest) continue;
        const prose = entries.filter((entry) => entry.kind === "prose");
        if (prose.length < 2) continue;

        const beforeLatest = entries.slice(0, entries.indexOf(prose.at(-1)!));
        // A cycle of consecutive prose only (no tool, no thinking) has nothing to fold.
        if (!beforeLatest.some(isAction)) continue;
        const collapsible = beforeLatest.filter((entry) => this.activityFoldable(entry));
        for (let index = 0; index < collapsible.length - 1; index++) {
          activity.set(collapsible[index].id, "hide");
        }
        const tail = collapsible.at(-1);
        if (tail) activity.set(tail.id, "summary");
        const actionEntries = beforeLatest.filter(isAction);
        if (actionEntries.length > 0) actions.set(cycleId, summarize(actionEntries));
      }
    }

    return (this.cache = { key, activity, grouped, actions });
  }

  private invalidateViews(): void {
    this.version++;
    this.cache = undefined;
  }

  private activityFoldable(entry: Entry): boolean {
    if (entry.kind === "other") return false;
    if (entry.expanded || this.opened.has(entry.id)) return false;
    if (this.keptActive(entry)) return false;
    return true;
  }

  private foldable(entry: Entry | undefined): boolean {
    if (!entry?.foldable || entry.expanded || this.opened.has(entry.id)) return false;
    if (entry.kind === "thinking" && !this.config.get("thinkingAsToolCall")) return false;
    if (this.keptActive(entry)) return false;
    return true;
  }

  /** A running (or just-finished, lingering) TOOL call that `keepActiveToolsExpanded` keeps out of folds. */
  private keptActive(entry: Entry): boolean {
    if (entry.kind !== "tool") return false;
    return (entry.outcome === "pending" || entry.lingering) && this.config.get("keepActiveToolsExpanded") !== false;
  }

  private rememberOwnerEntry(owner: object, entryId: string): void {
    let entries = this.ownerEntries.get(owner);
    if (!entries) {
      entries = new Set();
      this.ownerEntries.set(owner, entries);
    }
    entries.add(entryId);
  }

  /**
   * Ids follow the MESSAGE, not the component: Pi builds new components for the
   * same messages on every rebuild (Ctrl+T, tree navigation), and ids tied to
   * the dropped components would leave ghost entries counted in summaries.
   * `timestamp` is set once when a message starts streaming and never changes.
   */
  private identify(owner: object, timestamp?: number): void {
    if (timestamp !== undefined) this.messageKeys.set(owner, `t${timestamp}`);
  }

  private messageKey(owner: object): string {
    return this.messageKeys.get(owner) ?? `o${this.ownerId(owner)}`;
  }

  private ownerId(owner: object): number {
    let id = this.ownerIds.get(owner);
    if (id === undefined) {
      id = this.nextOwnerId++;
      this.ownerIds.set(owner, id);
    }
    return id;
  }
}

/** A tool or thinking row: what a "Worked for" fold and its tool counts are made of. */
const isAction = (entry: Entry) => entry.kind === "tool" || entry.kind === "thinking";

/** Group a run's entries by outcome, each in first-seen order. */
export function summarize(run: Entry[]): RunSummary {
  const named = (outcome: Outcome) =>
    countNames(run.filter((entry) => entry.outcome === outcome).map((entry) => entry.name));
  return { done: named("success"), failed: named("failure"), running: named("pending") };
}

/** Compact elapsed time: 3s, 2m 7s, 1h 4m. */
export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Count names in first-seen order: read, edit, read → read ×2, edit ×1. */
export function countNames(names: string[]): Count[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}
