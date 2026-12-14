import {
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleHelp,
  FileUp,
  Loader2,
  MessageSquareText,
  Package,
  Sparkles,
  Pencil,
  Plus,
  RefreshCcw,
  Moon,
  Search,
  SendHorizontal,
  Settings,
  ShieldAlert,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Alert, AlertDescription } from "./components/ui/alert";
import { Badge as UiBadge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./components/ui/card";
import { DataTable, type DataTableColumnDef } from "./components/ui/data-table";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./components/ui/dialog";
import { Dialog as AlertDialog, DialogClose as AlertDialogCancel, DialogContent as AlertDialogContent, DialogDescription as AlertDialogDescription, DialogFooter as AlertDialogFooter, DialogHeader as AlertDialogHeader, DialogTitle as AlertDialogTitle } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { Label } from "./components/ui/label";
import { MarkdownMessage } from "./components/markdown-message";
import { ImportAssistantPage } from "./components/import-assistant";
import { Progress } from "./components/ui/progress";
import { Skeleton } from "./components/ui/skeleton";
import { Textarea } from "./components/ui/textarea";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import "./styles.css";

interface ChatTurn { role: "customer" | "bot"; text: string; tools?: string[]; ms?: number; }
interface ChatState { transcript: ChatTurn[]; modelLabel: string; processing: boolean; }
interface PriceRule { minQty: number; maxQty: number | null; unitPriceMinor: number; currency: string; moq: number | null; }
interface Product { id: number; code: string; name: string; description: string | null; spec: string | null; imageUrl: string | null; testReportUrl: string | null; attrs: Record<string, string>; updatedAt: number; priceRules: PriceRule[]; }
interface Faq { id: number; question: string; answer: string; status: "active" | "disabled"; productCode: string | null; updatedAt?: number; }
interface PricingVariant {
  id: number;
  name: string;
  aliases: string[];
  multiplier: number;
  basePackSize: number;
  baseUnitLabel: string;
  packSize: number;
  packUnitLabel: string;
  pieceUnitLabel: string;
  moqPieces: number;
  tierMode: "matched_base_tier" | "base_first_tier";
  appliesTo: "all" | "include";
  includedProductCodes: string[];
  excludedProductCodes: string[];
  notes: string | null;
  status: "active" | "disabled";
  updatedAt: number;
}
interface Escalation { id: number; waId: string; reason: string; snapshot: string | null; status: "pending" | "handled"; createdAt: number; }
interface SettingsState { shopName: string; delayMinMs: string; delayMaxMs: string; debounceMs: string; replyStrategy: string; multiTurnStrategy: string; }
interface ChannelStatus { channel: "meta" | "evolution"; accountId: string; label: string; configured: boolean; state: string; lastEventAt?: number; error?: string; circuitState?: "closed" | "open" | "half_open"; queueDepth?: number; blockedUntil?: number; }
interface ImportDocument { id: number; title: string; status: "active" | "disabled"; updatedAt: number; sizeBytes?: number | null; analysis: null | { documentType: string; summary: string; extractionStatus: string }; queue: null | { status: string; retryCount: number; maxRetries: number; lastError?: string | null; }; }
interface ImportResult { type: "product_import" | "price_pdf" | "knowledge"; versionId?: number; documentId?: number; errors?: string[]; report?: { okRows: number; failedRows: number; errors: Array<{ rowNumber: number; message: string }> }; }
interface PriceCandidate { id: number; productCode: string; productName: string | null; specification: string | null; minQty: number; maxQty: number | null; unitPriceMinor: number; currency: string; moq: number | null; status: string; reason: string | null; comparison: string; existingPriceMinor: number | null; }
interface PriceBatch { id: number; filename: string; status: string; createdAt: number; documentId: number | null; candidates: PriceCandidate[]; }
interface PricePdfRow { id: number; sku: string; productName: string; specification: string; priceUsdMinor: number; price20: number | null; price50: number | null; report: string | null; sourcePage: number; sourceRowIndex: number; }
interface PricePdfState { version: { id: number; status: string; parserType: string }; rows: PricePdfRow[]; issues: Array<{ sku: string; field: string; message: string; sourcePage: number; sourceRowIndex: number }>; diffs: Array<{ kind: string; sku: string; specification: string }>; total: number; page: number; pageSize: number; pageCount: number; }
interface PaginatedPayload { total: number; page: number; pageSize: number; pageCount: number; }

const navGroups = [
  {
    label: "工作台",
    items: [
      { href: "/admin/chat", label: "会话调试", icon: MessageSquareText },
      { href: "/admin/escalations", label: "人工转接", icon: ShieldAlert },
    ],
  },
  {
    label: "内容管理",
    items: [
      { href: "/admin/products", label: "产品列表", icon: Package },
      { href: "/admin/import", label: "知识库", icon: FileUp },
      { href: "/admin/import-assistant", label: "AI 导入助手", icon: Sparkles },
      { href: "/admin/faqs", label: "常见问题", icon: CircleHelp },
    ],
  },
  {
    label: "系统",
    items: [
      { href: "/admin/settings", label: "系统设置", icon: Settings },
    ],
  },
];

const nav = navGroups.flatMap((group) => group.items);

const CURRENCY_SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥", EUR: "€", GBP: "£", JPY: "¥" };

/** 币种来自价格规则。此前无论 CNY 还是 EUR 都印 $,把人民币标成了美元。 */
function money(minor?: number | null, currency?: string): string {
  if (minor === null || minor === undefined) return "-";
  const amount = (minor / 100).toFixed(2);
  if (!currency) return `$${amount}`;
  const symbol = CURRENCY_SYMBOLS[currency.toUpperCase()];
  return symbol ? `${symbol}${amount}` : `${amount} ${currency.toUpperCase()}`;
}

function whenText(ts?: number | null): string {
  return ts ? new Date(ts).toLocaleString("zh-CN", { dateStyle: "short", timeStyle: "short" }) : "—";
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWaitTime(createdAt: number): string {
  const elapsedMinutes = Math.max(0, Math.floor((Date.now() - createdAt) / 60000));
  if (elapsedMinutes < 1) return "刚刚";
  if (elapsedMinutes < 60) return `${elapsedMinutes} 分钟`;
  const hours = Math.floor(elapsedMinutes / 60);
  return `${hours} 小时 ${elapsedMinutes % 60} 分钟`;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", ...init });
  const data = response.status === 204 ? undefined : await response.json();
  if (!response.ok) {
    const message = (data as { error?: string; errors?: unknown } | undefined)?.error
      ?? ((data as { errors?: unknown[] } | undefined)?.errors ?? []).join("；")
      ?? "请求失败";
    throw new Error(message);
  }
  return data as T;
}

function json(body: unknown): RequestInit {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function useDebouncedValue<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

function adminListUrl(path: string, options: {
  query?: string;
  page: number;
  pageSize: number;
  status?: string;
  sort?: string;
  order?: "asc" | "desc";
  extra?: Record<string, string | undefined>;
}): string {
  const params = new URLSearchParams();
  if (options.query) params.set("q", options.query);
  params.set("page", String(options.page));
  params.set("pageSize", String(options.pageSize));
  if (options.status) params.set("status", options.status);
  if (options.sort) params.set("sort", options.sort);
  if (options.order) params.set("order", options.order);
  for (const [key, value] of Object.entries(options.extra ?? {})) if (value) params.set(key, value);
  return `${path}?${params.toString()}`;
}

function StatusBadge({ tone = "muted", children }: { tone?: "good" | "warn" | "bad" | "muted" | "info"; children: React.ReactNode }): React.JSX.Element {
  const variant = tone === "good" ? "success" : tone === "warn" ? "warning" : tone === "bad" ? "destructive" : tone === "info" ? "default" : "outline";
  return <UiBadge variant={variant}>{children}</UiBadge>;
}

function TruncatedTooltip({ value, className, tooltipClassName }: { value: string; className?: string; tooltipClassName?: string }): React.JSX.Element {
  const textRef = useRef<HTMLSpanElement>(null);
  const [isTruncated, setIsTruncated] = useState(false);

  useEffect(() => {
    const element = textRef.current;
    if (!element) return;
    const update = () => setIsTruncated(element.scrollWidth > element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [value]);

  const text = <span ref={textRef} className={className}>{value}</span>;
  return <Tooltip><TooltipTrigger asChild>{text}</TooltipTrigger>{isTruncated && <TooltipContent className={tooltipClassName}>{value}</TooltipContent>}</Tooltip>;
}

type Theme = "dark" | "light";

const THEME_KEY = "admin-theme";
const DISMISSED_DESCRIPTION_TASK_KEY = "admin-dismissed-description-task";

/** 首选项存本地；首次访问使用控制台的默认浅色主题。 */
function initialTheme(): Theme {
  const saved = window.localStorage.getItem(THEME_KEY);
  if (saved === "dark" || saved === "light") return saved;
  return "light";
}

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, () => setTheme((current) => (current === "dark" ? "light" : "dark"))];
}

function Shell({ children }: { children: React.ReactNode }): React.JSX.Element {
  const path = window.location.pathname.replace(/\/$/, "");
  const [theme, toggleTheme] = useTheme();
  const activeNav = nav.find(({ href }) => path === href || (href !== "/admin/chat" && path.startsWith(`${href}/`)));
  return (
    <TooltipProvider delayDuration={300}>
    <div className="console-shell">
      <header className="topbar">
        <a className="brand" href="/admin/chat"><span className="brand-mark"><Bot /></span><span className="brand-copy"><strong>AI Assistant</strong><small>客服运营</small></span></a>
        <div className="topbar-context"><span>{activeNav?.label ?? "管理后台"}</span><small>运营控制台</small></div>
        <div className="topbar-actions">
          <Tooltip><TooltipTrigger asChild><Button className="theme-toggle" variant="ghost" onClick={toggleTheme} aria-label={theme === "dark" ? "切换到浅色" : "切换到深色"}>{theme === "dark" ? <Sun /> : <Moon />}</Button></TooltipTrigger><TooltipContent>{theme === "dark" ? "切换到浅色" : "切换到深色"}</TooltipContent></Tooltip>
          <form className="topbar-logout" method="post" action="/admin/logout"><Button type="submit" variant="ghost">退出登录</Button></form>
        </div>
      </header>
      <aside className="sidebar">
        <nav className="sidebar-nav" aria-label="管理后台导航">
          {navGroups.map((group) => <section className="nav-group" key={group.label}><p className="nav-title">{group.label}</p>{group.items.map(({ href, label, icon: Icon }) => (
            <a key={href} href={href} className={path === href || (href !== "/admin/chat" && path.startsWith(`${href}/`)) ? "nav-link active" : "nav-link"} aria-current={path === href || (href !== "/admin/chat" && path.startsWith(`${href}/`)) ? "page" : undefined}>
              <Icon /><span>{label}</span>
            </a>
          ))}</section>)}
        </nav>
      </aside>
      {children}
    </div>
    </TooltipProvider>
  );
}

function ErrorLine({ value }: { value: string }): React.JSX.Element | null {
  return value ? <Alert className="feedback-alert is-error"><AlertDescription>{value}</AlertDescription></Alert> : null;
}

function Notice({ value }: { value: string }): React.JSX.Element | null {
  return value ? <Alert className="feedback-alert is-success"><AlertDescription>{value}</AlertDescription></Alert> : null;
}

interface SelectOption { value: string; label: string; }

function TableToolbar({ value, onChange, placeholder, status = "", onStatusChange, statusOptions = [] }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  status?: string;
  onStatusChange?: (value: string) => void;
  statusOptions?: SelectOption[];
}): React.JSX.Element {
  return <div className="table-toolbar">
    <div className="search-field"><Search /><Input aria-label={placeholder} value={value} onChange={(event) => onChange(event.target.value)} placeholder={placeholder} /></div>
    {statusOptions.length > 0 && <label className="table-filter"><span>状态</span><select aria-label="状态筛选" value={status} onChange={(event) => onStatusChange?.(event.target.value)}>{statusOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>}
    {(value || status) && <Button type="button" variant="ghost" className="table-toolbar-reset" onClick={() => { onChange(""); onStatusChange?.(""); }}><X />重置</Button>}
  </div>;
}

function Pagination({ page, total, pageSize, onPageChange, onPageSizeChange }: { page: number; total: number; pageSize: number; onPageChange: (page: number) => void; onPageSizeChange: (pageSize: number) => void }): React.JSX.Element {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // 搜索或删除让结果集变短后当前页可能已越界,退回最后一页,而不是停在空表上。
  useEffect(() => { if (page > pageCount) onPageChange(pageCount); }, [page, pageCount]);
  return <div className="pagination"><span className="pagination-total">共 {total} 条记录</span><div className="pagination-pages"><label>每页行数<select value={pageSize} onChange={(event) => onPageSizeChange(Number(event.target.value))}>{[10, 20, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}</select></label><span className="pagination-position">第 {page} / {pageCount} 页</span><Button variant="outline" aria-label="首页" disabled={page === 1} onClick={() => onPageChange(1)}><ChevronsLeft /></Button><Button variant="outline" aria-label="上一页" disabled={page === 1} onClick={() => onPageChange(page - 1)}><ChevronLeft /></Button><Button variant="outline" aria-label="下一页" disabled={page === pageCount} onClick={() => onPageChange(page + 1)}><ChevronRight /></Button><Button variant="outline" aria-label="末页" disabled={page === pageCount} onClick={() => onPageChange(pageCount)}><ChevronsRight /></Button></div></div>;
}

/** 每页行数:表体高度锁在一屏内,超出的行走分页而不是把整页拉长。 */
const PAGE_SIZE = 20;

function pageSizeFrom(params: URLSearchParams): number {
  const size = Number(params.get("pageSize"));
  return [10, 20, 50, 100].includes(size) ? size : PAGE_SIZE;
}

function ChatPage(): React.JSX.Element {
  const [faqs, setFaqs] = useState<Faq[]>([]);
  const [state, setState] = useState<ChatState>({ transcript: [], modelLabel: "加载中", processing: false });
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    void request<ChatState>("/admin/api/chat").then(setState).catch((e: Error) => setError(e.message));
    void request<{ faqs: Faq[] }>("/admin/api/faqs").then((data) => setFaqs(data.faqs.filter((faq) => faq.status === "active").slice(0, 6))).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!state.processing) return;
    const timer = window.setInterval(() => {
      void request<ChatState>("/admin/api/chat").then(setState).catch((e: Error) => setError(e.message));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [state.processing]);
  const processing = sending || state.processing;
  useEffect(() => {
    const log = end.current?.parentElement;
    if (log) log.scrollTop = log.scrollHeight;
  }, [state.transcript, processing]);
  useEffect(() => {
    const textarea = composer.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 132)}px`;
  }, [message]);
  async function submitMessage(): Promise<void> {
    if (!message.trim() || processing) return;
    setSending(true);
    setError("");
    const text = message;
    setMessage("");
    try {
      setState(await request<ChatState>("/admin/api/chat", { method: "POST", ...json({ message: text }) }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "消息发送失败");
    } finally {
      setSending(false);
    }
  }
  function send(event: FormEvent): void {
    event.preventDefault();
    void submitMessage();
  }
  return (
    <Shell>
      <main className="workspace chat-workspace">
        <div className="workspace-heading chat-heading">
          <div><span className="page-kicker">工作台</span><h1>会话调试</h1><p>以真实客户视角验证 AI 回复质量。</p></div>
          <div className="chat-heading-actions">
            <div className="chat-statuses" aria-label="会话状态">
              <UiBadge variant="secondary">AI 助手</UiBadge>
              <UiBadge variant="outline">{state.modelLabel}</UiBadge>
              <UiBadge variant="success">知识库已连接</UiBadge>
            </div>
          <Button variant="outline" disabled={processing} onClick={() => void request<ChatState>("/admin/api/chat/reset", { method: "POST" }).then(setState)}><Trash2 />清空会话</Button>
          </div>
        </div>
        <Card className="panel chat-panel">
          <CardContent className="chat-log" role="log" aria-live="polite">
            {state.transcript.length === 0 && !processing && <div className="empty-state"><div className="empty-state-mark"><Bot /></div><strong>开始一段新会话</strong><span>输入客户消息，AI 会结合当前知识库生成回复。</span></div>}
            {state.transcript.map((turn, index) => (
              <article className={`chat-turn ${turn.role}`} key={index}>
                {turn.role === "bot" && <div className="chat-avatar" aria-hidden="true"><Bot /></div>}
                <div className="turn-content">
                  <div className="turn-label">{turn.role === "customer" ? "客户" : "客服助手"}</div>
                  <div className="turn-bubble">{turn.role === "bot" ? <MarkdownMessage text={turn.text} /> : turn.text}</div>
                  {turn.role === "bot" && <div className="turn-meta">{turn.tools?.length ? `已使用：${turn.tools.join("、")}` : "直接回复"}{turn.ms !== undefined ? ` · ${turn.ms}ms` : ""}</div>}
                </div>
              </article>
            ))}
            {processing && <article className="chat-turn bot chat-pending"><div className="chat-avatar" aria-hidden="true"><Bot /></div><div className="turn-content"><div className="turn-label">客服助手正在生成</div><div className="turn-bubble pending"><div className="typing-indicator" aria-label="正在生成回复"><span /><span /><span /></div><div className="pending-skeletons"><Skeleton className="h-3 w-44" /><Skeleton className="h-3 w-32" /></div></div></div></article>}
            <div ref={end} />
          </CardContent>
          <form className="chat-composer" onSubmit={send}>
            <Textarea ref={composer} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submitMessage(); } }} placeholder="以客户身份输入一条消息..." disabled={processing} autoFocus rows={1} />
            <Button type="submit" aria-label="发送消息" disabled={processing || !message.trim()}><SendHorizontal /><span>发送</span></Button>
          </form>
          {faqs.length > 0 && <div className="chat-faqs"><span>快捷提问</span><div>{faqs.map((faq) => <Button key={faq.id} type="button" variant="ghost" disabled={processing} onClick={() => setMessage(faq.question)}>{faq.question}</Button>)}</div></div>}
          {error && <div className="chat-error"><ErrorLine value={error} /></div>}
        </Card>
      </main>
    </Shell>
  );
}

function productTableColumns(actions: {
  onEdit: (product: Product) => void;
  onDelete: (product: Product) => void;
}): DataTableColumnDef<Product>[] {
  return [
    {
      id: "product",
      header: "产品 / 编码",
      meta: { className: "col-product", sortKey: "code" },
      cell: ({ row }) => <div className="product-name-cell"><MultilineText value={row.original.name} className="product-name-lines" /><code>{row.original.code}</code></div>,
    },
    {
      id: "spec",
      header: "规格 / 属性",
      meta: { className: "col-spec" },
      cell: ({ row }) => {
        const attrs = Object.entries(row.original.attrs ?? {});
        return <div className="product-attr-cell">{row.original.spec ? <span className="product-spec">{row.original.spec}</span> : <span className="muted-value">未填规格</span>}{attrs.length > 0 && <div className="product-attr-chips">{attrs.map(([key, value]) => <span key={key} className="attr-chip"><em>{key}</em>{value}</span>)}</div>}</div>;
      },
    },
    {
      id: "description",
      header: "描述",
      meta: { className: "col-desc" },
      cell: ({ row }) => row.original.description ? <TruncatedTooltip value={row.original.description} className="product-description" tooltipClassName="product-description-tooltip" /> : <span className="muted-value">—</span>,
    },
    {
      id: "prices",
      header: "价格档位",
      meta: { className: "col-price" },
      cell: ({ row }) => <div className="product-price-cell">{row.original.priceRules.map((rule) => <span key={`${rule.minQty}-${rule.maxQty}`}><small>{rule.minQty}{rule.maxQty ? `-${rule.maxQty}` : "+"}{rule.moq ? ` · MOQ ${rule.moq}` : ""}</small><strong>{money(rule.unitPriceMinor, rule.currency)}</strong></span>)}{row.original.priceRules.length === 0 && <span className="muted-value">未配置</span>}</div>,
    },
    {
      id: "resources",
      header: "资源",
      meta: { className: "col-links" },
      cell: ({ row }) => <div className="product-links-cell">{row.original.imageUrl && <a href={row.original.imageUrl} target="_blank" rel="noreferrer">图片</a>}{row.original.testReportUrl && <a href={row.original.testReportUrl} target="_blank" rel="noreferrer">单据</a>}{!row.original.imageUrl && !row.original.testReportUrl && <span className="muted-value">—</span>}</div>,
    },
    {
      id: "status",
      header: "状态",
      meta: { className: "col-status" },
      cell: ({ row }) => <StatusBadge tone={row.original.priceRules.length > 0 ? "good" : "warn"}>{row.original.priceRules.length > 0 ? "已配置" : "待配置"}</StatusBadge>,
    },
    {
      id: "updatedAt",
      header: "更新时间",
      meta: { className: "col-updated", sortKey: "updatedAt" },
      cell: ({ row }) => <span className="muted-value">{whenText(row.original.updatedAt)}</span>,
    },
    {
      id: "actions",
      header: "操作",
      meta: { className: "col-actions" },
      cell: ({ row }) => <div className="row-actions"><Button variant="outline" onClick={() => actions.onEdit(row.original)}><Pencil />编辑</Button><Button variant="ghost" onClick={() => actions.onDelete(row.original)}><Trash2 />删除</Button></div>,
    },
  ];
}

interface DescriptionTaskItem { status: string; product_name: string; exception_reason?: string | null; }
interface DescriptionTaskState { task?: { id?: number; status?: string; current_product_name?: string | null; } | null; items?: DescriptionTaskItem[]; }
interface DescriptionPreview { total: number; existing: number; inherit: number; search: number; conflicts: number; }

function ProductsPage(): React.JSX.Element {
  const initial = new URLSearchParams(window.location.search);
  const [products, setProducts] = useState<Product[]>([]);
  const [query, setQuery] = useState(initial.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(initial.get("page") ?? "1") || 1));
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(pageSizeFrom(initial));
  const [status, setStatus] = useState(initial.get("status") ?? "");
  const [sort, setSort] = useState(initial.get("sort") ?? "code");
  const [order, setOrder] = useState<"asc" | "desc">(initial.get("order") === "desc" ? "desc" : "asc");
  const [editing, setEditing] = useState<Product | null>(null);
  const [variants, setVariants] = useState<PricingVariant[]>([]);
  const [editingVariant, setEditingVariant] = useState<PricingVariant | null>(null);
  const [creatingVariant, setCreatingVariant] = useState(false);
  const [descriptionTask, setDescriptionTask] = useState<DescriptionTaskState | null>(null);
  const [descriptionPreview, setDescriptionPreview] = useState<DescriptionPreview | null>(null);
  const [descriptionConfirmOpen, setDescriptionConfirmOpen] = useState(false);
  const [descriptionExceptionsOpen, setDescriptionExceptionsOpen] = useState(false);
  const [undoOpen, setUndoOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const showLegacyEditor = false as boolean;
  const load = () => request<{ products: Product[] } & PaginatedPayload>(adminListUrl("/admin/api/products", { query: debouncedQuery, page, pageSize, status, sort, order })).then((data) => { setProducts(data.products); setTotal(data.total); }).catch((e: Error) => setError(e.message));
  const loadVariants = () => request<{ variants: PricingVariant[] }>("/admin/api/pricing-variants").then((data) => setVariants(data.variants)).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); window.history.replaceState(null, "", adminListUrl("/admin/products", { query: debouncedQuery, page, pageSize, status, sort, order })); }, [debouncedQuery, page, pageSize, status, sort, order]);
  useEffect(() => { void loadVariants(); }, []);
  useEffect(() => {
    void request<DescriptionTaskState>("/admin/api/product-descriptions/tasks/latest").then((task) => {
      const dismissedTaskId = window.sessionStorage.getItem(DISMISSED_DESCRIPTION_TASK_KEY);
      const taskIsFinished = task.task?.status === "completed" || task.task?.status === "undone";
      if (task.task && (!taskIsFinished || dismissedTaskId !== String(task.task.id))) setDescriptionTask(task);
    }).catch((e: Error) => setError(e.message));
  }, []);

  const taskRunning = descriptionTask?.task?.status === "queued" || descriptionTask?.task?.status === "running";
  const taskItems = descriptionTask?.items ?? [];
  const processedCount = taskItems.length;
  const generatedCount = taskItems.filter((item) => item.status === "generated").length;
  const inheritedCount = taskItems.filter((item) => item.status === "inherited").length;
  const skippedCount = taskItems.filter((item) => item.status === "skipped").length;
  const exceptionItems = taskItems.filter((item) => item.status === "exception" || item.status === "conflict");
  const statusTotal = descriptionPreview?.total ?? processedCount;
  const progress = statusTotal > 0 ? Math.min(100, Math.round((processedCount / statusTotal) * 100)) : 0;

  useEffect(() => {
    const taskId = descriptionTask?.task?.id;
    if (!taskRunning || !taskId) return;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      try {
        const task = await request<DescriptionTaskState>(`/admin/api/product-descriptions/tasks/${taskId}`);
        if (cancelled) return;
        setDescriptionTask(task);
        if (task.task?.status === "completed" || task.task?.status === "undone") void load();
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "无法读取补全进度");
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [descriptionTask?.task?.id, taskRunning]);

  async function startDescriptionTask(): Promise<void> {
    setError("");
    setDescriptionConfirmOpen(false);
    setDescriptionExceptionsOpen(false);
    try {
      const { taskId } = await request<{ taskId: number }>("/admin/api/product-descriptions/tasks", { method: "POST" });
      window.sessionStorage.removeItem(DISMISSED_DESCRIPTION_TASK_KEY);
      setDescriptionTask(await request<DescriptionTaskState>(`/admin/api/product-descriptions/tasks/${taskId}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : "描述补全失败");
    }
  }

  async function openManualDescriptionEdit(productName: string): Promise<void> {
    try {
      const data = await request<{ products: Product[] }>(`/admin/api/products?q=${encodeURIComponent(productName)}&page=1`);
      const match = data.products.find((product) => product.name === productName) ?? data.products[0];
      if (match) setEditing(match);
      else { setPage(1); setQuery(productName); }
      setDescriptionExceptionsOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法打开产品编辑");
    }
  }
  async function openDescriptionPreview(): Promise<void> {
    setError("");
    try {
      setDescriptionPreview(await request<DescriptionPreview>("/admin/api/product-descriptions/preview"));
      setDescriptionConfirmOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法读取补全统计");
    }
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError("");
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget));
      const path = editing?.id ? `/admin/api/products/${encodeURIComponent(editing.code)}` : "/admin/api/products";
      await request(path, { method: editing?.id ? "PATCH" : "POST", ...json(body) });
      setEditing(null);
      setCreating(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    }
  }

  async function saveVariant(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError("");
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget));
      const path = editingVariant?.id ? `/admin/api/pricing-variants/${editingVariant.id}` : "/admin/api/pricing-variants";
      await request(path, { method: editingVariant?.id ? "PATCH" : "POST", ...json(body) });
      setEditingVariant(null);
      setCreatingVariant(false);
      await loadVariants();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存特殊规格失败");
    }
  }

  const currentVariant = editingVariant ?? (creatingVariant ? {
    id: 0, name: "", aliases: [], multiplier: 2, basePackSize: 10, baseUnitLabel: "盒",
    packSize: 100, packUnitLabel: "组", pieceUnitLabel: "支", moqPieces: 100,
    tierMode: "matched_base_tier" as const, appliesTo: "all" as const,
    includedProductCodes: [], excludedProductCodes: [], notes: "", status: "active" as const, updatedAt: 0,
  } : null);
  const current = editing ?? (creating ? { id: 0, code: "", name: "", description: "", spec: "", imageUrl: "", testReportUrl: "", attrs: {}, updatedAt: 0, priceRules: [] } : null);
  const productViews = [
    { value: "", label: "全部产品" },
    { value: "configured", label: "已配置价格" },
    { value: "incomplete", label: "待配置价格" },
  ];
  const columns = useMemo(() => productTableColumns({
    onEdit: setEditing,
    onDelete: (product) => {
      if (confirm(`删除 ${product.code}？`)) void request(`/admin/api/products/${encodeURIComponent(product.code)}`, { method: "DELETE" }).then(load);
    },
  }), [debouncedQuery, page, pageSize, status, sort, order]);
  return (
    <Shell>
      <main className="workspace products-workspace table-workspace">
        <div className="workspace-heading products-heading"><div><span className="page-kicker">内容管理</span><h1>产品与价格</h1><p>管理 AI 客服可引用的产品信息与报价规则。</p></div><div className="products-heading-actions"><Button variant="outline" onClick={() => void openDescriptionPreview()} disabled={taskRunning}><Sparkles />{taskRunning ? "补全处理中" : "补全缺失描述"}</Button><Button onClick={() => setCreating(true)}><Plus />新增产品</Button></div></div>
        {descriptionTask && <Card className="description-task-card"><CardContent><div className="description-task-header"><div><strong>描述补全</strong><span className="muted-value">{taskRunning ? `正在处理${descriptionTask.task?.current_product_name ? `：${descriptionTask.task.current_product_name}` : ""}` : "本次任务已完成"}</span></div><UiBadge className="description-task-status" variant={taskRunning ? "secondary" : "default"}>{taskRunning ? `${progress}%` : "已完成"}</UiBadge></div>{taskRunning && <Progress value={progress} className="description-task-progress" />}<div className="description-task-metrics"><span>已处理 <strong>{processedCount}</strong>{statusTotal ? ` / ${statusTotal}` : ""}</span><span>生成 <strong>{generatedCount}</strong></span><span>继承 <strong>{inheritedCount}</strong></span><span>跳过 <strong>{skippedCount}</strong></span><span>异常 <strong>{exceptionItems.length}</strong></span></div>{!taskRunning && <div className="description-task-actions"><Button type="button" variant="outline" onClick={() => setDescriptionExceptionsOpen(true)} disabled={exceptionItems.length === 0}>查看异常</Button><Button type="button" variant="outline" onClick={() => setUndoOpen(true)} disabled={!descriptionTask.task?.id}>撤销本次自动写入</Button><Button type="button" variant="ghost" onClick={() => { if (descriptionTask.task?.id) window.sessionStorage.setItem(DISMISSED_DESCRIPTION_TASK_KEY, String(descriptionTask.task.id)); setDescriptionTask(null); }}><X />关闭提示</Button></div>}</CardContent></Card>}
        <ErrorLine value={error} />
        <div className="product-view-tabs" role="tablist" aria-label="产品视图">{productViews.map((view) => <button type="button" role="tab" aria-selected={status === view.value} className={status === view.value ? "active" : ""} key={view.value || "all"} onClick={() => { setPage(1); setStatus(view.value); }}>{view.label}</button>)}</div>
        <div className="scope-banner"><span className="scope-banner-icon"><Package /></span><div className="scope-banner-title"><small>作用范围</small><strong>WhatsApp AI 客服</strong></div><p>产品资料与价格规则会用于自动回复；保存后即时生效。</p><a href="/admin/settings">查看渠道设置<ChevronRight /></a></div>
        <Card className="panel pricing-variants-panel">
          <CardHeader className="pricing-variants-header">
            <div><CardTitle>特殊规格与倍率报价</CardTitle><p>基于常规价格表实时按倍率与包装换算；常规表调价后自动同步生效，也可通过 <a href="/admin/import-assistant">AI 导入助手</a> 对话维护。</p></div>
            <Button variant="outline" onClick={() => setCreatingVariant(true)}><Plus />新增特殊规格</Button>
          </CardHeader>
          <CardContent>
            {variants.length === 0 ? <p className="muted-value">暂未配置特殊规格倍率规则。</p> : <div className="pricing-variants-list">
              {variants.map((variant) => <div className="pricing-variant-item" key={variant.id}>
                <div className="pricing-variant-main">
                  <div className="pricing-variant-title">
                    <strong>{variant.name}</strong>
                    <StatusBadge tone={variant.status === "active" ? "good" : "muted"}>{variant.status === "active" ? "启用" : "停用"}</StatusBadge>
                    <UiBadge variant="secondary">{variant.multiplier}× 倍率</UiBadge>
                  </div>
                  <div className="pricing-variant-meta">
                    <span>包装：{variant.packSize}{variant.pieceUnitLabel}/{variant.packUnitLabel}（常规 {variant.basePackSize}{variant.pieceUnitLabel}/{variant.baseUnitLabel}）</span>
                    <span>起订：{variant.moqPieces}{variant.pieceUnitLabel}（{Math.ceil(variant.moqPieces / variant.packSize)}{variant.packUnitLabel}）</span>
                    <span>阶梯：{variant.tierMode === "matched_base_tier" ? "按同等支数匹配常规档位" : "固定按常规首档"}</span>
                    <span>范围：{variant.appliesTo === "all" ? (variant.excludedProductCodes.length ? `全线适用（排除 ${variant.excludedProductCodes.length} 项）` : "全线产品适用") : `仅指定 ${variant.includedProductCodes.length} 项`}</span>
                  </div>
                  {variant.aliases.length > 0 && <div className="pricing-variant-aliases">别名：{variant.aliases.join(" / ")}</div>}
                </div>
                <div className="row-actions">
                  <Button variant="outline" onClick={() => setEditingVariant(variant)}><Pencil />编辑</Button>
                  <Button variant="ghost" onClick={() => { if (confirm(`删除特殊规格“${variant.name}”？`)) void request(`/admin/api/pricing-variants/${variant.id}`, { method: "DELETE" }).then(loadVariants); }}><Trash2 />删除</Button>
                </div>
              </div>)}
            </div>}
          </CardContent>
        </Card>
        <Card className="panel products-panel table-panel">
          <CardHeader className="products-toolbar"><div><CardTitle>产品目录</CardTitle><p>当前页 {products.length} 条 · 共 {total} 条记录</p></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索产品名称、编码或规格" /></CardHeader>
          <CardContent className="table-wrap products-table-wrap table-scroll"><DataTable columns={columns} data={products} emptyMessage="没有找到匹配的产品" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(product) => String(product.id)} /></CardContent><Pagination page={page} total={total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} /></Card>
        {current !== null ? (showLegacyEditor ? <EditorCard title={current.id ? "编辑产品" : "新增产品"} onClose={() => { setEditing(null); setCreating(false); }}><form className="admin-form" onSubmit={save}><label>产品编码<Input name="code" required defaultValue={current.code} /></label><label>产品名称<Input name="name" required defaultValue={current.name} /></label><label className="wide">描述<Textarea name="description" defaultValue={current.description ?? ""} /></label><label>规格<Input name="spec" defaultValue={current.spec ?? ""} /></label><label>图片链接<Input name="imageUrl" defaultValue={current.imageUrl ?? ""} /></label><label>检测报告链接<Input name="testReportUrl" defaultValue={current.testReportUrl ?? ""} /></label><label className="wide">价格档位<Textarea name="rules" required defaultValue={current.priceRules.map((rule) => `${rule.minQty}|${rule.maxQty ?? ""}|${(rule.unitPriceMinor / 100).toFixed(2)}|${rule.currency}|${rule.moq ?? ""}`).join("\n") || "1||0.00|USD|1"} /></label><div className="form-actions"><Button type="submit">保存</Button></div></form></EditorCard> : null) : null}
        <ProductDialog product={current} onClose={() => { setEditing(null); setCreating(false); }} onSave={save} />
        <PricingVariantDialog variant={currentVariant} onClose={() => { setEditingVariant(null); setCreatingVariant(false); }} onSave={saveVariant} />
        <AlertDialog open={descriptionConfirmOpen} onOpenChange={setDescriptionConfirmOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>补全缺失描述</AlertDialogTitle><AlertDialogDescription>系统将按产品名称统一生成描述，并同步到同名规格。</AlertDialogDescription></AlertDialogHeader>{descriptionPreview && <div className="description-preview-grid"><div><strong>{descriptionPreview.existing}</strong><span>已有描述，跳过</span></div><div><strong>{descriptionPreview.inherit}</strong><span>可继承描述的 SKU</span></div><div><strong>{descriptionPreview.search}</strong><span>需要联网搜索的产品名称</span></div><div><strong>{descriptionPreview.conflicts}</strong><span>描述冲突，需人工处理</span></div></div>}<p className="dialog-note">已有描述不会被覆盖；同名新规格将优先继承已有描述。</p><AlertDialogFooter><AlertDialogCancel asChild><Button type="button" variant="outline">取消</Button></AlertDialogCancel><Button type="button" onClick={() => void startDescriptionTask()}><Sparkles />开始补全</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
        <AlertDialog open={descriptionExceptionsOpen} onOpenChange={setDescriptionExceptionsOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>描述补全异常</AlertDialogTitle><AlertDialogDescription>以下产品需要人工处理或重试。</AlertDialogDescription></AlertDialogHeader><div className="description-exception-list">{exceptionItems.length === 0 ? <p className="muted-value">没有异常</p> : exceptionItems.map((item) => <div key={`${item.product_name}-${item.status}`}><div className="description-exception-content"><strong>{item.product_name}</strong><span>{item.status === "conflict" ? "同名产品描述冲突" : item.exception_reason ?? "生成失败"}</span></div><div className="description-exception-actions"><Button type="button" variant="outline" onClick={() => void startDescriptionTask()}>重试</Button><Button type="button" variant="ghost" onClick={() => void openManualDescriptionEdit(item.product_name)}>手工编辑</Button></div></div>)}</div><AlertDialogFooter><AlertDialogCancel asChild><Button type="button" variant="outline">关闭</Button></AlertDialogCancel></AlertDialogFooter></AlertDialogContent></AlertDialog>
        <AlertDialog open={undoOpen} onOpenChange={setUndoOpen}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>撤销本次自动写入？</AlertDialogTitle><AlertDialogDescription>不会覆盖之后已经被管理员手工修改的描述。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel asChild><Button type="button" variant="outline">取消</Button></AlertDialogCancel><Button type="button" onClick={() => { if (!descriptionTask?.task?.id) return; void request(`/admin/api/product-descriptions/tasks/${descriptionTask.task.id}/undo`, { method: "POST" }).then(() => { setUndoOpen(false); setDescriptionTask(null); return load(); }).catch((e: Error) => setError(e.message)); }}>确认撤销</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
      </main>
    </Shell>
  );
}
function EditorCard({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }): React.JSX.Element {
  return <Card className="panel editor-card"><CardHeader><CardTitle>{title}</CardTitle><Button variant="ghost" onClick={onClose}>关闭</Button></CardHeader><CardContent>{children}</CardContent></Card>;
}

function PricingVariantDialog({ variant, onClose, onSave }: { variant: PricingVariant | null; onClose: () => void; onSave: (event: FormEvent<HTMLFormElement>) => Promise<void> }): React.JSX.Element {
  return <Dialog open={variant !== null} onOpenChange={(open) => !open && onClose()}>
    <DialogContent className="product-dialog max-w-3xl">
      <DialogHeader><DialogTitle>{variant?.id ? "编辑特殊规格规则" : "新增特殊规格规则"}</DialogTitle><DialogDescription>保存后客服报价引擎即时按常规价格表换算单价与总价。</DialogDescription></DialogHeader>
      {variant && <form key={variant.id || "new"} className="admin-form" onSubmit={(event) => { void onSave(event); }}>
        <label>规格名称<Input name="name" required defaultValue={variant.name} placeholder="例如：双腔卡式瓶" /></label>
        <label>价格倍率<Input name="multiplier" type="number" step="0.0001" min="0.0001" required defaultValue={variant.multiplier} /></label>
        <label>状态<select className="native-select" name="status" defaultValue={variant.status}><option value="active">启用</option><option value="disabled">停用</option></select></label>
        <label>常规每单位支数<Input name="basePackSize" type="number" min="1" required defaultValue={variant.basePackSize} /></label>
        <label>常规包装单位<Input name="baseUnitLabel" required defaultValue={variant.baseUnitLabel} /></label>
        <label>单支单位名称<Input name="pieceUnitLabel" required defaultValue={variant.pieceUnitLabel} /></label>
        <label>特殊规格每组支数<Input name="packSize" type="number" min="1" required defaultValue={variant.packSize} /></label>
        <label>特殊规格包装单位<Input name="packUnitLabel" required defaultValue={variant.packUnitLabel} /></label>
        <label>最低起订量（支）<Input name="moqPieces" type="number" min="1" required defaultValue={variant.moqPieces} /></label>
        <label>阶梯匹配方式<select className="native-select" name="tierMode" defaultValue={variant.tierMode}><option value="matched_base_tier">按同等支数匹配常规阶梯</option><option value="base_first_tier">固定按常规首档折算</option></select></label>
        <label>适用范围<select className="native-select" name="appliesTo" defaultValue={variant.appliesTo}><option value="all">全线常规产品</option><option value="include">仅指定商品</option></select></label>
        <label>多语言/常见别名<Input name="aliases" defaultValue={variant.aliases.join(", ")} placeholder="逗号分隔，如 dual-chamber cartridge" /></label>
        <label className="wide">排除商品 SKU（可选）<Input name="excludedProductCodes" defaultValue={variant.excludedProductCodes.join(", ")} placeholder="全线适用时可填排除 SKU，逗号分隔" /></label>
        <label className="wide">仅适用商品 SKU（范围选“仅指定商品”时填写）<Input name="includedProductCodes" defaultValue={variant.includedProductCodes.join(", ")} placeholder="逗号分隔，如 RT10, TR10" /></label>
        <label className="wide">备注<Textarea name="notes" rows={2} defaultValue={variant.notes ?? ""} placeholder="可选业务说明" /></label>
        <DialogFooter className="wide"><Button type="button" variant="outline" onClick={onClose}>取消</Button><Button type="submit">保存规则</Button></DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>;
}

function ProductDialog({ product, onClose, onSave }: { product: Product | null; onClose: () => void; onSave: (event: FormEvent<HTMLFormElement>) => Promise<void> }): React.JSX.Element {
  const [description, setDescription] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState("");
  const [productName, setProductName] = useState("");

  useEffect(() => {
    setDescription(product?.description ?? "");
    setAiError("");
    setAiBusy(false);
    setProductName(product?.name ?? "");
  }, [product?.id, product?.name, product?.description]);

  async function supplementDescription(event: React.MouseEvent<HTMLButtonElement>): Promise<void> {
    const form = event.currentTarget.closest("form");
    const name = (form?.elements.namedItem("name") as HTMLInputElement | null)?.value.trim() ?? "";
    const spec = (form?.elements.namedItem("spec") as HTMLInputElement | null)?.value.trim() ?? "";
    if (!name) return;
    setAiBusy(true);
    setAiError("");
    try {
      const result = await request<{ description: string }>("/admin/api/product-descriptions/preview-merge", { method: "POST", ...json({ name, description, extra: spec }) });
      setDescription(result.description);
    } catch (error) {
      setAiError(error instanceof Error ? error.message : "未找到可靠资料，请人工补充。");
    } finally {
      setAiBusy(false);
    }
  }

  return <Dialog open={product !== null} onOpenChange={(open) => !open && onClose()}>
    <DialogContent className="product-dialog max-w-3xl">
      <DialogHeader><DialogTitle>{product?.id ? "编辑产品" : "新增产品"}</DialogTitle><DialogDescription>保存后立即更新产品与报价规则。AI 补充只会回填文本，不会自动保存。</DialogDescription></DialogHeader>
      {product && <form className="admin-form" onSubmit={(event) => { void onSave(event); }}>
        <label>产品编码<Input name="code" required readOnly={product.id > 0} defaultValue={product.code} />{product.id > 0 && <span className="field-hint">产品编码创建后不可修改</span>}</label>
        <label>产品名称<Input name="name" required value={productName} onChange={(event) => setProductName(event.target.value)} /></label>
        <label>规格<Input name="spec" defaultValue={product.spec ?? ""} /></label>
        <label>图片链接<Input name="imageUrl" defaultValue={product.imageUrl ?? ""} /></label>
        <label>检测报告链接<Input name="testReportUrl" defaultValue={product.testReportUrl ?? ""} /></label>
        <label className="wide product-description-field"><div className="product-description-toolbar"><span>产品描述</span><Button type="button" variant="outline" onClick={(event) => void supplementDescription(event)} disabled={aiBusy || !productName.trim()} aria-label="AI 补充产品描述">{aiBusy ? <Loader2 className="spin" /> : <Sparkles />}{aiBusy ? "正在补充" : "AI 补充"}</Button></div><Textarea name="description" value={description} onChange={(event) => setDescription(event.target.value)} rows={9} className="product-description-textarea" placeholder="输入产品描述，或使用 AI 补充后再人工检查。" />{!productName.trim() && <span className="field-hint">请先填写产品名称</span>}{aiError && <Alert className="product-description-alert"><AlertDescription>{aiError}</AlertDescription></Alert>}</label>
        <label className="wide">价格档位<Textarea name="rules" required defaultValue={product.priceRules.map((rule) => `${rule.minQty}|${rule.maxQty ?? ""}|${(rule.unitPriceMinor / 100).toFixed(2)}|${rule.currency}|${rule.moq ?? ""}`).join("\n") || "1||0.00|USD|1"} /></label>
        <DialogFooter className="wide"><Button type="button" variant="outline" onClick={onClose}>取消</Button><Button type="submit">保存产品</Button></DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>;
}

function importDocumentTableColumns(actions: {
  onEdit: (document: ImportDocument) => void;
  onToggle: (document: ImportDocument) => void;
  onReindex: (document: ImportDocument) => void;
  onDelete: (document: ImportDocument) => void;
}): DataTableColumnDef<ImportDocument>[] {
  return [
    {
      id: "title",
      header: "文件名",
      meta: { className: "col-document", sortKey: "title" },
      cell: ({ row }) => {
        const document = row.original;
        const queueStatus = document.queue?.status ?? "";
        const processing = ["queued", "processing", "pending", "indexing"].includes(queueStatus);
        return <><div className="document-name"><div className="document-file-icon"><FileUp /></div><div><strong>{document.title}</strong><small>{document.analysis?.documentType ?? "待识别资料"} · {formatBytes(document.sizeBytes)}</small></div></div>{processing && <div className="document-progress"><Progress value={42} /><span>正在建立索引</span></div>}</>;
      },
    },
    {
      id: "status",
      header: "状态",
      meta: { className: "col-document-status", sortKey: "status" },
      cell: ({ row }) => {
        const document = row.original;
        const queueStatus = document.queue?.status ?? "";
        const processing = ["queued", "processing", "pending", "indexing"].includes(queueStatus);
        const failed = queueStatus === "failed" || document.analysis?.extractionStatus === "failed";
        const needsReview = document.analysis?.extractionStatus === "needs_review";
        const badge = document.status === "disabled"
          ? { label: "已停用", tone: "muted" as const }
          : failed
            ? { label: "失败", tone: "bad" as const }
            : processing
              ? { label: "处理中", tone: "warn" as const }
              : needsReview
                ? { label: "待审核", tone: "warn" as const }
                : { label: "已就绪", tone: "good" as const };
        return <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>;
      },
    },
    {
      id: "updatedAt",
      header: "上传时间",
      meta: { className: "col-document-updated", sortKey: "updatedAt" },
      cell: ({ row }) => <span className="muted-value">{whenText(row.original.updatedAt)}</span>,
    },
    {
      id: "actions",
      header: "操作",
      meta: { className: "col-document-actions" },
      cell: ({ row }) => <div className="row-actions"><Button variant="outline" onClick={() => actions.onEdit(row.original)}><Pencil />编辑</Button><Button variant="outline" onClick={() => actions.onToggle(row.original)}>{row.original.status === "active" ? "停用" : "启用"}</Button><Button variant="outline" onClick={() => actions.onReindex(row.original)}><RefreshCcw />重建索引</Button><Button variant="ghost" onClick={() => actions.onDelete(row.original)}><Trash2 />删除</Button></div>,
    },
  ];
}

function ImportPage(): React.JSX.Element {
  const initial = new URLSearchParams(window.location.search);
  const [documents, setDocuments] = useState<ImportDocument[]>([]);
  const [editingDocument, setEditingDocument] = useState<ImportDocument | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [query, setQuery] = useState(initial.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(initial.get("page") ?? "1") || 1));
  const [pageSize, setPageSize] = useState(pageSizeFrom(initial));
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState(initial.get("status") ?? "");
  const [sort, setSort] = useState(initial.get("sort") ?? "updatedAt");
  const [order, setOrder] = useState<"asc" | "desc">(initial.get("order") === "asc" ? "asc" : "desc");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const load = () => request<{ documents: ImportDocument[] } & PaginatedPayload>(adminListUrl("/admin/api/imports", { query: debouncedQuery, page, pageSize, status, sort, order })).then((data) => { setDocuments(data.documents); setTotal(data.total); }).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); window.history.replaceState(null, "", adminListUrl("/admin/import", { query: debouncedQuery, page, pageSize, status, sort, order })); }, [debouncedQuery, page, pageSize, status, sort, order]);
  useEffect(() => {
    const dropzone = document.querySelector(".upload-dropzone");
    const input = document.querySelector<HTMLInputElement>("#knowledge-file");
    const preventDefault = (event: Event) => event.preventDefault();
    const receiveFile = (event: Event) => {
      event.preventDefault();
      const file = (event as DragEvent).dataTransfer?.files.item(0);
      if (file) setSelectedFile(file);
    };
    const selectFile = () => setSelectedFile(input?.files?.item(0) ?? null);
    dropzone?.addEventListener("dragover", preventDefault);
    dropzone?.addEventListener("drop", receiveFile);
    input?.addEventListener("change", selectFile);
    return () => {
      dropzone?.removeEventListener("dragover", preventDefault);
      dropzone?.removeEventListener("drop", receiveFile);
      input?.removeEventListener("change", selectFile);
    };
  }, []);
  async function upload(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const uploadFile = selectedFile ?? form.get("file");
    if (!(uploadFile instanceof File) || uploadFile.size === 0) {
      setError("请选择要上传的资料文件");
      return;
    }
    setUploading(true);
    setError("");
    setNotice("");
    try {
      form.set("file", uploadFile);
      const result = await request<ImportResult>("/admin/api/imports", { method: "POST", body: form });
      if (result.type === "price_pdf" && result.versionId) {
        window.location.href = `/admin/products/price-pdf/review?id=${result.versionId}`;
        return;
      }
      if (result.type === "product_import") setNotice(`产品导入完成：成功 ${result.report?.okRows ?? 0} 条，失败 ${result.report?.failedRows ?? 0} 条。`);
      if (result.type === "knowledge") setNotice("资料已导入并加入检索列表。");
      setSelectedFile(null);
      formElement.reset();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "导入失败");
    } finally {
      setUploading(false);
    }
  }
  async function saveDocument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editingDocument) return;
    setError("");
    try {
      await request(`/admin/api/imports/${editingDocument.id}`, {
        method: "PATCH",
        ...json(Object.fromEntries(new FormData(event.currentTarget))),
      });
      setEditingDocument(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "资料更新失败");
    }
  }
  const columns = useMemo(() => {
    const handleError = (error: Error) => setError(error.message);
    return importDocumentTableColumns({
      onEdit: setEditingDocument,
      onToggle: (document) => void request(`/admin/api/imports/${document.id}`, { method: "PATCH", ...json({ status: document.status === "active" ? "disabled" : "active" }) }).then(load).catch(handleError),
      onReindex: (document) => void request(`/admin/api/imports/${document.id}/reindex`, { method: "POST" }).then(load).catch(handleError),
      onDelete: (document) => { if (confirm("删除这份资料？")) void request(`/admin/api/imports/${document.id}`, { method: "DELETE" }).then(load).catch(handleError); },
    });
  }, [debouncedQuery, page, pageSize, status, sort, order]);
  return (
    <Shell>
      <main className="workspace import-workspace table-workspace">
        <div className="workspace-heading import-heading">
          <div><span className="page-kicker">内容管理</span><h1>资料与知识库</h1><p>上传业务资料，并管理 AI 当前可检索的文件。</p></div>
        </div>
        <ErrorLine value={error} /><Notice value={notice} />
        <Card className="panel upload-card">
          <CardHeader className="upload-card-header">
            <div><CardTitle>添加知识库资料</CardTitle><p className="upload-card-description">上传后系统会自动提取内容、识别类型并建立检索索引。</p></div>
          </CardHeader>
          <CardContent>
            <form className="upload-form upload-form-modern" onSubmit={upload}>
              <label className="upload-dropzone" htmlFor="knowledge-file" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); const file = event.dataTransfer.files.item(0); if (file) setSelectedFile(file); }}><div className="upload-dropzone-icon"><FileUp /></div><div className="upload-dropzone-copy"><strong>{selectedFile?.name ?? "选择或拖入资料文件"}</strong><span>{selectedFile ? `已选择 ${formatBytes(selectedFile.size)}，可开始上传` : "Word（.doc / .docx）、PDF、TXT、MD、CSV、Excel"}</span></div><Input id="knowledge-file" className="upload-file-input" type="file" name="file" accept=".pdf,.doc,.docx,.txt,.md,.csv,.xlsx,.xls" required onChange={(event) => setSelectedFile(event.currentTarget.files?.item(0) ?? null)} /></label>
              <label className="upload-title-field">资料标题<span>可选，默认使用文件名</span><Input name="title" placeholder="例如：2025 产品知识手册" /></label>
              <div className="upload-actions"><Button type="submit" disabled={uploading}>{uploading ? <Loader2 className="spin" /> : <FileUp />} {uploading ? "处理中" : "上传并处理"}</Button>{uploading && <div className="upload-progress"><div><span>正在解析并建立索引</span><UiBadge variant="secondary">处理中</UiBadge></div><Progress value={58} /></div>}</div>
            </form>
          </CardContent>
        </Card>
        <Card className="panel documents-card table-panel">
          <CardHeader className="documents-header"><div className="documents-list-heading"><div><CardTitle>知识库文件</CardTitle><p>共 {total} 份资料</p></div></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索文件名或识别内容" status={status} onStatusChange={(value) => { setPage(1); setStatus(value); }} statusOptions={[{ value: "", label: "全部状态" }, { value: "active", label: "已启用" }, { value: "disabled", label: "已停用" }, { value: "needs_review", label: "待审核" }, { value: "indexing", label: "索引中" }, { value: "failed", label: "失败" }]} /></CardHeader>
          <CardContent className="table-wrap documents-table-wrap table-scroll">
            <DataTable columns={columns} data={documents} emptyMessage="没有找到匹配的资料" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(document) => String(document.id)} />
          </CardContent>
          <Pagination page={page} total={total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} />
        </Card>
        <Dialog open={editingDocument !== null} onOpenChange={(open) => !open && setEditingDocument(null)}>
          <DialogContent><DialogHeader><DialogTitle>编辑资料</DialogTitle><DialogDescription>可修改显示标题和检索启用状态。</DialogDescription></DialogHeader>
            {editingDocument && <form className="admin-form" onSubmit={saveDocument}><label className="wide">资料标题<Input name="title" defaultValue={editingDocument.title} required /></label><label>检索状态<select name="status" defaultValue={editingDocument.status}><option value="active">启用</option><option value="disabled">停用</option></select></label><DialogFooter className="wide"><Button type="button" variant="outline" onClick={() => setEditingDocument(null)}>取消</Button><Button type="submit">保存资料</Button></DialogFooter></form>}
          </DialogContent>
        </Dialog>
      </main>
    </Shell>
  );
}

function priceReviewTableColumns(actions: {
  onEdit: (candidate: PriceCandidate) => void;
  onDelete: (candidate: PriceCandidate) => void;
}): DataTableColumnDef<PriceCandidate>[] {
  return [
    { id: "sku", header: "SKU", meta: { className: "col-review-sku", sortKey: "productCode" }, cell: ({ row }) => <code>{row.original.productCode}</code> },
    { id: "product", header: "产品", meta: { className: "col-review-product" }, cell: ({ row }) => row.original.productName ?? <span className="muted-value">—</span> },
    { id: "specification", header: "规格", meta: { className: "col-review-spec" }, cell: ({ row }) => row.original.specification ?? <span className="muted-value">—</span> },
    { id: "quantity", header: "数量", meta: { className: "col-review-quantity" }, cell: ({ row }) => <span className="tabular-value">{row.original.minQty}{row.original.maxQty ? `-${row.original.maxQty}` : "+"}</span> },
    { id: "price", header: "单价", meta: { className: "col-review-price", sortKey: "unitPrice" }, cell: ({ row }) => <strong className="tabular-value">{money(row.original.unitPriceMinor, row.original.currency)}</strong> },
    { id: "status", header: "状态", meta: { className: "col-review-status", sortKey: "status" }, cell: ({ row }) => <div className="status-with-note"><StatusBadge tone={row.original.status === "ready" ? "good" : row.original.status === "invalid" ? "bad" : "warn"}>{row.original.status}</StatusBadge>{row.original.reason && <small>{row.original.reason}</small>}</div> },
    { id: "actions", header: "操作", meta: { className: "col-review-actions" }, cell: ({ row }) => <div className="row-actions"><Button variant="outline" onClick={() => actions.onEdit(row.original)}><Pencil />编辑</Button><Button variant="ghost" onClick={() => actions.onDelete(row.original)}><Trash2 />删除</Button></div> },
  ];
}

function PriceReviewPage(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const initialBatchId = params.get("id") ?? "";
  const [batchId, setBatchId] = useState(initialBatchId);
  const [activeBatchId, setActiveBatchId] = useState(initialBatchId);
  const [batch, setBatch] = useState<PriceBatch | null>(null);
  const [editing, setEditing] = useState<PriceCandidate | null>(null);
  const [query, setQuery] = useState(params.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(params.get("page") ?? "1") || 1));
  const [pageSize, setPageSize] = useState(pageSizeFrom(params));
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState(params.get("status") ?? "");
  const [sort, setSort] = useState(params.get("sort") ?? "productCode");
  const [order, setOrder] = useState<"asc" | "desc">(params.get("order") === "desc" ? "desc" : "asc");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = (id = activeBatchId) => id ? request<{ batch: PriceBatch } & PaginatedPayload>(adminListUrl(`/admin/api/price-review/${id}`, { query: debouncedQuery, page, pageSize, status, sort, order })).then((data) => { setBatch(data.batch); setTotal(data.total); }).catch((e: Error) => setError(e.message)) : Promise.resolve();
  useEffect(() => {
    const docId = params.get("docId");
    if (docId) void request<{ id: number }>(`/admin/api/price-review/by-document/${docId}`).then((data) => { const id = String(data.id); setBatchId(id); setActiveBatchId(id); }).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!activeBatchId) return;
    void load();
    window.history.replaceState(null, "", adminListUrl("/admin/products/price-review", { query: debouncedQuery, page, pageSize, status, sort, order, extra: { id: activeBatchId } }));
  }, [activeBatchId, debouncedQuery, page, pageSize, status, sort, order]);
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editing) return;
    const body = Object.fromEntries(new FormData(event.currentTarget));
    await request(`/admin/api/price-review/candidates/${editing.id}`, { method: "PATCH", ...json({ ...body, unitPrice: Number(body.unitPrice) }) });
    setEditing(null);
    await load();
  }
  async function confirmBatch(): Promise<void> {
    if (!batch || !confirm("确认发布为当前价格？")) return;
    try {
      await request(`/admin/api/price-review/${batch.id}/confirm`, { method: "POST" });
      setNotice("报价规则已发布。");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
    }
  }
  const candidates = batch?.candidates ?? [];
  const columns = useMemo(() => priceReviewTableColumns({
    onEdit: setEditing,
    onDelete: (candidate) => { if (confirm("删除这条候选价格？")) void request(`/admin/api/price-review/candidates/${candidate.id}`, { method: "DELETE" }).then(() => load()); },
  }), [activeBatchId, debouncedQuery, page, pageSize, status, sort, order]);
  return (
    <Shell>
      <main className={`workspace${batch ? " table-workspace" : ""}`}>
        <div className="workspace-heading"><div><span className="page-kicker">内容管理</span><h1>价格审核</h1><p>{batch ? `批次 ${batch.id} · ${batch.filename}` : "输入审核批次 ID 查看待确认价格。"}</p></div>{batch?.status === "pending" && <Button onClick={() => void confirmBatch()}><CheckCircle2 />确认并发布</Button>}</div>
        <ErrorLine value={error} /><Notice value={notice} />
        {!batch && <Card className="panel"><CardContent><form className="inline-form" onSubmit={(e) => { e.preventDefault(); const id = batchId.trim(); setPage(1); if (id === activeBatchId) void load(id); else setActiveBatchId(id); }}><Input value={batchId} onChange={(e) => setBatchId(e.target.value)} placeholder="批次 ID" /><Button type="submit">加载</Button></form></CardContent></Card>}
        {batch && <Card className="panel table-panel">
          <CardHeader><div><CardTitle>候选价格</CardTitle><p>{total} 条待审核记录</p></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索 SKU、产品或规格" status={status} onStatusChange={(value) => { setPage(1); setStatus(value); }} statusOptions={[{ value: "", label: "全部状态" }, { value: "invalid", label: "无效" }, { value: "needs_product", label: "缺少产品" }, { value: "ready", label: "可发布" }]} /></CardHeader>
          <CardContent className="table-wrap table-scroll">
            <DataTable columns={columns} data={candidates} emptyMessage="该批次没有候选价格" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(candidate) => String(candidate.id)} />
          </CardContent>
          <Pagination page={page} total={total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} />
        </Card>}
        {editing && <EditorCard title="编辑候选价格" onClose={() => setEditing(null)}><form className="admin-form" onSubmit={save}><label>SKU<input name="productCode" defaultValue={editing.productCode} required /></label><label>产品名称<input name="productName" defaultValue={editing.productName ?? ""} /></label><label>规格<input name="specification" defaultValue={editing.specification ?? ""} /></label><label>单价 USD<input name="unitPrice" type="number" step="0.01" defaultValue={(editing.unitPriceMinor / 100).toFixed(2)} required /></label><div className="form-actions"><Button type="submit">保存</Button></div></form></EditorCard>}
      </main>
    </Shell>
  );
}

function PricePdfImportPage(): React.JSX.Element {
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  async function upload(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setUploading(true);
    setError("");
    try {
      const result = await request<{ versionId: number }>("/admin/api/price-pdf", { method: "POST", body: new FormData(event.currentTarget) });
      window.location.href = `/admin/products/price-pdf/review?id=${result.versionId}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : "PDF 解析失败");
      setUploading(false);
    }
  }
  return <Shell><main className="workspace"><div className="workspace-heading"><div><span className="page-kicker">内容管理</span><h1>PDF 价格表导入</h1><p>解析成价格草稿后，必须逐行审核并发布。</p></div></div><ErrorLine value={error} /><Card className="panel"><CardContent><form className="upload-form" onSubmit={upload}><label>价格表 PDF<Input type="file" name="file" accept="application/pdf,.pdf" required /></label><Button type="submit" disabled={uploading}>{uploading ? <Loader2 className="spin" /> : <Upload />}解析为草稿</Button></form></CardContent></Card></main></Shell>;
}

function splitPriceText(value: string): string[] {
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return ["-"];
  const hardLines = normalized.split("\n").map((line) => line.trim()).filter(Boolean);
  if (hardLines.length > 1) return hardLines;
  const parts = normalized.split(/\s+(?=[A-Z][A-Z0-9+()/-]*(?:\s+[A-Z0-9+()/-]+){0,3}\s+\d+(?:\.\d+)?\s*(?:mcg|mg|g|iu|ml)\b)/giu).map((line) => line.trim()).filter(Boolean);
  return parts.length > 1 ? parts : [normalized];
}

function MultilineText({ value, className = "" }: { value: string; className?: string }): React.JSX.Element {
  return <div className={`multiline-text ${className}`.trim()}>{splitPriceText(value).map((line, index) => <span key={`${line}-${index}`}>{line}</span>)}</div>;
}

function pricePdfTableColumns(actions: {
  readOnly: boolean;
  onEdit: (row: PricePdfRow) => void;
  onDelete: (row: PricePdfRow) => void;
}): DataTableColumnDef<PricePdfRow>[] {
  return [
    { id: "sku", header: "SKU", meta: { className: "col-pdf-sku", sortKey: "sku" }, cell: ({ row }) => <code>{row.original.sku}</code> },
    { id: "product", header: "产品", meta: { className: "col-pdf-product", sortKey: "productName" }, cell: ({ row }) => <MultilineText value={row.original.productName} className="price-product-lines" /> },
    { id: "specification", header: "规格", meta: { className: "col-pdf-spec" }, cell: ({ row }) => <MultilineText value={row.original.specification} className="price-spec-lines" /> },
    { id: "price", header: "基础价", meta: { className: "col-pdf-price", sortKey: "price" }, cell: ({ row }) => <strong className="tabular-value">{money(row.original.priceUsdMinor)}</strong> },
    { id: "tiers", header: "20+ / 50+", meta: { className: "col-pdf-tiers" }, cell: ({ row }) => <span className="tabular-value">{money(row.original.price20)} / {money(row.original.price50)}</span> },
    { id: "report", header: "报告", meta: { className: "col-pdf-report" }, cell: ({ row }) => row.original.report ? <a href={row.original.report} target="_blank" rel="noreferrer">查看报告</a> : <span className="muted-value">—</span> },
    { id: "sourcePage", header: "页码", meta: { className: "col-pdf-page", sortKey: "sourcePage" }, cell: ({ row }) => <span className="tabular-value">{row.original.sourcePage}</span> },
    { id: "actions", header: "操作", meta: { className: "col-pdf-actions" }, cell: ({ row }) => actions.readOnly ? <StatusBadge>只读</StatusBadge> : <div className="row-actions"><Button variant="outline" onClick={() => actions.onEdit(row.original)}><Pencil />编辑</Button><Button variant="ghost" onClick={() => actions.onDelete(row.original)}><Trash2 />删除</Button></div> },
  ];
}

function PricePdfReviewPage(): React.JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const versionId = params.get("id") ?? "";
  const [state, setState] = useState<PricePdfState | null>(null);
  const [editing, setEditing] = useState<PricePdfRow | null>(null);
  const [query, setQuery] = useState(params.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(params.get("page") ?? "1") || 1));
  const [pageSize, setPageSize] = useState(pageSizeFrom(params));
  const [status, setStatus] = useState(params.get("status") ?? "");
  const [sort, setSort] = useState(params.get("sort") ?? "sku");
  const [order, setOrder] = useState<"asc" | "desc">(params.get("order") === "desc" ? "desc" : "asc");
  const [error, setError] = useState("");
  const load = () => request<PricePdfState>(adminListUrl(`/admin/api/price-pdf/${versionId}`, { query: debouncedQuery, page, pageSize, status, sort, order })).then(setState).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); window.history.replaceState(null, "", adminListUrl("/admin/products/price-pdf/review", { query: debouncedQuery, page, pageSize, status, sort, order, extra: { id: versionId } })); }, [versionId, debouncedQuery, page, pageSize, status, sort, order]);
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!editing) return;
    await request(`/admin/api/price-pdf/${versionId}/items/${editing.id}`, { method: "PATCH", ...json(Object.fromEntries(new FormData(event.currentTarget))) });
    setEditing(null);
    await load();
  }
  async function publish(): Promise<void> {
    if (!confirm("确认发布该价格版本？已有 SKU 会被覆盖。")) return;
    try {
      await request(`/admin/api/price-pdf/${versionId}/publish`, { method: "POST" });
      window.location.href = "/admin/products?notice=published";
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
      await load();
    }
  }
  async function reparse(): Promise<void> {
    try {
      const next = await request<{ versionId: number }>(`/admin/api/price-pdf/${versionId}/reparse`, { method: "POST" });
      window.location.href = `/admin/products/price-pdf/review?id=${next.versionId}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : "重新解析失败");
    }
  }
  async function cancelReview(): Promise<void> {
    if (!confirm("取消审核会删除本次未发布的价格草稿和解析数据，确定继续吗？")) return;
    try {
      await request(`/admin/api/price-pdf/${versionId}/cancel`, { method: "POST" });
      window.location.href = "/admin/import";
    } catch (e) {
      setError(e instanceof Error ? e.message : "取消审核失败");
      await load();
    }
  }
  const columns = useMemo(() => pricePdfTableColumns({
    readOnly: state?.version.status === "published",
    onEdit: setEditing,
    onDelete: (row) => { if (confirm("删除这条记录？")) void request(`/admin/api/price-pdf/${versionId}/items/${row.id}`, { method: "DELETE" }).then(load); },
  }), [versionId, debouncedQuery, page, pageSize, status, sort, order, state?.version.status]);
  return (
    <Shell>
      <main className="workspace price-pdf-workspace table-workspace">
        <div className="workspace-heading">
          <div><span className="page-kicker">内容管理</span><h1>审核 PDF 价格表</h1><p>{state ? `版本 ${state.version.id} / ${state.version.parserType} / ${state.version.status}` : "加载中"}</p></div>
          <div className="heading-actions">
            {state?.version.status !== "published" && <Button onClick={() => void publish()}><CheckCircle2 />人工确认并发布</Button>}
            <Button variant="outline" onClick={() => void reparse()}><RefreshCcw />重新解析</Button>
            {state?.version.status !== "published" && <Button variant="outline" onClick={() => void cancelReview()}>取消审核</Button>}
          </div>
        </div>
        <ErrorLine value={error} />
        {state?.issues.length ? <Alert className="price-pdf-issues mb-3 border-red-900 bg-red-950 text-red-100"><AlertDescription>{state.issues.map((issue) => `${issue.sku} ${issue.field}: ${issue.message}`).join("；")}</AlertDescription></Alert> : null}
        {state && <Card className="panel price-pdf-panel table-panel"><CardHeader><div><CardTitle>价格明细</CardTitle><p>{state.total} 条记录</p></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索 SKU、产品或规格" status={status} onStatusChange={(value) => { setPage(1); setStatus(value); }} statusOptions={[{ value: "", label: "全部报告状态" }, { value: "with_report", label: "已有报告" }, { value: "missing_report", label: "缺少报告" }]} /></CardHeader><CardContent className="table-wrap price-pdf-table-wrap table-scroll"><DataTable columns={columns} data={state.rows} emptyMessage="该版本没有解析出价格行" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(row) => String(row.id)} /></CardContent><Pagination page={page} total={state.total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} /></Card>}
        <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
          <DialogContent className="price-pdf-dialog">
            <DialogHeader className="price-pdf-dialog-header"><div><DialogTitle>{`编辑 ${editing?.sku ?? ""}`}</DialogTitle><DialogDescription>保存后会重新校验；修改产品名会同步同名产品行。</DialogDescription></div>{editing && <span className="price-pdf-source">PDF 第 {editing.sourcePage} 页</span>}</DialogHeader>
            {editing && <form className="price-pdf-form" onSubmit={save}>
              <section className="price-pdf-form-section"><h3>产品信息</h3><div className="price-pdf-form-grid"><label>SKU<Input name="sku" defaultValue={editing.sku} required /></label><label className="wide">产品名称<Textarea name="productName" defaultValue={editing.productName} required /></label><label className="wide">规格<Textarea name="specification" defaultValue={editing.specification} required /></label></div></section>
              <section className="price-pdf-form-section"><h3>阶梯价格 (USD)</h3><div className="price-pdf-form-grid price-pdf-price-grid"><label>基础价格<Input name="priceUsd" type="number" step="0.01" defaultValue={(editing.priceUsdMinor / 100).toFixed(2)} required /></label><label>20+<Input name="price20" type="number" step="0.01" defaultValue={editing.price20 === null ? "" : (editing.price20 / 100).toFixed(2)} /></label><label>50+<Input name="price50" type="number" step="0.01" defaultValue={editing.price50 === null ? "" : (editing.price50 / 100).toFixed(2)} /></label></div></section>
              <section className="price-pdf-form-section"><h3>关联资料</h3><div className="price-pdf-form-grid"><label className="wide">报告链接<Input name="report" defaultValue={editing.report ?? ""} /></label></div></section>
              <DialogFooter className="price-pdf-dialog-footer"><DialogClose asChild><Button type="button" variant="outline">取消</Button></DialogClose><Button type="submit">保存更改</Button></DialogFooter>
            </form>}
          </DialogContent>
        </Dialog>
      </main>
    </Shell>
  );
}

function faqTableColumns(actions: {
  onEdit: (faq: Faq) => void;
  onToggle: (faq: Faq) => void;
  onDelete: (faq: Faq) => void;
}): DataTableColumnDef<Faq>[] {
  return [
    { id: "question", header: "问题 / 标准答案", meta: { className: "faq-question-cell", sortKey: "question" }, cell: ({ row }) => <><strong>{row.original.question}</strong><small>{row.original.answer}</small></> },
    { id: "category", header: "分类", meta: { className: "faq-category-cell" }, cell: ({ row }) => row.original.productCode ? <UiBadge variant="secondary">{row.original.productCode}</UiBadge> : <span className="muted-value">未分类</span> },
    { id: "updatedAt", header: "更新时间", meta: { className: "faq-updated-cell", sortKey: "updatedAt" }, cell: ({ row }) => <span className="muted-value">{whenText(row.original.updatedAt)}</span> },
    { id: "status", header: "状态", meta: { className: "faq-status-cell" }, cell: ({ row }) => <StatusBadge tone={row.original.status === "active" ? "good" : "muted"}>{row.original.status === "active" ? "启用" : "停用"}</StatusBadge> },
    { id: "actions", header: "操作", meta: { className: "faq-actions-cell", headerClassName: "faq-actions-head" }, cell: ({ row }) => <div className="row-actions"><Button variant="outline" onClick={() => actions.onEdit(row.original)}><Pencil />编辑</Button><Button variant="outline" onClick={() => actions.onToggle(row.original)}>{row.original.status === "active" ? "停用" : "启用"}</Button><Button variant="ghost" aria-label="删除" title="删除" onClick={() => actions.onDelete(row.original)}><Trash2 /></Button></div> },
  ];
}

function FaqsPage(): React.JSX.Element {
  const initial = new URLSearchParams(window.location.search);
  const [faqs, setFaqs] = useState<Faq[]>([]);
  const [editing, setEditing] = useState<Faq | null>(null);
  const [deleting, setDeleting] = useState<Faq | null>(null);
  const [query, setQuery] = useState(initial.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(initial.get("page") ?? "1") || 1));
  const [total, setTotal] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pageSize, setPageSize] = useState(pageSizeFrom(initial));
  const [status, setStatus] = useState(initial.get("status") ?? "");
  const [sort, setSort] = useState(initial.get("sort") ?? "updatedAt");
  const [order, setOrder] = useState<"asc" | "desc">(initial.get("order") === "asc" ? "asc" : "desc");
  const load = (nextQuery = debouncedQuery, nextPage = page) => request<{ faqs: Faq[] } & PaginatedPayload>(adminListUrl("/admin/api/faqs", { query: nextQuery, page: nextPage, pageSize, status, sort, order })).then((data) => { setFaqs(data.faqs); setTotal(data.total); }).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); window.history.replaceState(null, "", adminListUrl("/admin/faqs", { query: debouncedQuery, page, pageSize, status, sort, order })); }, [debouncedQuery, page, pageSize, status, sort, order]);
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError("");
    setNotice("");
    try {
      const formElement = event.currentTarget;
      const form = Object.fromEntries(new FormData(formElement));
      if (!String(form.question ?? "").trim() || !String(form.answer ?? "").trim()) {
        setError("问题和标准答案不能为空");
        return;
      }
      await request(editing?.id ? `/admin/api/faqs/${editing.id}` : "/admin/api/faqs", { method: editing?.id ? "PATCH" : "POST", ...json(form) });
      setEditing(null);
      setQuery("");
      setPage(1);
      await load("", 1);
      setNotice("常见问题已保存并加入客服检索。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存问答失败");
    }
  }
  const columns = useMemo(() => faqTableColumns({
    onEdit: setEditing,
    onToggle: (faq) => void request(`/admin/api/faqs/${faq.id}/status`, { method: "PATCH", ...json({ status: faq.status === "active" ? "disabled" : "active" }) }).then(() => load()),
    onDelete: setDeleting,
  }), [debouncedQuery, page, pageSize, status, sort, order]);
  return (
    <Shell>
      <main className="workspace faq-workspace table-workspace">
        <div className="workspace-heading faq-heading">
          <div><span className="page-kicker">内容管理</span><h1>常见问题</h1><p>维护客服检索使用的标准问答，让每次回复都保持一致。</p></div>
          <div className="faq-heading-actions">
            <Button onClick={() => setEditing({ id: 0, question: "", answer: "", status: "active", productCode: null })}><Plus />新增问答</Button>
          </div>
        </div>
        <ErrorLine value={error} /><Notice value={notice} />
        <Card className="panel faq-panel table-panel">
          <CardHeader className="faq-toolbar-header">
            <div className="faq-list-heading"><div><CardTitle>知识库问答</CardTitle><p>标准答案会被 AI 客服优先检索使用</p></div><UiBadge variant="secondary">{total} 条内容</UiBadge></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索问题、答案或分类" status={status} onStatusChange={(value) => { setPage(1); setStatus(value); }} statusOptions={[{ value: "", label: "全部状态" }, { value: "active", label: "已启用" }, { value: "disabled", label: "已停用" }]} />
          </CardHeader>
          <CardContent className="table-wrap faq-table-wrap table-scroll">
            <DataTable columns={columns} data={faqs} emptyMessage="没有找到匹配的常见问题" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(faq) => String(faq.id)} />
          </CardContent>
          <Pagination page={page} total={total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} />
        </Card>
        <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
          <DialogContent><DialogHeader><DialogTitle>{editing?.id ? "编辑问答" : "新增问答"}</DialogTitle><DialogDescription>保存后会立即更新客服检索内容。</DialogDescription></DialogHeader>
            {editing && <form className="admin-form" noValidate onSubmit={save}><label>问题<Input name="question" defaultValue={editing.question} required /></label><label>分类 / 产品编码<Input name="productCode" defaultValue={editing.productCode ?? ""} /></label><label className="wide">标准答案<Textarea name="answer" defaultValue={editing.answer} required /></label><DialogFooter className="wide"><DialogClose asChild><Button type="button" variant="outline">取消</Button></DialogClose><Button type="submit">保存问答</Button></DialogFooter></form>}
          </DialogContent>
        </Dialog>
        <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
          <AlertDialogContent className="delete-dialog"><AlertDialogHeader><AlertDialogTitle>确认删除这条问答？</AlertDialogTitle><AlertDialogDescription>将永久删除“{deleting?.question}”，此操作无法撤销。删除后 AI 将无法继续检索这条内容。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel asChild><Button type="button" variant="outline">取消</Button></AlertDialogCancel><Button type="button" className="delete-confirm" onClick={() => { if (deleting) void request(`/admin/api/faqs/${deleting.id}`, { method: "DELETE" }).then(() => { setDeleting(null); return load(); }); }}>确认删除</Button></AlertDialogFooter></AlertDialogContent>
        </AlertDialog>
      </main>
    </Shell>
  );
}

function escalationTableColumns(actions: {
  onToggle: (escalation: Escalation) => void;
}): DataTableColumnDef<Escalation>[] {
  return [
    { id: "user", header: "用户 / 原因", meta: { className: "col-escalation-user" }, cell: ({ row }) => <div className="escalation-user"><div className="user-avatar">{row.original.waId.slice(-2)}</div><div><strong>{row.original.waId}</strong><TruncatedTooltip value={row.original.reason} className="escalation-user-reason" /></div></div> },
    { id: "conversation", header: "会话摘要", meta: { className: "col-escalation-summary" }, cell: ({ row }) => <div className="escalation-reason">{row.original.snapshot ? <TruncatedTooltip value={row.original.snapshot} className="truncate-tooltip" /> : <span className="muted-value">等待会话摘要</span>}</div> },
    { id: "createdAt", header: "等待时间", meta: { className: "col-escalation-wait", sortKey: "createdAt" }, cell: ({ row }) => <div className={row.original.status === "pending" ? "wait-time" : "muted-value"}>{row.original.status === "pending" ? formatWaitTime(row.original.createdAt) : "—"}<small>{whenText(row.original.createdAt)}</small></div> },
    { id: "status", header: "客服状态", meta: { className: "col-escalation-status", sortKey: "status" }, cell: ({ row }) => <StatusBadge tone={row.original.status === "pending" ? "info" : "good"}>{row.original.status === "pending" ? "待分配客服" : "已处理"}</StatusBadge> },
    { id: "actions", header: "操作", meta: { className: "col-escalation-actions" }, cell: ({ row }) => row.original.status === "pending" ? <Button onClick={() => actions.onToggle(row.original)}>处理完成并恢复机器人</Button> : <Button variant="outline" onClick={() => actions.onToggle(row.original)}>重新暂停并转人工</Button> },
  ];
}

function EscalationsPage(): React.JSX.Element {
  const initial = new URLSearchParams(window.location.search);
  const [rows, setRows] = useState<Escalation[]>([]);
  const [query, setQuery] = useState(initial.get("q") ?? "");
  const debouncedQuery = useDebouncedValue(query);
  const [page, setPage] = useState(Math.max(1, Number(initial.get("page") ?? "1") || 1));
  const [pageSize, setPageSize] = useState(pageSizeFrom(initial));
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState(initial.has("status") ? initial.get("status") ?? "" : "pending");
  const [sort, setSort] = useState(initial.get("sort") ?? "createdAt");
  const [order, setOrder] = useState<"asc" | "desc">(initial.get("order") === "desc" ? "desc" : "asc");
  const [error, setError] = useState("");
  const load = () => request<{ escalations: Escalation[] } & PaginatedPayload>(adminListUrl("/admin/api/escalations", { query: debouncedQuery, page, pageSize, status, sort, order })).then((data) => { setRows(data.escalations); setTotal(data.total); }).catch((e: Error) => setError(e.message));
  useEffect(() => { void load(); window.history.replaceState(null, "", adminListUrl("/admin/escalations", { query: debouncedQuery, page, pageSize, status, sort, order })); }, [debouncedQuery, page, pageSize, status, sort, order]);
  const columns = useMemo(() => escalationTableColumns({
    onToggle: (row) => void request(`/admin/api/escalations/${row.id}`, { method: "PATCH", ...json({ status: row.status === "pending" ? "handled" : "pending" }) }).then(load),
  }), [debouncedQuery, page, pageSize, status, sort, order]);
  return (
    <Shell>
      <main className="workspace escalations-workspace table-workspace">
        <div className="workspace-heading escalations-heading"><div><span className="page-kicker">工作台</span><h1>人工转接</h1><p>需要人工判断的客户会话，会在这里等待接管。</p></div><UiBadge variant={status === "pending" && total > 0 ? "warning" : "secondary"}>{total} 条当前结果</UiBadge></div>
        <ErrorLine value={error} />
        <Card className="panel escalations-panel table-panel">
          <CardHeader className="escalations-header"><div><CardTitle>接管队列</CardTitle><p>默认按最早创建时间排列，优先处理等待最久的会话</p></div><TableToolbar value={query} onChange={(value) => { setPage(1); setQuery(value); }} placeholder="搜索用户或转接原因" status={status} onStatusChange={(value) => { setPage(1); setStatus(value); }} statusOptions={[{ value: "pending", label: "待接管" }, { value: "handled", label: "已处理" }, { value: "", label: "全部状态" }]} /></CardHeader>
          <CardContent className="table-wrap escalations-table-wrap table-scroll"><DataTable columns={columns} data={rows} emptyMessage="当前没有匹配的转接会话" sort={sort} order={order} onSortChange={(nextSort, nextOrder) => { setPage(1); setSort(nextSort); setOrder(nextOrder); }} getRowId={(row) => String(row.id)} /></CardContent>
          <Pagination page={page} total={total} pageSize={pageSize} onPageChange={setPage} onPageSizeChange={(size) => { setPage(1); setPageSize(size); }} />
        </Card>
      </main>
    </Shell>
  );
}

function SettingsPage(): React.JSX.Element {
  const [settings, setSettings] = useState<SettingsState | null>(null);
  const [channels, setChannels] = useState<ChannelStatus[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    void Promise.all([
      request<SettingsState>("/admin/api/settings"),
      request<{ channels: ChannelStatus[] }>("/admin/api/channels"),
    ]).then(([nextSettings, nextChannels]) => {
      setSettings(nextSettings);
      setChannels(nextChannels.channels);
    }).catch((e: Error) => setError(e.message));
  }, []);
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const next = await request<SettingsState>("/admin/api/settings", { method: "PUT", ...json(Object.fromEntries(new FormData(event.currentTarget))) });
    setSettings(next);
    setNotice("设置已保存。");
  }
  return <Shell><main className="workspace settings-workspace"><div className="workspace-heading"><div><span className="page-kicker">系统</span><h1>系统设置</h1><p>查看消息通道状态，并管理即时生效的客服调度和全局策略。</p></div></div><ErrorLine value={error} /><Notice value={notice} />{channels.length > 0 && <Card className="panel channel-status-panel"><CardHeader><div><CardTitle>消息通道</CardTitle><p>Meta 正式通道与 QR 通道共用同一套客户 Agent 和业务数据</p></div></CardHeader><CardContent className="channel-status-grid">{channels.map((channel) => { const healthy = channel.state === "open" || channel.state === "connected" || channel.state === "configured"; return <section className="channel-status-item" key={`${channel.channel}:${channel.accountId}`}><div className="channel-status-heading"><div><strong>{channel.label}</strong><span>{channel.accountId}</span></div><StatusBadge tone={healthy ? "good" : channel.configured ? "warn" : "bad"}>{healthy ? "可用" : channel.state === "circuit_open" ? "已熔断" : channel.state}</StatusBadge></div><dl><div><dt>接入方式</dt><dd>{channel.channel === "meta" ? "Meta Cloud API" : "WhatsApp QR"}</dd></div><div><dt>最近事件</dt><dd>{whenText(channel.lastEventAt)}</dd></div>{channel.channel === "evolution" && <><div><dt>发送队列</dt><dd>{channel.queueDepth ?? 0} 条</dd></div><div><dt>熔断状态</dt><dd>{channel.circuitState ?? "—"}</dd></div>{channel.blockedUntil && <div><dt>预计恢复</dt><dd>{whenText(channel.blockedUntil)}</dd></div>}</>}</dl>{channel.error && <p className="channel-status-error">{channel.error}</p>}</section>; })}</CardContent></Card>}{settings && <Card className="panel"><CardHeader><div><CardTitle>回复策略</CardTitle><p>保存后重建客户会话，使新策略立即生效</p></div></CardHeader><CardContent><form className="admin-form" onSubmit={save}><label>店铺名称<input name="shopName" defaultValue={settings.shopName} /></label><label>消息合并窗口(ms)<input name="debounceMs" type="number" min="0" defaultValue={settings.debounceMs} /></label><label>回复延迟下限(ms)<input name="delayMinMs" type="number" min="0" defaultValue={settings.delayMinMs} /></label><label>回复延迟上限(ms)<input name="delayMaxMs" type="number" min="0" defaultValue={settings.delayMaxMs} /></label><label className="wide">全局回复策略<textarea name="replyStrategy" defaultValue={settings.replyStrategy} /></label><label className="wide">多轮对话策略<textarea name="multiTurnStrategy" defaultValue={settings.multiTurnStrategy} /></label><div className="form-actions"><Button type="submit">保存设置</Button></div></form></CardContent></Card>}</main></Shell>;
}

function LoginPage(): React.JSX.Element {
  const hasError = new URLSearchParams(window.location.search).get("error") === "invalid";
  return (
    <main className="login-page">
      <div className="login-glow login-glow-one" aria-hidden="true" />
      <div className="login-glow login-glow-two" aria-hidden="true" />
      <div className="login-grid-glow" aria-hidden="true" />
      <section className="login-shell" aria-labelledby="login-title">
        <header className="login-intro">
          <div className="login-mark" aria-hidden="true"><Bot /></div>
          <div className="login-copy">
            <CardTitle id="login-title">AI Customer Console</CardTitle>
            <p>Unified workspace for precise, reliable customer operations.</p>
          </div>
        </header>
        <Card className="login-card">
          <CardContent className="login-card-content">
            <ErrorLine value={hasError ? "账号或密码不正确。" : ""} />
            <form className="login-form" method="post" action="/admin/login">
              <div className="login-field">
                <Label htmlFor="login-username">Username</Label>
                <Input id="login-username" name="username" autoComplete="username" placeholder="name@company.com" required autoFocus />
              </div>
              <div className="login-field">
                <Label htmlFor="login-password">Password</Label>
                <Input id="login-password" name="password" type="password" autoComplete="current-password" placeholder="Enter your password" required />
              </div>
              <Button type="submit" className="login-submit w-full">登录后台</Button>
            </form>
          </CardContent>
        </Card>
      </section>
    </main>
  );
}

function App(): React.JSX.Element {
  const path = window.location.pathname;
  const page = useMemo(() => {
    if (path === "/admin/login") return <LoginPage />;
    if (path === "/admin/products") return <ProductsPage />;
    if (path === "/admin/import") return <ImportPage />;
    if (path === "/admin/import-assistant") return <Shell><ImportAssistantPage /></Shell>;
    if (path === "/admin/products/price-review" || path === "/admin/products/price-review/by-document") return <PriceReviewPage />;
    if (path === "/admin/products/price-pdf") return <PricePdfImportPage />;
    if (path === "/admin/products/price-pdf/review") return <PricePdfReviewPage />;
    if (path === "/admin/faqs") return <FaqsPage />;
    if (path === "/admin/escalations") return <EscalationsPage />;
    if (path === "/admin/settings") return <SettingsPage />;
    return <ChatPage />;
  }, [path]);
  return page;
}

createRoot(document.getElementById("root")!).render(<App />);
