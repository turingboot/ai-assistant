import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { createAdminApp } from "../../src/admin/server.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import {
  KNOWLEDGE_PIPELINE_VERSION,
  runKnowledgeMaintenance,
} from "../../src/domain/postgres/knowledgeMaintenance.js";

let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase();
  db = fixture.db;
  dispose = fixture.dispose;
});

afterEach(async () => {
  await dispose();
});

describe("knowledge pipeline maintenance", () => {
  it("does not rewrite current knowledge during normal startup checks", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "general",
      title: "普通运营说明",
      content: "这份资料不应在每次服务启动时被重新分析。",
    });
    const before = (await db.query<{ id: string }>(
      "SELECT id FROM knowledge_chunks WHERE document_id = $1 ORDER BY id",
      [documentId],
    )).rows.map((row) => row.id);

    await createAdminApp({ db, password: "test-password" });
    const result = await runKnowledgeMaintenance(db);

    expect(result).toEqual({ status: "current", version: KNOWLEDGE_PIPELINE_VERSION });
    expect((await db.query("SELECT 1 FROM knowledge_document_analysis WHERE document_id = $1", [documentId])).rows).toEqual([]);
    expect((await db.query<{ id: string }>(
      "SELECT id FROM knowledge_chunks WHERE document_id = $1 ORDER BY id",
      [documentId],
    )).rows.map((row) => row.id)).toEqual(before);
  });

  it("runs a version upgrade once and then treats the representation as current", async () => {
    const documentId = await importKnowledgeDocument(db, {
      scope: "product",
      title: "RET-26032001 COA",
      content: "Certificate of Analysis\nProduct Retatrutide\nBatch No.: RET-26032001\nPurity: 99.8%",
    });
    const targetVersion = KNOWLEDGE_PIPELINE_VERSION + 1;

    const upgraded = await runKnowledgeMaintenance(db, { targetVersion });
    expect(upgraded).toMatchObject({
      status: "completed",
      version: targetVersion,
      counts: {
        backfilledAnalyses: 1,
        rebuiltCoaDocuments: 1,
        rebuiltHplcDocuments: 0,
        refreshedQualityDocuments: 1,
        retaggedDocuments: 1,
      },
    });
    expect((await db.query("SELECT 1 FROM knowledge_document_analysis WHERE document_id = $1", [documentId])).rowCount).toBe(1);

    const chunkIds = (await db.query<{ id: string }>(
      "SELECT id FROM knowledge_chunks WHERE document_id = $1 ORDER BY id",
      [documentId],
    )).rows.map((row) => row.id);
    expect(await runKnowledgeMaintenance(db, { targetVersion })).toEqual({ status: "current", version: targetVersion });
    expect((await db.query<{ id: string }>(
      "SELECT id FROM knowledge_chunks WHERE document_id = $1 ORDER BY id",
      [documentId],
    )).rows.map((row) => row.id)).toEqual(chunkIds);
  });

  it("supports an explicit forced rebuild without changing the pipeline version", async () => {
    await importKnowledgeDocument(db, {
      scope: "general",
      title: "手动维护资料",
      content: "只有明确执行维护命令时才允许全量整理。",
    });

    expect(await runKnowledgeMaintenance(db, { force: true })).toMatchObject({
      status: "completed",
      version: KNOWLEDGE_PIPELINE_VERSION,
      counts: { backfilledAnalyses: 1, retaggedDocuments: 1 },
    });
  });
});
