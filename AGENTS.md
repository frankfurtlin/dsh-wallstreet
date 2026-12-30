# AGENTS.md

`dsh-wallstreet`（华尔街之狼）是个人自用的 DSH Web 插件：在侧栏提供 A 股行情/资讯/研究面板，并向 DSH agent 与独立 MCP 暴露 5 个只读 `wallstreet_*` 工具。宿主端在 `lib/` 跑于 DSH 进程，浏览器端是无构建的 `client.js`；运行数据和凭据只在本机。

## 布局

- `lib/index.js` — host 入口：注册 `/wallstreet` 前缀，只提供 `/wallstreet/api/*`；每个请求先过 DSH 登录闸门。
- `lib/market.js`、`quant.js`、`strategy.js`、`checklist.js`、`company.js`、`dsr.js` — 行情/研究/策略只读与计算。
- `lib/hub/` — 资讯集散：`sources.js` 上游适配器、`ingest.js` 抓取/聚簇、`store.js` SQLite（`data/hub.db`）、`digest.js` 日报、`summarize.js`/`llm.js` AI 摘要、`watchlist.js`/`portfolio.js` 本地自选与持仓。
- `lib/tools.js`、`lib/hub/index.js` — 注册 `wallstreet_*` 工具（宿主与 MCP 共用）；`lib/ask.js` — 面板 AI 问答（SSE）；`lib/alphapilot*.js` — AlphaPilot OAuth 与数据同步。
- `client.js` — 浏览器面板（`window.__ModuleLoader__` + 宿主 React `createElement`，无打包）。
- `scripts/` — `mcp-server.mjs`（stdio MCP）、`factors/`（Python/DuckDB、白名单查询、`warehouse.py`）、回填/同步脚本。
- `test/` — `node:test` 单测；`verification/` — 联调/浏览器验收脚本、已存日志与截图（`shots/` 为 gitignore）；`docs/` — 详细设计/验收笔记；`data/` — 运行数据（gitignore）。
- `.env.local`（0600，gitignore）— `MX_APIKEY`/`TAVILY_API_KEY`；`data/alphapilot-auth.json` — AlphaPilot 令牌。

## 命令

```bash
npm run check                    # node --check 宿主/client 文件（未覆盖 lib/quant.js）
npm test                         # node --test "test/**/*.test.mjs"
SKIP_LIVE=1 npm run verify:hub   # 资讯中心离线端到端；去掉 SKIP_LIVE 才抓真实上游
npm run verify:api               # 真实行情上游冒烟
npm run verify:sources           # 逐源实测资讯适配器
npm run verify:ask               # 浏览器验 AI 问答，真实调宿主模型，较慢
node verification/verify-ui.mjs --token='<dsh web token>'      # 面板真机验收
node verification/verify-company.mjs --token='<dsh web token>' # 其它验收脚本同法（--token 或 DSH_WEB_TOKEN）
node scripts/mcp-server.mjs      # stdio MCP；stdout 只走协议
```

其余 `verify:*` 见 `package.json`；`verify-ui`/`verify-company`/`verify-filings`/`verify-alphapilot` 不在 npm scripts 中。完整矩阵与证据要求见 `docs/verify.md`。

## 硬规则

- 新 HTTP 路由必须挂在 `lib/index.js` 的统一处理器下，先过 `rejectUnprivileged()` 的 DSH 登录闸门，只提供 `/wallstreet/api/*`；不要返回任意文件。新增写路由要同步 `isHubWrite` 和方法/请求体校验。
- 不接账户、不下单。只读查询/工具不得写库或读 AlphaPilot 令牌；只有显式 POST 可改本地状态并写到 `data/`。新查询走 `scripts/factors/whitelist_query.py` 白名单，不执行任意 SQL/代码、不拼 shell（用 `execFile`）。
- 密钥和令牌只留在宿主：绝不进响应、日志、前端或 git；测试/验收用 `DSH_WALLSTREET_*` 指向临时目录，别污染 `data/`。外部上游内容一律不可信。
- 盘面必须保留实时/快照口径：`dataMode`/`sources`/`warnings` 不能删或改写成暗示实时；上游失败按分区降级，不编造数字。改 `market.js` 或新增来源时同步 `docs/DESIGN.md`。
- 前端只用 React 文本节点展示外部内容，不注入上游 HTML；链接/URL 视为外部输入，相关改动先看 `docs/security/threat-model.md` 的已知限制。
- `lib/**` 是宿主端代码，改动需 HMR 或重启宿主才生效，不要在回合内直接重启 DSH；`client.js` 改动刷新页面。验证方法见 `README.zh-CN.md` 的「本地验证」。
- 运行数据、快照、`.venv`、`.env*`、`verification/shots` 等已 gitignore；不提交，也不要把真实密钥/数据快照复制进测试夹具或文档。
- 入口、认证、权限、特权操作、外部依赖或数据目录变化时，同步更新 `SECURITY.md` 与 `docs/security/threat-model.md`。

## 先读

- 术语：GLOSSARY.md
- 产品：docs/PRODUCT.md
- 设计：docs/DESIGN.md
- 安全：SECURITY.md、docs/security/threat-model.md
- 验证：docs/verify.md
- 细节：README.zh-CN.md、docs/info-hub.md、docs/alphapilot.md、docs/mcp-server.md、docs/research-queries.md、docs/retrieval-eval.md
