# Security Policy

`dsh-wallstreet` is a personal, self-hosted project. It is maintained by one person in their
spare time: there is no bug bounty, no guaranteed response time, and no security team. That
said, reports are taken seriously and handled as quickly as possible.

## Reporting a vulnerability

**Do not open a public issue, discussion, or pull request containing exploit details, a
proof-of-concept payload, or step-by-step reproduction.** A public report is effectively a
0-day disclosure.

Please use GitHub's private vulnerability reporting instead:

1. Open the repository's **Security** tab → **Report a vulnerability**
   (direct link: <https://github.com/frankfurtlin/dsh-wallstreet/security/advisories/new>).
2. Describe the affected version or commit, the impact, and reproduction steps. Attach any
   proof of concept inside the advisory, not in a public channel.
3. I will confirm the report and coordinate the fix and disclosure date in the advisory.

If private reporting is unavailable for some reason, open an issue **without any details**
saying that you have a security report and would like a private channel, and we will move to
one before you share specifics.

## Supported versions

Only the latest commit on `main` is supported. This is a personal project: there are no
backports to older tags or release branches. Fixes land on `main` and are announced in the
advisory once released.

## Scope

In scope:

- This repository: the plugin (host half under `lib/`, client half in `client.js`), its local
  HTTP routes, the market/news data fetching and caching, and the server-side AI ask proxy.

Out of scope:

- The DSH host itself and other plugins/projects — report those to their own repositories.
- Operator misconfiguration, e.g. exposing the service to the public internet without
  authentication, or committing credentials/secrets such as `.env.local`.
- Issues that require an attacker to already have local shell or root access to the host.
- Known CVEs in third-party dependencies, unless code in this repository makes them
  exploitable. Dependency upgrades are still welcome as normal pull requests.
- Social engineering, physical access, and DoS/load tests against instances you do not own.

## Security invariants / 安全不变量

- 所有 `/wallstreet/api/*` 请求必须先过 DSH 登录闸门：Host/Origin 不可信返回 403，未登录或认证服务不可用返回 401；不得有绕过路由或静态文件路径。
- 对市场只读：不接券商账户、不下单、不保存交易凭据。agent 工具与 GET/只读路由不改状态；写入仅限显式的同源 POST（本地设置、自选、持仓、清单、日报、AlphaPilot 同步），且只落在插件 `data/`（或测试用 env 覆盖目录）。
- 密钥只留在宿主：`MX_APIKEY`、`TAVILY_API_KEY`（env 或 `.env.local`，权限 0600）与 AlphaPilot OAuth 令牌（`data/alphapilot-auth.json`，权限 0600）不得进入浏览器、日志、响应或 git。
- 外部数据（行情、资讯、公告、研报、AlphaPilot 数据、LLM 输出）一律不可信：只以文本渲染，不注入 HTML，不作为代码/SQL/shell 执行；外部 URL 只允许 http/https（`makeItem`、store 读写、检索结果、前端 `href` 统一过滤）；研究查询只走固定白名单。
- 宿主抓取走 SSRF 约束：`upstream`/`market`/`search` 请求经 `lib/hub/url-guard.js` 解析目标主机 A/AAAA 记录并拒绝回环/内网/link-local/组播/保留地址，重定向手动逐跳校验（最多 5 跳）；默认拒绝内网，仅显式 `DSH_WALLSTREET_ALLOW_PRIVATE_FETCH=1` 放行本地测试/自建内网源。
- 写入口有限流：显式写 POST 经进程内滑动窗口限流（通用 30 次/分钟；抓取/模型/外部副作用 6 次/分钟；`/ask` 12 次/分钟）；限流在内存、重启清零，不替代 DSH 认证。
- 输入与路径要校验：公司代码限 6 位数字、AlphaPilot 数据 key 走 `safeRelativeKey`、POST 有请求体大小上限；上游失败按分区降级并显示 warning，不编造数据。

## Severity / 严重程度口径

- **High（高）**：认证绕过或未登录访问 `/wallstreet/api/*`；API key、OAuth 令牌、cookie 或个人持仓数据泄漏；任意代码/命令执行或越过插件数据目录的路径穿越。
- **Medium（中）**：已登录范围内的非预期本地状态读写；可被本地利用的路径穿越；面板/日报的存储型或反射型注入；有实际影响的 SSRF；单账号即可触发的无限配额/磁盘消耗。
- **Low（低）**：无可利用影响的校验缺口；实时/快照标识误导；需要已有本地 shell 或 root 权限的问题（见下方 out of scope）。

本项目为单用户自托管项目；未启用 DSH 认证或暴露在不受信网络属于运维配置问题（out of scope）。

## Handling

1. The report is acknowledged in the advisory.
2. A fix is prepared privately where practical, then merged to `main`.
3. The advisory is published after the fix is released; credit is given unless you ask to stay
   anonymous.

## Please don't

- Post exploit details publicly;
- Scan or load-test instances you do not own;
- Open pull requests that contain malicious code.
