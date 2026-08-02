import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { importKnowledgeDocument } from "../src/domain/postgres/knowledge.js";

type Item = readonly [name: string, specification: string, result: string];
type Coa = { title: string; product: string; productNo: string; cas: string; formula: string; batch: string; quantity: string; mfg: string; retest: string; items: Item[] };

const lineItems = (parent: string, values: readonly (readonly [string, string, string])[]): Item[] => values.map(([name, specification, result]) => [`${parent} - ${name}`, specification, result]);
const retAmino = lineItems("Amino acid content", [["Tyr","2.7～3.3","3.0"],["Aib","1.8～2.2","2.0"],["Glu","4.5～5.5","5.0"],["Gly","3.6～4.4","4.1"],["Thr","1.8～2.2","2.0"],["Phe","1.8～2.2","2.0"],["Ser","4.5～5.5","4.9"],["Asp","1.8～2.2","2.0"],["Ile","1.8～2.2","2.0"],["αMeLeu","0.9～1.1","1.0"],["Leu","2.7～3.3","3.0"],["Lys","1.8～2.2","2.0"],["Ala","2.7～3.3","3.0"],["Pro","3.6～4.4","4.0"],["AEEA","Should be detected","Conforms"]]);
const trdAmino = lineItems("Amino acid content", [["Tyr","1.8～2.2","2.0"],["Glu","3.6～4.4","4.0"],["Gly","3.6～4.4","4.1"],["Thr","1.8～2.2","2.0"],["Phe","1.8～2.2","2.0"],["Ser","4.5～5.5","4.9"],["Asp","1.8～2.2","2.0"],["Ile","2.7～3.3","3.0"],["Leu","1.8～2.2","2.0"],["Lys","1.8～2.2","2.0"],["Ala","3.6～4.4","4.0"],["Val","0.9～1.1","1.0"],["Pro","3.6～4.4","4.0"],["Aib","1.8～2.2","2.0"],["AEEA","Should be detected","Conforms"]]);
const solvents = (parent: string): Item[] => lineItems(parent, [["Methylene chloride","NMT 600ppm","N.D"],["Acetonitrile","NMT 410ppm","N.D"],["Methyl tert-butyl ether","NMT 5000 ppm","N.D"],["DMF","NMT 880ppm","N.D"]]);
const coas: Coa[] = [{
  title: "RET-26032001 COA.pdf", product: "Retatrutide", productNo: "RET", cas: "2381089-83-2", formula: "C221H342N46O68", batch: "RET-26032001", quantity: "1581.1g", mfg: "Mar.20th, 2026", retest: "Mar.19th, 2028",
  items: [["Appearance","White or almost white loose powder","White loose powder"],["Solubility","Soluble in water","Conforms"],["Solution clarity and color","Clear and colorless liquid(C=30mg/ml)","Conforms"],["Identification - HPLC","The retention time of the principal peak of the test solution corresponds to that of the reference solution, as obtained in the Assay.","Conforms"],["Identification - Mass spectrum","4731.4±1.0","4732.2"],...retAmino,["Related substances(HPLC) - Largest peak Detected","NMT 0.5%","0.13%"],["Related substances(HPLC) - Total Peaks Detected","NMT 2.0%","0.73%"],["Purity(HPLC)","NLT 98.0%","99.3%"],["pH","6.5～8.5","7.2"],["Acid group ions - Trifluoroacetate ion","NMT 0.5%","N.D"],["Acid group ions - Acetate ion","NMT 0.5%","N.D"],["Water content(KF)","NMT 8.0%","3.2%"],["Sodium ion","1.0～2.0%","1.5%"],["Peptide content","NLT 90.0%","94.6%"],["Oligomer","NMT 0.5%","N.D"],...solvents("Residual solvent"),["Bacterial endotoxins","NMT 5EU/mg","<3EU/mg"],["Microbial Limits - Total aerobic bacteria","≤100cfu/g","Conforms"],["Microbial Limits - Mould & Yeast","≤10cfu/g","Conforms"],["Microbial Limits - Bile tolerant enterobacteria","absence in 1g","absent"],["Microbial Limits - Pseudomonas aeruginosa","absence in 1g","absent"],["Microbial Limits - Staphylococcus aureus","absence in 1g","absent"],["Assay","95.0%～105.0% (Calculated on anhydrous, ion-free basis)","99.3%"]],
}, {
  title: "TRD-26040101 COA.pdf", product: "Tirzepatide", productNo: "N/A", cas: "2023788-19-2", formula: "C225H348N48O68", batch: "TRD-26040101", quantity: "2.1kg", mfg: "Apr.01th, 2026", retest: "Mar.31th, 2028",
  items: [["Appearance","White or almost white loose powder","White loose powder"],["Solubility","Freely soluble in water","Conforms"],["Solution clarity and color","Clear and colorless","Conforms"],["Specific optical rotation [α]²⁰ᴰ","-20.0° to -40.0°(anhydrous and sodium ion-free substance)","-30.2°"],["Identification by HPLC","The retention time of the principal peak of the test solution corresponds to that of the reference solution, as obtained in the Assay.","Conforms"],["Mass spectrum","4813.5±1.0","4813.9"],["pH","6.5-8.5","6.6"],["Water content(KF)","NMT 8.0%","3.3%"],["Acid group ions - Trifluoroacetate ion","NMT 0.5%","N.D"],["Acid group ions - Acetate ion","NMT 0.5%","N.D"],["Related substances(HPLC) - Any individual impurity","NMT 0.5%","0.14%"],["Related substances(HPLC) - Total impurities","NMT 2.0%","0.59%"],["Purity(HPLC)","NLT 98.0%","99.4%"],["Sodium ion","1.0～2.0%","1.2%"],["High molecular protein","NMT 0.5%","N.D"],...trdAmino,...solvents("Residual solvent"),["Peptide content","NLT 90.0%","95.1%"],["Bacterial endotoxins","NMT 10EU/mg","<3EU/mg"],["Microbial limits - TAMC","NMT 100 cfu/g","<20cfu/g"],["Microbial limits - TYMC","NMT 100 cfu/g","<20cfu/g"],["Microbial limits - E.Coli","Absent","Absent"],["Assay(C₂₂₅H₃₄₈N₄₈O₆₈)","95.0%-105.0%(Calculated with reference to the anhydrous and sodium ion-free substance.)","99.6%"]],
}];

function markdown(coa: Coa): string {
  const conclusion = "This batch of product complies with Enterprise Standard.";
  const header = `### 【COA 表头与基本信息】\n- 产品名称 (Product)：${coa.product}\n- 产品编号 (Product No.)：${coa.productNo}\n- CAS No.：${coa.cas}\n- 分子式 (Molecular Formula)：${coa.formula}\n- 批次号 (Batch No.)：${coa.batch}\n- 报告编号 (Report No.)：N/A\n- 生产数量 (Quantity)：${coa.quantity}\n- 生产日期 (Mfg. Date)：${coa.mfg}\n- 复测日期 (Retest Date)：${coa.retest}\n- 检验结论 (Conclusion)：${conclusion}`;
  const index = `### 【COA 检测项目索引】\n- 产品名称 (Product)：${coa.product}\n- 产品编号 (Product No.)：${coa.productNo}\n- 批次号 (Batch No.)：${coa.batch}\n- 【ITEMS COUNT】：${coa.items.length}\n- 【ITEMS INDEX】：${coa.items.map(([name]) => name).join(" | ")}`;
  const blocks = coa.items.map(([name, spec, result]) => `### 【COA 检测数据块】\n- 【RETRIEVAL KEY】：${coa.product} | ${coa.productNo} | ${coa.batch} | ${name}\n- 产品名称 (Product)：${coa.product}\n- 产品编号 (Product No.)：${coa.productNo}\n- CAS No.：${coa.cas}\n- 批次号 (Batch No.)：${coa.batch}\n- 【ITEMS】：${name}\n- 【SPECIFICATIONS】：${spec}\n- 【RESULTS】：${result}`);
  // Keep the generated Markdown physically line-oriented; a literal backslash
  // followed by n would make every later block part of the first answer.
  return [header, index, ...blocks].join("\n\n").replaceAll("\\n", "\n");
}

const db = await createPostgresDb(process.env.DATABASE_URL ?? "");
try {
  for (const coa of coas) {
    await db.query(`DELETE FROM knowledge_documents
      WHERE title <> $1 AND (LOWER(title) LIKE '%coa%' OR LOWER(content) LIKE '%certificate of analysis%')
        AND content ILIKE $2`, [coa.title, `%${coa.batch}%`]);
    console.log(`${coa.title}: ${await importKnowledgeDocument(db, { scope: "general", title: coa.title, content: markdown(coa) })} (${coa.items.length} items)`);
  }
  const verification = await db.query<{ title: string; total: string; index: string; data: string }>(`SELECT d.title, COUNT(*)::text AS total,
    COUNT(*) FILTER (WHERE c.chunk_kind = 'coa_index')::text AS index,
    COUNT(*) FILTER (WHERE c.chunk_kind = 'coa_test_result')::text AS data
    FROM knowledge_documents d JOIN knowledge_chunks c ON c.document_id = d.id
    WHERE d.title = ANY($1::text[]) GROUP BY d.title ORDER BY d.title`, [coas.map((coa) => coa.title)]);
  console.log(verification.rows);
  const tagVerification = await db.query<{ title: string; batch: string; product: string }>(`SELECT d.title,
    COUNT(*) FILTER (WHERE t.tag_type = 'batch')::text AS batch,
    COUNT(*) FILTER (WHERE t.tag_type = 'product')::text AS product
    FROM knowledge_documents d JOIN knowledge_chunks c ON c.document_id = d.id
    LEFT JOIN knowledge_chunk_tags t ON t.chunk_id = c.id
    WHERE d.title = ANY($1::text[]) GROUP BY d.title ORDER BY d.title`, [coas.map((coa) => coa.title)]);
  console.log(tagVerification.rows);
  for (const coa of coas) {
    const stored = (await db.query<{ content: string }>("SELECT content FROM knowledge_documents WHERE title = $1", [coa.title])).rows[0]?.content;
    if (stored !== markdown(coa).trim()) throw new Error(`${coa.title}: stored Markdown does not match the verified ledger`);
    const chunks = (await db.query<{ content: string }>(`SELECT c.content FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
      WHERE d.title = $1 AND c.chunk_kind = 'coa_test_result' ORDER BY c.chunk_index`, [coa.title])).rows;
    if (chunks.length !== coa.items.length) throw new Error(`${coa.title}: item count mismatch`);
    for (const [position, [name, specification, result]] of coa.items.entries()) {
      const chunk = chunks[position]?.content ?? "";
      const retrievalKey = `${coa.product} | ${coa.productNo} | ${coa.batch} | ${name}`;
      // Forward: the item question has exactly one expected spec/result block.
      if (!chunk.includes(`- 【RETRIEVAL KEY】：${retrievalKey}`) || !chunk.includes(`- 【SPECIFICATIONS】：${specification}`) || !chunk.includes(`- 【RESULTS】：${result}`)) {
        throw new Error(`${coa.title}: forward validation failed for ${name}`);
      }
      // Reverse: every answer block carries the original product, batch, and item.
      if (!chunk.includes(`- 产品名称 (Product)：${coa.product}`) || !chunk.includes(`- 批次号 (Batch No.)：${coa.batch}`) || !chunk.includes(`- 【ITEMS】：${name}`)) {
        throw new Error(`${coa.title}: reverse validation failed for ${name}`);
      }
    }
    console.log(`${coa.title}: full forward/reverse validation passed for ${coa.items.length} items`);
  }
} finally { await db.close(); }
