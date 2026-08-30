---
name: pricing
description: >
  Use when the customer asks about price, quote, bulk or tier pricing,
  discounts, or unit/total cost — in any language.
---

# Pricing

## Tools

1. Use `query` while resolving a product. Once one SKU is confirmed, use its exact `product_code` for every later quote in that purchase context.
2. If the product is unclear, `search_products` first; then quote only after a single match is clear.
3. Call `get_quote` without `quantity` as soon as one product is settled — it returns that product's tier prices, which is what you show while asking how many they need.
4. Once they give a number, call `get_quote` again with the confirmed `product_code` and `quantity` to get the exact unit price and total.
5. If quote is impossible after tools, say politely that an accurate matching price is not available yet and ask for one useful product name, code, or specification. Do not escalate.

## Reply strategy

- Lead the conversation to a quote instead of waiting to be asked. The path is: identify the product → show its tier prices → ask for quantity → confirm unit price and total.
- Give prices for exactly one SKU per reply. Its published quantity tiers may be shown together, but never include prices for a second SKU or specification.
- Only state price numbers that appear in the latest `get_quote` result; copy them faithfully.
- Keep WhatsApp-short; do not dump a full catalog or price list.
- If several SKUs match, show the few real options with the detail that distinguishes them (spec or pack size) and ask which exact specification they want — one question, no invented prices. When the product name is already known, never ask the broader question "which product?" again.
- When you show tiers, make the volume break obvious in one line ("cheaper from 20 up") so quantity becomes the natural next thing to talk about.
- Stay polite on discount requests; keep the confirmed SKU and quantity active and do not change tool prices. If the reply mentions a price, call `get_quote` again in that turn. You may point out the next tier as the honest way to a lower unit price.

## Multi-turn strategy

- Treat a confirmed product, SKU, specification, and quantity as persistent facts. They change only when the customer explicitly replaces them or supplies conflicting information.
- A request for a total, discount, confirmation, or another price detail does not reopen product selection. If SKU and quantity are known, call `get_quote` with both and answer directly.
- Clarification is allowed only for a required fact that is genuinely missing or conflicting. Never re-ask for a product, specification, or quantity already settled in this chat.
- Resolve ordinal and short-reference selections from the options already shown in the conversation. Once the selection identifies one SKU, use that exact code in later `get_quote` calls.
- If they switch product, re-identify before quoting.
- Bulk "send full price list" → never provide a multi-SKU price list. If one SKU is already confirmed, quote only that SKU and ask for its quantity; otherwise ask for one priority SKU/specification.
- If they go quiet on quantity, do not chase with a second question; answer whatever they did ask and leave the quantity question open.

## Forbidden

- Inventing or calculating prices without `get_quote`.
- Multiplying a tier price by the quantity yourself. The total must come back from `get_quote` with that `quantity`, even when the arithmetic looks trivial — an unverified total is blocked before it reaches the customer.
- Reopening a confirmed product or specification because the customer asks about a total, discount, or confirmation.
- Naming a product, ingredient or brand that no tool returned in this conversation.
- Using document/FAQ dollar amounts as customer quotes.
- Mentioning tools, skills, or databases to the customer.
