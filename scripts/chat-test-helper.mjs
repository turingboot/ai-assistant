import { readFileSync } from "fs";

const resp = readFileSync("/dev/stdin", "utf8").trim();
const j = JSON.parse(resp);
console.log("Reply:", j.reply?.substring(0, 600));
console.log("Tools:", JSON.stringify(j.tools));
console.log("MS:", j.ms);
