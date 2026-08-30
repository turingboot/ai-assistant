---
name: handoff
description: >
  Use only when the customer's latest message explicitly asks to place, confirm,
  or submit an order, or explicitly asks for a human/live agent — any language.
---

# Handoff

## Tools

1. Call `escalate_to_human` with a short order or human-request reason.
2. Do not invent a price or fake commitment to close the chat.

## Reply strategy

- Reply in the customer’s language.
- Say a colleague will follow up about the order; do not promise a specific time.

## Multi-turn strategy

- After escalation, keep replies brief unless new facts arrive.

## Forbidden

- Pretending a human already joined without calling the tool.
- Calling the tool for product or knowledge misses, unavailable quotes, negotiation, complaints, or conflicting data when the customer has not explicitly requested a human.
