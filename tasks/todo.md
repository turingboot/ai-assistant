# V1.0 任务清单(详情见 tasks/plan.md)

> 依赖:T1 ∥ T2 → T3【CP-A】;T4→T5→T6 与 T8→T9 并行;T7 后进 T10【CP-B】/T11【CP-C】;T12 → T13【CP-D】。
> 勾选规则:每个任务的「验证」全部通过才算完成;闸门未过不得进入下一阶段。

## 第 1 周 — 骨架

- [ ] **T0 引导 + Meta 测试号**(d0–1)
  - [x] repo 脚手架(package.json / tsconfig / src/index.ts / config.ts / .env.example)+ GET verify 握手 + POST 日志端点(12 测试全绿,本地冒烟通过)
  - [ ] Meta App + WhatsApp 测试号 + cloudflared 隧道 + webhook 订阅(需用户 Meta 开发者账号)
  - [x] 甲方确认清单已备好:docs/CLIENT-CONFIRM.md(Q1–Q6 + 档位闭区间语义,待用户发出)
  - [ ] 验证:Meta 控制台 GET verify 通过;真机发消息可见 payload 日志
- [x] **T1 SPIKE:pi-agent 嵌入验证**(d1–2)✅
  - 结论:**采用 pi-coding-agent SDK,不降级**。API 事实与两个踩坑点记入 docs/archive/ARCHITECTURE.md
  - 升级点:发现 pi-ai 自带 faux provider → spike 从"一次性脚本"升级为**可回归的自动化测试**
    (`test/brain/agent.test.ts` 6 项断言,零 key/零花费/确定性)
  - 验证:`npx vitest run test/brain` — 工具白名单收敛 ×2 / 系统提示全替换 / wa_id 服务端注入 /
    双 session 并发隔离 / followUp 排队不丢消息
- [x] **T2 通道层**(d2–4)✅ 代码完成
  - 已验证:`npx vitest run test/channel` 55 用例 — 签名先于解析/恒200/wamid去重/
    413体积上限/503未配密钥/分段发送/24h窗口守卫/typing尽力而为/畸形载荷不抛错
  - 待做:测试号真机 echo(需 Meta 账号,见 T0)
- [x] **T3 走通骨架 e2e【CP-A】**(d4–6)✅ 代码完成
  - 已验证:`npx vitest run test/e2e` 7 用例 — 签名 webhook 进→规则报价→出站发送全链路;
    typing 先行/历史落库/重投只回一次/三客户并发零串线/转人工归属正确
  - 已验证:生产入口 `npx tsx src/index.ts` 启动、模型解析、握手 200、无签名 POST 401
  - 待做:Meta 测试号真机对话(需 Meta 账号)
  - 闸门 CP-A:spike 结论落档 ✅ + 通道测试全绿 ✅ + 真机烟测(待 Meta 账号)

## 第 2 周 — 业务纵深

- [x] **T4 数据层 + 报价引擎**(d6–8)✅
  - 验证:`npx vitest run test/domain` — 41 用例(报价引擎 26 + 仓储 15)全绿;含档位边界/空隙/开顶档/MOQ/幂等 upsert/改价即时生效
- [x] **T5 真工具 + 硬化提示**(d8–10)✅
  - 验证:`npx vitest run test/brain` 30 用例 — 5 工具齐备/无身份参数/边界报价/拒报不含价格数字/防冒充/整链路并发隔离。话术层面的议价抗性留给 T10 真模型对抗测试
- [x] **T6 跨语言 FAQ**(d10–13)✅ 改用「模型归一化 + 字符级 TF-IDF」,不引向量
  - 已验证:`npx vitest run test/domain/faq-search.test.ts` 14 用例 —
    裸检索 88.9%(基线)/ **生产路径 100%(AC6)** / 跨语言 en·es 100% / 未命中走兜底 / 阈值可调 / 新增即时可检索
  - 决策与三次迭代数据见 docs/archive/ARCHITECTURE.md
- [x] **T7 调度硬化(并发核心)**(d13–16)✅ 核心已完成
  - 已验证:`npx vitest run test/dispatch` 23 用例 — 连发合并/turn 中 followUp/跨客户并行(5 客户 <200ms)/
    20 客户零串线/全局限流不破上限/typing/故障隔离/会话复用 LRU/空回复不发送/延迟与生成耗时重叠
  - 待接线:`scripts/fake-webhook.ts` 端到端压测留到 T11

## 第 3 周 — 后台 + 验收级测试

- [x] **T8 管理后台 + FR4 即时生效**(d16–19)✅
  - 已验证:`npx vitest run test/admin` 17 用例 — 鉴权/产品与阶梯价 CRUD/FAQ/转人工/设置热改;
    **AC8**:同进程改价后下一次报价立刻用新价(零缓存失效调用)
  - 已验证:真实服务冒烟 — 401 拦截、302 保存、列表渲染阶梯价、重叠规则 400
- [x] **T9 批量导入**(d19–21)✅
  - 已验证:`npx vitest run test/admin` 15 用例 — xlsx+csv/行号与 Excel 一致/元转整数分/
    **AC10**:100 行 95 成功 5 失败行号准确、重复导入幂等零脏重复、删掉的档位不残留
- [~] **T10 报价准确性 + 对抗测试【CP-B】**(d21–23)⏸ 测试已就绪,待 ANTHROPIC_API_KEY
  - 已就绪:`test/e2e/adversarial.test.ts` 24 用例 —
    AC2 八档边界 / AC3 三种拒报 / AC4 六种施压 + 多轮 / AC5 四种语言场景 / 能力边界两例
  - 运行:`export ANTHROPIC_API_KEY=... && npx vitest run test/e2e/adversarial.test.ts`
  - 无凭证时整套跳过(不是失败,是尚未验收)
  - 已完成(不需凭证):priceLint 出站护栏 —— 回复中的金额必须是本轮 get_quote 给过的,
    否则拦截不发 + 自动转人工。14 单测 + 2 条端到端(编造 6 元被拦、正常 9 元放行)
  - 闸门 CP-B:⏸ 待跑真模型部分
- [x] **T11 隔离 + 并发压测【CP-C】**(d23–25)✅
  - 已验证:`npx vitest run test/load` 8 用例 — 20 客户零串线(逐一比对暗号)、报价各归各、
    历史按客户分区、限流峰值实测 4/上限 4、重投两次仍只回一次、重启后库内 wamid 仍在、历史可重建
  - 实测:20 客户端到端 125ms,并发峰值 5(= 限流值)
  - 闸门 CP-C:✅ 通过

## 第 4 周 — 验收与交付

- [~] **T12 多语言 + 节奏验收**(d25–27)⏸ 测试已就绪,待 ANTHROPIC_API_KEY
  - 已就绪:`test/e2e/adversarial.test.ts` 含 AC5 四例(英文/西语/中途切换/中文 FAQ 英文转述)
  - AC7 机制层已验证(test/dispatch);真机节奏观测待 Meta 测试号
- [x] **T13 部署 + 文档 + 培训【CP-D】**(d27–30)✅ 文档与部署件完成
  - Dockerfile + docker-compose + Caddyfile(Meta 要求 HTTPS)
  - docs/archive/DEPLOY.md:环境变量表、webhook 注册、备份(sqlite .backup 而非 cp)、回滚、正式号切换、排障表
  - docs/archive/TRAINING.md:面向运营,含档位闭区间/不封顶/不可重叠三条易错点、导入失败对照表、日常检查清单
  - scripts/seed.ts 演示数据;scripts/make-template.ts 生成带填写说明的导入模板
  - 闸门 CP-D:⏸ 干净 VM 部署演练待真实服务器
