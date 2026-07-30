import { describe, expect, it } from "vitest";
import { createBrainSession } from "../../src/brain/agent.js";
import { conversationMessageCount } from "../../src/runtime.js";
import {
  CONTEXT_MESSAGE_LIMIT,
  CONTEXT_MESSAGE_LIMIT_MAX,
  CONTEXT_MESSAGE_LIMIT_MIN,
  clampContextMessageLimit,
  sessionRebuildMessageLimit,
} from "../../src/domain/postgres/conversations.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

/**
 * A rebuilt session starts with a full replay window already in it. If the
 * recycle threshold ever equals the replay window again, every turn rebuilds,
 * every turn throws away that turn's tool results, and the model is left with
 * only its own prose — which is what conversation drift looked like in practice.
 */
describe("session rebuild threshold", () => {
  it("stays strictly above the replay window it is derived from", () => {
    for (const replay of [CONTEXT_MESSAGE_LIMIT_MIN, 10, CONTEXT_MESSAGE_LIMIT, 50, CONTEXT_MESSAGE_LIMIT_MAX]) {
      expect(sessionRebuildMessageLimit(replay)).toBeGreaterThan(replay);
    }
  });

  it("leaves several turns of headroom, not merely one message", () => {
    // One turn adds a customer message and an assistant reply, so K turns of
    // headroom needs 2K messages. `threshold > replay` alone is not enough:
    // replay + 2 would still rebuild on every single turn.
    for (const replay of [CONTEXT_MESSAGE_LIMIT_MIN, 10, CONTEXT_MESSAGE_LIMIT, CONTEXT_MESSAGE_LIMIT_MAX]) {
      const turnsBetweenRebuilds = (sessionRebuildMessageLimit(replay) - replay) / 2;
      expect(turnsBetweenRebuilds).toBeGreaterThanOrEqual(5);
    }
  });

  it("clamps operator input, including values written straight to the database", () => {
    expect(clampContextMessageLimit(0)).toBe(CONTEXT_MESSAGE_LIMIT_MIN);
    expect(clampContextMessageLimit(-5)).toBe(CONTEXT_MESSAGE_LIMIT_MIN);
    expect(clampContextMessageLimit(9_999)).toBe(CONTEXT_MESSAGE_LIMIT_MAX);
    expect(clampContextMessageLimit(Number.NaN)).toBe(CONTEXT_MESSAGE_LIMIT);
    expect(clampContextMessageLimit(20.7)).toBe(20);
    // A clamped-away value must still yield a usable threshold.
    expect(sessionRebuildMessageLimit(0)).toBeGreaterThan(CONTEXT_MESSAGE_LIMIT_MIN);
  });

  it("does not immediately re-trigger after replaying a saturated window", async () => {
    const faux = createFauxBrainModel();
    const initialHistory = Array.from({ length: CONTEXT_MESSAGE_LIMIT }, (_, i) => ({
      kind: "message" as const,
      direction: (i % 2 === 0 ? "in" : "out") as "in" | "out",
      text: `message ${i}`,
      ts: 1_000 + i,
    }));

    const brain = await createBrainSession({
      waId: "8613800000004-rebuild",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "S",
      tools: [],
      initialHistory,
    });

    const counted = conversationMessageCount(brain.session.agent.state.messages);
    expect(counted).toBe(CONTEXT_MESSAGE_LIMIT);
    expect(counted).toBeLessThan(sessionRebuildMessageLimit(CONTEXT_MESSAGE_LIMIT));
    brain.dispose();
  });
});
