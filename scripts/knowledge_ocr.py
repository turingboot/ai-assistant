"""OCR worker for scanned knowledge documents. Emits JSON on stdout only."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pypdfium2 as pdfium
from rapidocr_onnxruntime import RapidOCR


def bbox(points: object) -> list[float]:
    if not isinstance(points, list):
        return []
    values: list[float] = []
    for point in points:
        if isinstance(point, (list, tuple)) and len(point) >= 2:
            values.extend([round(float(point[0]), 2), round(float(point[1]), 2)])
    return values


def main() -> int:
    if len(sys.argv) != 2:
        raise ValueError("Usage: knowledge_ocr.py <pdf-path>")
    source = Path(sys.argv[1])
    if not source.is_file():
        raise ValueError("OCR source PDF was not found")

    engine = RapidOCR()
    document = pdfium.PdfDocument(source)
    pages: list[dict[str, object]] = []
    for page_index in range(len(document)):
        image = np.asarray(document[page_index].render(scale=2.4).to_pil().convert("RGB"))
        response = engine(image)
        result = response[0] if isinstance(response, tuple) else response
        lines: list[dict[str, object]] = []
        for item in result or []:
            if len(item) < 2:
                continue
            text = item[1]
            confidence = item[2] if len(item) > 2 else 0.0
            normalized = str(text).strip()
            if not normalized:
                continue
            lines.append({
                "text": normalized,
                "confidence": round(float(confidence), 4),
                "bbox": bbox(item[0]),
            })
        pages.append({
            "pageNumber": page_index + 1,
            "lines": lines,
            "text": "\n".join(str(line["text"]) for line in lines),
        })
    print(json.dumps({"pages": pages}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # The Node caller records this as an import failure.
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
