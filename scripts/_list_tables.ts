import Database from "better-sqlite3";

const db = new Database("data/app.sqlite");
const all = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
console.log("All tables:");
for (const t of all) console.log("  " + t.name);
db.close();
