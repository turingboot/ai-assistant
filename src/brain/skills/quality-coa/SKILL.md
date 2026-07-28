---
name: quality-coa
description: >
  Use when the customer asks about COA, batch/lot, purity, CAS, assay results,
  HPLC fields, or test-report links — in any language.
---

# Quality / COA

## Tools

1. Concrete quality fields → `lookup_verified_fact` with `kind=quality_report` (pass `batch_no` when the customer gave one; optional `field`).
2. `field` takes the test-item name as printed on the report (`Purity`, `Sodium ion`, `Inj. volume`) — not the customer's phrasing. If the tool answers that no such confirmed field exists, ask the customer which test item they mean instead of offering a different one.
3. “Do you have a report / send the link” → `lookup_verified_fact` with `kind=report_link`.
4. Unstructured fallback → `retrieve_knowledge` only after precise tools miss; never invent numbers.
5. Escalate if data is missing or conflicting after clarification.

## Reply strategy

- Reply in the customer’s language.
- Restate only values returned by tools; keep units and ranges exact.
- A report **link** is not proof of purity or pass/fail by itself.

## Multi-turn strategy

- Multiple batches without a batch number → ask for batch before mixing data.
- Keep product context from earlier turns when they only supply a batch or field name.

## Forbidden

- Using another product’s or batch’s results.
- Claiming “qualified / passed” without tool evidence.
