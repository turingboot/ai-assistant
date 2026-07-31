import pdfplumber

path = "data/price-pdfs/1784875575986-30696376-6b6b-47fe-8645-e098d9dae2fe.pdf"

with pdfplumber.open(path) as doc:
    for i, page in enumerate(doc.pages):
        print(f"===== PAGE {i+1} =====")
        # Print raw text first
        text = page.extract_text() or ""
        print("--- RAW TEXT (first 1500 chars) ---")
        print(text[:1500])
        print()

        # Tables
        tables = page.find_tables({"vertical_strategy": "lines", "horizontal_strategy": "lines"})
        print(f"Tables found: {len(tables)}")
        for j, table in enumerate(tables):
            rows = table.extract()
            print(f"  Table {j+1}: {len(rows)} rows x {len(rows[0]) if rows else 0} cols")
            # Print first few rows
            for ri, row in enumerate(rows[:8]):
                print(f"  Row {ri}: {[str(c or '')[:60] for c in row]}")
            if len(rows) > 8:
                print(f"  ... ({len(rows) - 8} more rows)")
        print()
