import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, FileUp, Loader2, Plus, SendHorizontal, CheckCircle2 } from "lucide-react";
import type { ImportDraft, ImportMessage } from "../../domain/adminImport";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { Textarea } from "./ui/textarea";
import { Alert, AlertDescription } from "./ui/alert";
import { MarkdownMessage } from "./markdown-message";

interface State { id: string; messages: ImportMessage[]; draft: ImportDraft | null; processing: boolean; modelLabel: string; warnings?: string[]; }
const base = "/admin/api/import-assistant/sessions";
const storageKey = "admin-import-assistant-session";
async function api(url: string, init?: RequestInit): Promise<State> {
  const response = await fetch(url, { credentials: "same-origin", ...init });
  const body = await response.json().catch(() => ({ error: "请求失败，请重新登录后台" }));
  if (!response.ok) throw new Error(body.error || "请求失败");
  return body as State;
}
const labels: Record<string, string> = {
  code: "SKU", name: "名称", description: "描述", spec: "规格", priceRules: "阶梯价格（整组）",
  imageUrl: "图片", testReportUrl: "报告链接", attrs: "属性",
  aliases: "多语言/常见别名", multiplier: "价格倍率", basePackSize: "常规每单位支数", baseUnitLabel: "常规单位",
  packSize: "每组支数", packUnitLabel: "特殊规格单位", pieceUnitLabel: "单支单位", moqPieces: "最低起订量（支）",
  tierMode: "阶梯匹配方式", appliesTo: "适用范围", includedProductCodes: "仅适用商品 SKU", excludedProductCodes: "排除商品 SKU",
  notes: "备注", status: "状态",
  question: "问题", answer: "答案", productCode: "关联 SKU", title: "标题", content: "正文",
};
function display(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "（空）";
  if (key === "priceRules" && Array.isArray(value)) return value.length ? value.map((rule) => `${rule.minQty}–${rule.maxQty ?? "不限"} 件：${(rule.unitPriceMinor / 100).toFixed(2)} ${rule.currency}${rule.moq ? `，起订 ${rule.moq}` : ""}`).join("\n") : "（无价格）";
  if (key === "multiplier" && typeof value === "number") return `${value} 倍`;
  if (key === "tierMode") return value === "base_first_tier" ? "固定按常规首档折算" : "按同等支数匹配常规阶梯";
  if (key === "appliesTo") return value === "include" ? "仅指定商品" : "全线常规产品";
  if (key === "status") return value === "disabled" ? "停用" : "启用";
  if (Array.isArray(value)) return value.length ? value.join("、") : "（无）";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function kindLabel(kind: string): string {
  if (kind === "product") return "商品";
  if (kind === "pricing_variant") return "特殊规格倍率";
  if (kind === "faq") return "FAQ";
  return "知识库";
}

export function ImportAssistantPage(): React.JSX.Element {
  const [state, setState] = useState<State>();
  const [message, setMessage] = useState("");
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const processing = busy || Boolean(state?.processing);
  async function newSession() {
    setBusy(true); setError("");
    try {
      const next = await api(base, { method: "POST" });
      localStorage.setItem(storageKey, next.id); setState(next); setMessage(""); setFile(undefined);
      if (fileInput.current) fileInput.current.value = "";
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    const id = localStorage.getItem(storageKey);
    if (id) void api(`${base}/${encodeURIComponent(id)}`).then(setState).catch((e: Error) => setError(`${e.message}；可点击“新会话”重新开始。`));
    else void newSession();
  }, []);
  useEffect(() => { setConfirmed(false); }, [state?.draft?.id]);
  useEffect(() => {
    const log = end.current?.parentElement;
    if (log) log.scrollTop = log.scrollHeight;
  }, [state?.messages.length, processing]);
  useEffect(() => {
    if (!state?.id || !processing) return;
    const id = state.id;
    let cancelled = false;
    const timer = window.setInterval(() => { void api(`${base}/${id}`).then((next) => { if (!cancelled) setState(next); }).catch(() => undefined); }, 1500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [state?.id, processing]);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!state || processing || (!message.trim() && !file)) return;
    const body = new FormData(); body.set("message", message); if (file) body.set("file", file);
    setBusy(true); setError(""); setConfirmed(false);
    try {
      setState(await api(`${base}/${state.id}/messages`, { method: "POST", body }));
      setMessage(""); setFile(undefined); if (fileInput.current) fileInput.current.value = "";
    } catch (e) {
      setError((e as Error).message);
      await api(`${base}/${state.id}`).then(setState).catch(() => undefined);
    } finally { setBusy(false); }
  }
  async function apply() {
    if (!state?.draft || processing || !confirmed) return;
    setBusy(true); setError("");
    try {
      setState(await api(`${base}/${state.id}/drafts/${state.draft.id}/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmed: true }) }));
      setConfirmed(false);
    } catch (e) { setError((e as Error).message); await api(`${base}/${state.id}`).then(setState).catch(() => undefined); }
    finally { setBusy(false); }
  }
  const draft = state?.draft;
  return <main className="workspace import-assistant-workspace">
    <div className="workspace-heading"><div><span className="page-kicker">内容管理</span><h1>AI 导入助手</h1><p>上传资料或描述需求，核对草稿后导入商品、特殊规格倍率规则、FAQ 和知识库。</p></div><Button variant="outline" disabled={processing} onClick={() => void newSession()}><Plus />新会话</Button></div>
    {error && <Alert className="feedback-alert is-error"><AlertDescription>{error}</AlertDescription></Alert>}
    {state?.warnings?.map((warning) => <Alert key={warning}><AlertDescription>{warning}</AlertDescription></Alert>)}
    <div className="import-assistant-grid">
      <Card className="panel chat-panel import-assistant-chat">
        <CardHeader><CardTitle><Bot size={18} /> 与导入助手对话</CardTitle><p className="import-assistant-hint">{state?.modelLabel || "正在连接…"} · 支持文字、Excel、CSV、Word（.doc / .docx）、PDF</p></CardHeader>
        <CardContent className="chat-log" role="log" aria-live="polite">
          {state?.messages.length === 0 && <div className="empty-state"><div className="empty-state-mark"><FileUp /></div><strong>把整理资料的工作交给助手</strong><span>例如：“新增双腔卡式瓶（价格 2 倍、100 支一组、起订 100 支）；或按 SKU 补充商品描述，把配送政策整理成 FAQ。”</span></div>}
          {state?.messages.map((turn, index) => <article className={`chat-turn ${turn.role === "user" ? "customer" : "bot"}`} key={index}><div className="turn-content"><div className="turn-label">{turn.role === "user" ? "管理员" : "导入助手"}</div><div className="turn-bubble">{turn.role === "assistant" ? <MarkdownMessage text={turn.text} /> : turn.text}{turn.source && <div className="import-source-label"><FileUp size={14} /> {turn.source.filename}</div>}</div></div></article>)}
          {processing && <p className="import-assistant-hint" role="status"><Loader2 className="animate-spin" size={16} /> 正在处理，请稍候…</p>}<div ref={end} />
        </CardContent>
        <form className="import-assistant-composer" onSubmit={(event) => void send(event)}>
          <Textarea aria-label="导入需求" value={message} onChange={(e) => setMessage(e.target.value)} placeholder="描述需要导入或修改的内容，也可以继续补充、调整草稿…" rows={3} maxLength={12000} disabled={processing || !state} />
          <div className="import-assistant-compose-actions"><label className="import-upload-label"><FileUp size={16} /><span>{file ? file.name : "上传资料"}</span><input ref={fileInput} aria-label="上传资料" type="file" accept=".xlsx,.xls,.csv,.doc,.docx,.pdf,.txt,.md" disabled={processing || !state} onChange={(e) => { const selected = e.target.files?.[0]; if (selected && selected.size > 10 * 1024 * 1024) { setError("文件不能超过 10 MB"); e.target.value = ""; setFile(undefined); } else { setFile(selected); setError(""); } }} /></label><Button type="submit" disabled={processing || !state || (!message.trim() && !file)}><SendHorizontal size={16} />发送</Button></div>
          <p className="import-assistant-hint">单个文件最多 10 MB、提取文字最多 6 万字符。每条消息可附一个文件。</p>
        </form>
      </Card>
      <Card className="import-draft-panel"><CardHeader><CardTitle>导入预览 {draft ? `· ${draft.changes.length} 项` : ""}</CardTitle><p className="import-assistant-hint">核对新增和修改内容；需要调整时，继续在左侧告诉助手。</p></CardHeader><CardContent className="import-draft-content">
        <div className="import-draft-changes">
        {!draft && <div className="empty-state"><strong>等待生成草稿</strong><span>对话和上传资料不会直接修改正式数据。</span></div>}
        {draft?.changes.map((change, index) => {
          const before = change.before as Record<string, unknown> | null;
          const fields = Object.entries(change.after).filter(([key, value]) => before ? JSON.stringify(before[key]) !== JSON.stringify(value)
            : value !== null && value !== "" && !(Array.isArray(value) && value.length === 0) && !(typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0))
            .sort(([left], [right]) => Object.keys(labels).indexOf(left) - Object.keys(labels).indexOf(right));
          return <details className="import-draft-item" key={`${draft.id}:${index}`} open={draft.changes.length <= 3}><summary><span className="import-change-kind">{change.before ? "修改" : "新增"} · {kindLabel(change.kind)}</span><strong>{change.key}</strong></summary>
            {before?.status === "disabled" && <p className="import-assistant-hint">该内容保持停用状态。</p>}
            {fields.length === 0 ? <p className="import-assistant-hint">与现有数据一致。</p> : <div className="import-diff-fields">{fields.map(([key, value]) => <div className="import-diff-field" key={key}><h4>{labels[key] || key}</h4><div className="import-diff-values">{before && <div><span>原内容</span><pre>{display(key, before[key])}</pre></div>}<div><span>{before ? "修改后" : "新增内容"}</span><pre>{display(key, value)}</pre></div></div></div>)}</div>}
          </details>;
        })}
        </div>
        {draft?.status === "pending" && <div className="import-confirm"><label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={processing} />我已核对以上内容，包括价格或已有内容的修改</label><Button disabled={!confirmed || processing} onClick={() => void apply()}><CheckCircle2 size={16} />确认导入 {draft.changes.length} 项</Button></div>}
        {draft?.status === "applied" && <Alert className="feedback-alert is-success"><AlertDescription>已导入成功。可以继续对话，整理下一批资料。<span className="import-result-links"><a href="/admin/products">查看商品与特殊规格</a><a href="/admin/faqs">查看 FAQ</a><a href="/admin/import">查看知识库</a></span></AlertDescription></Alert>}
        {draft?.status === "superseded" && <p>该草稿已被新版本替换，请刷新后查看。</p>}
      </CardContent></Card>
    </div>
  </main>;
}
