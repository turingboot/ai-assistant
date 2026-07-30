# Review Implementation Addendum

This addendum records the implementation decisions that extend the 2026-07-29 review without adding mechanical customer-response branches.

## Product Semantic Retrieval

- Product embeddings are built from code, name, specification, and description.
- `search_products` uses lexical results first. If none are found, it searches product vectors for candidate products.
- Vector matches never read or calculate prices. The agent must still use `get_quote` for an authoritative quote.

## Structured Quality Reports

- COA `ITEMS / SPECIFICATIONS / RESULTS` rows are saved as verified evidence-backed facts.
- An Amino acid content section is saved as one fact per item, including section, item, specification, result, conclusion, batch, and source evidence.
- HPLC peak tables use a separate row model with retention time, width, area, height, and area percent.
- No model-generated OCR summary is used to manufacture quality facts.

## Document Parse Gateway

The import sequence is native PDF text/table extraction, local RapidOCR, then optional Baidu OCR. Baidu is a configured fallback using `BAIDU_OCR_API_KEY` and `BAIDU_OCR_SECRET_KEY`; credentials are not stored in code.

Valid COA/HPLC structural parses are immediately usable. A report enters exception review only when its necessary structure cannot be extracted. PDF price tables always remain in the human-review publication flow.

## Unified Import

`/admin/import` is the entry point for PDFs, DOCX, text, Excel, and CSV. The former Excel-only URL redirects to this route. Spreadsheet product imports continue to update product metadata and price rules; PDF price tables retain the existing review workflow.
