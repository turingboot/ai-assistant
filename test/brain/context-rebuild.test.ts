import { describe, expect, it } from "vitest";
import { createBrainSession } from "../../src/brain/agent.js";
import { conversationContextTokens, sessionRebuildTokenLimit } from "../../src/runtime.js";
import {
  CONTEXT_MESSAGE_LIMIT,
  CONTEXT_MESSAGE_LIMIT_MAX,
  CONTEXT_MESSAGE_LIMIT_MIN,
  clampContextMessageLimit,
} from "../../src/domain/postgres/conversations.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

/**
 * A rebuilt session starts with a full replay window already in it. If the
 * recycle threshold ever equals the replay window again, every turn rebuilds,
 * every turn throws away that turn's tool results, and the model is left with
 * only its own prose — which is what conversation drift looked like in practice.
 */
describe("session rebuild token threshold", () => {
  it("keeps provider headroom for the next model turn", () => {
    for (const contextWindow of [8_192, 32_000, 128_000, 200_000]) {
      const threshold = sessionRebuildTokenLimit(contextWindow);
      expect(threshold).toBeLessThan(contextWindow);
      expect(contextWindow - threshold).toBeGreaterThanOrEqual(Math.floor(contextWindow * 0.35));
    }
  });

  it("normalizes invalid or tiny provider windows", () => {
    expect(sessionRebuildTokenLimit(Number.NaN)).toBe(1);
    expect(sessionRebuildTokenLimit(0)).toBe(1);
    expect(sessionRebuildTokenLimit(10)).toBe(6);
  });

  it("clamps operator input, including values written straight to the database", () => {
    expect(clampContextMessageLimit(0)).toBe(CONTEXT_MESSAGE_LIMIT_MIN);
    expect(clampContextMessageLimit(-5)).toBe(CONTEXT_MESSAGE_LIMIT_MIN);
    expect(clampContextMessageLimit(9_999)).toBe(CONTEXT_MESSAGE_LIMIT_MAX);
    expect(clampContextMessageLimit(Number.NaN)).toBe(CONTEXT_MESSAGE_LIMIT);
    expect(clampContextMessageLimit(20.7)).toBe(20);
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

    const tokens = conversationContextTokens(brain.session.messages);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(sessionRebuildTokenLimit(faux.model.contextWindow));
    brain.dispose();
  });
});
