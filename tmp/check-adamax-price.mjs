import { createDb } from "../src/db/client.js";
import { createCustomerTools } from "../src/brain/tools/index.js";
import { getPriceRules, searchProductsByKeyword } from "../src/domain/products.js";

const db = createDb("data/app.sqlite");
const products = searchProductsByKeyword(db, "Adamax");
console.log(JSON.stringify(products));
for (const product of products) console.log(JSON.stringify({ code: product.code, rules: getPriceRules(db, product.id) }));
const tools = createCustomerTools({ db, waId: "8613800001111" });
for (const name of ["get_quote", "search_and_quote"]) {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) continue;
  const result = await tool.execute("check", { query: "Adamax" }, undefined, undefined, undefined);
  console.log(`[${name}]`);
  console.log(result.content.map((item) => ("text" in item ? item.text : "")).join(""));
}
