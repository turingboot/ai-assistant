import { readFile } from "node:fs/promises";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

const source = process.argv[2];
if (!source) throw new Error("PDF path is required");
const document = await pdfjs.getDocument({ data: new Uint8Array(await readFile(source)), useWorkerFetch: false, isEvalSupported: false }).promise;
for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
  const page = await document.getPage(pageNumber);
  const text = await page.getTextContent();
  console.log(`PAGE ${pageNumber}`);
  console.log(text.items.filter((item): item is typeof item & { str: string; transform: number[] } => "str" in item && "transform" in item && typeof item.str === "string")
    .filter((item) => item.str.trim()).map((item) => `${item.transform[4]?.toFixed(0)} ${item.transform[5]?.toFixed(0)} ${item.str}`).join("\n"));
}
