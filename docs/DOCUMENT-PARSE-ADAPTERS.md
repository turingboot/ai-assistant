# 文档解析适配方案（Port + Adapter）

> 状态：**设计方案**（未落地）。  
> 日期：2026-07-29  
> 关联：`src/admin/pricePdfImport.ts`、`src/admin/documentImport.ts`、`scripts/pdf_price_parser.py`、`scripts/knowledge_ocr.py`、`docs/SPEC.md`。

---

## 1. 背景与目标

后台导入依赖本地 Python 脚本解析 PDF（价目表结构化抽取、扫描件 OCR）。脚本是**合法的一种实现方式**，但上层业务（写价格版本、写知识库）不应直接绑定「spawn 某个 venv 里的 python」。

**目标：**

- 统一解析**端口（Port）**：描述输入输出契约，不提 Python / HTTP。
- 可插拔**适配器（Adapter）**：本地脚本、外部 API、测试 Mock 等实现同一契约。
- 落库、审核、版本仍在 admin/domain；解析层**只返回 DTO**。

---

## 2. 现状问题

| 链路 | 现状 | 问题 |
|------|------|------|
| 价格 PDF | `pricePdfImport.ts` → `execFile(.venv/python, pdf_price_parser.py)` | 路径、超时、协议散落在 admin |
| 知识扫描 PDF | `documentImport.ts` → `knowledge_ocr.py` | 另一套 spawn，与价目解析重复 |
| 业务层 | 直接依赖「stdout 是某种 JSON」 | 换外部 API 必须改导入流水线 |

业务真正需要的是两类**稳定结果**，而不是「跑哪个进程」：

1. **结构化价目行** → `PriceItemInput[]` + 解析模式（native / ocr）  
2. **可读纯文本（可带分页）** → `content` / OCR 行  

---

## 3. 目标形态

```text
                    ┌─────────────────────────────┐
  上传 PDF/文件      │  admin / 导入流水线            │
                    │  (校验、落盘、写 DB、审核)      │
                    └──────────────┬──────────────┘
                                   │ 只依赖 Port
                                   ▼
                    ┌─────────────────────────────┐
                    │  DocumentParseGateway         │
                    │  parsePriceTable(input)       │
                    │  extractKnowledgeText(input)  │
                    └──────────────┬──────────────┘
                                   │
          ┌────────────────────────┼────────────────────────┐
          ▼                        ▼                        ▼
   LocalScriptAdapter        ExternalApiAdapter         MockAdapter
   pdf_price_parser.py       HTTP / SaaS OCR-LLM        测试 fixture
   knowledge_ocr.py          (自建或云厂商)
```

**原则：**

| 做 | 不做 |
|----|------|
| Port 只描述 I/O 契约 | Port 里出现 `spawn` / 具体厂商 SDK |
| Adapter 可配置切换 | 业务表由解析层直接写入 |
| 保留现有 Python 脚本为 Local 实现 | 为接 API 而重写业务审核流 |

---

## 4. 统一契约

建议目录：`src/parse/`（或 `src/infra/parse/`）。

### 4.1 公共输入

```ts
interface ParseBlob {
  /** 内存内容（HTTP 适配器更自然） */
  bytes?: Buffer;
  /** 本地路径（脚本适配器更自然） */
  path?: string;
  filename: string;
  mimeType?: string;
  options?: {
    timeoutMs?: number;
    localeHint?: string;
  };
}
```

调用方至少提供 `filename`，以及 `bytes` 与 `path` 之一。Gateway 可在需要时把 buffer 落临时文件再交给 Local 脚本。

### 4.2 价目表解析 Port

```ts
interface PriceTableParseResult {
  parserId: string;           // e.g. "local-pdf-price@1" | "http-vendor@2"
  mode: "native" | "ocr" | "mixed";
  items: PriceItemInput[];    // 已有 domain 类型
  warnings: string[];
  /** 扫描件等无法结构化时 items 可为空，走人工录入 */
  needsHumanStructure: boolean;
  raw?: unknown;              // 可选审计
}

interface PriceTableParser {
  readonly id: string;
  parsePriceTable(input: ParseBlob): Promise<PriceTableParseResult>;
}
```

### 4.3 文本 / OCR Port

```ts
interface TextExtractResult {
  parserId: string;
  sourceType: "native_pdf" | "ocr_pdf" | "docx" | "text";
  content: string;
  pages?: Array<{ pageNumber: number; text: string }>;
  warnings: string[];
}

interface TextExtractor {
  readonly id: string;
  extractText(input: ParseBlob): Promise<TextExtractResult>;
}
```

两个 Port **分开**：价目表要列对齐 / SKU；知识库只要文本。外部 API 也可能一家做 OCR、一家做表格。

### 4.4 门面（上层只调这个）

```ts
interface DocumentParseGateway {
  parsePriceTable(input: ParseBlob): Promise<PriceTableParseResult>;
  extractKnowledgeText(input: ParseBlob): Promise<TextExtractResult>;
}
```

实现内按配置选择 Adapter，并统一处理超时、错误映射、日志字段。

---

## 5. Adapter 设计

### 5.1 LocalScript（现状封装）

| 实现 | 职责 |
|------|------|
| `LocalScriptPriceParser` | spawn `pdf_price_parser.py`，map stdout JSON → `PriceTableParseResult` |
| `LocalScriptTextExtractor` | spawn `knowledge_ocr.py`（及现有 native pdf/docx 路径），map → `TextExtractResult` |

配置：

- `PDF_PARSER_PYTHON` / `KNOWLEDGE_OCR_PYTHON`（默认 `.venv/bin/python`）
- 脚本路径相对仓库根目录

**现有脚本保留为 worker，不删除。**

### 5.2 Http（外部 API）

```text
POST {baseUrl}/v1/parse/price-table
POST {baseUrl}/v1/parse/text
  Authorization: Bearer …
  body: multipart file 或 JSON base64

Response → 映射为统一 DTO
```

具体路径与字段可在对接厂商时再定；**TS 侧只保证 map 进 Port 结果**。

配置示例：

```bash
DOCUMENT_PARSE_PRICE_PROVIDER=local   # local | http
DOCUMENT_PARSE_TEXT_PROVIDER=local    # local | http

DOCUMENT_PARSE_HTTP_BASE_URL=https://api.example.com
DOCUMENT_PARSE_HTTP_API_KEY=
DOCUMENT_PARSE_HTTP_TIMEOUT_MS=120000
```

### 5.3 Mock（测试）

固定 fixture，CI / 单测不依赖本机 Python 与 GPU 模型。

---

## 6. 配置与选择

```text
createDocumentParseGateway(config):
  price = config.priceProvider === "http"
    ? new HttpPriceParser(config.http)
    : new LocalScriptPriceParser(config.local)
  text  = config.textProvider === "http"
    ? new HttpTextExtractor(config.http)
    : new LocalScriptTextExtractor(config.local)
  return new DefaultDocumentParseGateway(price, text)
```

第一期：**同步 + 单 provider**。  
可选进阶（二期）：HTTP 失败 fallback 到 local；大文件异步 jobId 轮询。

---

## 7. 调用方边界

| 现在 | 之后 |
|------|------|
| `pricePdfImport` 内 spawn python | 落盘 → `gateway.parsePriceTable` → `createPriceVersion` |
| `documentImport.extractScannedPdfText` | `gateway.extractKnowledgeText` → 原有 knowledge 入库 |
| 测试依赖 paddle / rapidocr | 注入 Mock / 契约 fixture |

**不改：** 价格审核流、`priceVersions`、knowledge chunk、documentFacts——只换「解析结果从哪来」。

---

## 8. 错误与可观测

```ts
class DocumentParseError extends Error {
  code: "timeout" | "unavailable" | "invalid_output" | "unsupported_format";
  parserId: string;
}
```

日志建议字段：`parserId`、`durationMs`、`filename`、`mode`、`itemCount`。  
Admin 仍用面向运营的 `errors: string[]` 展示。

---

## 9. 目录建议

```text
src/parse/
  types.ts                 # ParseBlob, Result DTOs, errors
  gateway.ts               # DocumentParseGateway + factory
  config.ts                # from env
  adapters/
    localScriptPrice.ts
    localScriptText.ts
    httpPrice.ts           # 可先 stub
    httpText.ts
    mock.ts
```

Worker 仍在 `scripts/`：

- `scripts/pdf_price_parser.py`
- `scripts/knowledge_ocr.py`
- `scripts/requirements-price-pdf.txt`
- `scripts/requirements-knowledge-ocr.txt`

---

## 10. 分阶段落地

| 阶段 | 内容 | 验收 |
|------|------|------|
| **P0** | 抽出 Port + DTO；LocalScript 包现有脚本；admin 改调 gateway | 导入行为与现网一致 |
| **P1** | Mock + 单测（无 venv） | CI 不装 Python 也能测导入编排 |
| **P2** | Http adapter + env 切换 | 改配置即可换解析后端 |
| **P3** | fallback / 异步 job（可选） | 大文件与高可用 |

---

## 11. 决策摘要

| 问题 | 答案 |
|------|------|
| 要不要统一接口？ | **要**，上层只认 Gateway / Port |
| 脚本还要不要？ | **要**，作为默认 Local Adapter |
| 外部 API？ | **Http Adapter** 实现同一 Port |
| 价目 vs 知识 OCR？ | **两个方法 / 两个 Port**，契约不同 |
| 业务表谁写？ | 仍是 admin/domain |

**一句话：**  
「文档 → 结构化价目 / 纯文本」做成可替换的解析网关；Python 脚本与外部 API 都是适配器，导入流水线只依赖统一结果契约。
