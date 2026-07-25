import Database from "better-sqlite3";

const db = new Database("scripts/seed.sqlite");
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];

for (const t of tables) {
  const cnt = db.prepare(`SELECT COUNT(*) as n FROM "${t.name}"`).get() as { n: number };
  console.log(`${t.name}: ${cnt.n} rows`);
}
db.close();
