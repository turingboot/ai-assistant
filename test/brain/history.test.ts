import { describe, expect, it } from "vitest";
import { createBrainSession } from "../../src/brain/agent.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

describe("durable session history recovery", () => {
  it("restores inbound and outbound text through pi SessionManager before the next prompt", async () => {
    const faux = createFauxBrainModel();
    const brain = await createBrainSession({
      waId: "8613800000003-history",
      model: faux.model,
      modelRuntime: faux.modelRuntime,
      systemPrompt: "SENTINEL",
      tools: [],
      initialHistory: [
        { kind: "message", direction: "in", text: "Retatrutide has which options?", ts: 1_000 },
        { kind: "message", direction: "out", text: "RT10 and RT12 are available.", ts: 1_001 },
      ],
    });

    const history = JSON.stringify(brain.session.agent.state.messages);
    expect(history).toContain("Retatrutide has which options?");
    expect(history).toContain("RT10 and RT12 are available.");
    expect(history).toMatch(/"role":"assistant"/);
    brain.dispose();
  });
});
