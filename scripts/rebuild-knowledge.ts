import "dotenv/config";
import { createPostgresDb } from "../src/db/postgres.js";
import { runKnowledgeMaintenance } from "../src/domain/postgres/knowledgeMaintenance.js";

if (!process.argv.includes("--confirm")) {
  throw new Error("Full knowledge rebuild requires --confirm");
}
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}

const db = await createPostgresDb(process.env.DATABASE_URL);
try {
  const result = await runKnowledgeMaintenance(db, { force: true });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "busy") process.exitCode = 2;
} finally {
  await db.close();
}
