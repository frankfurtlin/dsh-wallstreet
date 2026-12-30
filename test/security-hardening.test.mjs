/**
 * 安全加固回归：URL 协议白名单、抓取 SSRF、写 POST 限流。
 *
 * 全部离线：本地 HTTP 服务只绑 127.0.0.1，不访问真实上游；限流用注入的假时钟。
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const DIR = mkdtempSync(join(tmpdir(), 'dsh-wallstreet-sec-'))
process.env.DSH_WALLSTREET_DATA = DIR
process.env.DSH_WALLSTREET_HUB_DB = join(DIR, 'hub.db')
process.env.DSH_WALLSTREET_SETTINGS_FILE = join(DIR, 'hub-settings.json')
// 默认必须是拒绝内网/回环；需要本机服务当桩的用例自己临时打开。
delete process.env.DSH_WALLSTREET_ALLOW_PRIVATE_FETCH

const urlGuard = await import('../lib/hub/url-guard.js')
const schema = await import('../lib/hub/schema.js')
const store = await import('../lib/hub/store.js')
const upstream = await import('../lib/hub/upstream.js')
const { createSlidingWindowLimiter } = await import('../lib/ratelimit.js')
const { createHandler, createPostRateLimiter, EXPENSIVE_RATE_LIMIT, WRITE_RATE_LIMIT } = await import('../lib/index.js')

const ARTICLE_HTML =
  '<html><head><title>安全测试页</title></head><body><p>这是一段足够长的正文，用来验证显式放行后仍能正常抓取文章。</p></body></html>'

let articleServer = null
let articleBase = ''
let articleHits = 0

before(async () => {
  articleServer = createServer((req, res) => {
    articleHits += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(ARTICLE_HTML)
  })
  await new Promise((resolve) => articleServer.listen(0, '127.0.0.1', resolve))
  articleBase = `http://127.0.0.1:${articleServer.address().port}`
})

after(async () => {
  if (articleServer) {
    if (typeof articleServer.closeAllConnections === 'function') articleServer.closeAllConnections()
    await new Promise((resolve) => articleServer.close(resolve))
  }
  store.closeStore()
  rmSync(DIR, { recursive: true, force: true })
})

/* ============================ URL 协议白名单 ============================ */
test('isHttpUrl/safeHttpUrl：只接受 http/https，其它 scheme 与相对路径丢弃', () => {
  for (const ok of ['http://example.com/a', 'https://example.com/a', ' HTTPS://example.com/x ']) {
    assert.equal(urlGuard.isHttpUrl(ok), true, `应接受 ${ok}`)
    assert.equal(urlGuard.safeHttpUrl(ok), ok.trim())
  }
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com/a',
    'mailto:a@b.com',
    '//example.com/a',
    '/relative',
    'https://',
  ]) {
    assert.equal(urlGuard.isHttpUrl(bad), false, `应拒绝 ${JSON.stringify(bad)}`)
    assert.equal(urlGuard.safeHttpUrl(bad), '')
  }
})

test('makeItem：非 http(s) URL 不入库，http(s) 保持原样', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://e.com/a', ''])
    assert.equal(schema.makeItem({ title: '标题', url: bad }, { id: 's' }).url, '')
  const kept = schema.makeItem({ title: '标题', url: ' https://example.com/a ' }, { id: 's' })
  assert.equal(kept.url, 'https://example.com/a')
})

test('store：写入与读取都过滤非 http(s) URL（含事件来源列表）', () => {
  store.openStore()
  const ts = Date.UTC(2025, 4, 12, 4, 0, 0)
  store.insertItems([
    { id: 'sec-bad', ts, source: 's', kind: 'flash', title: 'bad', url: 'javascript:alert(1)' },
    { id: 'sec-ok', ts, source: 's', kind: 'flash', title: 'ok', url: 'https://example.com/ok' },
  ])
  const [bad, ok] = store.getItems(['sec-bad', 'sec-ok'])
  assert.equal(bad.url, '')
  assert.equal(ok.url, 'https://example.com/ok')

  store.upsertEvent({
    id: 'ev-sec',
    ts,
    lastTs: ts,
    title: '事件',
    summary: '',
    url: 'javascript:alert(2)',
    kind: 'flash',
    sources: [
      { source: 's', label: 'S', title: '脚本', url: 'javascript:alert(3)', ts },
      { source: 's', label: 'S', title: '正常', url: 'https://example.com/n', ts },
    ],
  })
  const event = store.getEvent('ev-sec')
  assert.equal(event.url, '')
  assert.equal(event.sources[0].url, '')
  assert.equal(event.sources[1].url, 'https://example.com/n')
})

test('client.js：外部链接渲染统一走协议白名单，没有裸 href', () => {
  const client = readFileSync(fileURLToPath(new URL('../client.js', import.meta.url)), 'utf8')
  assert.match(client, /function safeExternalUrl\(value\)/)
  assert.match(client, /function ExternalLink\(props\)/)
  assert.doesNotMatch(client, /href:\s*(item|event|source|view)\.(url|link)/)
  assert.doesNotMatch(client, /href:\s*[^,\n]*\|\|\s*"#"/)
  assert.doesNotMatch(client, /window\.open\(body\.authorizeUrl/)
  const hrefLines = client.split('\n').filter((line) => /\bhref:/.test(line))
  assert.ok(hrefLines.length > 0)
  for (const line of hrefLines) {
    assert.match(
      line,
      /href:\s*(href|safeExternalUrl\(event\.url\))/,
      `href 必须来自 safeExternalUrl 的结果：${line.trim()}`,
    )
  }

  // 直接抽函数体验证行为：不依赖 React/DOM，只看 scheme 白名单本身。
  const helper = client.match(/function safeExternalUrl\(value\) \{[\s\S]*?\n    \}/)
  assert.ok(helper, '应能抽出 safeExternalUrl 实现')
  const safeExternalUrl = new Function(`return (${helper[0]})`)()
  assert.equal(safeExternalUrl('https://example.com/a'), 'https://example.com/a')
  assert.equal(safeExternalUrl(' http://example.com/a '), 'http://example.com/a')
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.com/a', '', '//example.com/a', '/x']) {
    assert.equal(safeExternalUrl(bad), '', `应拒绝 ${JSON.stringify(bad)}`)
  }
})

/* ============================== SSRF 防护 ============================== */

test('isPrivateAddress：回环/内网/link-local/multicast/reserved 与非公网 IPv6 都拒绝', () => {
  const blocked = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '192.0.2.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '2001:db8::1',
    '64:ff9b::7f00:1',
    '2002::1',
  ]
  for (const address of blocked) assert.equal(urlGuard.isPrivateAddress(address), true, `${address} 应被拒绝`)

  for (const address of [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.32.0.1',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(urlGuard.isPrivateAddress(address), false, `${address} 是公网地址`)
  }
})

test('allowPrivateFetch：只认显式真值，默认关闭', () => {
  assert.equal(urlGuard.allowPrivateFetch({}), false)
  assert.equal(urlGuard.allowPrivateFetch({ DSH_WALLSTREET_ALLOW_PRIVATE_FETCH: '0' }), false)
  assert.equal(urlGuard.allowPrivateFetch({ DSH_WALLSTREET_ALLOW_PRIVATE_FETCH: 'off' }), false)
  for (const value of ['1', 'true', 'TRUE', 'yes', 'on', ' on ']) {
    assert.equal(urlGuard.allowPrivateFetch({ DSH_WALLSTREET_ALLOW_PRIVATE_FETCH: value }), true)
  }
})

test('resolveFetchTarget：字面量 IP / DNS 任一私网地址 / localhost 一律拒绝', async () => {
  assert.deepEqual(await urlGuard.resolveFetchTarget('http://127.0.0.1/'), { ok: false, error: 'blocked' })
  assert.deepEqual(await urlGuard.resolveFetchTarget('http://[::1]/'), { ok: false, error: 'blocked' })
  assert.deepEqual(await urlGuard.resolveFetchTarget('http://localhost/'), { ok: false, error: 'blocked' })
  assert.deepEqual(await urlGuard.resolveFetchTarget('https://sub.localhost/'), { ok: false, error: 'blocked' })
  assert.deepEqual(await urlGuard.resolveFetchTarget('javascript:alert(1)'), { ok: false, error: 'url' })

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]
  assert.deepEqual(await urlGuard.resolveFetchTarget('https://example.com/a', { lookupImpl: publicLookup }), { ok: true })

  const privateLookup = async () => [{ address: '10.1.2.3', family: 4 }]
  assert.deepEqual(await urlGuard.resolveFetchTarget('https://evil.example/a', { lookupImpl: privateLookup }), {
    ok: false,
    error: 'blocked',
  })

  const mixedLookup = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]
  assert.deepEqual(await urlGuard.resolveFetchTarget('https://mixed.example/a', { lookupImpl: mixedLookup }), {
    ok: false,
    error: 'blocked',
  })

  const failingLookup = async () => {
    throw new Error('dns down')
  }
  const failure = await urlGuard.resolveFetchTarget('https://example.com/a', { lookupImpl: failingLookup })
  assert.equal(failure.ok, false)
  assert.equal(failure.error, 'network')

  assert.deepEqual(
    await urlGuard.resolveFetchTarget('http://10.0.0.1/a', { allowPrivate: true }),
    { ok: true },
  )
})

test('fetchWithRedirectGuard：首跳公开、重定向到回环/内网时立即拒绝且不发起第二跳', async () => {
  const calls = []
  const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }]
  const fetchImpl = async (url) => {
    calls.push(url)
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } })
    return new Response('never', { status: 200 })
  }
  const result = await urlGuard.fetchWithRedirectGuard('https://public.example/a', { lookupImpl, fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'blocked')
  assert.deepEqual(calls, ['https://public.example/a'])
})

test('fetchWithRedirectGuard：重定向到私网主机名下同样拦截；非法协议重定向返回 url', async () => {
  const lookupImpl = async (host) =>
    host === 'internal.example' ? [{ address: '10.0.0.8', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]
  const calls = []
  const toPrivate = async (url) => {
    calls.push(url)
    return new Response(null, { status: 307, headers: { location: 'https://internal.example/x' } })
  }
  const blocked = await urlGuard.fetchWithRedirectGuard('https://public.example/a', { lookupImpl, fetchImpl: toPrivate })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error, 'blocked')
  assert.equal(calls.length, 1)

  const toScript = async () => new Response(null, { status: 302, headers: { location: 'javascript:alert(1)' } })
  const bad = await urlGuard.fetchWithRedirectGuard('https://public.example/a', { lookupImpl, fetchImpl: toScript })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'url')
})

test('fetchWithRedirectGuard：公开重定向正常跟随；超过 5 跳返回 redirect', async () => {
  const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }]
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (calls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://other.example/b' } })
    return new Response('ok', { status: 200, headers: { 'content-type': 'text/html' } })
  }
  const followed = await urlGuard.fetchWithRedirectGuard('https://public.example/a', { lookupImpl, fetchImpl })
  assert.equal(followed.ok, true)
  assert.equal(followed.url, 'https://other.example/b')
  assert.equal(calls.length, 2)

  const looping = async () => new Response(null, { status: 302, headers: { location: 'https://public.example/next' } })
  const limited = await urlGuard.fetchWithRedirectGuard('https://public.example/a', {
    lookupImpl,
    fetchImpl: looping,
  })
  assert.equal(limited.ok, false)
  assert.equal(limited.error, 'redirect')
})


/* ============================== 上游抓取 ============================== */

test('upstream.js：默认拒绝回环上游；显式放行后 fetchText 才能请求本地测试服务', async () => {
  delete process.env.DSH_WALLSTREET_ALLOW_PRIVATE_FETCH
  const beforeHits = articleHits
  await assert.rejects(
    () => upstream.fetchJson(`${articleBase}/json`, { label: '测试源', retries: 0 }),
    (error) => error && error.code === 'blocked',
  )
  assert.equal(articleHits, beforeHits, '被拒绝的目标不应发起请求')

  process.env.DSH_WALLSTREET_ALLOW_PRIVATE_FETCH = '1'
  try {
    const text = await upstream.fetchText(`${articleBase}/article`, { label: '测试源' })
    assert.match(text, /安全测试页/)
  } finally {
    delete process.env.DSH_WALLSTREET_ALLOW_PRIVATE_FETCH
  }
})

/* ================================ 限流 ================================ */

test('createSlidingWindowLimiter：滑动窗口内超限拒绝，窗口过后恢复', () => {
  let now = 0
  const limiter = createSlidingWindowLimiter({ limit: 2, windowMs: 1000, now: () => now })
  assert.equal(limiter.allow(), true)
  assert.equal(limiter.allow(), true)
  assert.equal(limiter.allow(), false)
  now = 999
  assert.equal(limiter.allow(), false)
  now = 1000
  assert.equal(limiter.allow(), true)
  assert.equal(limiter.allow(), true)
  assert.equal(limiter.allow(), false)
})

test('createPostRateLimiter：抓取/模型类 POST 6 次/分钟、通用写 30 次/分钟', () => {
  let now = 0
  const limiter = createPostRateLimiter({ now: () => now })
  for (let i = 0; i < EXPENSIVE_RATE_LIMIT; i += 1) {
    assert.equal(limiter.allow('/wallstreet/api/hub/sync').ok, true)
  }
  const overCostly = limiter.allow('/wallstreet/api/hub/sync')
  assert.equal(overCostly.ok, false)
  assert.equal(overCostly.scope, 'expensive')
  // 通用写也被同一窗口累计，但上限更高
  assert.equal(limiter.allow('/wallstreet/api/hub/config').ok, true)
  now = 60_000
  assert.equal(limiter.allow('/wallstreet/api/hub/sync').ok, true)

  const general = createPostRateLimiter({ now: () => now })
  for (let i = 0; i < WRITE_RATE_LIMIT; i += 1) {
    assert.equal(general.allow('/wallstreet/api/hub/config').ok, true, `第 ${i + 1} 次应放行`)
  }
  assert.equal(general.allow('/wallstreet/api/hub/config').ok, false)
  assert.equal(general.allow('/wallstreet/api/overview').ok, true, '只读路径不经 POST 限流')
})

test('createHandler：重复 POST /hub/summarize 超过阈值返回 429', async () => {
  const ctx = {
    get(key) {
      if (key === 'connection') return { requestRejection: () => undefined }
      return undefined
    },
  }
  const handler = createHandler(ctx)
  async function post() {
    const req = Readable.from([])
    req.method = 'POST'
    req.url = '/wallstreet/api/hub/summarize'
    let settle
    const done = new Promise((resolve) => {
      settle = resolve
    })
    const res = {
      headersSent: false,
      status: 0,
      body: '',
      ended: false,
      writeHead(status) {
        this.status = status
        this.headersSent = true
      },
      end(chunk) {
        if (chunk !== undefined) this.body = String(chunk)
        this.ended = true
        settle(this)
      },
    }
    handler(req, res)
    return done
  }
  for (let i = 0; i < EXPENSIVE_RATE_LIMIT; i += 1) {
    const res = await post()
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.body).ok, false)
  }
  const limited = await post()
  assert.equal(limited.status, 429)
  assert.match(JSON.parse(limited.body).error, /操作太频繁/)
})
