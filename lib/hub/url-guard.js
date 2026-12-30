/**
 * dsh-wallstreet —— 外部 URL 协议白名单与抓取目标（SSRF）校验
 *
 * 两条独立规则：
 *  1. 展示/入库的链接只允许 http/https：`isHttpUrl` / `safeHttpUrl` 给 schema、
 *     store、检索结果等共用，非 http(s)（javascript: / data: / 相对路径 / 空串）
 *     一律丢弃，前端另有一份等价实现（client.js 不能 import 宿主模块）。
 *  2. 宿主主动抓取正文时，目标主机解析出的 IP 不能是回环/内网/link-local/
 *     multicast/reserved，重定向逐跳校验。显式设置
 *     `DSH_WALLSTREET_ALLOW_PRIVATE_FETCH=1` 才放开内网/回环（本地测试或自建内网源）。
 *
 * 说明：DNS 解析与 fetch 之间理论上存在 DNS rebinding 窗口（Node 内置 fetch
 * 不支持自定义 lookup）；这里校验每次请求/每跳重定向前的解析结果，残余风险
 * 记在 docs/security/threat-model.md。
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

/** 主动抓取时放行内网/回环的显式开关（默认关闭；正文与上游抓取共用）。 */
export const ALLOW_PRIVATE_FETCH_ENV = 'DSH_WALLSTREET_ALLOW_PRIVATE_FETCH'

const HTTP_PREFIX = /^https?:\/\//i
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * 是否是可直接展示/抓取的 http(s) 绝对链接。
 * `javascript:`、`data:`、`ftp:`、相对路径、`//host`、空串一律 false。
 */
export function isHttpUrl(value) {
  const text = String(value == null ? '' : value).trim()
  if (!HTTP_PREFIX.test(text)) return false
  try {
    const parsed = new URL(text)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

/** 合法则返回去掉首尾空白的原链接（不重写，保持 id/去重口径不变），否则返回 ''。 */
export function safeHttpUrl(value) {
  const text = String(value == null ? '' : value).trim()
  return isHttpUrl(text) ? text : ''
}

/** 显式放行开关：只认明确的真值，其它（包括空串/拼错）都按关闭处理。 */
export function allowPrivateFetch(env = process.env) {
  const raw = String((env && env[ALLOW_PRIVATE_FETCH_ENV]) || '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/* ------------------------------ IP 分类 ------------------------------ */

/** 解析点分十进制 IPv4；非法返回 null。 */
function parseIPv4(address) {
  const match = String(address || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((value) => !Number.isFinite(value) || value < 0 || value > 255)) return null
  return octets
}

/**
 * 解析 IPv6（支持 `::` 压缩与尾部点分 IPv4）。
 * 返回 16 字节数组；非法返回 null。
 */
function parseIPv6(address) {
  let text = String(address || '').trim().toLowerCase()
  if (!text) return null
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = parseIPv4(text.slice(lastColon + 1))
    if (!v4) return null
    const high = ((v4[0] << 8) | v4[1]).toString(16)
    const low = ((v4[2] << 8) | v4[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const parts = text.split('::')
  if (parts.length > 2) return null
  let groups
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(':') : []
    const right = parts[1] ? parts[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...new Array(missing).fill('0'), ...right]
  } else {
    groups = text.split(':')
  }
  if (groups.length !== 8) return null
  const bytes = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const value = Number.parseInt(group, 16)
    bytes.push((value >> 8) & 0xff, value & 0xff)
  }
  return bytes
}

/** IPv4 是否属于回环/内网/link-local/multicast/reserved 等不可公网直连段。 */
function isBlockedIPv4(octets) {
  const [a, b, c] = octets
  if (a === 0) return true // 0.0.0.0/8 “this network”
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local（含云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // 192.0.0.0/24 + TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay anycast
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast 224/4 + reserved 240/4
  return false
}

function isBlockedIPv6(bytes) {
  const first12Zero = bytes.slice(0, 12).every((value) => value === 0)
  if (first12Zero) return true // ::/128、::1/128、已废弃的 IPv4-compatible ::/96
  // IPv4-mapped ::ffff:0:0/96：按内嵌 IPv4 判定
  if (bytes.slice(0, 10).every((value) => value === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIPv4(bytes.slice(12))
  }
  // NAT64 64:ff9b::/96（可把流量转给内嵌 IPv4，一律拒绝）
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return true
  // 100::/64 discard-only
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x00) return true
  // Teredo 2001::/32、ORCHID 2001:10/20/30、文档 2001:db8::/32、6to4 2002::/16
  if (bytes[0] === 0x20 && bytes[1] === 0x01) {
    if (bytes[2] === 0x00) return true
    if (bytes[2] === 0x0d && bytes[3] === 0xb8) return true
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true
  // 唯一本地 fc00::/7
  if ((bytes[0] & 0xfe) === 0xfc) return true
  // link-local fe80::/10 与已废弃的 site-local fec0::/10
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) !== 0x00) return true
  // multicast ff00::/8
  if (bytes[0] === 0xff) return true
  return false
}

/**
 * 地址是否属于不可抓取的保留段（只对 IP 字面量有意义；非 IP 返回 false）。
 * @param {string} address IPv4 或 IPv6
 */
export function isPrivateAddress(address) {
  const text = String(address == null ? '' : address).trim().replace(/^\[|\]$/g, '')
  const family = isIP(text)
  if (family === 4) {
    const octets = parseIPv4(text)
    return !octets || isBlockedIPv4(octets)
  }
  if (family === 6) {
    const bytes = parseIPv6(text)
    return !bytes || isBlockedIPv6(bytes)
  }
  return false
}

/** 主机名是否明显的本机名（DNS 之外再加一层，避免解析器被改到回环）。 */
function isLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '')
  return host === 'localhost' || host.endsWith('.localhost')
}

/** 去掉 URL 主机里的 IPv6 方括号与尾点。 */
function normalizeHost(hostname) {
  return String(hostname || '').trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

/**
 * 校验一个待抓取 URL：协议必须是 http(s)，主机解析出的所有 IP 都必须可公网直连。
 *
 * @param {string} value
 * @param {{allowPrivate?: boolean, lookupImpl?: Function}} [options]
 * @returns {Promise<{ok: true} | {ok: false, error: 'url'|'blocked'|'network', message?: string}>}
 */
export async function resolveFetchTarget(value, { allowPrivate = false, lookupImpl = dnsLookup } = {}) {
  if (!isHttpUrl(value)) return { ok: false, error: 'url' }
  if (allowPrivate) return { ok: true }
  const parsed = new URL(String(value).trim())
  const host = normalizeHost(parsed.hostname)
  if (!host) return { ok: false, error: 'url' }
  if (isIP(host)) {
    return isPrivateAddress(host) ? { ok: false, error: 'blocked' } : { ok: true }
  }
  if (isLocalHostname(host)) return { ok: false, error: 'blocked' }
  let records
  try {
    records = await lookupImpl(host, { all: true, verbatim: true })
  } catch (error) {
    return { ok: false, error: 'network', message: String(error && error.message ? error.message : error) }
  }
  const list = Array.isArray(records) ? records : [records]
  if (list.length === 0) return { ok: false, error: 'network', message: `无法解析主机 ${host}` }
  for (const record of list) {
    const address = typeof record === 'string' ? record : record && record.address
    if (!address || isIP(address) === 0 || isPrivateAddress(address)) return { ok: false, error: 'blocked' }
  }
  return { ok: true }
}

/**
 * 带逐跳重定向校验的请求（默认 GET）。
 *
 * 返回 `{ok:true, response, url}` 或 `{ok:false, error, status?, message?}`；
 * 网络层异常（连接失败/超时中止）原样抛出，由调用方按自己的 timeout 口径归类。
 *
 * @param {string} url
 * @param {{allowPrivate?: boolean, lookupImpl?: Function, fetchImpl?: Function, maxRedirects?: number, signal?: AbortSignal, headers?: Record<string,string>, method?: string, body?: any}} [options]
 */
export async function fetchWithRedirectGuard(url, options = {}) {
  const {
    allowPrivate = allowPrivateFetch(),
    lookupImpl = dnsLookup,
    fetchImpl = fetch,
    maxRedirects = MAX_REDIRECTS,
    signal,
    headers,
    method = 'GET',
    body,
  } = options
  if (!isHttpUrl(url)) return { ok: false, error: 'url' }
  let current = String(url).trim()
  let currentMethod = String(method || 'GET').toUpperCase()
  let currentBody = body
  for (let hop = 0; ; hop += 1) {
    const target = await resolveFetchTarget(current, { allowPrivate, lookupImpl })
    if (!target.ok) return target
    const response = await fetchImpl(current, {
      method: currentMethod,
      redirect: 'manual',
      headers,
      body: currentBody,
      signal,
    })
    if (!REDIRECT_STATUSES.has(response.status)) return { ok: true, response, url: current }
    const location = response.headers.get('location')
    if (!location) return { ok: false, error: 'http', status: response.status }
    if (hop >= maxRedirects) {
      try {
        await response.body?.cancel?.()
      } catch {
        /* 已消费/无 body */
      }
      return { ok: false, error: 'redirect', status: response.status }
    }
    let next
    try {
      next = new URL(location, current).toString()
    } catch {
      return { ok: false, error: 'url' }
    }
    try {
      await response.body?.cancel?.()
    } catch {
      /* 已消费/无 body */
    }
    // 303 与「301/302 的非 GET/HEAD 请求」按 HTTP 语义改用 GET；307/308 保留原方法。
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && currentMethod !== 'GET' && currentMethod !== 'HEAD')
    ) {
      currentMethod = 'GET'
      currentBody = undefined
    }
    current = next
  }
}
