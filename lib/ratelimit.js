/**
 * dsh-wallstreet —— 进程内滑动窗口限流
 *
 * 单用户、单进程插件的最小限流工具：每个 key 只保留窗口内的命中时间戳，
 * 超过上限就拒绝。重启即清零（与 /ask 原有内存计数语义一致）。
 * `now` 可注入，单测用假时钟验证窗口滑动，不依赖真实等待。
 */
export function createSlidingWindowLimiter({ limit, windowMs, now = () => Date.now() } = {}) {
  const max = Math.max(1, Math.floor(Number(limit) || 0))
  const span = Math.max(1, Number(windowMs) || 0)
  const clock = typeof now === 'function' ? now : () => Date.now()
  const buckets = new Map()

  function allow(key = '') {
    const at = Number(clock()) || 0
    const name = String(key)
    let hits = buckets.get(name)
    if (!hits) {
      hits = []
      buckets.set(name, hits)
    }
    while (hits.length > 0 && at - hits[0] >= span) hits.shift()
    if (hits.length >= max) return false
    hits.push(at)
    return true
  }

  function reset() {
    buckets.clear()
  }

  return { allow, reset, limit: max, windowMs: span }
}
