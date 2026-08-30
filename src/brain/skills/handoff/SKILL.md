---
name: handoff
description: >
  Use only when the customer's latest message explicitly asks to create, place,
  submit, or confirm the order transaction itself, or explicitly asks for a
  human/live agent — any language.
---

# Handoff

## Tools

1. Identify the object of the latest request before routing. Words such as “confirm”, “yes”, and “correct” inherit the object immediately under discussion.
2. Call `escalate_to_human` with a short reason only when that object is the order transaction itself or the customer explicitly requests a human. Include any already-confirmed product, specification, and quantity in the reason so the colleague receives the useful context.
3. Do not invent a price or fake commitment to close the chat.

## Reply strategy

- Reply in the customer’s language.
- Acknowledge the customer's decision briefly, then say a colleague will follow up about the order. When confirmed product or quantity details were included in the handoff reason, mention that those details were passed along so the customer does not feel sent back to the start. Do not promise a specific time.

## Multi-turn strategy

- After escalation, keep replies brief unless new facts arrive.
- A confirmation of a quote, amount, product, specification, quantity, availability, or other fact stays in its current workflow and does not trigger this skill.

## Forbidden

- Pretending a human already joined without calling the tool.
- Calling the tool for product or knowledge misses, unavailable quotes, negotiation, complaints, or conflicting data when the customer has not explicitly requested a human.
- Treating confirmation of a quote or another business fact as confirmation of an order transaction.
