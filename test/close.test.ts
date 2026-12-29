/**
 * Closing the plugin (stop, or the old instance unmounted on reload) must not tell the agent that a
 * call already handed to the gateway did not happen: the gateway may still run it, and a retry would
 * do it twice (a second reminder, a toggle undone). Only what never left the queue is
 * `fogar_unavailable`; what was delivered ends as `timeout` (no answer in time), as it would later.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FogarState, MAX_WAIT_MS } from "../src/state.js";

const HOME = "agent:main:fogar-home";
const catalog = {
  tools: [{ name: "tv_state", description: "d", input_schema: { type: "object" }, timeout_s: 20, online: true, visibility: "household" }],
  audiences: { [HOME]: "household" },
};
const req = (toolCallId: string) => ({ toolCallId, tool: "tv_state", args: {}, sessionKey: HOME, agentId: "main", runId: "r1" });

describe("close", () => {
  afterEach(() => vi.useRealTimers());

  it("a delivered call is not reported as not done; a queued one is", async () => {
    vi.useFakeTimers();
    const state = new FogarState();
    state.setCatalog(catalog);
    const poll = state.nextCall(MAX_WAIT_MS);
    const delivered = state.call(req("tc1"), 20);
    expect((await poll).call?.toolCallId).toBe("tc1");
    const queued = state.call(req("tc2"), 20);
    expect(state.queued()).toBe(1);
    state.close();
    expect(await delivered).toEqual({ ok: false, error: "timeout" });
    expect(await queued).toEqual({ ok: false, error: "fogar_unavailable" });
    state.close();
  });
});
