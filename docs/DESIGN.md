# DESIGN

## 架构与模块边界

- 形态：DSH 插件的两半。宿主半 `lib/` 跑在 DSH 进程内（Node，零第三方运行时依赖）；浏览器半 `client.js` 是手写 `window.__ModuleLoader__` 工厂，用宿主 React 的 `createElement` 渲染，无打包步骤、无独立站点。
- 入口：`lib/index.js` 注册 `/wallstreet` 前缀处理器：先 `rejectUnprivileged()`（DSH 登录闸门），再按 pathname 分发 `/wallstreet/api/*`，未知路径 404 JSON。`apply()` 还负责启动 `lib/hub/` 调度器并向宿主注册 5 个只读工具；`inject = ['webServer', 'tools']`，认证服务惰性读取以兼容 DSH 两代接口。
- 行情：`lib/market.js` 按交易时段选实时（腾讯/东财等）或收盘快照（`market_data.json`/`market_daily_snapshot.jsonl`），统一出 `dataMode`/`sources`/`warnings`，TTL 缓存 + 分区降级。`lib/quant.js`、`lib/strategy.js`、`lib/checklist.js`、`lib/dsr.js` 只读归档/配置/计算。`lib/company.js` 读 `data/company-facts/<6位代码>.json`。
- 资讯中心：`lib/hub/`。`sources.js` 定义源适配器与默认间隔；`ingest.js` 串行抓取 → `schema.js` 归一化 → `tagging.js` 打标 → `store.js`（`node:sqlite`，`data/hub.db` WAL）与 `dedupe.js` 聚簇；`summarize.js`/`llm.js` 调宿主 `ctx.llm`；`digest.js` 生成 Markdown/HTML 日报并可调共享 `kb_publish.py`；`config.js` 把源开关/间隔/模型/自选设置落 `data/hub-settings.json`；`watchlist.js`/`portfolio.js` 管理本地自选/持仓；`advice.js` 与 `/hub/advice` 记录并校准 AI 建议。
- 工具面：`lib/hub/index.js` 的 `createHubTools()` 与 `lib/tools.js` 的 `createDataTools()` 同时供宿主与 `scripts/mcp-server.mjs`（stdio JSON-RPC 2.0，5 个只读工具）。`wallstreet_query` 通过 `execFile` 调 `.venv/bin/python scripts/factors/whitelist_query.py`（固定白名单、JSON 参数、无 shell）。
- 研究数据：AlphaPilot OAuth（`lib/alphapilot.js`，回环回调 127.0.0.1 临时端口 + PKCE）与同步（`lib/alphapilot-data.js`，只接受 `safeRelativeKey` 的相对路径）；Python `scripts/factors/` 读 `data/alphapilot/` 产 `data/factors(-ap)/`、`data/company-facts/`，`warehouse.py` 只读注册 parquet 视图与 `hub.db`。
- 前端：`client.js` 一个面板，侧栏 id `wallstreet`；五个视图（盘面/异动/资讯/研究/策略）轮询同源 `/wallstreet/api/*`（`POLL_MS=30000`，页面隐藏暂停），数值由宿主算好，前端只做展示、筛选和显式操作提交；AI 问答走 `/wallstreet/api/ask` 的 SSE。

## 必须保持的不变量

- 认证：每个 API 请求先过 DSH 登录闸门；Host/Origin 不可信 403、未登录/校验失败 401、服务缺失 401；不新增绕过路径，不返回任意文件。
- 只读工具：`wallstreet_*` 不写库、不下单、不读 AlphaPilot 令牌、不执行任意 SQL/代码；只有显式 POST（如 sync/summarize/config/portfolio/checklist/digest/alphapilot connect/sync）可改本地状态，且写入限于 `data/` 或 env 指定的测试目录。
- 数据口径：实时/快照/缺失每区都有标识；上游失败必须降级并有 warning；`sources`、`dataMode`、`warnings` 不能被前端丢弃或改成暗示实时的文案。
- 秘密：`MX_APIKEY`/`TAVILY_API_KEY` 只由宿主从 env/`.env.local` 读，AlphaPilot 令牌只写 `data/alphapilot-auth.json`（0600），都不进响应/日志/前端/仓库。
- 路径与输入：AlphaPilot 数据 key 走 `safeRelativeKey`；公司代码限 6 位数字；POST body 有大小上限；新写路由要加入 `lib/index.js` 的 `WRITE_POST_PATHS` 清单、做方法校验并纳入写 POST 限流。
- 外部内容不可信：展示走 React 文本节点，不把上游 HTML 当 DOM；外部 URL 只允许 http/https（`makeItem`/store 写入与读取/检索结果/前端 `href` 统一过滤）；`upstream`/`market`/`search` 抓取经 `lib/hub/url-guard.js` 校验主机 IP 并逐跳校验重定向，默认拒绝回环/内网（`DSH_WALLSTREET_ALLOW_PRIVATE_FETCH=1` 显式放行），且受预算限制；工具输出按字符截断；LLM 输出只作为文本/建议保存。
- 写入口有限流：所有显式写 POST 经 `lib/ratelimit.js` 进程内滑动窗口限流（通用 30 次/分钟，抓取/模型/外部副作用 6 次/分钟，`/ask` 12 次/分钟）；重启清零。
- 存储：配置/清单/自选/持仓等 JSON 用临时文件 + rename 原子写；`hub.db` 用 WAL + `busy_timeout`；回填/迁移要幂等（如 `backfill-announce-extract.mjs`）。
- 环境变量：多个模块在加载时读 `DSH_WALLSTREET_*`（如 `store.js` 的 `DATA_DIR`、`market.js` 的路径）；测试/验收要用 env 指向临时目录并在 import 前设置（或起子进程），不要改正式 `data/`。
- 依赖：当前零第三方 JS 运行时依赖，优先用 Node 内置模块（`node:sqlite`、`fetch` 等）；新增依赖前先评估 DSH 打包/宿主加载与安全影响（流程待确认）。

## 关键取舍

- 单进程宿主 + 同源 API，而不是独立后端：复用 DSH 登录与 Web 端口，部署最少；代价是 `lib/` 改动要宿主重载，且与 DSH 版本接口耦合。
- SQLite（`data/hub.db`）而不是 JSONL：支持索引、过滤、去重与统计，WAL 便于并发读；代价是单文件、迁移与备份需注意，schema 升级由 `store.js` 的迁移逻辑处理。
- 实时优先、按区降级到收盘快照，而不是单一口径：符合盘中看盘但要避免把旧数据当实时；代价是状态/字段/测试更多，页面必须显示口径。
- 无打包手写 React，而不是引入构建链：DSH 直接加载 `client.js`，无需构建产物；代价是 7k+ 行单文件、没有 JSX/类型检查，只能语法检查 + 真机验收。
- AlphaPilot OAuth 走回环临时端口，而不是复用 DSH 路由：DSH 信任闸门会因 `Origin: https://www.alphapilot.tech` 返回 403（已实测）；代价是临时本地端口与 pending 文件，需要 state/PKCE/短 TTL（30 分钟）。
- 研究查询用 Python 白名单子进程而不是宿主内 SQL：隔离宿主、只读本地 DuckDB/parquet，避免任意 SQL/代码执行；代价是依赖 `.venv` 和查询内存上限（384MB）。
- AI 上下文由服务端按 page 现取，而不是前端上传：防客户端伪造/旧数据、简化提示词；代价是每个 tab 的上下文范围要维护，且会消耗宿主模型额度（全局 12 次/分钟限流）。
- 资讯检索坚持多关键词 AND（LIKE），而不是向量/embedding：评估中 AND P@10 最高（docs/retrieval-eval.md）；代价是没有语义检索，语料/问题变化后需重评。

## 数据流 / 状态归属

- 浏览器只持有 UI 状态与轮询结果（未见 localStorage/sessionStorage 使用）；不持久化业务数据。
- 宿主是唯一状态点：
  - `data/market_data.json`、`market_data_supp.json`、`market_daily_snapshot.jsonl`、`flow_full.json`：由外部 `market-report` 管线写入，插件只读（`DSH_WALLSTREET_MARKET_JSON` 等可覆盖）。
  - `data/hub.db`：资讯 items/events/advice/trade/corp_action/lot 等（SQLite）。
  - `data/hub-settings.json`、`data/watchlist.json`、`data/checklist.json`、`data/digest/`：面板/用户可改的本地配置与产物。
  - `data/alphapilot/`、`data/alphapilot-auth.json`、`data/factors(-ap)/`、`data/company-facts/`、`data/stock-names.json`、`data/sector-members.json`：同步/研究产物或缓存，可重建（各自 env 可覆盖）。
  - `data/quant-archive/`：冻结归档，只读。
- 数据来源：实时行情/资讯直接抓公开上游（腾讯、东财、新浪、巨潮、华尔街见闻、gov.cn 等，见 `lib/market.js`/`lib/hub/sources.js`）；检索走妙想/Tavily；AI 走宿主 `ctx.llm`；AlphaPilot 走其 MCP/签名 URL；研究计算由 Python 离线/子进程生成。
- 运行态：`lib/index.js` 的 `/ask` 与写 POST 限流计数、各处 TTL 缓存都在进程内存，重启即失；`hub` 调度器随启动/HMR 重建；客户端定时器随页面生命周期。

## 相关文档

- 既有设计/验收记录：`README.zh-CN.md`、`docs/info-hub.md`、`docs/alphapilot.md`、`docs/mcp-server.md`、`docs/research-queries.md`、`docs/retrieval-eval.md`、`docs/plan-2026-12-23.md`、`docs/strategy/`。
- 安全与验证：`docs/security/threat-model.md`、`SECURITY.md`、`docs/verify.md`。
- 暂无 `docs/adr/`；重大取舍写在本文件「关键取舍」，有真实备选方案时再新增 ADR。历史验收数字以当日日志为准，当前行为以代码与测试为准。
