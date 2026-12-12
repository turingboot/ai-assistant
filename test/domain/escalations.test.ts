import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db/database.js";
import { getConversationAutomationState, setConversationAutomationState } from "../../src/domain/postgres/conversationState.js";
import { recordInbound } from "../../src/domain/postgres/conversations.js";
import {
  listEscalations,
  markEscalationHandled,
  recordEscalation,
  setEscalationStatus,
} from "../../src/domain/postgres/escalations.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";

const waId = "handoff-customer";
let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  ({ db, dispose } = await createPostgresTestDatabase());
  await recordInbound(db, { waId, wamid: "handoff-1", text: "转人工", ts: Date.now() });
});
afterEach(async () => { await dispose(); });

describe("escalation automation state", () => {
  it("preserves STOP when a late agent result creates another ticket", async () => {
    await setConversationAutomationState(db, waId, "opted_out", "STOP");
    const stopped = await getConversationAutomationState(db, waId);
    await recordEscalation(db, { waId, reason: "late order" });
    await expect(getConversationAutomationState(db, waId)).resolves.toEqual(stopped);
    const [ticket] = await listEscalations(db, "pending");
    await markEscalationHandled(db, ticket!.id);
    await expect(getConversationAutomationState(db, waId)).resolves.toEqual(stopped);
  });

  it("resumes only after the last pending ticket for this conversation is closed", async () => {
    await recordEscalation(db, { waId, reason: "first" });
    await recordEscalation(db, { waId, reason: "second" });
    const [first, second] = await listEscalations(db, "pending");
    await recordEscalation(db, { waId: "another-customer", reason: "unrelated" });

    await markEscalationHandled(db, first!.id);
    await expect(getConversationAutomationState(db, waId)).resolves.toMatchObject({ state: "human_requested" });
    await markEscalationHandled(db, second!.id);
    await expect(getConversationAutomationState(db, waId)).resolves.toMatchObject({ state: "active" });

    await setEscalationStatus(db, first!.id, "pending");
    await setEscalationStatus(db, second!.id, "pending");
    await expect(getConversationAutomationState(db, waId)).resolves.toMatchObject({ state: "human_requested" });
    await Promise.all([markEscalationHandled(db, first!.id), markEscalationHandled(db, second!.id)]);
    await expect(getConversationAutomationState(db, waId)).resolves.toMatchObject({ state: "active" });
  });
});
