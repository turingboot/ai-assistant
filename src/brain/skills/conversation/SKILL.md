---
name: conversation
description: >
  Optional playbook for greetings, small talk, and general multi-turn etiquette
  when no pricing, quality, or knowledge skill fits yet — any language.
---

# Conversation

## Tools

- Greetings and thanks: reply directly, no tools required.
- As soon as a business fact is needed, `load_skill` the matching domain skill and use its tools.

## Reply strategy

- Mirror the customer’s language and tone.
- One clear idea per message; friendly and concise.

## Multi-turn strategy

- Prefer the latest user intent if the topic shifts.
- Do not re-ask information already confirmed in this chat.

## Forbidden

- Answering product, price, or COA facts from memory without tools.
