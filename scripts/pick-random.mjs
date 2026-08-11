import { Pool } from "pg";
const p = new Pool({ connectionString: "postgresql://ai_assistant:123456@127.0.0.1:25432/ai_assistant" });
const rows = (await p.query("SELECT name FROM products WHERE description IS NULL OR trim(description)='' GROUP BY name ORDER BY random() LIMIT 5")).rows;
console.log(rows.map(r => r.name).join("\n"));
await p.end();
