"""Local-only PDF price parser. Emits JSON; it never downloads dependencies or models."""
import json
import re
import sys
from pathlib import Path

import pdfplumber
import pikepdf

HEADERS = {
    "sku": {"cat. no.", "abbreviation"}, "product_name": {"product name", "full name"},
    "specification": {"specification", "specifications"}, "price_usd": {"price/usd", "price/ussd", "price/$"},
    "price_tier_20": {"20+kit"}, "price_tier_50": {"50+kit"},
    "report": {"janoshiktestreport", "testreport", "report", "coa"},
}

SKU_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9()/_-]{1,20}$")
SPEC_RE = re.compile(r"\d+\s*(mg|ml|g|mcg|iu|unit|vial|tab|cap|kit)", re.IGNORECASE)

def norm(value): return "".join(str(value or "").lower().split())
def clean_cell(value):
    lines = str(value or "").replace("\r", "").split("\n")
    kept = [line.strip() for line in lines if line.strip() and not re.fullmatch(r"[@A-Za-z]", line.strip())]
    return "\n".join(kept)

def money(value):
    value = clean_cell(value).replace(",", "").strip()
    match = re.search(r"\d+(?:\.\d+)?", value)
    return int(round(float(match.group()) * 100)) if match else None

def detect_headerless(rows):
    """Try to auto-detect column layout for headerless price tables."""
    if len(rows) < 3:
        return None
    data = rows[: min(6, len(rows))]  # examine first 6 rows at most
    ncols = len(data[0])
    if ncols < 4:
        return None

    # Find price columns: rightmost columns where most values are valid positive prices.
    price_candidates = []
    for ci in range(ncols):
        vals = [str(row[ci] or "").replace(",", "").strip() for row in data if ci < len(row)]
        numeric = sum(
            1
            for value in vals
            if re.fullmatch(r"\$?\s*\d+(?:\.\d+)?", value)
        )
        if numeric >= len(vals) * 0.4:
            price_candidates.append(ci)

    if len(price_candidates) < 1:
        return None

    # Pick the 3 rightmost price columns as usd / 20+ / 50+ (ascending order typical)
    price_candidates.sort()
    if len(price_candidates) >= 3:
        p_usd, p_20, p_50 = price_candidates[-3:]
    else:
        p_usd, p_20, p_50 = price_candidates[-1], None, None

    # Find SKU column: leftmost column with short alphanumeric codes
    sku = None
    for ci in range(min(4, ncols)):
        if ci in (p_usd, p_20, p_50):
            continue
        hits = 0
        for row in data:
            val = clean_cell(row[ci])
            if SKU_RE.match(val):
                hits += 1
        if hits >= len(data) * 0.4:
            sku = ci
            break
    if sku is None:
        return None

    # Find specification column: choose the column with the most dosage-like values.
    spec = None
    spec_hits = -1
    for ci in range(ncols):
        if ci in (sku, p_usd, p_20, p_50):
            continue
        hits = 0
        for row in data:
            val = clean_cell(row[ci])
            if SPEC_RE.search(val):
                hits += 1
        if hits > spec_hits:
            spec = ci
            spec_hits = hits
    if spec is None and ncols > 2:
        # fallback: first non-sku, non-price column after sku
        for ci in range(sku + 1, ncols):
            if ci not in (p_usd, p_20, p_50):
                spec = ci
                break

    # Report columns are textual, but their values are normally a repeated
    # label such as Janoshik/COA rather than a URL. Detect them before falling
    # back to product-name selection on continuation pages without headers.
    report = None
    for ci in range(ncols):
        if ci in (sku, spec, p_usd, p_20, p_50):
            continue
        hits = sum(
            1
            for row in data
            if ci < len(row) and re.search(r"janoshik|report|\bcoa\b", clean_cell(row[ci]), re.IGNORECASE)
        )
        if hits >= max(2, len(data) * 0.4):
            report = ci
            break

    # Product name: remaining column between sku and prices (can be empty for variant rows)
    name_col = None
    for ci in range(sku + 1, ncols):
        if ci not in (p_usd, p_20, p_50, report) and ci != spec:
            name_col = ci
            break
    if name_col is None:
        name_col = sku + 1 if sku + 1 < ncols and sku + 1 not in (p_usd, p_20, p_50) else None
    if name_col is None:
        return None

    return {
        "sku": sku,
        "product_name": name_col,
        "specification": spec,
        "price_usd": p_usd,
        "price_tier_20": p_20,
        "price_tier_50": p_50,
        "report": report,
        "confidence": 0.75,
    }

def links_for_page(pdf, page_index, height):
    result = []
    page = pdf.pages[page_index]
    for annotation in page.get("/Annots", []):
        annot = annotation
        action = annot.get("/A", {})
        uri = action.get("/URI") if action.get("/S") == "/URI" else None
        rect = annot.get("/Rect")
        if not uri or not rect: continue
        uri = str(uri).strip()
        if not re.match(r"^https?://", uri, re.IGNORECASE):
            continue
        x0, y0, x1, y1 = map(float, rect)
        result.append({"url": uri, "bbox": [min(x0,x1), height-max(y0,y1), max(x0,x1), height-min(y0,y1)]})
    return result

def match_link(links, bbox, report_bbox):
    if report_bbox is None:
        return None
    candidates = []
    for link in links:
        lb = link["bbox"]
        center_x = (lb[0] + lb[2]) / 2
        if center_x < report_bbox[0] - 1 or center_x > report_bbox[2] + 1:
            continue
        overlap = max(0.0, min(bbox[3], lb[3]) - max(bbox[1], lb[1]))
        if overlap <= 0:
            continue
        row_height = max(1.0, bbox[3] - bbox[1])
        link_height = max(1.0, lb[3] - lb[1])
        row_overlap = overlap / row_height
        link_overlap = overlap / link_height
        # A report must belong to this SKU row, rather than merely touch an
        # adjacent row. Ambiguous links remain empty for manual review.
        if row_overlap < 0.6 and link_overlap < 0.6:
            continue
        candidates.append((row_overlap + link_overlap, overlap, link["url"]))
    if not candidates:
        return None
    candidates.sort(reverse=True)
    best = candidates[0]
    if best[0] < 1.0:
        return None
    if len(candidates) > 1 and abs(best[0] - candidates[1][0]) < 0.25:
        return None
    return best[2]

def row_anchor(page_words, table_bbox, row_bbox, sku):
    x0, _, x1, _ = table_bbox
    clusters = {}
    for word in page_words:
        if word["x0"] < x0 or word["x0"] > x0 + 140 or word["top"] < table_bbox[1] or word["top"] > table_bbox[3]:
            continue
        key = round(float(word["top"]), 1)
        clusters.setdefault(key, []).append(word)
    target = re.sub(r"[^a-z0-9]", "", sku.lower())
    expected_center = (float(row_bbox[1]) + float(row_bbox[3])) / 2
    matches = []
    for top, words in clusters.items():
        text = re.sub(r"[^a-z0-9]", "", "".join(item["text"] for item in sorted(words, key=lambda item: item["x0"])).strip().lower())
        if text == target:
            bottom = max(float(item["bottom"]) for item in words)
            matches.append((abs(((top + bottom) / 2) - expected_center), top, bottom))
    if matches:
        _, top, bottom = min(matches)
        padding = max(2.0, (bottom - top) * 0.35)
        return [x0, top - padding, x1, bottom + padding]
    return row_bbox

def cell_id(cell):
    if cell is None:
        return None
    return tuple(round(float(value), 2) for value in cell)

def native(path):
    items, text_chars, source_row_index, seen_skus = [], 0, 0, set()
    with pdfplumber.open(path) as document, pikepdf.open(path) as pdf:
        for page_number, page in enumerate(document.pages, 1):
            text_chars += len(page.extract_text() or "")
            page_words = page.extract_words()
            tables = page.find_tables({"vertical_strategy": "lines", "horizontal_strategy": "lines"})
            links = links_for_page(pdf, page_number - 1, page.height)
            for table in tables:
                rows = table.extract()
                if not rows:
                    continue

                # Try labeled header matching first
                header_row = next(
                    (
                        row_index
                        # Some supplier PDFs put the company/contact block inside
                        # the table grid. Search past that block for the real header.
                        for row_index, row in enumerate(rows[: min(24, len(rows))])
                        if sum(
                            1
                            for names in HEADERS.values()
                            if any(norm(clean_cell(value)) in {norm(name) for name in names} for value in row)
                        )
                        >= 3
                    ),
                    None,
                )
                header = {
                    key: next(
                        (
                            i
                            for i, value in enumerate(rows[header_row] if header_row is not None else [])
                                if norm(clean_cell(value)) in {norm(name) for name in names}
                        ),
                        None,
                    )
                    for key, names in HEADERS.items()
                }
                has_header = (
                    header_row is not None
                    and all(
                        header[key] is not None
                        for key in ("sku", "product_name", "specification", "price_usd")
                    )
                )

                # Fall back to headerless auto-detection
                if not has_header:
                    header = detect_headerless(rows)
                    if header is None:
                        continue
                    data_start = 0  # first row is data, not header
                    confidence = header.pop("confidence", 0.75)
                else:
                    data_start = header_row + 1  # skip title/header rows
                    confidence = 0.95

                inherited_name, inherited_cell = "", None
                for row_index in range(data_start, len(rows)):
                    row = rows[row_index]
                    sku = clean_cell(row[header["sku"]])
                    if not sku:
                        continue
                    bbox = table.rows[row_index].bbox if row_index < len(table.rows) else [0, 0, 0, 0]
                    raw_name = clean_cell(row[header["product_name"]])
                    product_cell = (
                        table.rows[row_index].cells[header["product_name"]]
                        if row_index < len(table.rows) and header["product_name"] < len(table.rows[row_index].cells)
                        else None
                    )
                    current_cell = cell_id(product_cell) or inherited_cell
                    # A blank in the same physical merged cell is a variant of
                    # the preceding named row. A new blank cell is unknown and
                    # must stay blank for review; SKU naming is irrelevant.
                    if product_cell is not None and current_cell != inherited_cell:
                        inherited_name = ""
                    name = raw_name or inherited_name
                    if raw_name:
                        inherited_name = raw_name
                    if current_cell is not None:
                        inherited_cell = current_cell
                    link_bbox = row_anchor(page_words, table.bbox, bbox, sku)

                    specification = clean_cell(row[header["specification"]])
                    report_cell = (
                        table.rows[row_index].cells[header["report"]]
                        if header.get("report") is not None
                        and row_index < len(table.rows)
                        and header["report"] < len(table.rows[row_index].cells)
                        else None
                    )
                    report = match_link(links, link_bbox, report_cell)

                    values = [
                        money(row[header[key]]) if header[key] is not None and header[key] < len(row) else None
                        for key in ("price_usd", "price_tier_20", "price_tier_50")
                    ]
                    source_row_index += 1
                    # The database uses SKU as the catalog key. Keep the first
                    # occurrence in PDF order and ignore later duplicated rows.
                    if sku in seen_skus:
                        continue
                    seen_skus.add(sku)
                    items.append(
                        {
                            "sku": sku,
                            "productName": name,
                            "specification": specification,
                            "priceUsdMinor": values[0],
                            "priceTier20Minor": values[1],
                            "priceTier50Minor": values[2],
                            "testReportUrl": report,
                            "sourcePage": page_number,
                            "sourceRowIndex": source_row_index,
                            "sourceRowBbox": list(bbox),
                            "parseConfidence": confidence,
                        }
                    )
    return text_chars, items

def ocr(path):
    # OCR is deliberately conservative. It returns text/coordinates for review;
    # without reliable table reconstruction it creates no quoteable rows.
    from paddleocr import PaddleOCR
    engine = PaddleOCR(lang="en")
    output = []
    with pdfplumber.open(path) as document:
        for page_number, page in enumerate(document.pages, 1):
            image = page.to_image(resolution=200).original
            result = engine.predict(image)
            for entry in result:
                for text, score, box in zip(entry.get("rec_texts", []), entry.get("rec_scores", []), entry.get("rec_boxes", [])):
                    output.append({"text": text, "confidence": float(score), "bbox": list(map(float, box))})
    return output

def main():
    path = Path(sys.argv[1])
    chars, items = native(path)
    if chars >= 80 and items:
        print(json.dumps({"parserType": "native", "parserVersion": "pdfplumber-0.11.6+pikepdf-9.10.2", "items": items, "ocr": []}))
    else:
        print(json.dumps({"parserType": "ocr", "parserVersion": "paddleocr-3.1.0", "items": [], "ocr": ocr(path)}))
if __name__ == "__main__": main()
