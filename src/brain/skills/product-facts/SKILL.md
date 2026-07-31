---
name: product-facts
description: >
  Use when the customer asks for confirmed product fields such as
  specification, name, or catalog details — in any language (not pricing, not COA numbers).
---

# Product facts

## Tools

1. `lookup_verified_fact` with `kind=product` when product code or full name is clear.
2. `get_product_details` / `search_products` to resolve identity.
3. `retrieve_knowledge` only as supplementary unstructured material.
4. Pricing questions → skill `pricing` / `get_quote`.

## Reply strategy

- Reply in the customer’s language.
- Only state fields returned with evidence from tools.
- If nothing confirmed, say the detail is not on file; do not invent.

## Multi-turn strategy

- Ask for missing product identity once; do not re-ask confirmed facts.
- If several products match, ask which SKU/spec before answering.

## Forbidden

- Substituting a similar product’s specs.
- Inferring medical uses or efficacy from the product name alone.
