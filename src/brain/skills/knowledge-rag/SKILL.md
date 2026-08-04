---
name: knowledge-rag
description: >
  Use for policies, shipping, returns, product introductions, and other
  general reference questions — in any language. Not for inventing prices or COA numbers.
---

# Knowledge RAG

## Tools

1. Always start with `retrieve_knowledge` (`query` = customer text; optional `query_zh` short Chinese keywords).
2. Use `search_products` / `get_product_details` if identity is needed.
3. Prices in retrieved text are reference only → real quotes use `get_quote` / skill `pricing`.
4. No verified material after a clear ask → say politely that no accurate matching information is available yet, then ask for one useful product, order, or document detail. Do not escalate.

## Reply strategy

- Reply in the customer’s language; paraphrase facts, do not invent.
- Never say “FAQ”, “knowledge base”, “search hit”, or “tool” to the customer.
- Short WhatsApp style.

## Multi-turn strategy

- If the question lacks product/order slots, ask only for what is missing.
- After a clear object still has no material, say politely that you do not have an accurate matching answer yet and ask for one useful detail. Do not promise team follow-up.

## Forbidden

- Fabricating policy, lead time, certification, stock, or efficacy.
- Inferring lab/medical use from a chemical-sounding name alone.
