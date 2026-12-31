// Keep the control-plane client out of the server and the CLI bundle.
const labels = new Set([
  "run.started", "run.completed", "run.failed", "run.cancelled", "run.cancelling",
  "agent.claimed", "agent.started", "agent.session", "agent.progress", "agent.tool_call",
  "agent.tool_result", "agent.done", "agent.result", "agent.error",
]);

export async function snapshot(client, id) {
  const point = await (await client.tracked(id)).recovery();
  const count = Number(point.after);
  if (point.run_id !== id || !Number.isSafeInteger(count) || count < 1 || count > 10000) {
    throw new Error("Expected a run with 1 to 10,000 events");
  }

  // Freeze at the observed cursor. A running job can advance between pages.
  const rows = [];
  while (rows.length < count) {
    const { events } = await client.externalEvents(id, String(rows.length));
    if (!events.length) throw new Error("Incomplete timeline");
    for (const event of events) {
      if (event.id !== String(rows.length + 1)) throw new Error("Unexpected cursor");
      rows.push({
        at: new Date(event.created_at).toISOString(),
        type: labels.has(event.type) ? event.type : "custom.event",
      });
      if (rows.length === count) break;
    }
  }
  const effect = point.resolution?.outcome;
  return {
    rows,
    effect: effect === "applied" || effect === "not_applied" ? effect : null,
  };
}
