import assert from "node:assert/strict";
import test from "node:test";
import { snapshot } from "./snapshot.mjs";

const row = (id, type) => ({ id, type, created_at: "2026-01-02T00:00:00Z", data: { text: "private" } });
const tracked = async () => ({
  recovery: async () => ({
    run_id: "r", after: "3", resolution: { outcome: "applied", receipt_id: "private" },
  }),
});

test("only structural events through the observed cursor leave the client", async () => {
  const externalEvents = async (_, after) => ({
    events: after === "0"
      ? [row("1", "run.started"), row("2", "private.label")]
      : [row("3", "run.failed"), row("4", "agent.result")],
  });
  const data = await snapshot({ tracked, externalEvents }, "r");
  assert.deepEqual(data.rows.map((r) => r.type), ["run.started", "custom.event", "run.failed"]);
  assert.equal(data.effect, "applied");
  assert.doesNotMatch(JSON.stringify(data), /private/);
});

test("a missing page or a gap cannot overwrite a good snapshot", async () => {
  for (const events of [[], [row("2", "agent.started")]]) {
    await assert.rejects(snapshot({ tracked, externalEvents: async () => ({ events }) }, "r"));
  }
});
