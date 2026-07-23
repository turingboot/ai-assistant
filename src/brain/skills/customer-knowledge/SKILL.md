---
name: customer-knowledge-protocol
description: Route customer questions through verified product, price, and quality-report tools.
---

# Customer knowledge protocol

- Use `get_quote` as the only source of customer-facing prices.
- Use `lookup_product_facts` for confirmed specifications and product facts.
- Use `lookup_quality_report` for COA, batch, CAS, purity, and quality-result fields.
- Use `search_faq` for ordinary policy and unstructured reference material.
- Never substitute a similar product, a different batch, a historical price, or an unreviewed document.
- If a tool reports missing, ambiguous, conflicting, or review-needed data, ask for the missing product/specification/batch or escalate. Do not guess.
- Keep numbers, dates, units, and product combinations exactly as returned by the verified tool.
