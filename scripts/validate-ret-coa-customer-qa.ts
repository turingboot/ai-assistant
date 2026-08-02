import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { createCustomerTools } from "../src/brain/tools/index.js";
import { listDocumentFacts } from "../src/domain/postgres/documentFacts.js";

const product = "Retatrutide";
const batchNo = "RET-26032001";

function toolText(result: unknown): string {
  const content = (result as { content?: unknown })?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block as { text?: unknown }).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

async function main(): Promise<void> {
  const db = await createPostgresDb(process.env.DATABASE_URL ?? "");
  try {
    const tools = createCustomerTools({ db, waId: "coa-validation-ret" });
    const lookup = tools.find((tool) => tool.name === "lookup_verified_fact");
    if (!lookup) throw new Error("lookup_verified_fact tool is missing");

    const headerFacts = await listDocumentFacts(db, { product, scope: { batch: batchNo }, factType: "quality_report" });
    const resultFacts = await listDocumentFacts(db, { product, scope: { batch: batchNo }, factType: "quality_result" });
    const headerFailures: string[] = [];
    const itemFailures: string[] = [];

    for (const fact of headerFacts) {
      const result = await lookup.execute(
        `header-${fact.field}`,
        { kind: "quality_report", product, batch_no: batchNo, field: fact.field } as never,
        undefined,
        undefined,
        undefined as never,
      );
      const answer = toolText(result);
      if (!answer.includes(`Product: ${product}`)
        || !answer.includes(`Batch: ${batchNo}`)
        || !answer.includes(`${fact.field}: ${fact.value}`)
        || !answer.includes(`Evidence: ${fact.evidence}`)) {
        headerFailures.push(`${fact.field}: expected ${JSON.stringify(fact.value)}, got ${JSON.stringify(answer)}`);
      }
    }

    for (const fact of resultFacts) {
      const item = /^ITEMS:\s*(.+)$/mu.exec(fact.evidence)?.[1]?.trim() ?? fact.field;
      const spec = /^SPECIFICATIONS:\s*(.+)$/mu.exec(fact.evidence)?.[1]?.trim() ?? "";
      const observed = /^RESULTS:\s*(.+)$/mu.exec(fact.evidence)?.[1]?.trim() ?? "";
      const result = await lookup.execute(
        `item-${fact.field}`,
        { kind: "quality_report", product, batch_no: batchNo, field: item } as never,
        undefined,
        undefined,
        undefined as never,
      );
      const answer = toolText(result);
      if (!answer.includes(`Product: ${product}`)
        || !answer.includes(`Batch: ${batchNo}`)
        || !answer.includes(`Specification: ${spec}`)
        || !answer.includes(`Observed result: ${observed}`)
        || !answer.includes(`ITEMS: ${item}`)) {
        itemFailures.push(`${item}: spec=${JSON.stringify(spec)}, result=${JSON.stringify(observed)}, got=${JSON.stringify(answer)}`);
      }
    }

    const aminoResult = await lookup.execute(
      "parent-amino-acid-content",
      { kind: "quality_report", product, batch_no: batchNo, field: "氨基酸含量" } as never,
      undefined,
      undefined,
      undefined as never,
    );
    const aminoAnswer = toolText(aminoResult);
    const aminoItems = resultFacts
      .map((fact) => /^ITEMS:\s*(.+)$/mu.exec(fact.evidence)?.[1]?.trim() ?? "")
      .filter((item) => item.startsWith("Amino acid content - "));
    const aminoFailures = aminoItems.filter((item) => !aminoAnswer.includes(`ITEMS: ${item}`));

    console.log(JSON.stringify({
      product,
      batchNo,
      headerQuestions: headerFacts.length,
      itemQuestions: resultFacts.length,
      aminoAcidChildQuestions: aminoItems.length,
      headerFailures: headerFailures.length,
      itemFailures: itemFailures.length,
      aminoParentFailures: aminoFailures.length,
    }, null, 2));

    for (const failure of headerFailures) console.error(`HEADER_FAIL ${failure}`);
    for (const failure of itemFailures) console.error(`ITEM_FAIL ${failure}`);
    for (const failure of aminoFailures) console.error(`AMINO_PARENT_FAIL ${failure}`);
    if (headerFailures.length || itemFailures.length || aminoFailures.length) process.exitCode = 1;
  } finally {
    await db.close();
  }
}

await main();
