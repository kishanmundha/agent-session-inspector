import os from "node:os";
import path from "node:path";
import { quickStatsFromEvents } from "./analysis";
import { parseJson, safeReadFile, safeReaddir, statOf, tildePath } from "./fs-utils";
import type { AgentEvent, SessionMeta, SessionProvider } from "./types";

const root = path.join(os.homedir(), ".agent-session-inspector", "hexagon");
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function read(id: string) {
  if (!uuid.test(id)) return null;
  const storagePath = path.join(root, id + ".json");
  const stat = statOf(storagePath);
  if (!stat?.isFile() || stat.size > 1024 * 1024) return null;
  const data = parseJson<{ rows: { at: string; type: string }[]; effect: string | null }>(
    safeReadFile(storagePath),
  );
  if (!Array.isArray(data?.rows) || !data.rows.length || data.rows.length > 10000) return null;
  const events: AgentEvent[] = [];
  const last = data.rows.at(-1);
  const effect = last?.type === "run.failed" &&
    (data.effect === "applied" || data.effect === "not_applied") ? data.effect : null;
  for (const row of data.rows) {
    if (typeof row?.at !== "string" || !Number.isFinite(Date.parse(row.at)) ||
        typeof row.type !== "string" || !/^[a-z]+\.[a-z_]{1,24}$/.test(row.type)) return null;
    // The timeline has no arguments or tool IDs. Pairing a result by position
    // would attribute it to the wrong tool when two calls overlap.
    const start = row.type === "run.started";
    const content = row === last && effect ? row.type + " · " + effect : row.type;
    events.push({
      id: id + ":" + (events.length + 1),
      timestamp: row.at,
      parentId: null,
      type: start ? "session.start" : "system.message",
      data: start ? { sessionId: id } : { content },
    });
  }
  const meta: SessionMeta = {
    provider: "hexagon",
    id,
    title: [id.slice(0, 8), last?.type, effect].filter(Boolean).join(" · "),
    created_at: events[0].timestamp,
    updated_at: events.at(-1)?.timestamp,
    ...quickStatsFromEvents(events),
  };
  return { meta, events, storagePath };
}

export const hexagonProvider: SessionProvider = {
  info: {
    id: "hexagon",
    label: "Hexagon",
    shortLabel: "Hexagon",
    rootDir: tildePath(root),
    supportsLogs: false,
  },
  isAvailable: () => statOf(root)?.isDirectory() ?? false,
  listSessions() {
    const sessions: SessionMeta[] = [];
    for (const name of safeReaddir(root)) {
      if (!name.endsWith(".json")) continue;
      const entry = read(name.slice(0, -5));
      if (entry) sessions.push(entry.meta);
    }
    return sessions;
  },
  getSession(id) {
    const entry = read(id);
    if (!entry) return null;
    return {
      ...entry,
      files: [],
      checkpoints: [],
      research: [],
      rawMeta: { name: "Hexagon", content: JSON.stringify(entry.meta, null, 2), language: "json" },
    };
  },
  listLogs: () => [],
  getLogContent: () => "",
};
