import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Hexagon } from "hexagon-agent-sdk";
import { snapshot } from "./snapshot.mjs";

const id = process.argv[2]?.toLowerCase();
if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id ?? "")) {
  throw new Error("Pass one external run UUID");
}

const data = await snapshot(await Hexagon.local(), id);
const root = path.join(os.homedir(), ".agent-session-inspector", "hexagon");
await mkdir(root, { recursive: true, mode: 0o700 });
const dir = await mkdtemp(path.join(root, ".import-"));
try {
  const file = path.join(dir, "snapshot");
  await writeFile(file, JSON.stringify(data), { mode: 0o600 });
  await rename(file, path.join(root, id + ".json"));
  console.log(`Saved ${data.rows.length} events. Open /sessions/hexagon/${id}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
