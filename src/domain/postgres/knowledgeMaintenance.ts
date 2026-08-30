import type { Database } from "../../db/database.js";
import { backfillDocumentAnalyses, refreshQualityDocumentAnalyses } from "./documentFacts.js";
import {
  backfillKnowledgeDocumentTags,
  rebuildCoaKnowledgeChunks,
  rebuildHplcKnowledgeChunks,
} from "./knowledge.js";

export const KNOWLEDGE_PIPELINE_VERSION = 1;

const PIPELINE_NAME = "knowledge";
const MAINTENANCE_LEASE_MS = 2 * 60 * 60 * 1_000;

interface PipelineStateRow {
  applied_version: number;
  status: "current" | "running" | "failed";
  lease_until: string | null;
}

export interface KnowledgeMaintenanceCounts {
  backfilledAnalyses: number;
  rebuiltCoaDocuments: number;
  rebuiltHplcDocuments: number;
  refreshedQualityDocuments: number;
  retaggedDocuments: number;
}

export type KnowledgeMaintenanceResult =
  | { status: "current"; version: number }
  | { status: "busy"; version: number; leaseUntil?: number }
  | { status: "completed"; version: number; durationMs: number; counts: KnowledgeMaintenanceCounts };

async function ensurePipelineState(db: Database, targetVersion: number): Promise<void> {
  await db.query(
    `INSERT INTO knowledge_pipeline_state
       (name, applied_version, target_version, status, lease_until, last_error, started_at, completed_at, updated_at)
     VALUES ($1, $2, $2, 'current', NULL, NULL, NULL, NULL, $3)
     ON CONFLICT (name) DO NOTHING`,
    [PIPELINE_NAME, targetVersion, Date.now()],
  );
}

/**
 * Rebuild the derived knowledge representation only when its parser/chunking
 * version changes. The caller starts this after the HTTP listener is ready, so
 * even a real upgrade never blocks health checks. A database lease prevents
 * two Railway replicas from doing the same full rebuild.
 */
export async function runKnowledgeMaintenance(
  db: Database,
  options: { force?: boolean; targetVersion?: number } = {},
): Promise<KnowledgeMaintenanceResult> {
  const targetVersion = options.targetVersion ?? KNOWLEDGE_PIPELINE_VERSION;
  if (!Number.isInteger(targetVersion) || targetVersion < 1) {
    throw new Error("knowledge pipeline target version must be a positive integer");
  }

  await ensurePipelineState(db, targetVersion);
  const startedAt = Date.now();
  const claimed = (await db.query<PipelineStateRow>(
    `UPDATE knowledge_pipeline_state
     SET target_version = $2, status = 'running', lease_until = $3,
         last_error = NULL, started_at = $4, updated_at = $4
     WHERE name = $1
       AND ($5::boolean OR applied_version < $2)
       AND (status <> 'running' OR lease_until IS NULL OR lease_until <= $4)
     RETURNING applied_version, status, lease_until`,
    [PIPELINE_NAME, targetVersion, startedAt + MAINTENANCE_LEASE_MS, startedAt, options.force ?? false],
  )).rows[0];

  if (!claimed) {
    const state = (await db.query<PipelineStateRow>(
      "SELECT applied_version, status, lease_until FROM knowledge_pipeline_state WHERE name = $1",
      [PIPELINE_NAME],
    )).rows[0];
    if (!state || state.applied_version >= targetVersion) {
      return { status: "current", version: state?.applied_version ?? targetVersion };
    }
    return {
      status: "busy",
      version: state.applied_version,
      ...(state.lease_until !== null ? { leaseUntil: Number(state.lease_until) } : {}),
    };
  }

  try {
    const backfilledAnalyses = await backfillDocumentAnalyses(db);
    const rebuiltCoaDocuments = await rebuildCoaKnowledgeChunks(db);
    const rebuiltHplcDocuments = await rebuildHplcKnowledgeChunks(db);
    const refreshedQualityDocuments = await refreshQualityDocumentAnalyses(db);
    const retaggedDocuments = await backfillKnowledgeDocumentTags(db);
    const completedAt = Date.now();
    const counts = {
      backfilledAnalyses,
      rebuiltCoaDocuments,
      rebuiltHplcDocuments,
      refreshedQualityDocuments,
      retaggedDocuments,
    };
    await db.query(
      `UPDATE knowledge_pipeline_state
       SET applied_version = $2, target_version = $2, status = 'current',
           lease_until = NULL, last_error = NULL, completed_at = $3, updated_at = $3
       WHERE name = $1`,
      [PIPELINE_NAME, targetVersion, completedAt],
    );
    return { status: "completed", version: targetVersion, durationMs: completedAt - startedAt, counts };
  } catch (error) {
    const failedAt = Date.now();
    await db.query(
      `UPDATE knowledge_pipeline_state
       SET status = 'failed', lease_until = NULL, last_error = $2, updated_at = $3
       WHERE name = $1`,
      [PIPELINE_NAME, error instanceof Error ? error.message : String(error), failedAt],
    ).catch(() => undefined);
    throw error;
  }
}
