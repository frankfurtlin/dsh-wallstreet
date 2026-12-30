/**
 * lib/index.js —— DSH 登录闸门单测（fail-closed）
 *
 * 只驱动导出的 rejectUnprivileged(ctx, req, res)：fake ctx/req/res，不启动 DSH、
 * 不碰数据库、不访问网络。覆盖 DSH ≤0.3 的 requestRejection 与 0.4+ 的
 * isTrustedRequest + connection:authentication.authenticate 两代接口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const { rejectUnprivileged } = await import('../lib/index.js')

function makeRes(headersSent = false) {
  return {
    headersSent,
    status: undefined,
    body: '',
    ended: false,
    writeHead(status) {
      this.status = status
    },
    end(chunk) {
      this.ended = true
      if (chunk !== undefined) this.body = String(chunk)
    },
  }
}

/** 每个请求新建 req，模拟真实处理器“每次请求都调一次闸门”。 */
function gate(ctx, req = { url: '/wallstreet/api/overview' }) {
  const res = makeRes()
  const blocked = rejectUnprivileged(ctx, req, res)
  return { blocked, res }
}

function makeCtx({ connection, auth, get } = {}) {
  const lookups = []
  return {
    lookups,
    get(key, optional) {
      lookups.push([key, optional])
      if (get) return get(key)
      if (key === 'connection') return connection
      if (key === 'connection:authentication') return auth
      return undefined
    },
  }
}

const legacy = (requestRejection) => ({ requestRejection })
const modern = ({ trusted = true, requestRejection } = {}) => ({
  isTrustedRequest: () => trusted,
  ...(requestRejection ? { requestRejection } : {}),
})
const authReturning = (admission) => {
  const calls = []
  return {
    calls,
    authenticate(req) {
      calls.push(req)
      return admission
    },
  }
}

// —— DSH ≤0.3：requestRejection ——

test('0.3：requestRejection 返回 401/403/503 时拒绝并保留状态码', () => {
  for (const status of [401, 403, 503]) {
    const req = { url: '/wallstreet/api/overview' }
    let seen = null
    const ctx = makeCtx({ connection: legacy((r) => ((seen = r), status)) })
    const { blocked, res } = gate(ctx, req)
    assert.equal(blocked, true)
    assert.equal(res.status, status)
    assert.notEqual(res.body, '')
    assert.equal(seen, req)
  }
})

test('0.3：requestRejection 返回 undefined 时放行且不写响应', () => {
  const ctx = makeCtx({ connection: legacy(() => undefined) })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, false)
  assert.equal(res.status, undefined)
  assert.equal(res.ended, false)
})

test('0.3：requestRejection 抛错 → 401', () => {
  const ctx = makeCtx({
    connection: {
      requestRejection() {
        throw new Error('boom')
      },
    },
  })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 401)
})

test('0.3 优先于 0.4：同时存在 requestRejection 与 isTrustedRequest 时走旧路径', () => {
  const ctx = makeCtx({
    connection: { requestRejection: () => undefined, isTrustedRequest: () => false },
  })
  const { blocked } = gate(ctx)
  assert.equal(blocked, false)
})

// —— DSH 0.4+：isTrustedRequest + authenticate ——

test('0.4：可信且 authenticate 返回 { peer } 时放行', () => {
  const req = { url: '/wallstreet/api/overview' }
  const auth = authReturning({ peer: { id: 'local-user' } })
  let trustedReq = null
  const connection = {
    isTrustedRequest(r) {
      trustedReq = r
      return true
    },
  }
  const ctx = makeCtx({ connection, auth })
  const { blocked, res } = gate(ctx, req)
  assert.equal(blocked, false)
  assert.equal(res.status, undefined)
  assert.equal(res.ended, false)
  assert.equal(trustedReq, req)
  assert.deepEqual(auth.calls, [req])
})

test('0.4：不可信 → 403，且不调用 authenticate', () => {
  const auth = authReturning({ peer: {} })
  const ctx = makeCtx({ connection: modern({ trusted: false }), auth })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 403)
  assert.equal(auth.calls.length, 0)
})

test('0.4：isTrustedRequest 必须严格 === true，其它真值都按不可信处理', () => {
  for (const value of [1, 'true', {}, [], null, undefined, false]) {
    const ctx = makeCtx({
      connection: { isTrustedRequest: () => value },
      auth: authReturning({ peer: {} }),
    })
    const { blocked, res } = gate(ctx)
    assert.equal(blocked, true, `isTrustedRequest()=${String(value)} 不应放行`)
    assert.equal(res.status, 403)
  }
})

test('0.4：isTrustedRequest 抛错 → 401', () => {
  const ctx = makeCtx({
    connection: {
      isTrustedRequest() {
        throw new Error('boom')
      },
    },
    auth: authReturning({ peer: {} }),
  })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 401)
})

test('0.4：只有 connection.admit、没有 isTrustedRequest → 401（admit 不再是版本标记）', () => {
  const ctx = makeCtx({
    connection: {
      admit() {
        return { peer: {} }
      },
    },
    auth: authReturning({ peer: {} }),
  })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 401)
})

test('connection 缺失或为空 → 401', () => {
  for (const connection of [undefined, null, false, {}]) {
    const ctx = makeCtx({ connection, auth: authReturning({ peer: {} }) })
    const { blocked, res } = gate(ctx)
    assert.equal(blocked, true)
    assert.equal(res.status, 401)
  }
})

test('0.4：缺 connection:authentication 服务 → 401', () => {
  for (const auth of [undefined, null, false, {}, { authenticate: 'nope' }]) {
    const ctx = makeCtx({ connection: modern(), auth })
    const { blocked, res } = gate(ctx)
    assert.equal(blocked, true)
    assert.equal(res.status, 401)
  }
})

test('0.4：authenticate 抛错 → 401', () => {
  const auth = {
    authenticate() {
      throw new Error('boom')
    },
  }
  const ctx = makeCtx({ connection: modern(), auth })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 401)
})

test('0.4：authenticate 返回未知形状（undefined/null/{}/Promise/非对象）→ 401', () => {
  const rejected = [
    undefined,
    null,
    {},
    Promise.resolve({ peer: {} }),
    'ok',
    true,
    42,
    [],
    () => ({ peer: {} }),
    { rejection: '401' },
    { rejection: null },
  ]
  for (const admission of rejected) {
    const ctx = makeCtx({ connection: modern(), auth: authReturning(admission) })
    const { blocked, res } = gate(ctx)
    assert.equal(blocked, true, `admission=${String(admission)} 不应放行`)
    assert.equal(res.status, 401)
  }
})

test('0.4：数值 rejection 原样返回（401/403/503/429）', () => {
  for (const status of [401, 403, 503, 429]) {
    const ctx = makeCtx({ connection: modern(), auth: authReturning({ rejection: status }) })
    const { blocked, res } = gate(ctx)
    assert.equal(blocked, true)
    assert.equal(res.status, status)
  }
})

test('0.4：同时有数值 rejection 与 peer 时以 rejection 为准', () => {
  const ctx = makeCtx({
    connection: modern(),
    auth: authReturning({ rejection: 403, peer: { id: 'local-user' } }),
  })
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 403)
})

test('0.4：每请求惰性读取 connection:authentication（服务切换立即生效）', () => {
  let current = { authenticate: () => ({ rejection: 401 }) }
  const ctx = makeCtx({
    connection: modern(),
    get: (key) => (key === 'connection' ? modern() : key === 'connection:authentication' ? current : undefined),
  })
  const first = gate(ctx)
  assert.equal(first.blocked, true)
  assert.equal(first.res.status, 401)

  current = { authenticate: () => ({ peer: { id: 'local-user' } }) }
  assert.equal(gate(ctx).blocked, false)

  current = undefined
  const missing = gate(ctx)
  assert.equal(missing.blocked, true)
  assert.equal(missing.res.status, 401)

  const authLookups = ctx.lookups.filter(([key]) => key === 'connection:authentication')
  assert.equal(authLookups.length, 3)
  assert.ok(authLookups.every(([, optional]) => optional === false))
})

test('ctx.get 抛错 → 401', () => {
  const ctx = {
    get() {
      throw new Error('boom')
    },
  }
  const { blocked, res } = gate(ctx)
  assert.equal(blocked, true)
  assert.equal(res.status, 401)
})

test('响应头已发送时只结束响应，不重复写状态', () => {
  const res = makeRes(true)
  const blocked = rejectUnprivileged(makeCtx({ connection: legacy(() => 401) }), {}, res)
  assert.equal(blocked, true)
  assert.equal(res.status, undefined)
  assert.equal(res.ended, true)
})
