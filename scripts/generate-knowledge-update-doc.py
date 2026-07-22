from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_CELL_VERTICAL_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor

OUT = "docs/2026-07-22-knowledge-retrieval-update.docx"

BLUE = "1F5FAE"
INK = "17212B"
MUTED = "526273"
PALE = "EAF2FB"
GREEN = "EAF7F1"
GOLD = "FFF7E0"

def set_cell_fill(cell, color):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:fill"), color)
    tc_pr.append(shd)

def set_cell_margins(cell, top=80, start=120, bottom=80, end=120):
    tc_pr = cell._tc.get_or_add_tcPr()
    mar = tc_pr.first_child_found_in("w:tcMar")
    if mar is None:
        mar = OxmlElement("w:tcMar")
        tc_pr.append(mar)
    for side, value in (("top", top), ("start", start), ("bottom", bottom), ("end", end)):
        node = mar.find(qn(f"w:{side}"))
        if node is None:
            node = OxmlElement(f"w:{side}")
            mar.append(node)
        node.set(qn("w:w"), str(value))
        node.set(qn("w:type"), "dxa")

def font(run, size=10.5, color=INK, bold=False):
    run.font.name = "Calibri"
    run._element.rPr.rFonts.set(qn("w:ascii"), "Calibri")
    run._element.rPr.rFonts.set(qn("w:hAnsi"), "Calibri")
    run._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
    run.font.size = Pt(size)
    run.font.color.rgb = RGBColor.from_string(color)
    run.bold = bold

def paragraph(doc, text="", size=10.5, color=INK, bold=False, after=6, before=0):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(before)
    p.paragraph_format.space_after = Pt(after)
    p.paragraph_format.line_spacing = 1.15
    font(p.add_run(text), size, color, bold)
    return p

def heading(doc, text, level=1):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(14 if level == 1 else 9)
    p.paragraph_format.space_after = Pt(6)
    font(p.add_run(text), 15 if level == 1 else 12.5, BLUE if level == 1 else "1F4D78", True)
    return p

def bullet(doc, text):
    p = doc.add_paragraph(style="List Bullet")
    p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.line_spacing = 1.15
    font(p.add_run(text), 10.5)

def table(doc, headers, rows, widths):
    t = doc.add_table(rows=1, cols=len(headers))
    t.alignment = WD_TABLE_ALIGNMENT.LEFT
    t.autofit = False
    for i, value in enumerate(headers):
        cell = t.rows[0].cells[i]
        cell.width = Inches(widths[i])
        set_cell_fill(cell, PALE)
        set_cell_margins(cell)
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        p = cell.paragraphs[0]
        p.paragraph_format.space_after = Pt(0)
        font(p.add_run(value), 9.5, BLUE, True)
    for row in rows:
        cells = t.add_row().cells
        for i, value in enumerate(row):
            cells[i].width = Inches(widths[i])
            set_cell_margins(cells[i])
            cells[i].vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            p = cells[i].paragraphs[0]
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = 1.1
            font(p.add_run(value), 9.3)
    return t

doc = Document()
section = doc.sections[0]
section.top_margin = Inches(0.8)
section.bottom_margin = Inches(0.8)
section.left_margin = Inches(0.85)
section.right_margin = Inches(0.85)

styles = doc.styles
styles["Normal"].font.name = "Calibri"
styles["Normal"]._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
styles["Normal"].font.size = Pt(10.5)

title = doc.add_paragraph()
title.alignment = WD_ALIGN_PARAGRAPH.LEFT
title.paragraph_format.space_after = Pt(3)
font(title.add_run("知识库与资料导入改造说明"), 22, INK, True)
subtitle = paragraph(doc, "项目：WhatsApp AI 客服运营系统 V1.0   |   日期：2026-07-22", 10, MUTED, after=14)

lead = doc.add_table(rows=1, cols=1)
lead.alignment = WD_TABLE_ALIGNMENT.LEFT
cell = lead.cell(0, 0)
set_cell_fill(cell, GREEN)
set_cell_margins(cell, 130, 170, 130, 170)
p = cell.paragraphs[0]
p.paragraph_format.space_after = Pt(0)
font(p.add_run("本次改造结论：资料可以导入并正常参与客服检索；产品文档中的明确价格可进入待确认报价，确认后才对客户生效。当前检索采用本地词法混合排序，不包含 embedding 或向量数据库。"), 10.5, INK, True)

heading(doc, "一、今日已完成的改造")
table(doc, ["模块", "已实现内容", "业务价值"], [
    ("资料导入", "支持 PDF、DOCX、TXT、Markdown、CSV、Excel；PDF 仅处理可复制文本。", "把产品目录、规格书、政策资料纳入统一资料库。"),
    ("产品文档价格", "解析明确 SKU、数量档位、单价、币种；生成待确认报价批次。", "无需重新逐条录入价格，同时避免参考价或模糊价格误报价。"),
    ("报价确认", "只有确认后的候选价格才写入正式阶梯报价规则；未知 SKU 或条件缺失不可确认。", "保证报价仍满足“价格只能来自规则”的验收约束。"),
    ("知识检索", "倒排索引粗召回、标题/正文/词项多路 RRF 融合、IDF 加权 TF-IDF 精排。", "比单层相似度更稳定，适用于中文、SKU、型号与明确业务术语。"),
    ("客服兜底", "FAQ 优先；低置信度或可检测数字冲突会携带证据快照创建转人工记录。", "避免机器人在资料不足或资料相互矛盾时编造回答。"),
], [1.15, 3.35, 2.65])

heading(doc, "二、当前检索链路")
paragraph(doc, "客户问题不会交给 AI 在整份资料中自由查找。资料在导入时已分块并建立索引；运行时先由检索程序挑选证据，再把最多 1 至 3 个资料块交给 AI 组织为客户语言。", after=5)
steps = [
    "输入：客户原问题，以及模型辅助产生的 query_zh 归一词。",
    "硬过滤：只检索已启用、符合产品资料或 FAQ 资料范围的内容。",
    "粗召回：使用字符/二元组倒排索引快速找到候选块。",
    "混合排序：词项命中、标题命中、正文精确命中各自排序后，通过 RRF 合并。",
    "精排：对候选使用 IDF 加权 TF-IDF 余弦评分；多个查询词分别计算，取最佳关联。",
    "证据控制：同一文档最多保留一个最相关块，减少单篇文档占满结果。",
    "决策：FAQ 标准答案优先；低置信度或可检测数字冲突进入转人工；否则 AI 仅根据证据改写回复。",
]
for item in steps:
    bullet(doc, item)

heading(doc, "三、资料分块与产品/FAQ 的区别")
table(doc, ["资料入口", "分块方式", "能否用于报价", "回答优先级"], [
    ("产品资料导入", "标题、型号/SKU 行、表格行、段落；超长文本按句子窗口切分。", "文档价格先进入待确认报价；确认后才可报价。", "结构化产品与正式价格规则优先。"),
    ("常见问题 / 政策资料", "问答、编号条款、标题下章节、例外条款与段落。", "不能直接用于报价。", "已启用 FAQ 标准答案优先于普通政策文档。"),
], [1.4, 2.45, 1.45, 1.85])

heading(doc, "四、产品文档含价格的处理方式")
paragraph(doc, "同一份产品目录可以同时作为“产品资料”和“报价来源”。系统不会忽略其中价格，但也不会把所有数字自动当成正式报价。", after=5)
for item in [
    "Excel/CSV：明确的 SKU、数量下限/上限、单价、币种可直接形成待确认候选。",
    "PDF/DOCX/TXT：在 SKU 上下文中识别类似“1-99 件：12 USD”“100 件以上：9 USD”的明确价格行。",
    "确认前：价格只停留在待确认批次，客户询价仍使用旧的正式报价规则。",
    "确认后：按产品整组校验数量区间和币种，原子写入正式阶梯价；下一条客户消息立即使用新价。",
    "不会自动生效：未知 SKU、数量档位不完整、参考价、面议、促销价或扫描图片无法可靠解析的内容。",
]:
    bullet(doc, item)

heading(doc, "五、验证结果")
table(doc, ["验证类别", "覆盖内容", "结果"], [
    ("自动化测试", "资料启停、分块、多查询词、文档去重、数字冲突、产品价格确认、未知 SKU 拦截。", "通过"),
    ("报价安全", "文档价格确认前不进入报价规则；确认后立即按新阶梯价报价。", "通过"),
    ("兼容性", "既有 FAQ、产品、价格、转人工、导入、会话隔离测试。", "通过"),
    ("完整测试集", "Vitest 全量测试。", "263 passed | 24 skipped"),
    ("类型检查", "TypeScript strict 检查。", "通过"),
], [1.3, 4.25, 1.6])

heading(doc, "六、当前边界与后续建议")
paragraph(doc, "当前版本可以作为本地词法检索的客服 V1 使用，但以下边界必须在交付说明中明确。", after=5)
table(doc, ["边界", "当前状态", "建议"], [
    ("向量语义召回", "未实现 embedding、向量数据库或向量近邻查询。", "下一阶段增加本地 embedding 与向量召回，并与词法结果继续 RRF 融合。"),
    ("扫描型 PDF", "未提供 OCR；只能提取可复制文本。", "如客户资料以扫描件为主，单独纳入 OCR 方案与测试样本。"),
    ("复杂语义冲突", "目前可检测相近证据中的明显数字差异；例外条款关系仍需人工核查。", "按政策、产品、价格等资料类型增加更细的冲突规则。"),
    ("真实业务验收", "自动化模拟已完成，但尚未使用客户真实资料和高频问法做回归集。", "上线前建立真实问法清单，覆盖退换货、大单优惠、型号别名和中英文问题。"),
], [1.35, 2.65, 3.15])

heading(doc, "七、运行与验收建议")
for item in [
    "运营先导入产品资料与 FAQ/政策资料，再在调试对话中用典型问题验证回复。",
    "包含价格的产品资料应先查看待确认报价，确认产品编码、数量档位、单价、币种后再启用。",
    "当系统转人工时，优先检查工单中的客户原话、候选资料来源及冲突/低置信度说明。",
    "上线验收应至少覆盖：正常报价、规则外报价、退换货、产品规格、大单优惠、英文问法与资料更新后下一条消息生效。",
]:
    bullet(doc, item)

footer = section.footer.paragraphs[0]
footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
font(footer.add_run("WhatsApp AI 客服运营系统 V1.0 | 知识库改造说明"), 8.5, MUTED)

doc.save(OUT)
print(OUT)
