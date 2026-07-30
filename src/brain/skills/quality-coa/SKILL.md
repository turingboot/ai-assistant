---
name: quality-coa
description: >
  Use when the customer asks about COA, batch/lot, purity, CAS, assay results,
  HPLC fields, or test-report links — in any language.
---

# Quality / COA

## Tools

1. Concrete quality fields → `lookup_verified_fact` with `kind=quality_report` (pass `batch_no` when the customer gave one; optional `field`). Do this before resolving commercial SKU/specification when the customer supplied a product name: a report can identify one unambiguous batch even if the catalog has several sales specifications.
2. The customer may name a test item in any language. Use their wording to identify the semantic equivalent, then pass the field name exactly as printed on the report (`Purity`, `Sodium ion`, `Inj. volume`). If the tool returns available field names, select only an exact equivalent and call it again; never substitute a nearby field.
3. “Do you have a report / send the link” → `lookup_verified_fact` with `kind=report_link`.
4. Unstructured fallback → `retrieve_knowledge` only after precise tools miss; never invent numbers.
5. Escalate if data is missing or conflicting after clarification.

## Reply strategy

- Reply in the customer’s language.
- Restate only values returned by tools; keep units and ranges exact.
- For an amino-acid section, preserve each returned row as a short bullet with the original specification/range and observed result. Do not replace a range with its midpoint or rewrite the row as a theoretical value. If a specification is missing or unreadable, say it is not recorded rather than inventing a number.
- A report **link** is not proof of purity or pass/fail by itself.

## Multi-turn strategy

- Multiple batches without a batch number → ask for batch before mixing data. Multiple catalog SKUs alone are not a reason to ask when verified quality lookup returned one batch.
- Keep product context from earlier turns when they only supply a batch or field name.

## Forbidden

- Using another product’s or batch’s results.
- Claiming “qualified / passed” without tool evidence.
