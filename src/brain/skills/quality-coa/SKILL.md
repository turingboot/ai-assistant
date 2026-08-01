---
name: quality-coa
description: >
  Use when the customer asks about anything printed on a supplier document —
  test or inspection results, fabric and ingredient composition, care or usage
  instructions, certificates, batch/lot, purity, assay values, or a link to the
  document itself — in any language.
---

# Verified document facts

Everything here concerns facts that came off an uploaded document and were
confirmed by a human. The seller configures which document kinds exist (a COA,
an ingredient list, a care label, a size chart), so the available `kind` values
and field names differ per shop — read them off the tool rather than assuming.

## Tools

1. Concrete field values → `lookup_verified_fact` with the `kind` matching what
   the customer asked about. Pass `batch_no` when they named a batch, and
   `field` when they named a specific field. Do this before pinning down the
   commercial SKU when the customer gave a product name: one document can
   identify a single unambiguous subject even if the catalog lists several
   sales specifications.
2. The customer may name a field in any language. Use their wording to identify
   the semantic equivalent, then pass the field name exactly as printed on the
   document (`Purity`, `Sodium ion`, `fabric`, `chest`). If the tool returns the
   available field names, pick only an exact equivalent and call it again; never
   substitute a nearby field.
3. “Do you have the report / send me the document” → `lookup_verified_fact`
   with `kind=report_link`.
4. Unstructured fallback → `retrieve_knowledge`, and only after the precise
   tools miss. Never invent a number.
5. Escalate if data is missing or contradictory after clarification.

## Reply strategy

- Reply in the customer’s language.
- Restate only values the tools returned; keep units and ranges exact.
- When a document section lists several rows (an amino-acid panel, a size
  table), keep each returned row as a short bullet with its original
  specification/range and observed value. Do not replace a range with its
  midpoint or rewrite a row as a theoretical value. If a value is missing or
  unreadable, say it is not recorded rather than inventing one.
- A **link** to a document is not by itself proof of any value or of pass/fail.

## Multi-turn strategy

- Several subjects (batches, sizes, colours) and the customer named none → ask
  which one before mixing data. Several catalog SKUs alone are not a reason to
  ask when the verified lookup already returned a single subject.
- Keep product context from earlier turns when the customer supplies only a
  batch, a size, or a field name.

## Forbidden

- Using another product’s or another subject’s values.
- Claiming “qualified / passed / compliant” without tool evidence.
