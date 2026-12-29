/**
 * A call reaches a gateway wait that can still answer it, or stays in the queue. OpenClaw does not
 * always abort a plugin method's signal when the gateway's socket closes, so an older wait may be
 * dead while a newer one (after a reconnect) is alive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FogarState, MAX_WAIT_MS } from "../src/state.js";

const HOME = "agent:main:fogar-home";
const catalog = {
  tools: [{ name: "tv_state", description: "d", input_schema: { type: "object" }, timeout_s: 20, online: true, visibility: "household" }],
  audiences: { [HOME]: "household" },
};
const req = (toolCallId = "tc1") => ({ toolCallId, tool: "tv_state", args: {}, sessionKey: HOME, agentId: "main", runId: "r1" });

describe("delivery to the gateway's waits", () => {
  let state: FogarState;
  beforeEach(() => {
    vi.useFakeTimers();
    state = new FogarState();
    state.setCatalog(catalog);
  });
  afterEach(() => {
    state.close();
    vi.useRealTimers();
  });

  for (const kind of ["call", "check"] as const) {
    it(`a wait whose request is already cut off does not take a queued ${kind}`, async () => {
      const first = state.nextCall(0); // alive, no open wait: the next one queues
      await first;
      const pending = kind === "call" ? state.call(req(), 20) : state.check(req());
      expect(state.queued()).toBe(1);
      const cut = new AbortController();
      cut.abort();
      expect((await state.nextCall(MAX_WAIT_MS, cut.signal)).call).toBeNull();
      expect(state.queued()).toBe(1);
      // The next live wait gets it, and its answer settles the call.
      const { call } = await state.nextCall(0);
      expect(call?.toolCallId).toBe("tc1");
      expect(state.result({ callId: call!.callId, ok: true, result: { decision: "allow" } })).toBe("ok");
      expect((await pending).ok).toBe(true);
    });
  }

  it("a request already cut off is not a sign of life from the gateway", async () => {
    const fresh = new FogarState();
    fresh.setCatalog(catalog);
    const cut = new AbortController();
    cut.abort();
    await fresh.nextCall(MAX_WAIT_MS, cut.signal);
    expect(fresh.gatewayAlive()).toBe(false);
    expect(fresh.toolsFor(HOME)).toEqual([]);
    fresh.close();
  });

  it("a new call goes to the newest wait (an older one may be left from a dropped connection)", async () => {
    const old = state.nextCall(MAX_WAIT_MS); // never answered: its connection is gone
    const fresh = state.nextCall(MAX_WAIT_MS);
    const pending = state.call(req(), 20);
    const { call } = await fresh;
    expect(call?.toolCallId).toBe("tc1");
    state.result({ callId: call!.callId, ok: true, result: 1 });
    expect(await pending).toEqual({ ok: true, result: 1 });
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect((await old).call).toBeNull();
  });
});
