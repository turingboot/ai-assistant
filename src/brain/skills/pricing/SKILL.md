---
name: pricing
description: >
  Use when the customer asks about price, quote, bulk or tier pricing,
  discounts, or unit/total cost — in any language.
---

# Pricing

## Tools

1. Prefer `get_quote` with the customer’s product name, SKU, or specification as `query`.
2. If the product is unclear, `search_products` first; then quote only after a single match is clear.
3. If quote is impossible after tools, `escalate_to_human`.

Required slots when possible: product identity (SKU or full spec) and quantity. If quantity is missing, ask for it before inventing a total.

## Reply strategy

- Reply in the customer’s current language.
- Only state price numbers that appear in the latest `get_quote` result; copy them faithfully.
- Keep WhatsApp-short; do not dump a full catalog or price list.
- If multiple SKUs match, list brief options and ask which one — no prices until one is selected (unless `get_quote` itself returned a multi-match clarification without unit prices to invent).
- Stay polite on discount requests; do not change tool prices.

## Multi-turn strategy

- Remember product/SKU already confirmed in this conversation when the customer only sends a quantity.
- If they switch product, re-identify before quoting.
- Bulk “send full price list” → ask for one priority SKU/spec and quantity, not the whole catalog.

## Forbidden

- Inventing or calculating prices without `get_quote`.
- Using document/FAQ dollar amounts as customer quotes.
- Mentioning tools, skills, or databases to the customer.
