# Threat Model

范围：`dsh-wallstreet` 这个单机、单用户、自托管的 DSH 插件（宿主 `lib/` + 浏览器 `client.js` + 本地 MCP `scripts/mcp-server.mjs` + Python 研究脚本）。不是多租户/公网服务。

## 资产

- DSH 登录态/会话（访问 `/wallstreet/api/*` 的唯一门禁）与浏览器里的 DSH token。
- 本地数据：`data/hub.db`（资讯、AI 建议、交易/持仓、公司行动等）、`data/watchlist.json`、`data/checklist.json`、`data/digest/`、`data/quant-archive/`、因子/公司速览产物、`data/alphapilot/` 与 `data/alphapilot-auth.json`、行情/快照文件。
- 凭据与配额：`.env.local` 里的 `MX_APIKEY`/`TAVILY_API_KEY`；AlphaPilot OAuth 令牌/client secret；宿主 LLM 额度；DSH Web token。
- 宿主文件系统与进程（插件在 DSH 进程内发起抓取、写文件、起子进程）；上游配额与可用性。

## 入口与不可信输入

- 浏览器 → `/wallstreet/api/*` 的查询参数（`q`、`query`、`code`、`type`、`since`、`date`、`limit`、`id` 等）与 POST JSON（`/ask` 问题/历史、`/hub/config`、`/hub/model`、`/hub/watchlist`、`/hub/watchlist/config`、`/hub/portfolio`、`/hub/portfolio/import`、`/hub/checklist`、`/hub/digest`、`/alphapilot/connect`、`/alphapilot/sync` 等）。
- 外部公共上游响应：腾讯/东财/新浪/巨潮/华尔街见闻/gov.cn/pbc.gov.cn/stats.gov.cn 的行情、快讯、公告、研报、政策、HTML 正文；上游返回的标题、摘要、URL、数字与时间都当不可信数据。
- 外部授权数据：AlphaPilot MCP 响应、目录 `index.json`、R2 签名 URL/parquet；检索服务（妙想/Tavily）结果；宿主 LLM 输出。
- 本地文件：`data/` 下的快照/JSON/SQLite、`market-report`/quant 归档产物、`.env.local`、用户放置的 `watchlist.json`/CSV 与导入的持仓 CSV；可能由别的本地进程或用户编辑。
- 本地 MCP 客户端消息：`scripts/mcp-server.mjs` 的 stdio JSON-RPC（`tools/call` 参数）。
- 前端显示的标题/摘要/链接与 LLM 文本（经客户端渲染）。

## 信任边界

- 浏览器（不可信输入源）—[DSH Host/Origin 信任检查 + 登录认证]→ 宿主插件。浏览器自带的 DSH 会话是唯一凭据，插件不另发 token。
- 宿主（受信本地进程）→ 公共上游（TLS 保护传输，但对端内容/可用性不可信）；上游内容只解析、不执行。
- 宿主 → AlphaPilot（OAuth + MCP + 签名 URL）：回调走一次性 127.0.0.1 临时端口（state/PKCE、30 分钟 TTL）；令牌只写 0600 文件。
- 宿主 → 子进程 Python：`wallstreet_query` 用 `execFile` 调 `.venv/bin/python .../whitelist_query.py`（固定脚本、白名单名、JSON 参数、无 shell）；`names.js` 调 `python3 scripts/stock-names.py`；`digest.js` 的 `spawn('python3', ...)` 调共享 `kb_publish.py`。子进程以同一用户权限运行。
- 外部 MCP 客户端（本机）—stdio→ `scripts/mcp-server.mjs`：stdout 只走协议、stderr 写日志；无端口、无鉴权，依赖本机进程边界。
- 宿主 → 宿主 LLM（DSH 服务，同账号/配额）：外部内容进入摘要/问答提示词，输出只作为文本/建议保存和展示。

## 认证 / 授权假设

- DSH 负责登录、会话、Host/Origin 信任列表与认证；插件不实现用户体系，假定 DSH 的 `requestRejection` / `isTrustedRequest` + `authenticate` 语义可靠；拒绝时按 401/403 返回，不能有绕过路径。
- 任何持有有效 DSH 会话的用户（单用户场景即操作者本人）都能调用全部 GET/POST；没有按端点/角色的进一步授权。
- MCP stdio 无鉴权；假定只有受信本机进程能启动或连接它。
- AlphaPilot 授权由 AlphaPilot 完成；本地只保存并使用对方发放的令牌，权限范围以对方授权页为准。
- 上游内容未做签名/真实性校验；TLS 之外不假定其可信、准确或不会变化。

## 特权操作与高风险组件

- 网络抓取：`lib/market.js`、`lib/hub/sources.js`、`lib/hub/upstream.js`、`lib/hub/body.js`、`lib/search.js`、`lib/alphapilot*.js`、`lib/hub/watchlist.js`。已提交的 `upstream.js`、`market.js`、`search.js` 请求经 `lib/hub/url-guard.js` 解析主机 A/AAAA 记录并拒绝回环/内网/link-local/组播/保留地址，重定向手动逐跳校验；默认拒绝内网，仅显式 `DSH_WALLSTREET_ALLOW_PRIVATE_FETCH=1` 放行。其它路径仍使用各自 fetch；部分路径有超时、缓存、退避、每轮预算；没有统一全局出站限流。
- 本地写：`data/hub.db`、`data/hub-settings.json`、`data/watchlist.json`、`data/checklist.json`、`data/digest/`、`data/alphapilot*`、`data/company-facts/`、`data/factors(-ap)/` 等；配置/清单类用临时文件 + rename 原子写。`/hub/digest` 的 `publish:true` 还会调用共享 `~/scripts/kb/kb_publish.py`（可用 `DSH_WALLSTREET_KB_PUBLISH` 覆盖）把日报投喂知识库，属于对外副作用。
- 子进程/脚本：白名单查询、股票名称刷新、日报发布；脚本路径/解释器可能由 `DSH_WALLSTREET_PYTHON`、`DSH_WALLSTREET_KB_PUBLISH` 等 env 覆盖；参数不是用户文本拼出的 shell。
- 浏览器导航：面板把资讯/公告/公司/检索结果里的 URL 经 `safeExternalUrl`/`ExternalLink` 只对 http(s) 生成 `target="_blank"` 链接，其它协议按文本渲染；AlphaPilot 授权 URL 也先过同一白名单再 `window.open`。
- 凭据读取：`lib/search.js` 读 `.env.local`（缓存 60s）用于检索；`lib/alphapilot.js` 读写 OAuth 文件；`lib/hub/watchlist.js` 用 MX key。任何错误路径都不应把密钥/令牌带进响应或日志。
- LLM 额度：`/ask` 全局 12 次/分钟；显式写 POST 统一经进程内滑动窗口限流（通用 30 次/分钟；`/hub/sync`、`/hub/summarize`、`/hub/digest` 等抓取/模型/外部副作用 6 次/分钟）；`/hub/summarize` 单次最多 3 条。
- 文件/路径：AlphaPilot 下载 key 经 `safeRelativeKey` 限相对路径、拒绝 `..`/反斜杠；公司代码限 6 位数字；快照文件名固定；POST body 有大小上限（多处 16–256KB，见 `lib/index.js`/`lib/hub/index.js`）。

## 代码之外无法确认的假设

- DSH 宿主对公网暴露、TLS、登录、token 生成、Host/Origin 信任列表与 `connection*` 服务的实现正确；插件只按接口调用。
- 部署机为单用户受信主机，`.env.local` 与 `data/` 的权限、备份、磁盘加密、日志轮转由运维负责。
- 上游站点/接口、AlphaPilot、Tavily/妙想、LLM provider 的条款、处理与可用性；公共网络的中间人防护依赖 TLS。
- `market-report`/quant 等外部管线如何写入 `data/` 与归档；`~/scripts/kb/kb_publish.py` 是否可信、正确、只被本用户可写。
- Playwright/浏览器验收环境、DSH Web token 的保管，以及本地 agent/MCP 客户端是否被信任。

## 已知限制

- 单用户假设：无多租户、无端点级授权、无独立 CSRF token（依赖 DSH 会话与同源/Origin 检查）；任何有效 DSH 会话可调写接口。
- 写 POST 有进程内滑动窗口限流（`lib/ratelimit.js`；通用 30 次/分钟，抓取/模型/外部副作用 6 次/分钟，`/ask` 12 次/分钟），但计数在单进程内存、重启清零、无按用户/全局出站配额；body 有大小上限，仍不能阻止分布式或重启后的重复消耗。
- 外部内容会进入 LLM 提示词（资讯摘要、面板问答），存在提示词注入与错误输出风险；插件不自动执行模型给出的操作，但用户可能被误导。AI 建议会落库并参与校准（`recordAdvice`），属于本地状态写入。
- URL 协议白名单已覆盖 `makeItem`、store 读写、检索结果与前端 `href`（非 http(s) 丢弃或按文本展示）；残余是仅做 scheme 过滤，不验证上游链接最终内容/真实性。
- `upstream`/`market`/`search` 已做 SSRF 校验：解析主机所有 A/AAAA 记录并拒绝回环/内网/link-local/组播/保留地址，重定向手动逐跳校验；`DSH_WALLSTREET_ALLOW_PRIVATE_FETCH=1` 才显式放行内网。残余：DNS 解析与 fetch 之间存在 rebinding 窗口（Node 内置 fetch 不支持固定 lookup）；其它未纳入本次提交的抓取路径（含本地 WIP `lib/hub/body.js`）仍按各自实现，需在提交前单独加固。正文抓取仍受每轮 3 条、8s 单条/15s 整轮预算与 20k 字符截断约束。
- 上游 HTML→文本/正文提取是简化实现，不是浏览器级解析沙箱；有超时/每轮预算，但畸形或超大响应仍可能消耗 CPU/内存。
- 数据/凭据明文存本地（`data/`、`.env.local`、SQLite），无静态加密；依赖主机权限、备份与磁盘安全。
- `data/` 文件可被同用户/本机其他进程（取决于权限）修改，插件信任本地文件；拥有本地 shell/root 的攻击者按 SECURITY.md 不在范围内。
- MCP stdio 无鉴权；向别的机器分享需另加网络与鉴权边界（见 docs/mcp-server.md）。
- 不验证上游数据真实性/准确性/时效，不保证行情实时；市场温度/因子/策略/回测是研究口径，不构成投资建议。
- 待确认：AlphaPilot OAuth 文件权限在所有部署下是否始终 0600（写入时显式 `mode: 0o600` + `chmod`，旧文件/目录权限需确认）；`.env.local` 若被其他本地用户控制，可改变密钥来源；`DSH_WALLSTREET_*` 与 `DSH_WALLSTREET_ALLOW_PRIVATE_FETCH` 可覆盖数据/脚本/解释器/内网抓取策略，默认视为受信本地配置。

## 更新触发条件

- 新增/修改 HTTP 路由、认证/信任检查、DSH 兼容层，或新增 MCP 服务/传输方式时。
- 新增外部上游、检索/LLM 数据源、OAuth 流程、文件和凭据位置时。
- 新增写入路径、导入格式、子进程/脚本调用、网络抓取范围，或调整 body/输出/限流上限时。
- 前端渲染方式、链接处理或 AI 上下文来源变化时。
- DSH 版本升到认证/插件接口变化时；每次安全评审发现新的真实风险时。
