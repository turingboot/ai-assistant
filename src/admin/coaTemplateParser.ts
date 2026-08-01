import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

interface Token {
  text: string;
  x: number;
  y: number;
  width: number;
  page: number;
}

interface Row {
  page: number;
  y: number;
  item: string;
  specification: string;
  result: string;
  line: string;
}

interface CoaValue {
  item: string;
  specification: string;
  result: string;
}

const GROUP_NAMES = [
  "Amino acid content",
  "Residual solvent",
  "Acid group ions",
  "Related substances(HPLC)",
  "Microbial Limits",
  "Microbial limits",
] as const;

const CHILD_NAMES = [
  "Tyr",
  "Aib",
  "Glu",
  "Gly",
  "Thr",
  "Phe",
  "Ser",
  "Asp",
  "Ile",
  "αMeLeu",
  "Leu",
  "Lys",
  "Ala",
  "Val",
  "Pro",
  "AEEA",
  "Methylene chloride",
  "Acetonitrile",
  "Methyl tert-butyl ether",
  "DMF",
  "Total aerobic bacteria",
  "Mould & Yeast",
  "Bile tolerant enterobacteria",
  "Pseudomonas aeruginosa",
  "Staphylococcus aureus",
  "TAMC",
  "TYMC",
  "E.Coli",
  "Trifluoroacetate ion",
  "Acetate ion",
  "Largest peak Detected",
  "Total Peaks Detected",
  "Any individual impurity",
  "Total impurities",
] as const;

function clean(value: string): string {
  return value
    .replace(/\s+/gu, " ")
    .replace(/\s+([,.:;%°)])/gu, "$1")
    .replace(/([(])\s+/gu, "$1")
    .replace(/(?<=[A-Za-z])\s*-\s*(?=[A-Za-z])/gu, "-")
    .replace(/(\d)\s*\.\s*(\d)/gu, "$1.$2")
    .replace(/\bN\s*M\s*T\b/giu, "NMT")
    .replace(/\bN\s*L\s*T\b/giu, "NLT")
    .replace(/\b([CHNO])\s+(\d)/gu, "$1$2")
    .replace(/conte\s*n\s*t/giu, "content")
    .replace(/c\s+ontent/giu, "content")
    .replace(/B\s+atch/giu, "Batch")
    .replace(/e\s+ndotoxins/giu, "endotoxins")
    .replace(/l\s+imits/giu, "limits")
    .replace(/\s*〜\s*/gu, "〜")
    .replace(/\s*～\s*/gu, "～")
    .trim();
}

function joinTokens(tokens: readonly Token[]): string {
  const sorted = [...tokens].sort((left, right) => left.x - right.x);
  let output = "";
  let previous: Token | undefined;
  for (const token of sorted) {
    if (!output) {
      output = token.text;
    } else {
      const gap = token.x - ((previous?.x ?? 0) + (previous?.width ?? 0));
      const glue = gap < 1.5
        || /^[,.:;%°)\]]/u.test(token.text)
        || /[(\[]$/u.test(output)
        || /^[-~〜～]/u.test(token.text)
        || /[-~〜～]$/u.test(output)
        || (/^[a-z]$/iu.test(token.text) && gap < 6)
        || (/^\d$/u.test(token.text) && gap < 6);
      output += glue ? token.text : ` ${token.text}`;
    }
    previous = token;
  }
  return clean(output);
}

function normalizeItem(value: string): string {
  return clean(value)
    .replace(/\bb\s+y\b/giu, "by")
    .replace(/^Identificationby HPLC$/iu, "Identification by HPLC")
    .replace(/^Peptidecontent$/iu, "Peptide content")
    .replace(/^Bacterialendotoxins$/iu, "Bacterial endotoxins")
    .replace(/^Identification\s+by\s+HPLC$/iu, "Identification by HPLC")
    .trim();
}

function normalizeSpec(value: string): string {
  return clean(value)
    .replace(/([A-Za-z])\s+:/gu, "$1:")
    .replace(/NMT\s+0\.5\s*%/giu, "NMT 0.5%")
    .replace(/NMT\s+2\.0\s*%/giu, "NMT 2.0%")
    .replace(/NMT\s+100\s+cfu\/g/giu, "NMT 100 cfu/g")
    .replace(/NMT\s+10\s+0\s+cfu\/g/giu, "NMT 100 cfu/g")
    .trim();
}

function normalizeResult(value: string): string {
  return clean(value).replace(/^＜/u, "<").trim();
}

function buildRows(tokens: readonly Token[]): Row[] {
  const rows: Row[] = [];
  for (const page of [...new Set(tokens.map((token) => token.page))].sort((left, right) => left - right)) {
    const pageTokens = tokens.filter((token) => token.page === page);
    const groups: Token[][] = [];
    for (const token of [...pageTokens].sort((left, right) => right.y - left.y || left.x - right.x)) {
      const group = groups.find((candidate) => Math.abs(candidate[0]!.y - token.y) <= 6);
      if (group) group.push(token);
      else groups.push([token]);
    }
    rows.push(...groups.map((group) => {
      const y = group.reduce((sum, token) => sum + token.y, 0) / group.length;
      return {
        page,
        y,
        item: normalizeItem(joinTokens(group.filter((token) => token.x < 185))),
        specification: normalizeSpec(joinTokens(group.filter((token) => token.x >= 185 && token.x < 430))),
        result: normalizeResult(joinTokens(group.filter((token) => token.x >= 430))),
        line: joinTokens(group),
      };
    }));
  }
  return rows;
}

function splitChild(specification: string): { name: string; specification: string } | undefined {
  const text = normalizeSpec(specification);
  const colon = /^([^:]+):\s*(.+)$/u.exec(text);
  if (colon) return { name: colon[1]!.trim(), specification: colon[2]!.trim() };
  for (const name of CHILD_NAMES) {
    const prefix = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s+(.+)$`, "iu").exec(text);
    if (prefix) return { name, specification: text };
  }
  return undefined;
}

function inferredGroup(specification: string): string | undefined {
  const child = splitChild(specification);
  if (!child) return undefined;
  if (/^(?:Tyr|Aib|Glu|Gly|Thr|Phe|Ser|Asp|Ile|αMeLeu|Leu|Lys|Ala|Val|Pro|AEEA)$/iu.test(child.name)) return "Amino acid content";
  if (/^(?:Methylene chloride|Acetonitrile|Methyl tert-butyl ether|DMF)$/iu.test(child.name)) return "Residual solvent";
  if (/^(?:TAMC|TYMC|E\.Coli|Total aerobic bacteria|Mould & Yeast|Bile tolerant enterobacteria|Pseudomonas aeruginosa|Staphylococcus aureus)$/iu.test(child.name)) return "Microbial";
  if (/^(?:Trifluoroacetate ion|Acetate ion)$/iu.test(child.name)) return "Acid group ions";
  if (/^(?:Largest peak Detected|Total Peaks Detected|Any individual impurity|Total impurities)$/iu.test(child.name)) return "Related substances(HPLC)";
  return undefined;
}

function nearestGroupLabel(rows: readonly Row[], page: number, canonical: string): string {
  const label = rows.find((row) => row.page === page && GROUP_NAMES.some((name) => name.toLowerCase() === row.item.toLowerCase()) && (
    canonical === "Microbial" ? /^Microbial\s+limits$/iu.test(row.item) : row.item.toLowerCase() === canonical.toLowerCase()
  ))?.item;
  if (label) return label;
  if (canonical === "Microbial") return "Microbial limits";
  return canonical;
}

function push(target: CoaValue[], item: string, rows: readonly Row[]): void {
  const specification = normalizeSpec(rows.map((row) => row.specification).filter(Boolean).join(" "));
  const result = normalizeResult(rows.map((row) => row.result).filter(Boolean).join(" "));
  if (item && specification && result) target.push({ item, specification, result });
}

function parseTableRows(rows: readonly Row[]): CoaValue[] {
  const tableRows = rows.filter((row) => row.line && !/^Certificate of Analysis$/iu.test(row.line));
  const headerIndex = tableRows.findIndex((row) => /ITEMS.*SPECIFICATIONS.*RESULTS/iu.test(row.line));
  if (headerIndex < 0) return [];
  const body = tableRows.slice(headerIndex + 1).filter((row) => !/^Conclusion:/iu.test(row.line));
  const output: CoaValue[] = [];
  const used = new Set<Row>();

  for (const row of body) {
    if (used.has(row)) continue;
    const samePage = body.filter((candidate) => candidate.page === row.page);

    if (/^Storage$/iu.test(row.item)) {
      const specification = normalizeSpec([row.specification, row.result].filter(Boolean).join(" "));
      if (specification) output.push({ item: "Storage", specification, result: "N/A" });
      used.add(row);
      continue;
    }

    if (/^Identification$/iu.test(row.item) && !row.specification && !row.result) {
      used.add(row);
      continue;
    }

    if (/^(?:HPLC)$/iu.test(row.item) && row.specification && row.result
      && samePage.some((candidate) => /^Identification$/iu.test(candidate.item) && Math.abs(candidate.y - row.y) < 35)) {
      const region = samePage.filter((candidate) => candidate.y >= row.y - 18 && candidate.y <= row.y + 18 && (candidate.specification || candidate.result));
      push(output, "Identification - HPLC", region);
      region.forEach((candidate) => used.add(candidate));
      continue;
    }

    if (/^(?:Mass|spectrum)$/iu.test(row.item)
      && samePage.some((candidate) => /^Identification$/iu.test(candidate.item) && Math.abs(candidate.y - row.y) < 35)) {
      const region = samePage.filter((candidate) => candidate.y >= row.y - 20 && candidate.y <= row.y + 5 && (candidate.specification || candidate.result));
      push(output, "Identification - Mass spectrum", region);
      region.forEach((candidate) => used.add(candidate));
      continue;
    }

    if (/^Specific optical rotation$/iu.test(row.item)) {
      const region = samePage.filter((candidate) => Math.abs(candidate.y - row.y) <= 18);
      push(output, "Specific optical rotation [α]²⁰ᴰ", region);
      region.forEach((candidate) => used.add(candidate));
      continue;
    }

    if (/^Identification\s+by\s+HPLC$/iu.test(row.item)) {
      const region = samePage.filter((candidate) => Math.abs(candidate.y - row.y) <= 18);
      push(output, "Identification by HPLC", region);
      region.forEach((candidate) => used.add(candidate));
      continue;
    }

    if (/^Assay\b/iu.test(row.item)) {
      const region = samePage.filter((candidate) => Math.abs(candidate.y - row.y) <= 18);
      push(output, row.item, region);
      region.forEach((candidate) => used.add(candidate));
      continue;
    }

    if (row.specification && row.result) {
      const group = inferredGroup(row.specification);
      if (group) {
        const child = splitChild(row.specification);
        if (child) output.push({
          item: `${nearestGroupLabel(body, row.page, group)} - ${child.name}`,
          specification: child.specification,
          result: row.result,
        });
        used.add(row);
        continue;
      }
      if (row.item) {
        push(output, row.item, [row]);
        used.add(row);
        continue;
      }
    }
  }

  return output.filter((row) => !/^Conclusion:/iu.test(row.item));
}

function headerValue(rows: readonly Row[], pattern: RegExp, startX: number, endX: number, tokens: readonly Token[]): string {
  const row = rows.find((candidate) => pattern.test(candidate.line.replace(/\s+/gu, "")));
  if (!row) return "N/A";
  return joinTokens(tokens.filter((token) => token.page === row.page && Math.abs(token.y - row.y) <= 6 && token.x >= startX && token.x < endX)) || "N/A";
}

/** Some supplier COAs wrap a long peptide sequence across several visual rows. */
function multilineHeaderValue(rows: readonly Row[], pattern: RegExp, nextPattern: RegExp, startX: number, tokens: readonly Token[]): string {
  const row = rows.find((candidate) => pattern.test(candidate.line.replace(/\s+/gu, "")));
  if (!row) return "N/A";
  const next = rows.find((candidate) => candidate.page === row.page && candidate.y < row.y && nextPattern.test(candidate.line.replace(/\s+/gu, "")));
  const upperY = row.y + 24;
  const lowerY = next ? next.y + 8 : row.y - 48;
  const selected = tokens.filter((token) => token.page === row.page
    && token.x >= startX
    && token.y <= upperY
    && token.y > lowerY);
  const visualRows: Token[][] = [];
  for (const token of [...selected].sort((left, right) => right.y - left.y || left.x - right.x)) {
    const visualRow = visualRows.find((candidate) => Math.abs(candidate[0]!.y - token.y) <= 6);
    if (visualRow) visualRow.push(token);
    else visualRows.push([token]);
  }
  const lines = visualRows.map((visualRow) => joinTokens(visualRow)).filter(Boolean);
  if (lines.length === 0) return "N/A";
  return lines.reduce((value, line) => `${value}${value.endsWith("-") || line.startsWith("-") ? "" : "-"}${line}`)
    .replace(/-{2,}/gu, "-");
}

export async function extractSupplierCoaMarkdown(buffer: Buffer): Promise<string | undefined> {
  const document = await pdfjs.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false }).promise;
  const tokens: Token[] = [];
  for (let page = 1; page <= document.numPages; page++) {
    const text = await (await document.getPage(page)).getTextContent();
    for (const item of text.items) {
      if (!("str" in item) || !("transform" in item) || typeof item.str !== "string" || !item.str.trim()) continue;
      tokens.push({ text: item.str.trim(), x: item.transform[4] ?? 0, y: item.transform[5] ?? 0, width: "width" in item && typeof item.width === "number" ? item.width : 0, page });
    }
  }
  const allText = tokens.map((token) => token.text).join(" ");
  if (!/Certificate of Analysis/iu.test(allText) || !/ITEMS/iu.test(allText) || !/SPECIFICATIONS/iu.test(allText) || !/RESULTS/iu.test(allText)) return undefined;

  const rows = buildRows(tokens);
  const product = headerValue(rows, /^Product/i, 180, 320, tokens);
  const productNo = headerValue(rows, /^ProductNo/i, 180, 320, tokens);
  const batch = headerValue(rows, /BatchNo/i, 180, 320, tokens);
  const cas = headerValue(rows, /CASNo/i, 430, 540, tokens);
  const mfg = headerValue(rows, /Mfg\.Date/i, 180, 320, tokens);
  const quantity = headerValue(rows, /Quantity/i, 430, 540, tokens);
  const retest = headerValue(rows, /RetestDate/i, 430, 540, tokens);
  const formula = headerValue(rows, /MolecularFormula/i, product === "Tirzepatide" ? 180 : 430, product === "Tirzepatide" ? 300 : 540, tokens);
  const sequence = multilineHeaderValue(rows, /^Sequence/i, /BatchNo/i, 180, tokens);
  if ([product, batch, cas].some((value) => value === "N/A")) return undefined;

  const parsed = parseTableRows(rows);
  if (parsed.length < 8) return undefined;
  const conclusion = rows.find((row) => /^Conclusion:/iu.test(row.line))?.line.replace(/^Conclusion:\s*/iu, "").trim() ?? "N/A";
  const header = [
    "### \u3010COA \u8868\u5934\u4e0e\u57fa\u672c\u4fe1\u606f\u3011",
    ...(sequence === "N/A" ? [] : [`- Sequence: ${sequence}`]),
    `- \u4ea7\u54c1\u540d\u79f0 (Product)：${product}`,
    `- \u4ea7\u54c1\u7f16\u53f7 (Product No.)：${productNo}`,
    `- CAS No.：${cas}`,
    `- \u5206\u5b50\u5f0f (Molecular Formula)：${formula}`,
    `- \u6279\u6b21\u53f7 (Batch No.)：${batch}`,
    "- \u62a5\u544a\u7f16\u53f7 (Report No.)：N/A",
    `- \u751f\u4ea7\u6570\u91cf (Quantity)：${quantity}`,
    `- \u751f\u4ea7\u65e5\u671f (Mfg. Date)：${mfg}`,
    `- \u590d\u6d4b\u65e5\u671f (Retest Date)：${retest}`,
    `- \u68c0\u9a8c\u7ed3\u8bba (Conclusion)：${conclusion}`,
  ].join("\n");
  const index = [
    "### \u3010COA \u68c0\u6d4b\u9879\u76ee\u7d22\u5f15\u3011",
    `- \u4ea7\u54c1\u540d\u79f0 (Product)：${product}`,
    `- \u4ea7\u54c1\u7f16\u53f7 (Product No.)：${productNo}`,
    `- \u6279\u6b21\u53f7 (Batch No.)：${batch}`,
    `- \u3010ITEMS COUNT\u3011：${parsed.length}`,
    `- \u3010ITEMS INDEX\u3011：${parsed.map((row) => row.item).join(" | ")}`,
  ].join("\n");
  const blocks = parsed.map((row) => [
    "### \u3010COA \u68c0\u6d4b\u6570\u636e\u5757\u3011",
    `- \u3010RETRIEVAL KEY\u3011：${product} | ${productNo} | ${batch} | ${row.item}`,
    `- \u4ea7\u54c1\u540d\u79f0 (Product)：${product}`,
    `- \u4ea7\u54c1\u7f16\u53f7 (Product No.)：${productNo}`,
    `- CAS No.：${cas}`,
    `- \u6279\u6b21\u53f7 (Batch No.)：${batch}`,
    `- \u3010ITEMS\u3011：${row.item}`,
    `- \u3010SPECIFICATIONS\u3011：${row.specification}`,
    `- \u3010RESULTS\u3011：${row.result}`,
  ].join("\n"));
  return [header, index, ...blocks].join("\n\n");
}
