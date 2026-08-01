/**
 * 璋冭瘯瀵硅瘽椤?寮€鍙?婕旂ず杈呭姪宸ュ叿,闈?V1.0 浜や粯鍔熻兘)銆?
 *
 * 鍏抽敭鎬ц川:瀹冨繀椤昏蛋**鍜岀湡瀹炲鎴峰畬鍏ㄧ浉鍚?*鐨勬彁绀轰笌宸ュ叿,
 * 鍚﹀垯鍦ㄨ繖閲岃皟濂界殑鏁堟灉涓嶄唬琛ㄧ嚎涓婅〃鐜般€?
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPostgresTestDatabase } from "../../test/helpers/postgres.js";
import type { Database } from "../../src/db/database.js";
import { upsertProduct } from "../../src/domain/postgres/products.js";
import { upsertFaq } from "../../src/domain/postgres/faqs.js";
import { importKnowledgeDocument } from "../../src/domain/postgres/knowledge.js";
import { analyzeDocument, saveDocumentAnalysis } from "../../src/domain/postgres/documentFacts.js";
import { setSetting } from "../../src/domain/postgres/settings.js";
import { createRuntime } from "../../src/runtime.js";
import { loadConfig } from "../../src/config.js";
import { createFauxBrainModel } from "../helpers/fauxModel.js";

const PASSWORD = "chat-pass";
const auth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;
let db: Database;
let dispose: () => Promise<void>;

beforeEach(async () => {
  const fixture = await createPostgresTestDatabase(); db = fixture.db; dispose = fixture.dispose;
  upsertProduct(db, {
    code: "SKU-001",
    name: "闄剁摲椹厠鏉?,
    priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 900, currency: "CNY", moq: 1 }],
  });
});
afterEach(async () => { await dispose(); });

async function makeApp(script: (faux: ReturnType<typeof createFauxBrainModel>) => void) {
  const config = loadConfig({
    WHATSAPP_VERIFY_TOKEN: "vt",
    WHATSAPP_APP_SECRET: "s",
    MODEL: "deepseek/deepseek-chat",
  });
  const faux = createFauxBrainModel();
  script(faux);

  const runtime = await createRuntime({
    config,
    db,
    shopName: "娴嬭瘯鍟嗗煄",
    adminPassword: PASSWORD,
    modelFor: () => ({ model: faux.model, modelRuntime: faux.modelRuntime }),
    graph: async () => ({ messageId: "x" }),
    settingsOverride: { debounceMs: 5, maxConcurrentTurns: 2, delayMinMs: 0, delayMaxMs: 0, delayPerCharMs: 0, delayCapMs: 0 },
  });
  return (await runtime).app;
}

function ask(app: Awaited<ReturnType<typeof makeApp>>, message: string) {
  return app.request(`/admin/chat/ask?q=${encodeURIComponent(message)}`, {
    headers: { authorization: auth },
  });
}

describe("璋冭瘯瀵硅瘽椤?, () => {
  it("鑻辨枃 price list 璧?agent 寮曞鍗曞搧璇环", async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "pricing" }),
      f.text("To provide an accurate quote, please share one product name or SKU and quantity."),
    ]));

    await ask(app, "price list");

    const html = await transcript(app);
    expect(html).toMatch(/product name or SKU/i);
    expect(html).toContain("load_skill");
  });

  it("鏈粡鎶ヤ环宸ュ叿楠岃瘉鐨勯噾棰濊繛缁敼鍐欏け璐ユ椂浠嶈繑鍥炶鏍兼緞娓?, async () => {
    const app = await makeApp((f) => f.setScript([
      f.text("涓変釜瑙勬牸鍒嗗埆鏄?$75.00銆?70.00 鍜?$68.00銆?),
      f.text("浠锋牸杩樻槸 $75.00銆?70.00 鍜?$68.00銆?),
      f.empty(),
    ]));

    await ask(app, "绗竴绉嶇殑鎵€鏈変环鏍兼槸澶氬皯");

    const html = await transcript(app);
    expect(html).toContain("鍏蜂綋瑙勬牸");
    expect(html).not.toContain("$75.00");
  });

  it("agent 鐢?tools 鍥炵瓟鍙ｈ璇环涓庣洰褰曠被闂", async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "pricing" }),
      f.toolCall("get_quote", { query: "椹厠鏉? }),
      f.text("闄剁摲椹厠鏉洰鍓嶆寜瑙勫垯鍙姤浠凤紝璇烽棶鎮ㄨ澶氬皯浠讹紵"),
      f.toolCall("load_skill", { name: "knowledge-rag" }),
      f.toolCall("search_products", { query: "鏉瓙" }),
      f.text("鏈夌殑锛屽綋鍓嶇洰褰曚腑鎵惧埌闄剁摲椹厠鏉紙SKU-001锛夈€?),
    ]));

    await ask(app, "椹厠鏉灏戦挶鍟?);
    await ask(app, "浣犱滑鏈夋澂瀛愮被鍟嗗搧鍚?);

    const html = await transcript(app);
    expect(html).toContain("闄剁摲椹厠鏉?);
    expect(html).toContain("鏈夌殑锛屽綋鍓嶇洰褰曚腑鎵惧埌");
  });

  it("keeps a displayed product list as quote context for Chinese and English ordinal choices", async () => {
    upsertProduct(db, {
      code: "BTK20",
      name: "BPC 157 5mg+TB500 10mg+KPV 5mg",
      spec: "20mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 8800, currency: "USD", moq: 1 }],
    });
    upsertProduct(db, {
      code: "GLOW50",
      name: "BPC 157 5mg+GHK-CU 35mg+TB500 10mg",
      spec: "50mg*10vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 9900, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("search_products", { query: "缁勫悎" }),
      f.text("1. BTK20 - BPC 157 5mg+TB500 10mg+KPV 5mg (20mg*10vials)\n2. GLOW50 - BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials)"),
      f.toolCall("get_quote", { product_code: "BTK20", quantity: 1 }),
      f.text("鍙互鐨勶紝鎴戝凡涓烘偍鏍稿濡備笅鎶ヤ环銆俓n\nBPC 157 5mg+TB500 10mg+KPV 5mg锛?0mg*10vials锛夛紝1 浠剁殑鍗曚环鏄?88.00 USD锛屾€讳环鏄?88.00 USD銆?),
      f.toolCall("search_products", { query: "缁勫悎" }),
      f.text("1. BTK20 - BPC 157 5mg+TB500 10mg+KPV 5mg (20mg*10vials)\n2. GLOW50 - BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials)"),
      f.toolCall("get_quote", { product_code: "GLOW50", quantity: 1 }),
      f.text("I have confirmed the quote below for you.\n\nFor BPC 157 5mg+GHK-CU 35mg+TB500 10mg (50mg*10vials), the unit price for 1 units is 99.00 USD, with a total of 99.00 USD."),
    ]));

    await ask(app, "鏈夊摢浜涚粍鍚堬紵");
    await ask(app, "绗竴绉嶅惂锛?涓灏戦挶锛?);
    await ask(app, "鏈夊摢浜涚粍鍚堬紵");
    await ask(app, "the second one, price for 1 unit");

    const html = await transcript(app);
    expect(html).toContain("88.00 USD");
    expect(html).toContain("99.00 USD");
  });

  it("lists ambiguous price options then quotes selected SKU via get_quote", async () => {
    upsertProduct(db, {
      code: "BPC-5",
      name: "BPC-157",
      spec: "5mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 5500, currency: "USD", moq: 1 }],
    });
    upsertProduct(db, {
      code: "BPC-10",
      name: "BPC-157",
      spec: "10mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 8500, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "BPC-157" }),
      f.text("1. BPC-5 - BPC-157 (5mg x 10 vials)\n2. BPC-10 - BPC-157 (10mg x 10 vials)"),
      f.text("Available specs are listed above; which one?"),
      f.toolCall("get_quote", { product_code: "BPC-5", quantity: 1 }),
      f.text("For BPC-5, 1 unit is 55.00 USD."),
    ]));

    await ask(app, "BPC-157 how much");
    await ask(app, "what specifications are available?");
    await ask(app, "the second one, price for 1 unit");

    const html = await transcript(app);
    expect(html).toContain("BPC-5 - BPC-157 (5mg x 10 vials)");
    expect(html).toContain("BPC-10 - BPC-157 (10mg x 10 vials)");
    expect(html).toContain("55.00 USD");
  });

  it("agent multi-turn quote follow-up uses get_quote for quantity", async () => {
    upsertProduct(db, {
      code: "GHK-100",
      name: "GHK-CU",
      spec: "100mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 5500, currency: "USD", moq: 1 }],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "GHK-CU" }),
      f.text("I found GHK-CU (100mg x 10 vials). What quantity do you need?"),
      f.text("Volume tiers follow the published rules for GHK-CU."),
      f.toolCall("get_quote", { product_code: "GHK-100", quantity: 100 }),
      f.text("For GHK-CU (100mg x 10 vials), the unit price for 100 units is 55.00 USD, total 5500.00 USD."),
    ]));

    await ask(app, "GHK-CU how much");
    await ask(app, "Is there a volume discount?");
    await ask(app, "I need 100 units, how much?");

    const html = await transcript(app);
    expect(html).toContain("I found GHK-CU (100mg x 10 vials). What quantity");
    expect(html).toContain("For GHK-CU (100mg x 10 vials), the unit price for 100 units is 55.00 USD");
  });

  it("agent selects a SKU then quotes tier price for 100 units", async () => {
    upsertProduct(db, {
      code: "RT10",
      name: "Retatrutide",
      spec: "10mg x 10 vials",
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 10000, currency: "USD", moq: 1 }],
    });
    upsertProduct(db, {
      code: "RT20",
      name: "Retatrutide",
      spec: "20mg x 10 vials",
      priceRules: [
        { minQty: 1, maxQty: 49, unitPriceMinor: 12000, currency: "USD", moq: 1 },
        { minQty: 50, maxQty: null, unitPriceMinor: 9000, currency: "USD", moq: 1 },
      ],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("get_quote", { query: "Retatrutide" }),
      f.text("1. RT10 - Retatrutide (10mg x 10 vials)\n2. RT20 - Retatrutide (20mg x 10 vials)"),
      f.toolCall("get_quote", { query: "RT20" }),
      f.text("Retatrutide (20mg x 10 vials)\n1鈥?9 浠?120.00 USD\n50 浠跺強浠ヤ笂:90.00 USD"),
      f.text("鏁伴噺杈惧埌鏇撮珮妗ｄ綅鍚庯紝鍗曚环浼氭洿浣?),
      f.toolCall("get_quote", { product_code: "RT20", quantity: 100 }),
      f.text("100 浠剁殑鍗曚环鏄?90.00 USD锛屾€讳环鏄?9000.00 USD"),
    ]));

    await ask(app, "Retatrutide how much");
    await ask(app, "2鍚?);
    await ask(app, "閲忓ぇ鏈変紭鎯犲悧");
    await ask(app, "鎴戣100涓灏戦挶");

    const html = await transcript(app);
    expect(html).toContain("100 浠剁殑鍗曚环鏄?90.00 USD锛屾€讳环鏄?9000.00 USD");
    expect(html).toContain("get_quote");
  });

  it("妫€娴嬫姤鍛婇摼鎺ョ粡 lookup tool 杩斿洖锛屼笉缂栭€犳娴嬬粨璁?, async () => {
    upsertProduct(db, {
      code: "RET-01",
      name: "Retatrutide",
      spec: "5mg x 10 vials",
      testReportUrl: "https://example.com/ret-01-report.pdf",
      priceRules: [],
    });
    upsertProduct(db, {
      code: "RET-02",
      name: "Retatrutide",
      spec: "10mg x 10 vials",
      testReportUrl: "https://example.com/ret-02-report.pdf",
      priceRules: [],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "Retatrutide" }),
      f.text("Retatrutide 鏈夊涓鏍硷細RET-01 (5mg) 涓?RET-02 (10mg x 10 vials)銆傝鍛婅瘔鎴戣鍝竴涓€?),
      f.text("璇烽€夎鏍肩紪鍙峰嵆鍙€?),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "RET-02" }),
      f.text("RET-02 (10mg x 10 vials) 鎶ュ憡閾炬帴锛歨ttps://example.com/ret-02-report.pdf"),
    ]));

    await ask(app, "Retatrutide 鏈夋娴嬫姤鍛婂悧");
    await ask(app, "鎴戜笉鐭ラ亾浜у搧缂栫爜");
    await ask(app, "绗簩绉?);

    const html = await transcript(app);
    expect(html).toContain("10mg x 10 vials");
    expect(html).toContain("https://example.com/ret-02-report.pdf");
    expect(html).not.toContain("姘ㄥ熀閰稿惈閲忔湭璁板綍");
  });

  it("quality field multi-turn uses lookup tools after product is known", async () => {
    const coa = `Certificate of Analysis
Product Retatrutide CAS No.: 2381089-83-2
Product No.: RET
Batch No.: RET-26032001

ITEMS SPECIFICATIONS RESULTS
Purity(HPLC) NLT 98.0% 99.3%`;
    const coaId = importKnowledgeDocument(db, { scope: "general", title: "RET COA", content: coa });
    saveDocumentAnalysis(db, coaId, "RET COA.pdf", analyzeDocument("RET COA", coa));
    const hplc = `Single Injection Report
Sample name:
RET-26032001
Processing method:
*Sample.pmx`;
    const hplcId = importKnowledgeDocument(db, { scope: "general", title: "RET HPLC", content: hplc });
    saveDocumentAnalysis(db, hplcId, "RET HPLC.pdf", analyzeDocument("RET HPLC", hplc));
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.text("璇锋彁渚涗骇鍝佸悕绉版垨鎵瑰彿銆?),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "processing_method" }),
      f.text("Retatrutide batch RET-26032001 Processing method: *Sample.pmx"),
    ]));

    await ask(app, "Single Injection Report 鐨?Processing method 鏄粈涔堬紵");
    await ask(app, "Retatrutide");

    const html = await transcript(app);
    expect(html).toContain("*Sample.pmx");
    expect(html).toContain("RET-26032001");
  });

  it("鏈壌鏉冭闂鎷?, async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    expect((await app.request("/admin/chat")).status).toBe(401);
  });

  it("绌哄璇濇椂鏄剧ず鎻愮ず", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await transcript(app);
    expect(html).toContain("杩樻病鏈夊璇?);
  });

  it("璋冭瘯瀵硅瘽琛ㄥ崟浼氶攣瀹氶噸澶嶆彁浜?, async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await transcript(app);
    expect(html).toContain('id="chat-form"');
    expect(html).toContain("chatSubmitting");
    expect(html).toContain("event.preventDefault()");
    expect(html).not.toContain('chatMessage.value = ""');
    expect(html).toContain("chatMessage.readOnly = true");
    expect(html).toContain("chatSubmit.disabled = true");
    expect(html).toContain('chatSubmit.textContent = "鍙戦€佷腑..."');
    expect(html).toContain("chatLog.scrollTop = chatLog.scrollHeight");
  });

  it("鍙戜竴鏉℃秷鎭悗,瀹㈡埛涓庢満鍣ㄤ汉鐨勮瘽閮芥樉绀哄嚭鏉?, async () => {
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("get_quote", { product_code: "SKU-001", quantity: 100 }),
        f.text("100 涓槸 9 鍏冧竴涓€?),
      ]),
    );

    expect((await ask(app, "椹厠鏉?100 涓灏戦挶")).status).toBe(200);

    const html = await transcript(app);
    expect(html).toContain("椹厠鏉?100 涓灏戦挶");
    expect(html).toContain("100");
  });

  it("鏄剧ず鏈疆璋冪敤浜嗗摢浜涘伐鍏?渚夸簬鐞嗚В鍐崇瓥杩囩▼)", async () => {
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("search_products", { query: "椹厠鏉? }),
        f.text("鎵惧埌浜嗛櫠鐡烽┈鍏嬫澂銆?),
      ]),
    );
    await ask(app, "椹厠鏉湁鍝簺浜у搧璧勬枡锛?);

    const html = await transcript(app);
    expect(html).toContain("search_products");
  });

  it("鏄剧ず褰撳墠妯″瀷鏍囪瘑", async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    const html = await transcript(app);
    expect(html).toContain("deepseek/deepseek-chat");
  });

  it("FAQ 缁?retrieve_knowledge 鍚庣敱 agent 杞堪", async () => {
    upsertFaq(db, { question: "鏀寔鏃犵悊鐢遍€€璐у悧", answer: "涓嶆敮鎸? });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "knowledge-rag" }),
      f.toolCall("retrieve_knowledge", { query: "鏀寔鏃犵悊鐢遍€€璐у悧" }),
      f.text("鍏充簬鎮ㄥ挩璇㈢殑闂锛屼笉鏀寔鏃犵悊鐢遍€€璐с€傚闇€缁撳悎璁㈠崟纭锛岃鍛婅瘔鎴戠浉鍏充俊鎭€?),
    ]));

    await ask(app, "鏀寔鏃犵悊鐢遍€€璐у悧");

    const html = await transcript(app);
    expect(html).toContain("涓嶆敮鎸?);
    expect(html).toContain("retrieve_knowledge");
  });

  it("agent 閫氳繃 retrieve_knowledge 鍙栫煡璇嗗簱璧勬枡浣滅瓟", async () => {
    importKnowledgeDocument(db, {
      scope: "general",
      title: "鍞悗鍖呰璇存槑",
      content: "澶栫濡傛湁鐮存崯锛岃鍦ㄧ鏀跺悗 24 灏忔椂鍐呮媿鐓у苟鑱旂郴瀹㈡湇澶勭悊銆?,
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("retrieve_knowledge", { query: "鍞悗澶栫濡傛湁鐮存崯锛岃鍦ㄧ鏀跺悗 24 灏忔椂鍐呮媿鐓? }),
      f.text("璇峰湪绛炬敹鍚?24 灏忔椂鍐呮媿鐓у苟鑱旂郴瀹㈡湇澶勭悊銆?),
    ]));

    await ask(app, "鍞悗澶栫濡傛湁鐮存崯锛岃鍦ㄧ鏀跺悗 24 灏忔椂鍐呮媿鐓?);

    const html = await transcript(app);
    expect(html).toContain("璇峰湪绛炬敹鍚?24 灏忔椂鍐呮媿鐓у苟鑱旂郴瀹㈡湇澶勭悊銆?);
  });

  it("lookup/search 鏃犺瘉鎹椂 agent 鎸?skill 浣跨敤鍏滃簳璇箟锛堜笉缂栭€?COA 鏁板瓧锛?, async () => {
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "amino_acid_content" }),
      f.toolCall("retrieve_knowledge", { query: "Retatrutide鐨勬皑鍩洪吀鍚噺澶氬皯", query_zh: "Retatrutide 姘ㄥ熀閰稿惈閲? }),
      f.text("CUSTOM_FALLBACK_REPLY"),
    ]));

    await ask(app, "Retatrutide鐨勬皑鍩洪吀鍚噺澶氬皯");

    const html = await transcript(app);
    expect(html).toContain("CUSTOM_FALLBACK_REPLY");
    expect(html).not.toContain("4813.5");
  });

  it("鎶ュ憡閾炬帴 tool 涓嶈兘褰撲綔绾害鏁板€硷紱agent 搴旇鏄庝粎鏈夐摼鎺ユ垨鍏滃簳", async () => {
    upsertProduct(db, {
      code: "RET-5",
      name: "Retatrutide",
      testReportUrl: "https://example.com/retatrutide-coa.pdf",
      priceRules: [],
    });
    const app = await makeApp((f) => f.setScript([
      f.toolCall("load_skill", { name: "quality-coa" }),
      f.toolCall("lookup_verified_fact", { kind: "quality_report", product: "Retatrutide", field: "purity_hplc" }),
      f.toolCall("lookup_verified_fact", { kind: "report_link", product: "Retatrutide" }),
      f.text("NO_REPORT_DATA_FALLBACK"),
    ]));

    await ask(app, "Retatrutide 鐨?COA 绾害鏄灏戯紵");

    const html = await transcript(app);
    expect(html).toContain("NO_REPORT_DATA_FALLBACK");
    expect(html).not.toContain("99.3%");
  });

  it("淇濆瓨璁剧疆鍚庝細閲嶇疆璋冭瘯浼氳瘽", async () => {
    const app = await makeApp((f) => f.setScript([
      f.text("鎮ㄥソ"),
      f.toolCall("retrieve_knowledge", { query: "Retatrutide鐨勬皑鍩洪吀鍚噺澶氬皯" }),
      f.text("UPDATED_FALLBACK_REPLY"),
    ]));
    await ask(app, "浣犲ソ");

    const settings = await app.request("/admin/settings", {
      method: "post",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: "shopName=Updated+Shop",
    });
    expect(settings.status).toBe(200);

    await ask(app, "Retatrutide鐨勬皑鍩洪吀鍚噺澶氬皯");

    const html = await transcript(app);
    expect(html).toContain("UPDATED_FALLBACK_REPLY");
  });

  it("浠锋牸杩介棶浼氭部鐢ㄤ笂涓€杞瘑鍒埌鐨勪骇鍝?, async () => {
    upsertProduct(db, {
      code: "MUG-350",
      name: "闄剁摲椹厠鏉?,
      priceRules: [{ minQty: 1, maxQty: null, unitPriceMinor: 1200, currency: "CNY", moq: 1 }],
    });
    const app = await makeApp((f) =>
      f.setScript([
        f.toolCall("search_products", { query: "MUG-350" }),
        f.text("鎵惧埌浜?MUG-350"),
      ]),
    );

    expect((await ask(app, "MUG-350 this one")).status).toBe(200);

    const html = await transcript(app);
    expect(html).toContain("MUG-350");
    expect(html).toContain("MUG-350");
  });

  it("澶氳疆瀵硅瘽淇濈暀涓婁笅鏂?, async () => {
    const app = await makeApp((f) => f.setScript([f.text("绗竴杞?), f.text("绗簩杞?)]));
    await ask(app, "浣犲ソ");
    await ask(app, "鍐嶉棶涓€鍙?);

    const html = await transcript(app);
    expect(html).toContain("浣犲ソ");
    expect(html).toContain("鍐嶉棶涓€鍙?);
    expect(html).toContain("绗竴杞?);
    expect(html).toContain("绗簩杞?);
  });

  it("FAQ 淇敼鍚庯紝鍚屼竴璋冭瘯浼氳瘽涓嬩竴鏉℃秷鎭粡 retrieve_knowledge 鍙栨柊绛旀", async () => {
    const faqId = upsertFaq(db, { question: "鏀寔閫€鎹㈣揣鍚?, answer: "鏀寔锛岀鏀跺悗 7 澶╁唴鍙敵璇枫€? });
    const app = await makeApp((f) => f.setScript([
      f.text("浣犲ソ锛屾湁浠€涔堝彲浠ュ府鎮紵"),
      f.toolCall("retrieve_knowledge", { query: "鏀寔閫€鎹㈣揣鍚? }),
      f.text("鏀寔锛岀鏀跺悗 7 澶╁唴鍙敵璇枫€?),
      f.toolCall("retrieve_knowledge", { query: "鏀寔閫€鎹㈣揣鍚? }),
      f.text("鏆備笉鏀寔閫€鎹㈣揣銆?),
    ]));

    await ask(app, "浣犲ソ");
    await ask(app, "鏀寔閫€鎹㈣揣鍚?);

    upsertFaq(db, { id: faqId, question: "鏀寔閫€鎹㈣揣鍚?, answer: "鏆備笉鏀寔閫€鎹㈣揣銆? });
    await ask(app, "鏀寔閫€鎹㈣揣鍚?);

    const html = await transcript(app);
    expect(html).toContain("鏀寔锛岀鏀跺悗 7 澶╁唴鍙敵璇枫€?);
    expect(html).toContain("鏆備笉鏀寔閫€鎹㈣揣銆?);
  });

  it("娓呯┖鍚庡璇濊褰曟秷澶?, async () => {
    const app = await makeApp((f) => f.setScript([f.text("hi")]));
    await ask(app, "浣犲ソ");
    await app.request("/admin/api/chat/reset", { method: "post", headers: { authorization: auth } });

    const html = await transcript(app);
    expect(html).toContain("杩樻病鏈夊璇?);
  });

  it("妯″瀷涓嶅彲鐢ㄦ椂鏄剧ず閿欒淇℃伅,鑰屼笉鏄櫧灞忔垨 500 宕╂帀", async () => {
    // 妯℃嫙鍑瘉缂哄け/妯″瀷涓嶅彲杈?鏋勯€犱細璇濇椂灏辨姏閿?
    const config = loadConfig({
      WHATSAPP_VERIFY_TOKEN: "vt",
      WHATSAPP_APP_SECRET: "s",
      MODEL: "deepseek/deepseek-chat",
    });
    const runtime = await createRuntime({
      config,
      db,
      shopName: "娴嬭瘯鍟嗗煄",
      adminPassword: PASSWORD,
      modelFor: () => {
        throw new Error("No API key found for deepseek");
      },
      graph: async () => ({ messageId: "x" }),
    });

    const res = await runtime.app.request("/admin/chat/ask?q=" + encodeURIComponent("浣犲ソ"), {
      headers: { authorization: auth },
    });
    expect(res.status).toBe(500);
    const html = await res.text();
    // 閿欒鍘熷洜瑕佹樉绀哄嚭鏉?鍚﹀垯鐢ㄦ埛涓嶇煡閬撹鍘婚厤浠€涔?
    expect(html).toContain("No API key found for deepseek");
  });

  it("渚涘簲鍟嗗湪浼氳瘽鍐呰繑鍥為敊璇椂鏄剧ず鍏蜂綋鍘熷洜,涓嶄吉瑁呮垚绌哄洖澶?, async () => {
    const app = await makeApp((f) => f.setScript([f.error("invalid x-api-key")]));

    const res = await ask(app, "浣犲ソ");
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("invalid x-api-key");
  });

  it("妯″瀷璇锋眰澶辫触鏃朵繚鐣欏簳灞傜綉缁滈敊璇師鍥?, async () => {
    const config = loadConfig({
      WHATSAPP_VERIFY_TOKEN: "vt",
      WHATSAPP_APP_SECRET: "s",
      MODEL: "deepseek/deepseek-chat",
    });
    const runtime = await createRuntime({
      config,
      db,
      shopName: "娴嬭瘯鍟嗗煄",
      adminPassword: PASSWORD,
      modelFor: () => {
        throw new Error("fetch failed", { cause: new Error("ETIMEDOUT") });
      },
      graph: async () => ({ messageId: "x" }),
    });

    const res = await runtime.app.request("/admin/chat/ask?q=" + encodeURIComponent("浣犲ソ"), {
      headers: { authorization: auth },
    });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("fetch failed (ETIMEDOUT)");
  });

  it("HTML 杞箟,闃叉娑堟伅鍐呭鐮村潖椤甸潰", async () => {
    const app = await makeApp((f) => f.setScript([f.text("ok")]));
    await ask(app, "<script>alert(1)</script>");

    const html = await transcript(app);
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

