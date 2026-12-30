# Verify

## 一键命令 / 脚本

仓库没有覆盖全部检查的单条命令；CI 的确定性门禁是：

```bash
npm run check
npm test
```

本地按改动范围跑（仓库根目录；多数命令也兼容任意 checkout 路径）：

```bash
# 纯函数 / 宿主逻辑（无 DSH、无网络）
npm run check && npm test

# 资讯中心
SKIP_LIVE=1 npm run verify:hub   # 离线段（不抓上游）
npm run verify:hub               # 含真实上游，约 30–60s
npm run verify:sources           # 逐源实测适配器（可用 --only id1,id2 / --all）

# 行情/策略/因子/自选等（按需）
npm run verify:api               # 真实行情上游，断网/上游异常会失败
npm run verify:strategy
npm run verify:factors
npm run verify:watchlist         # 会联网，依赖当前自选配置
npm run verify:honesty           # 走 DSH cookie，需要 token
npm run verify:quant-api         # 走 DSH cookie，需要 token

# 浏览器 / 接口验收（需要运行中的 DSH Web + token；--token=... 或 DSH_WEB_TOKEN）
npm run verify:quant-ui
npm run verify:honesty-ui
npm run verify:ask               # 真实调宿主模型，约 2–3 分钟
node verification/verify-ui.mjs --token='<dsh web token>'
node verification/verify-company.mjs --token='<dsh web token>'
node verification/verify-filings.mjs --token='<dsh web token>'
node verification/verify-alphapilot.mjs --token='<dsh web token>'

# MCP 协议冒烟（真实子进程、不发外部请求）
node --test test/mcp-server.test.mjs

# Python 研究/数据层（需 .venv）
.venv/bin/python scripts/factors/warehouse.py counts
.venv/bin/python scripts/factors/warehouse_audit.py
.venv/bin/python scripts/factors/test_warehouse.py
.venv/bin/python scripts/factors/test_whitelist_query.py
.venv/bin/python scripts/factors/test_company_facts.py
.venv/bin/python scripts/factors/test_honesty.py
.venv/bin/python scripts/factors/test_alphapilot_bars.py
```

`package.json` 的 scripts 不包括 `verify-ui` / `verify-company` / `verify-filings` / `verify-alphapilot`，需直接 `node` 运行；其余 `verify:*` 以 `package.json` 为准。`verify:honesty-ui`、`verify:quant-ui`、`verify:ask` 及上面带 token 的脚本依赖已安装并启用的 DSH 实例。

## 前置环境

- Node：CI 固定 Node 24（`.github/workflows/ci.yml`，15 分钟超时）；仓库当前无第三方 JS 依赖与锁文件，CI 不跑 `npm install`。`node:sqlite` 需要相应 Node 内置模块支持。
- 浏览器验收：Playwright headless Chromium，由验收脚本按 `PLAYWRIGHT_MODULE_DIR` → 同目录 `hermes-site/tools/node_modules` → 全局安装的顺序解析；需要运行中的 DSH Web（默认 `http://127.0.0.1:3080`，可 `DSH_WEB_URL` 覆盖）和 DSH Web token（`--token=...` 或 `DSH_WEB_TOKEN`）。token 从 DSH 启动日志/宿主取，勿写入代码、文档或提交。
- Python：白名单查询与因子/数据层需要 `.venv`，按 README 的既有步骤建立（`python3 -m venv --system-site-packages .venv && .venv/bin/pip install -r scripts/factors/requirements.txt`）；`DSH_WALLSTREET_PYTHON` 可覆盖解释器。因子/公司/仓库数据目录可由 `DSH_WALLSTREET_*` 覆盖（见 README 与代码）。
- 外部条件：`verify:api`/`verify:hub`（不带 `SKIP_LIVE`）/`verify:sources`/`verify:watchlist` 需要外网与可用上游；`verify:ask` 会真实消耗宿主模型额度；AlphaPilot 相关验收需要已授权/已同步的数据状态（OAuth 需人工在浏览器完成）。
- 数据隔离：验收/单测应把 `DSH_WALLSTREET_DATA`、`DSH_WALLSTREET_HUB_DB` 等指向临时目录；`verify-hub.mjs` 自己用 `tmpdir()` 建库，MCP 测试也用临时目录。不要拿正式 `data/hub.db` 做会写库的试验。
- 宿主改动生效：`lib/**` 改动先 HMR/重启宿主（不要在同一回合内直接重启 DSH），`client.js` 改动刷新页面；盘中复验可另起临时端口实例与假时钟，配方见 `README.zh-CN.md`「本地验证」。

## 自动化检查

- `npm run check`：只做 `node --check` 语法检查（不是 lint/类型检查）。注意它未覆盖 `lib/quant.js`、`scripts/alphapilot-sync.mjs`、`scripts/alphapilot-tools.mjs`、`scripts/backfill-announce-extract.mjs`；改这些文件时单独 `node --check <file>`。
- `npm test`：`node --test "test/**/*.test.mjs"`，以纯函数/临时夹具为主，含真实的 MCP 子进程协议冒烟（不联网）。新增行为/修复 bug 要带回归用例；不要靠删断言或静音检查让测试变绿。`test/security-hardening.test.mjs` 覆盖 URL 协议白名单、抓取 SSRF（URL guard/upstream 本地桩，需显式环境变量放行）与写 POST 限流。
- CI 只跑 `npm run check` + `npm test`；实时上游、模型、浏览器与 Python 测试不在 CI 内，改到对应模块要本地按上表补跑。
- 基线处理：改动前先记录失败项；只把新增失败算回归。实时脚本可能因上游限流/断网/认证过期/非交易时段失败，记录时间、命令与原始错误，不要当通过。
- 静态审计：`node --test test/mcp-server.test.mjs` 覆盖 MCP 协议；秘密扫描没有独立脚本，评审时至少检查 diff 不含密钥/令牌/`.env.local` 内容，且新增日志不打印凭据。

## 浏览器 / 真机步骤（UI 改动）

- 已有脚本（Playwright headless，对运行中的 DSH 实例，截图写到 `verification/shots/`，该目录 gitignore）：
  - `verify-ui.mjs`：侧栏顺序/入口、盘面/异动/研究 tab 的真实数据、手动刷新、返回对话。
  - `verify-ask.mjs`：五个 tab 的右侧问答、快捷问题随 tab 变化、多轮追问、窄屏抽屉、无 JS 异常/失败请求。
  - `verify-company.mjs` / `verify-filings.mjs` / `verify-quant-ui.mjs` / `verify-honesty-ui.mjs` / `verify-alphapilot.mjs`：对应卡片/路由/研究视图的浏览器与接口断言。
- 任何用户可见改动都要在真实浏览器走一遍：打开 DSH → 点侧栏「华尔街之狼」→ 切五个 tab（盘面/异动/资讯/研究/策略）→ 检查页头/分区的实时/快照/stale 标识、加载/空/错误态、刷新与返回对话 → 点一条资讯/公告链接确认新标签打开且无 `javascript:` 类异常 → 打开右侧问答发起一次问题并观察流式结束/错误态 → 窄屏检查折叠/抽屉。
- 改动涉及输入/操作时覆盖边界：非法 6 位代码（`abc`/`../`）、不存在的代码、空检索、重复刷新、后端 4xx/5xx、未配置检索 key 的提示、AlphaPilot 未连接/已连接状态。有本地状态写入（自选/持仓/清单/配置/日报）时用隔离实例与临时数据目录验证，避免污染正式 `data/`。
- 验收以脚本 PASS + 截图 + 无 console error / 无失败请求为准；只通过构建/单测不算 UI 已验证。布局/可读性仍需人看截图确认（headless 脚本不能替代审美检查）。

## 需要保存的证据

- 实际运行的命令、退出码、PASS/FAIL 摘要与失败原文；环境信息（时间、Node 版本、`DSH_WEB_URL`/端口、是否离线/实时）。
- 联调/验收日志沿用 `verification/*.log` 命名（如 `verification/verify-*` 的产物）；截图保存在 `verification/shots/`（均 gitignore）。不要提交日志/截图中的 token、cookie、密钥或账户信息，提交前脱敏。
- 浏览器验收：脚本输出与截图（或 trace，如脚本产生）；记录未覆盖的 tab/状态。报告里写清哪些是离线验证、哪些是真实上游/模型/浏览器验证。

## 无法自动验证时的替代检查

- 无网络/上游故障：先跑 `SKIP_LIVE=1 npm run verify:hub` 与 `npm test`；在报告中明确哪些实时检查（`verify:api`、`verify:sources`、不带 `SKIP_LIVE` 的 hub）未验证及原因。
- 无 DSH 实例或 token：只能跑 `npm run check`、`npm test`、纯函数脚本与 Python 测试；不得声称 API/浏览器已验证。
- LLM 不可用或额度不足：`verify:ask` 不能跑；用 `test/ask.test.mjs` 等单测覆盖提示词/上下文构造，并明确真实模型输出未验证。
- AlphaPilot 需要人工 OAuth 登录/授权：先由人在浏览器完成连接，再跑 `verify-alphapilot.mjs`；没有连接或没有本地数据时标注未验证，不要用 mock 结果冒充真实验收。
- 非交易时段/无法盘中复验：说明页面实际只有快照/收盘口径；需要盘中状态时按 README 用临时端口 + 假时钟实例验证，或明确该项未验证。
- 外部接口没有稳定测试数据时：为解析/降级写纯函数夹具测试（现有 `test/` 模式），真实上游只做冒烟；不要为了变绿改断言或跳过错误处理。
