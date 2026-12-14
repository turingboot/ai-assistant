import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database, SqlClient } from "../../db/database.js";
import { validateImportProposal, type ImportChange, type ImportDraft, type ImportMessage, type ImportResult, type ProductSnapshot } from "../adminImport.js";
import { normalizePricingVariantInput, validatePricingVariantInput } from "../pricingVariants.js";
import { validatePriceRules } from "../quote.js";
import { getPriceRules, getProductByCode, listProducts, normalizeProductName, upsertProductWithin } from "./products.js";
import { getPricingVariantByName, upsertPricingVariantWithin } from "./pricingVariants.js";
import { getFaqByQuestion, normalizeQuestion, upsertFaq } from "./faqs.js";
import { getKnowledgeDocument, importKnowledgeDocumentWithin, setKnowledgeDocumentStatus } from "./knowledge.js";
import { analyzeDocument, saveDocumentAnalysisWithin } from "./documentFacts.js";

export class ImportConflict extends Error {}
interface SessionRow { id: string; messages: ImportMessage[]; processing_token: string | null; processing_until: string; }
export async function createImportSession(db: SqlClient): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO admin_import_sessions (id, created_at, updated_at) VALUES ($1, $2, $2)", [id, Date.now()]);
  return id;
}
export async function getImportSession(db: SqlClient, id: string) {
  const row = (await db.query<SessionRow>("SELECT id, messages, processing_token, processing_until FROM admin_import_sessions WHERE id = $1", [id])).rows[0];
  if (!row) throw new Error("导入会话不存在，请新建会话");
  const draft = (await db.query<ImportDraft>("SELECT id, status, changes, result FROM admin_import_drafts WHERE session_id = $1 ORDER BY sequence DESC LIMIT 1", [id])).rows[0] ?? null;
  return { id, messages: row.messages, processing: Number(row.processing_until) > Date.now(), draft };
}
export async function claimImportSession(db: SqlClient, id: string): Promise<string> {
  const token = randomUUID();
  const result = await db.query("UPDATE admin_import_sessions SET processing_token = $2, processing_until = $3 WHERE id = $1 AND processing_until <= $4 RETURNING id", [id, token, Date.now() + 300000, Date.now()]);
  if (!result.rowCount) throw new ImportConflict("会话正在处理或不存在，请稍后重试");
  return token;
}
export async function releaseImportSession(db: SqlClient, id: string, token: string): Promise<void> {
  await db.query("UPDATE admin_import_sessions SET processing_token = NULL, processing_until = 0 WHERE id = $1 AND processing_token = $2", [id, token]);
}
export async function appendImportMessage(db: SqlClient, id: string, token: string, message: ImportMessage): Promise<void> {
  const result = await db.query("UPDATE admin_import_sessions SET messages = messages || $3::jsonb, updated_at = $4 WHERE id = $1 AND processing_token = $2 AND processing_until > $4 RETURNING id", [id, token, JSON.stringify([message]), Date.now()]);
  if (!result.rowCount) throw new ImportConflict("会话已过期，请刷新后重试");
}
async function productSnapshot(db: SqlClient, code: string): Promise<ProductSnapshot | null> {
  const product = await getProductByCode(db, code);
  return product ? { ...product, priceRules: await getPriceRules(db, product.id) } : null;
}
async function faqSnapshot(db: SqlClient, question: string) {
  return await getFaqByQuestion(db, question) ?? null;
}
async function documentSnapshot(db: SqlClient, title: string) {
  const row = (await db.query<{ id: string }>("SELECT id FROM knowledge_documents WHERE scope = 'general' AND title = $1", [title])).rows[0];
  return row ? await getKnowledgeDocument(db, Number(row.id)) ?? null : null;
}
async function pricingVariantSnapshot(db: SqlClient, name: string) {
  return await getPricingVariantByName(db, name) ?? null;
}

/** This tool saves only a draft; production writes are exclusively in applyImportDraft. */
export async function prepareImportDraft(db: Database, sessionId: string, token: string, input: unknown): Promise<ImportDraft> {
  validateImportProposal(input);
  return db.withTransaction(async (client) => {
    const session = (await client.query<SessionRow>("SELECT id, messages, processing_token, processing_until FROM admin_import_sessions WHERE id = $1 FOR UPDATE", [sessionId])).rows[0];
    if (session?.processing_token !== token || Number(session.processing_until) <= Date.now()) throw new ImportConflict("导入会话已过期");
    const changes: ImportChange[] = [];
    const keys = new Set<string>();
    const unique = (key: string) => { if (keys.has(key)) throw new Error("同一草稿中存在重复条目，请合并后重试"); keys.add(key); };
    for (const item of input.products) {
      const code = item.code.trim();
      unique(`product:${code}`);
      const before = await productSnapshot(client, code);
      const name = item.name?.trim() ?? before?.name;
      if (!name) throw new Error(`新商品 ${code} 缺少名称`);
      // Mirror the catalog's description inheritance so the preview shows the actual write.
      const family = await listProducts(client, { query: name });
      const inherited = [...new Set(family.filter((p) => normalizeProductName(p.name) === normalizeProductName(name)).flatMap((p) => p.description?.trim() ? [p.description.trim()] : []))];
      const after = {
        code, name,
        description: item.description?.trim() || before?.description || (inherited.length === 1 ? inherited[0]! : null),
        spec: item.spec === undefined ? before?.spec ?? null : item.spec?.trim() || null,
        imageUrl: before?.imageUrl ?? null, testReportUrl: before?.testReportUrl ?? null,
        attrs: before?.attrs ?? {}, priceRules: item.priceRules ?? before?.priceRules ?? [],
      };
      const errors = validatePriceRules(after.priceRules);
      if (errors.length) throw new Error(`${code}: ${errors.join("；")}`);
      changes.push({ kind: "product", key: code, before, after });
    }
    for (const item of input.faqs) {
      const question = item.question.trim();
      if (!normalizeQuestion(question)) throw new Error("FAQ 问题不能只有标点");
      unique(`faq:${normalizeQuestion(question)}`);
      const before = await faqSnapshot(client, question);
      const productCode = item.productCode === undefined ? before?.productCode ?? null : item.productCode?.trim() || null;
      if (productCode && !input.products.some((p) => p.code.trim() === productCode) && !await getProductByCode(client, productCode)) throw new Error(`FAQ 关联的商品 ${productCode} 不存在`);
      changes.push({ kind: "faq", key: question, before, after: { question, answer: item.answer.trim(), productCode } });
    }
    for (const item of input.documents) {
      const title = item.title.trim();
      unique(`document:${title}`);
      changes.push({ kind: "document", key: title, before: await documentSnapshot(client, title), after: { title, content: item.content.trim() } });
    }
    for (const item of input.pricingVariants ?? []) {
      const name = item.name.trim();
      unique(`pricing_variant:${name.toLocaleLowerCase()}`);
      const before = await pricingVariantSnapshot(client, name);
      const multiplier = item.multiplier ?? before?.multiplier;
      const packSize = item.packSize ?? before?.packSize;
      const moqPieces = item.moqPieces ?? before?.moqPieces;
      if (multiplier === undefined) throw new Error(`新特殊规格 ${name} 缺少价格倍率`);
      if (packSize === undefined) throw new Error(`新特殊规格 ${name} 缺少每组支数`);
      if (moqPieces === undefined) throw new Error(`新特殊规格 ${name} 缺少最低起订量`);
      const after = normalizePricingVariantInput({
        name,
        aliases: item.aliases ?? before?.aliases ?? [],
        multiplier,
        basePackSize: item.basePackSize ?? before?.basePackSize ?? 10,
        baseUnitLabel: item.baseUnitLabel ?? before?.baseUnitLabel ?? "盒",
        packSize,
        packUnitLabel: item.packUnitLabel ?? before?.packUnitLabel ?? "组",
        pieceUnitLabel: item.pieceUnitLabel ?? before?.pieceUnitLabel ?? "支",
        moqPieces,
        tierMode: item.tierMode ?? before?.tierMode ?? "matched_base_tier",
        appliesTo: item.appliesTo ?? before?.appliesTo ?? "all",
        includedProductCodes: item.includedProductCodes ?? before?.includedProductCodes ?? [],
        excludedProductCodes: item.excludedProductCodes ?? before?.excludedProductCodes ?? [],
        notes: item.notes === undefined ? before?.notes ?? null : item.notes?.trim() || null,
        status: item.status ?? before?.status ?? "active",
      });
      const errors = validatePricingVariantInput(after);
      if (errors.length) throw new Error(`${name}: ${errors.join("；")}`);
      for (const code of [...after.includedProductCodes, ...after.excludedProductCodes]) {
        if (!input.products.some((p) => p.code.trim().toUpperCase() === code.toUpperCase()) && !await getProductByCode(client, code)) {
          throw new Error(`特殊规格 ${name} 引用的商品 ${code} 不存在`);
        }
      }
      changes.push({ kind: "pricing_variant", key: after.name, before, after });
    }
    const id = randomUUID();
    await client.query("UPDATE admin_import_drafts SET status = 'superseded' WHERE session_id = $1 AND status = 'pending'", [sessionId]);
    await client.query("INSERT INTO admin_import_drafts (id, session_id, status, changes, created_at) VALUES ($1, $2, 'pending', $3, $4)", [id, sessionId, JSON.stringify(changes), Date.now()]);
    return { id, status: "pending", changes, result: null };
  });
}

/** Called only by the authenticated confirmation endpoint, never exposed as an AI tool. */
export async function applyImportDraft(db: Database, sessionId: string, draftId: string): Promise<ImportResult> {
  return db.withTransaction(async (client) => {
    const session = (await client.query<SessionRow>("SELECT id, messages, processing_token, processing_until FROM admin_import_sessions WHERE id = $1 FOR UPDATE", [sessionId])).rows[0];
    if (!session) throw new Error("会话不存在");
    if (Number(session.processing_until) > Date.now()) throw new ImportConflict("AI 正在处理，请等待草稿完成");
    const draft = (await client.query<ImportDraft>("SELECT id, status, changes, result FROM admin_import_drafts WHERE id = $1 AND session_id = $2 FOR UPDATE", [draftId, sessionId])).rows[0];
    if (!draft) throw new Error("草稿不存在");
    if (draft.status === "applied") return draft.result!;
    if (draft.status !== "pending") throw new ImportConflict("草稿已被更新，请刷新后确认最新版本");
    // Lock missing targets too: a concurrent manual INSERT must not be silently
    // overwritten by an upsert after the operator reviewed an 'add' preview.
    await client.query("LOCK TABLE products, faqs, knowledge_documents, pricing_variants IN SHARE ROW EXCLUSIVE MODE");
    for (const change of draft.changes) {
      const current = change.kind === "product" ? await productSnapshot(client, change.key)
        : change.kind === "faq" ? await faqSnapshot(client, change.key)
          : change.kind === "pricing_variant" ? await pricingVariantSnapshot(client, change.key)
            : await documentSnapshot(client, change.key);
      if (!isDeepStrictEqual(current, change.before)) throw new ImportConflict(`${change.key} 已被其他操作修改，请让助手重新生成草稿`);
    }
    const result: ImportResult = { productCodes: [], faqIds: [], documentIds: [], pricingVariantNames: [] };
    for (const change of draft.changes) {
      if (change.kind === "product") {
        // Inheritance was resolved in the preview; do not inherit new values
        // from a different SKU that changed after the operator reviewed it.
        const written = await upsertProductWithin(client, change.after, { source: "manual", sourceDocument: `admin-import:${draftId}`, reason: "管理员确认 AI 导入草稿" }, { inheritDescription: false });
        if (!written.ok) throw new Error(written.errors.join("；"));
        result.productCodes.push(change.key);
      } else if (change.kind === "faq") {
        result.faqIds.push(await upsertFaq(client, { ...change.after, ...(change.before ? { id: change.before.id } : {}) }));
      } else if (change.kind === "pricing_variant") {
        const written = await upsertPricingVariantWithin(client, change.after);
        if (!written.ok) throw new Error(written.errors.join("；"));
        result.pricingVariantNames.push(written.variant.name);
      } else {
        const documentId = await importKnowledgeDocumentWithin(client, { scope: "general", ...change.after });
        if (change.before?.status === "disabled") await setKnowledgeDocumentStatus(client, documentId, "disabled");
        await saveDocumentAnalysisWithin(client, documentId, change.key, analyzeDocument(change.key, change.after.content), "text");
        result.documentIds.push(documentId);
      }
    }
    await client.query("UPDATE admin_import_drafts SET status = 'applied', result = $2, applied_at = $3 WHERE id = $1", [draftId, JSON.stringify(result), Date.now()]);
    const variantSummary = result.pricingVariantNames.length ? `、${result.pricingVariantNames.length} 条特殊规格规则` : "";
    const message: ImportMessage = { role: "assistant", text: `导入完成：${result.productCodes.length} 个商品、${result.faqIds.length} 条 FAQ、${result.documentIds.length} 份知识资料${variantSummary}。`, createdAt: Date.now() };
    await client.query("UPDATE admin_import_sessions SET messages = messages || $2::jsonb, updated_at = $3 WHERE id = $1", [sessionId, JSON.stringify([message]), Date.now()]);
    return result;
  });
}
