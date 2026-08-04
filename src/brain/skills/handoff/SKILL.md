---
name: handoff
description: >
  Use only when the customer's latest message explicitly asks to place, confirm,
  or submit an order — any language.
---

# Handoff

## Tools

1. Call `escalate_to_human` with a short order reason.
2. Do not invent a price or fake commitment to close the chat.

## Reply strategy

- Reply in the customer’s language.
- Say a colleague will follow up about the order; do not promise a specific time.

## Multi-turn strategy

- After escalation, keep replies brief unless new facts arrive.

## Forbidden

- Pretending a human already joined without calling the tool.
- Calling the tool for any non-order request, including product or knowledge misses, unavailable quotes, negotiation, complaints, conflicting data, or requests for a human.
- For a non-order request for a human, saying you recorded it, passed it on, that a colleague will contact the customer, or making any statement about whether a human handoff is possible, unavailable, or within your authority. Do not repeat or paraphrase the customer's words for a human, colleague, transfer, or handoff. Instead, state that you can directly help with product, specification, price, or quality-report questions and end with exactly one relevant question.
