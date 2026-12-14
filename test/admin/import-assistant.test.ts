import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import * as XLSX from "xlsx";
import type { Database } from "../../src/db/database.js";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";
import { createAdminApp } from "../../src/admin/server.js";
import { createImportAssistantTools, sendImportMessage } from "../../src/admin/importAssistant.js";
import { applyImportDraft, claimImportSession, createImportSession, getImportSession, prepareImportDraft, releaseImportSession } from "../../src/domain/postgres/adminImport.js";
import { getPriceRules, getProductByCode, upsertProduct } from "../../src/domain/postgres/products.js";
import { getKnowledgeDocument, importKnowledgeDocument, setKnowledgeDocumentStatus } from "../../src/domain/postgres/knowledge.js";
import { listPricingVariants } from "../../src/domain/postgres/pricingVariants.js";
import { listFaqsWithStatus } from "../../src/domain/postgres/faqs.js";
import type { ImportProposal } from "../../src/domain/adminImport.js";

const authorization = `Basic ${Buffer.from("admin:test-password").toString("base64")}`;
const empty = { products: [], faqs: [], documents: [] };
describe("admin import assistant", () => {
  let db: Database;
  let dispose: () => Promise<void>;
  beforeEach(async () => { ({ db, dispose } = await createPostgresTestDatabase()); });
  afterEach(async () => { await dispose?.(); });
  async function draft(input: ImportProposal, id?: string) {
    const sessionId = id ?? await createImportSession(db);
    const token = await claimImportSession(db, sessionId);
    try { return { sessionId, draft: await prepareImportDraft(db, sessionId, token, input) }; }
    finally { await releaseImportSession(db, sessionId, token); }
  }
  it("preserves omitted fields and prices; commits a mixed batch once, including knowledge chunks", async () => {
    const priceRules = [{ minQty: 1, maxQty: null, unitPriceMinor: 1250, currency: "USD", moq: null }];
    await upsertProduct(db, { code: "A1", name: "Existing", spec: "5 mg", imageUrl: "https://example.com/a.png", attrs: { dose: "5mg" }, priceRules });
    const prepared = await draft({
      products: [{ code: "A1", description: "Updated description" }],
      faqs: [{ question: "How do you ship?", answer: "Tracked delivery", productCode: "A1" }],
      documents: [{ title: "Delivery policy", content: "Orders ship with tracking numbers." }],
    });
    expect((await getProductByCode(db, "A1"))?.description).toBeNull();
    expect(await listFaqsWithStatus(db)).toHaveLength(0);
    const result = await applyImportDraft(db, prepared.sessionId, prepared.draft.id);
    const product = (await getProductByCode(db, "A1"))!;
    expect(product).toMatchObject({ description: "Updated description", spec: "5 mg", imageUrl: "https://example.com/a.png", attrs: { dose: "5mg" } });
    expect(await getPriceRules(db, product.id)).toEqual(priceRules);
    expect(result).toMatchObject({ productCodes: ["A1"], faqIds: [expect.any(Number)], documentIds: [expect.any(Number)] });
    expect((await db.query("SELECT id FROM knowledge_chunks WHERE document_id = $1", [result.documentIds[0]])).rowCount).toBeGreaterThan(0);
    expect(await applyImportDraft(db, prepared.sessionId, prepared.draft.id)).toEqual(result);
    expect(await listFaqsWithStatus(db)).toHaveLength(1);
    expect((await getImportSession(db, prepared.sessionId)).messages.filter((m) => m.text.startsWith("导入完成"))).toHaveLength(1);
  });
  it("rejects stale previews and rolls back every item in a conflicting batch", async () => {
    const prepared = await draft({ ...empty, products: [{ code: "NEW", name: "New" }], documents: [{ title: "Policy", content: "AI proposal" }] });
    await importKnowledgeDocument(db, { scope: "general", title: "Policy", content: "Manual change after preview" });
    await expect(applyImportDraft(db, prepared.sessionId, prepared.draft.id)).rejects.toThrow("已被其他操作修改");
    expect(await getProductByCode(db, "NEW")).toBeUndefined();
    expect((await getImportSession(db, prepared.sessionId)).draft?.status).toBe("pending");
  });
  it("rolls back an earlier product write when a later document insert fails", async () => {
    const prepared = await draft({ ...empty, products: [{ code: "NEW", name: "New" }], documents: [{ title: "Reject", content: "Test constraint" }] });
    await db.query("ALTER TABLE knowledge_documents ADD CONSTRAINT reject_test_import CHECK (title <> 'Reject')");
    await expect(applyImportDraft(db, prepared.sessionId, prepared.draft.id)).rejects.toThrow();
    expect(await getProductByCode(db, "NEW")).toBeUndefined();
    expect((await getImportSession(db, prepared.sessionId)).draft?.status).toBe("pending");
  });
  it("does not inherit unreviewed changes from another SKU at confirmation time", async () => {
    const prepared = await draft({ ...empty, products: [{ code: "A", name: "Family" }] });
    await upsertProduct(db, { code: "B", name: "Family", description: "Added after preview", priceRules: [] });
    await Promise.all([applyImportDraft(db, prepared.sessionId, prepared.draft.id), applyImportDraft(db, prepared.sessionId, prepared.draft.id)]);
    expect((await getProductByCode(db, "A"))?.description).toBeNull();
    expect((await getImportSession(db, prepared.sessionId)).messages).toHaveLength(1);
  });
  it("supersedes old drafts and rejects confirmation while the assistant is processing", async () => {
    const first = await draft({ ...empty, products: [{ code: "A1", name: "First" }] });
    const second = await draft({ ...empty, products: [{ code: "A1", name: "Revised" }] }, first.sessionId);
    await expect(applyImportDraft(db, first.sessionId, first.draft.id)).rejects.toThrow("草稿已被更新");
    const token = await claimImportSession(db, first.sessionId);
    await expect(claimImportSession(db, first.sessionId)).rejects.toThrow("正在处理");
    await expect(applyImportDraft(db, first.sessionId, second.draft.id)).rejects.toThrow("AI 正在处理");
    await releaseImportSession(db, first.sessionId, token);
    await applyImportDraft(db, first.sessionId, second.draft.id);
    expect((await getProductByCode(db, "A1"))?.name).toBe("Revised");
  });
  it("rejects invalid prices and duplicate identities without replacing a valid draft", async () => {
    const first = await draft({ ...empty, products: [{ code: "A1", name: "Valid" }] });
    const token = await claimImportSession(db, first.sessionId);
    await expect(prepareImportDraft(db, first.sessionId, token, { ...empty, products: [{ code: "A1" }, { code: "A1", name: "Duplicate" }] })).rejects.toThrow();
    await expect(prepareImportDraft(db, first.sessionId, token, { ...empty, products: [{ code: "A1", name: "Bad", priceRules: [{ minQty: 10, maxQty: 1, unitPriceMinor: 50, currency: "USD", moq: null }] }] })).rejects.toThrow();
    await expect(prepareImportDraft(db, first.sessionId, token, { ...empty, documents: [{ title: " ", content: "body" }] })).rejects.toThrow();
    expect((await getImportSession(db, first.sessionId)).draft?.id).toBe(first.draft.id);
  });
  it("keeps disabled documents disabled and rebuilds their chunks on update", async () => {
    const id = await importKnowledgeDocument(db, { scope: "general", title: "Existing policy", content: "old" });
    await setKnowledgeDocumentStatus(db, id, "disabled");
    const prepared = await draft({ ...empty, documents: [{ title: "Existing policy", content: "revised" }] });
    await applyImportDraft(db, prepared.sessionId, prepared.draft.id);
    expect(await getKnowledgeDocument(db, id)).toMatchObject({ status: "disabled", content: "revised" });
  });
  it("uses pi tools to read uploaded data and create a draft without production writes", async () => {
    const faux = createFauxBrainModel();
    const id = await createImportSession(db);
    faux.setScript([
      faux.toolCall("read_import_source", {}),
      faux.toolCall("prepare_import", { ...empty, documents: [{ title: "Source", content: "Exact source text" }] }),
      faux.text("草稿已准备好，请核对后点击确认导入。"),
    ]);
    await sendImportMessage({ db, modelFor: () => faux, modelLabel: "faux" }, id, "导入这份资料", new File(["Exact source text"], "source.txt"));
    const state = await getImportSession(db, id);
    expect(state.processing).toBe(false);
    expect(state.messages[0]?.source).toEqual({ filename: "source.txt", content: "Exact source text" });
    expect(state.messages[1]?.text).toContain("草稿已准备好");
    expect(state.draft?.status).toBe("pending");
    expect((await db.query("SELECT id FROM knowledge_documents")).rowCount).toBe(0);
    expect(createImportAssistantTools({ db, sessionId: id, token: "test", source: { filename: "test", content: "test" }, active: () => true }).map((tool) => tool.name)).toEqual(["read_import_source", "lookup_existing_data", "prepare_import"]);
  }, 20000);
  it("requires admin authentication and explicit confirmation; indexes after writing", async () => {
    const faux = createFauxBrainModel();
    let indexed = 0;
    const app = await createAdminApp({ db, password: "test-password", importAssistantModelFor: () => faux, knowledgeIndex: {
      semanticIndex: {} as never,
      indexDocument: async () => { indexed++; throw new Error("index unavailable"); },
      queue: { list: async () => new Map(), enqueue: async () => {}, clear: async () => {} },
    } });
    const base = "/admin/api/import-assistant/sessions";
    expect((await app.request(base, { method: "POST" })).status).toBe(401);
    const prepared = await draft({ ...empty, documents: [{ title: "Policy", content: "Some policy" }] });
    const endpoint = `${base}/${prepared.sessionId}/drafts/${prepared.draft.id}/apply`;
    const headers = { authorization, "content-type": "application/json" };
    expect((await app.request(endpoint, { method: "POST", headers, body: "{}" })).status).toBe(400);
    expect((await app.request(endpoint, { method: "POST", headers: { ...headers, origin: "https://untrusted.example" }, body: '{"confirmed":true}' })).status).toBe(403);
    const response = await app.request(endpoint, { method: "POST", headers, body: '{"confirmed":true}' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ draft: { status: "applied" }, warnings: [expect.stringContaining("向量索引")] });
    expect(indexed).toBe(1);
  });
  it("preserves all spreadsheet sheets and releases a session after invalid uploads", async () => {
    const faux = createFauxBrainModel();
    const id = await createImportSession(db);
    const options = { db, modelFor: () => faux, modelLabel: "faux" };
    await expect(sendImportMessage(options, id, "read", new File(["bad"], "source.exe"))).rejects.toThrow("支持");
    expect((await getImportSession(db, id)).processing).toBe(false);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["SKU", "名称"], ["A", "商品 A"]]), "商品");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["问题", "答案"], ["如何发货", "提供单号"]]), "FAQ");
    faux.setScript([faux.text("已读取两张表，请确认如何导入。")]);
    await sendImportMessage(options, id, "read", new File([new Uint8Array(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }))], "source.xlsx"));
    const source = (await getImportSession(db, id)).messages[0]!.source!;
    expect(JSON.parse(source.content)).toEqual([
      { sheet: "商品", rows: [{ SKU: "A", 名称: "商品 A" }] },
      { sheet: "FAQ", rows: [{ 问题: "如何发货", 答案: "提供单号" }] },
    ]);
  });

  it.each(["doc", "docx"])("reads Word .%s and revises packaging knowledge without changing SKU prices", async (extension) => {
    const priceRules = [{ minQty: 1, maxQty: null, unitPriceMinor: 5000, currency: "USD", moq: null }];
    const product = await upsertProduct(db, { code: "TEST-VIAL", name: "Test vial", spec: "5mg × 10 vials", priceRules });
    if (!product.ok) throw new Error("Unable to create fixture product");
    const knowledgeId = await importKnowledgeDocument(db, { scope: "general", title: "包装规则", content: "普通 vials：10 根一盒。发货后提供物流单号。" });
    const revised = "普通 vials：10 根一盒；双腔卡式瓶：100 根一盒。双腔价格是普通 vials 的 2 倍；计价口径待确认，不用于直接报价。发货后提供物流单号。";
    const faux = createFauxBrainModel();
    const sessionId = await createImportSession(db);
    faux.setScript([
      faux.toolCall("read_import_source", {}),
      faux.toolCall("lookup_existing_data", { query: "包装", knowledgeId }),
      faux.toolCall("prepare_import", { ...empty, documents: [{ title: "包装规则", content: revised }] }),
      faux.text("知识草稿已准备好，商品价格保持不变。2 倍是指每根还是每盒？"),
    ]);
    const buffer = await readFile(new URL(`../fixtures/word-import/packaging.${extension}`, import.meta.url));
    await sendImportMessage({ db, modelFor: () => faux, modelLabel: "faux" }, sessionId, "补充包装知识，先不要修改商品价格。", new File([new Uint8Array(buffer)], `packaging.${extension}`));
    const state = await getImportSession(db, sessionId);
    expect(state.messages[0]?.source?.content).toContain("100 根一盒");
    expect(state.draft?.changes).toHaveLength(1);
    expect(state.draft?.changes[0]).toMatchObject({ kind: "document", before: { id: knowledgeId } });
    expect((await getKnowledgeDocument(db, knowledgeId))?.content).not.toContain("双腔");
    await applyImportDraft(db, sessionId, state.draft!.id);
    expect((await getKnowledgeDocument(db, knowledgeId))?.content).toBe(revised);
    expect(await getPriceRules(db, product.productId)).toEqual(priceRules);
    expect((await getProductByCode(db, "TEST-VIAL"))?.spec).toBe("5mg × 10 vials");
  }, 20000);

  it("drafts, previews, applies, and updates special pricing variants through the import assistant and admin API", async () => {
    const prepared = await draft({
      ...empty,
      pricingVariants: [
        { name: "双腔卡式瓶", aliases: ["dual-chamber cartridge"], multiplier: 2, basePackSize: 10, packSize: 100, moqPieces: 100 },
        { name: "液体卡式瓶", aliases: ["liquid cartridge"], multiplier: 1.6, basePackSize: 10, packSize: 100, moqPieces: 100 },
      ],
    });
    expect(prepared.draft.changes).toHaveLength(2);
    expect(await listPricingVariants(db)).toHaveLength(0);

    const applied = await applyImportDraft(db, prepared.sessionId, prepared.draft.id);
    expect(applied.pricingVariantNames).toEqual(["双腔卡式瓶", "液体卡式瓶"]);
    const saved = await listPricingVariants(db);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ name: "双腔卡式瓶", multiplier: 2, basePackSize: 10, packSize: 100, moqPieces: 100, tierMode: "matched_base_tier", appliesTo: "all" });

    // Partial update preserves omitted fields (aliases, packSize, moqPieces).
    const revised = await draft({
      ...empty,
      pricingVariants: [{ name: "双腔卡式瓶", multiplier: 2.2 }],
    });
    await applyImportDraft(db, revised.sessionId, revised.draft.id);
    const updated = (await listPricingVariants(db)).find((item) => item.name === "双腔卡式瓶")!;
    expect(updated).toMatchObject({ multiplier: 2.2, packSize: 100, moqPieces: 100, aliases: ["dual-chamber cartridge"] });

    // Admin REST API lists, updates, and deletes variants.
    const app = await createAdminApp({ db, password: "test-password" });
    const listRes = await app.request("/admin/api/pricing-variants", { headers: { authorization } });
    expect(listRes.status).toBe(200);
    expect((await listRes.json() as { variants: unknown[] }).variants).toHaveLength(2);

    const patchRes = await app.request(`/admin/api/pricing-variants/${updated.id}`, {
      method: "PATCH",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ multiplier: 2, status: "active" }),
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json() as { variant: { multiplier: number } }).variant.multiplier).toBe(2);

    const delRes = await app.request(`/admin/api/pricing-variants/${updated.id}`, {
      method: "DELETE",
      headers: { authorization },
    });
    expect(delRes.status).toBe(204);
    expect(await listPricingVariants(db)).toHaveLength(1);
  });
});
