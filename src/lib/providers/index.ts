import { copilotProvider } from "./copilot";
import { claudeProvider } from "./claude";
import { codexProvider } from "./codex";
import { vscodeProvider } from "./vscode";
import { coworkProvider } from "./cowork";
import { opencodeProvider } from "./opencode";
import { hexagonProvider } from "./hexagon";
import { hermesProvider } from "./hermes";
import { geminiProvider } from "./gemini";
import { cursorProvider } from "./cursor";
import {
  analyzeTokenUsage,
  computeSessionStats,
  toolOutputResults,
  type ToolOutputMatch,
} from "./analysis";
import {
  priceBucket,
  priceBuckets,
  priceEvents,
  priceKeyOf,
  resendRate,
  writeRate,
} from "./pricing";
import { CHARS_PER_TOKEN } from "@/lib/tool-names";
import { settleHealth } from "./health";
import { findGitRoot, hostPath, ON_HOST, tildePath } from "./fs-utils";
import { isRunning } from "@/lib/session-state";
import { firstLine } from "@/lib/format";
import path from "path";
import { ACTIVITY_SLOT_MS } from "./types";
import type {
  ActivitySlot,
  AgentEvent,
  AnalyticsSession,
  LogFile,
  ProviderId,
  ProviderInfo,
  SessionDetail,
  SessionMeta,
  SessionProvider,
  ToolResultRecord,
  ToolResultSession,
  ToolResultsResponse,
  UsageSlice,
} from "./types";

export * from "./types";

/** Registration order is the display order in the UI. */
export const PROVIDERS: SessionProvider[] = [
  copilotProvider,
  vscodeProvider,
  claudeProvider,
  coworkProvider,
  codexProvider,
  opencodeProvider,
  hexagonProvider,
  hermesProvider,
  geminiProvider,
  cursorProvider,
];

export function isProviderId(value: string): value is ProviderId {
  return PROVIDERS.some((p) => p.info.id === value);
}

export function getProvider(id: string): SessionProvider | null {
  return PROVIDERS.find((p) => p.info.id === id) ?? null;
}

function byRecency(a: SessionMeta, b: SessionMeta) {
  const at = Date.parse(a.updated_at ?? a.created_at ?? "0") || 0;
  const bt = Date.parse(b.updated_at ?? b.created_at ?? "0") || 0;
  return bt - at;
}

/** Sessions of every available provider, as the adapters cached them. */
function rawSessions(): SessionMeta[] {
  const sessions: SessionMeta[] = [];
  for (const provider of PROVIDERS) {
    if (!provider.isAvailable()) continue;
    try {
      sessions.push(...provider.listSessions());
    } catch {
      // A broken transcript directory should not take down the whole list.
    }
  }
  return sessions;
}

/**
 * The Codex app starts each chat that has no project in a fresh dated folder
 * (`…/Codex/2026-07-25/some-slug`). Captures the folder they all live under.
 */
const CODEX_SCRATCH = /^(.*[\\/]Codex)[\\/]\d{4}-\d{2}-\d{2}[\\/][^\\/]+[\\/]?$/;

const segments = (source: string) => source.split(/[\\/]/).filter(Boolean);

type ProjectFields = Pick<SessionMeta, "project" | "projectPath">;

/**
 * Works out which project each session belongs to. Sessions started anywhere
 * inside one repository, or in one of its worktrees, share a project; outside
 * a repository the working directory is the project, except that Codex's
 * throwaway chat folders count as one. Two folders with the same name are told
 * apart by their parent folder.
 */
function projectResolver(sessions: SessionMeta[]): (meta: SessionMeta) => ProjectFields {
  // Lets a session whose checkout is gone join the others from its repository.
  const repoRoots = new Map<string, string>();
  for (const meta of sessions) {
    const root = meta.cwd && meta.repository ? findGitRoot(meta.cwd) : null;
    if (root && meta.repository) repoRoots.set(meta.repository, root);
  }
  const sourceOf = (meta: SessionMeta) =>
    (meta.cwd && findGitRoot(meta.cwd)) ||
    (meta.repository && repoRoots.get(meta.repository)) ||
    (meta.provider === "codex" && meta.cwd?.match(CODEX_SCRATCH)?.[1]) ||
    meta.cwd ||
    meta.repository ||
    // Cowork sessions the user gave no folder to run in a throwaway sandbox.
    (meta.provider === "cowork" && "Cowork") ||
    "unknown";

  const sourcesByName = new Map<string, Set<string>>();
  for (const meta of sessions) {
    const source = sourceOf(meta);
    const name = segments(source).pop() ?? source;
    let sources = sourcesByName.get(name);
    if (!sources) sourcesByName.set(name, (sources = new Set()));
    sources.add(source);
  }

  return (meta) => {
    const source = sourceOf(meta);
    const parts = segments(source);
    const name = parts[parts.length - 1] ?? source;
    const ambiguous = (sourcesByName.get(name)?.size ?? 0) > 1;
    return {
      project: ambiguous ? parts.slice(-2).join("/") : name,
      // A bare repository or agent name is not a place on disk.
      projectPath: path.isAbsolute(source) ? tildePath(source) : undefined,
    };
  };
}

/**
 * Swaps the cached usage buckets for a cost priced against the current table,
 * so a price change shows up without re-parsing any transcript. The activity
 * slots are dropped too: only the analytics endpoint ships them.
 * Health is settled here for the same reason: whether the session is still
 * running depends on when it is read.
 */
function forList(session: SessionMeta, project: ProjectFields): SessionMeta {
  const meta = {
    ...session,
    ...project,
    health: settleHealth(session.health, isRunning(session.updated_at)),
  };
  delete meta.usage;
  delete meta.inheritedUsage;
  delete meta.activity;
  const inherited = priceBuckets(session.inheritedUsage);
  if (inherited) meta.inheritedCostUSD = inherited.totalUSD;
  const cost = priceBuckets(session.usage);
  if (!cost) return meta;
  return {
    ...meta,
    estimatedCostUSD: cost.totalUSD,
    unpricedModels: cost.unpricedModels.length > 0 ? cost.unpricedModels : undefined,
  };
}

/** Sessions from one provider, or from every available provider, newest first. */
export function listSessions(providerId?: string): SessionMeta[] {
  // Projects are named against every provider's sessions, so a name means the
  // same thing whichever provider is asked for.
  const all = rawSessions();
  const projectOf = projectResolver(all);
  return all
    .filter((s) => !providerId || s.provider === providerId)
    .map((s) => forList(s, projectOf(s)))
    .sort(byRecency);
}

/** The session's activity and usage with each slot priced at today's table. */
function pricedActivity(
  meta: SessionMeta,
): Pick<AnalyticsSession, "activity" | "usage" | "unpricedModels" | "priceKeys" | "customPriced"> {
  const slots = new Map<number, ActivitySlot>();
  for (const slot of meta.activity ?? []) slots.set(slot.t, { ...slot });
  const slices = new Map<string, UsageSlice>();
  const unpriced = new Set<string>();
  const priceKeys: Record<string, string> = {};
  const custom = new Set<string>();
  // Priced lines per slot, for the rate its requests re-sent tool output at.
  const slotLines = new Map<number, ReturnType<typeof priceBucket>["lines"]>();
  for (const bucket of meta.usage ?? []) {
    const model = bucket.model ?? "unknown";
    const { cost, lines } = priceBucket(bucket);
    if (bucket.model && !(model in priceKeys)) {
      const { key, custom: isCustom } = priceKeyOf(model);
      priceKeys[model] = key;
      if (isCustom) custom.add(model);
    }
    if (cost === null) unpriced.add(model);
    // Usage without a timestamp cannot be placed on a day, so it is left out.
    const slot = bucket.t === undefined ? undefined : slots.get(bucket.t);
    if (!slot) continue;
    if (cost !== null) slot.costUSD = (slot.costUSD ?? 0) + cost;
    slotLines.set(slot.t, [...(slotLines.get(slot.t) ?? []), ...lines]);

    // Speed tiers of one model share a slice: the usage page groups by model.
    const key = `${slot.t}|${model}`;
    let slice = slices.get(key);
    if (!slice) {
      slice = {
        t: slot.t,
        model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUSD: cost === null ? null : 0,
        lines: [],
      };
      slices.set(key, slice);
    }
    for (const line of lines) {
      const same = slice.lines!.find((l) => l.kind === line.kind && l.rate === line.rate);
      if (same) same.tokens += line.tokens;
      else slice.lines!.push({ kind: line.kind, tokens: line.tokens, rate: line.rate });
    }
    slice.inputTokens += bucket.inputTokens;
    slice.outputTokens += bucket.outputTokens;
    slice.cacheReadTokens += bucket.cacheReadTokens ?? 0;
    slice.cacheWriteTokens += (bucket.cacheWriteTokens ?? 0) + (bucket.cacheWrite1hTokens ?? 0);
    if (cost !== null) slice.costUSD = (slice.costUSD ?? 0) + cost;
  }
  for (const slot of slots.values()) {
    if (!slot.toolOutput) continue;
    const lines = slotLines.get(slot.t) ?? [];
    const resend = resendRate(lines);
    const write = writeRate(lines);
    const carried: Record<string, number> = {};
    const input: Record<string, number> = {};
    // A shell tool's commands are keyed `tool\ncommand`, as analytics reads them.
    const tallies = Object.entries(slot.toolOutput).flatMap(([key, tally]) => [
      [key, tally] as const,
      ...Object.entries(tally.commands ?? {}).map(([sig, c]) => [`${key}\n${sig}`, c] as const),
    ]);
    for (const [key, tally] of tallies) {
      if (resend !== null && tally.carried > 0) carried[key] = tally.carried * resend;
      if (write !== null && tally.inputChars > 0) {
        input[key] = (tally.inputChars / CHARS_PER_TOKEN) * write;
      }
    }
    if (Object.keys(carried).length > 0) slot.toolCarriedUSD = carried;
    if (Object.keys(input).length > 0) slot.toolInputUSD = input;
  }
  return {
    activity: [...slots.values()],
    usage: [...slices.values()],
    unpricedModels: unpriced.size > 0 ? [...unpriced] : undefined,
    priceKeys,
    customPriced: custom.size > 0 ? [...custom] : undefined,
  };
}

/** Every session reduced to what the analytics dashboard aggregates. */
export function listAnalyticsSessions(): AnalyticsSession[] {
  const all = rawSessions();
  const projectOf = projectResolver(all);
  return all
    .filter((meta) => meta.activity && meta.activity.length > 0)
    .map((meta) => ({
      provider: meta.provider,
      id: meta.id,
      label: meta.title ?? firstLine(meta.name) ?? meta.id,
      project: projectOf(meta).project ?? "unknown",
      model: meta.model,
      health: settleHealth(meta.health, isRunning(meta.updated_at)),
      ...pricedActivity(meta),
    }));
}

/** What a Tool output drill-down asks for: one row, under the dashboard's filters. */
export interface ToolResultsQuery extends ToolOutputMatch {
  /** Epoch milliseconds the range starts at; null for all time. */
  from: number | null;
  provider: string;
  project: string;
  model: string;
  /** Results to list; the totals and sessions always cover all of them. */
  limit: number;
  /** Only this session's results. */
  session?: { provider: string; id: string };
}

/** Whether a slot holds output for the row the query names. */
function slotMatches(slot: ActivitySlot, query: ToolResultsQuery): boolean {
  for (const [key, tally] of Object.entries(slot.toolOutput ?? {})) {
    if (key !== query.tool && !key.startsWith(`${query.tool}__`)) continue;
    if (query.command === undefined ? tally.results > 0 : tally.commands?.[query.command]?.results)
      return true;
  }
  return false;
}

/**
 * Every result behind one Tool output row. The cached activity slots pick the
 * sessions worth reading, so only transcripts that hold a match are parsed.
 */
export function listToolResults(query: ToolResultsQuery): ToolResultsResponse {
  const all = rawSessions();
  const projectOf = projectResolver(all);
  // Slots start on a 15-minute boundary; one that began before `from` may still hold matches.
  const earliest = query.from === null ? null : query.from - ACTIVITY_SLOT_MS;
  const sessions: ToolResultSession[] = [];
  const results: ToolResultsResponse["results"] = [];

  for (const meta of all) {
    if (query.provider !== "all" && meta.provider !== query.provider) continue;
    if (query.session && (meta.provider !== query.session.provider || meta.id !== query.session.id))
      continue;
    if (query.model !== "all" && meta.model !== query.model) continue;
    const project = projectOf(meta).project ?? "unknown";
    if (query.project !== "all" && project !== query.project) continue;
    const touched = (meta.activity ?? []).some(
      (slot) => (earliest === null || slot.t >= earliest) && slotMatches(slot, query),
    );
    if (!touched) continue;

    let events: AgentEvent[];
    try {
      events = getProvider(meta.provider)?.getSession(meta.id)?.events ?? [];
    } catch {
      continue; // A transcript that no longer parses has nothing to list.
    }
    const found = toolOutputResults(events, query, query.from);
    if (found.length === 0) continue;
    const session: ToolResultSession = {
      provider: meta.provider,
      id: meta.id,
      label: meta.title ?? firstLine(meta.name) ?? meta.id,
      project,
      results: 0,
      chars: 0,
      largest: 0,
      inputChars: 0,
      inputUSD: null,
      carriedTokens: 0,
      carriedUSD: null,
    };
    for (const record of found) {
      addResult(session, record);
      results.push({ ...record, provider: meta.provider, sessionId: meta.id });
    }
    sessions.push(session);
  }

  const total = {
    sessions: sessions.length,
    results: 0,
    chars: 0,
    largest: 0,
    inputChars: 0,
    inputUSD: null,
    carriedTokens: 0,
    carriedUSD: null,
  };
  for (const record of results) addResult(total, record);
  const byCarried = (a: { carriedTokens: number; chars: number }, b: typeof a) =>
    b.carriedTokens - a.carriedTokens || b.chars - a.chars;
  return {
    total,
    sessions: sessions.sort(byCarried),
    results: results.sort(byCarried).slice(0, query.limit),
  };
}

/**
 * One tool result and the call that asked for it, for a drill-down row opened
 * in place. Null when the session or the event is gone.
 */
export function getToolResult(
  providerId: string,
  id: string,
  eventId: string,
): { result: AgentEvent; call?: AgentEvent } | null {
  const events = getProvider(providerId)?.getSession(id)?.events;
  const result = events?.find((e) => e.id === eventId);
  if (!events || !result) return null;
  const callId = result.data.toolCallId;
  const call =
    typeof callId === "string"
      ? events.find(
          (e) =>
            e.data.toolCallId === callId &&
            (e.type === "tool.execution_start" || e.type === "external_tool.requested"),
        )
      : undefined;
  return { result, ...(call ? { call } : {}) };
}

function addResult(
  into: Pick<
    ToolResultSession,
    "results" | "chars" | "largest" | "inputChars" | "inputUSD" | "carriedTokens" | "carriedUSD"
  >,
  record: ToolResultRecord,
) {
  into.results++;
  into.chars += record.chars;
  into.largest = Math.max(into.largest, record.chars);
  into.inputChars += record.inputChars;
  if (record.inputUSD !== null) into.inputUSD = (into.inputUSD ?? 0) + record.inputUSD;
  into.carriedTokens += record.carriedTokens;
  if (record.carriedUSD !== null) into.carriedUSD = (into.carriedUSD ?? 0) + record.carriedUSD;
}

export function listProviders(): ProviderInfo[] {
  return PROVIDERS.map((provider) => {
    const available = provider.isAvailable();
    let sessionCount = 0;
    if (available) {
      try {
        sessionCount = provider.listSessions().length;
      } catch {
        sessionCount = 0;
      }
    }
    return { ...provider.info, available, sessionCount };
  });
}

/** Full session detail, with stats and the token review computed centrally. */
export function getSession(providerId: string, id: string): SessionDetail | null {
  const provider = getProvider(providerId);
  if (!provider) return null;

  const detail = provider.getSession(id);
  if (!detail) return null;

  return {
    ...detail,
    storagePath: detail.storagePath && hostPath(detail.storagePath),
    revealable: ON_HOST && Boolean(detail.storagePath),
    meta: forList(detail.meta, projectResolver(rawSessions())(detail.meta)),
    cost: priceEvents(detail.events),
    stats: computeSessionStats(detail.events),
    tokenAnalysis: analyzeTokenUsage(detail.events, provider.info.id),
  };
}

/**
 * The transcript record behind an event, exactly as the agent stored it.
 * Undefined when the provider cannot look records up, null when it is gone.
 */
export function getRecord(providerId: string, id: string, source: string): unknown {
  const provider = getProvider(providerId);
  if (!provider?.getRecord) return undefined;
  return provider.getRecord(id, source) ?? null;
}

/**
 * What changes when a transcript grows, without parsing it again: the session
 * page polls this to learn when a running session has something new.
 */
export function probeSession(providerId: string, id: string): { revision: string } | null {
  const provider = getProvider(providerId);
  if (!provider) return null;
  const meta = provider.listSessions().find((s) => s.id === id);
  if (!meta) return null;
  return { revision: `${meta.updated_at ?? ""}:${meta.eventCount ?? 0}` };
}

export function listLogs(providerId?: string): (LogFile & { provider: ProviderId })[] {
  const providers = providerId
    ? [getProvider(providerId)].filter((p): p is SessionProvider => Boolean(p))
    : PROVIDERS;

  const logs: (LogFile & { provider: ProviderId })[] = [];
  for (const provider of providers) {
    if (!provider.info.supportsLogs || !provider.isAvailable()) continue;
    try {
      logs.push(
        ...provider.listLogs().map((log) => ({ ...log, provider: provider.info.id })),
      );
    } catch {
      /* ignore unreadable log dirs */
    }
  }
  return logs.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

export function getLogContent(providerId: string, name: string): string {
  return getProvider(providerId)?.getLogContent(name) ?? "";
}
