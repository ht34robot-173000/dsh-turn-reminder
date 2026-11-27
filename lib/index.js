/**
 * dsh-turn-reminder — Host 半边。
 *
 * 作用：数一数「当前会话里用户提问了几次」，到了阈值就让 Client 半边弹窗提醒
 * 去开新会话（会话越长，单次请求 token 越多，越容易被上游 429）。
 *
 * 计数口径（v2）：
 *   - 按 **sessionId 独立计数**，会话之间互不影响；
 *   - **每个会话的第一个提问不计入**：它只是把话题开起来，还没开始滚雪球。
 *     实现方式是"第一次见到该会话时只登记、不 +1"，并保留 0 值占位，这样重启后
 *     仍然知道"这个会话的首问已经免掉了"，不会把首问再送一次。
 *
 * 状态落盘：enabled / threshold / counts / dismissed 一起写进
 * `<DSH_HOME>/turn-reminder.json`，重启后计数接着走。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'turn-reminder'
export const inject = ['webServer']

const STATE_PATH = '/api/turn-reminder/state'
const SETTINGS_PATH = '/api/turn-reminder/settings'
const DISMISS_PATH = '/api/turn-reminder/dismiss'
const RESET_PATH = '/api/turn-reminder/reset'

/** 阈值范围：太小老弹，太大没意义。
 *
 * 默认 50 是实测定的：翻遍 61 个会话的 tokenUsage 投影，上下文在 ~250k(中位)/
 * 466k(p75)/622k(p90) 就饱和（压缩在压），并不随提问次数线性膨胀；而 20 次
 * 会命中 16% 的会话（还有 9 个会话在 20 次时点了"不再提醒"）。50 次只命中约 5%。
 */
function clampThreshold(value, fallback = 50) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(200, Math.max(3, n))
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  if (!server || typeof server.register !== 'function') {
    logger.warn('turn-reminder: webServer 服务不可用，插件未激活')
    return
  }

  /** 可持久化的开关与阈值（默认 50：见 clampThreshold 上方的实测说明） */
  const settings = { enabled: true, threshold: 50 }
  if (config && typeof config === 'object') {
    if (typeof config.enabled === 'boolean') settings.enabled = config.enabled
    if (config.threshold !== undefined) settings.threshold = clampThreshold(config.threshold)
  }

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const stateFile = path.join(dshHome, 'turn-reminder.json')

  /**
   * sessionId -> 已计入的提问次数。
   *
   * 「键存在且值为 0」表示该会话已经见过首问、但还没累计；
   * 「键不存在」表示从没见过。两者语义不同，所以加载时不能按 n > 0 过滤 0。
   */
  const counts = new Map()
  /** sessionId -> 上次「不再提醒」时的次数（再涨一个阈值会重新提醒） */
  const dismissed = new Map()

  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    if (typeof raw.enabled === 'boolean') settings.enabled = raw.enabled
    if (raw.threshold !== undefined) settings.threshold = clampThreshold(raw.threshold, settings.threshold)
    if (raw.counts && typeof raw.counts === 'object' && !Array.isArray(raw.counts)) {
      for (const [id, value] of Object.entries(raw.counts)) {
        const n = Math.floor(Number(value))
        if (id && Number.isFinite(n) && n >= 0) counts.set(id, n)
      }
    }
    if (raw.dismissed && typeof raw.dismissed === 'object' && !Array.isArray(raw.dismissed)) {
      for (const [id, value] of Object.entries(raw.dismissed)) {
        const n = Math.floor(Number(value))
        if (id && Number.isFinite(n) && n >= 0) dismissed.set(id, n)
      }
    }
  } catch {
    /* 首次运行没有这个文件，正常 */
  }

  /** 落盘：设置 + 计数 + dismiss 一起写；计数变动频繁，用 300ms 防抖 */
  let flushTimer
  const writeState = () => {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
      fs.writeFileSync(stateFile, JSON.stringify({
        enabled: settings.enabled,
        threshold: settings.threshold,
        counts: Object.fromEntries(counts),
        dismissed: Object.fromEntries(dismissed),
        updatedAt: new Date().toISOString(),
      }, null, 2), 'utf8')
    } catch (error) {
      logger.warn(`turn-reminder: 保存状态失败 ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const persist = () => {
    if (flushTimer !== undefined) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      writeState()
    }, 300)
    if (typeof flushTimer.unref === 'function') flushTimer.unref()
  }
  const flushNow = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    writeState()
  }

  // ---- 计数：一条用户提问被认领进本轮 = 一次提问 ----
  ctx.on('agent/inbox/claimed', (payload) => {
    try {
      const sessionId = String(payload?.agent?.id ?? '')
      if (!sessionId) return
      const seen = counts.get(sessionId)
      if (seen === undefined) {
        // 该会话的第一次提问：只登记，不计入。
        counts.set(sessionId, 0)
        persist()
        return
      }
      counts.set(sessionId, seen + 1)
      persist()
    } catch {
      /* 计数失败不能影响主流程 */
    }
  })

  const snapshot = (sessionId) => {
    const id = String(sessionId ?? '')
    const count = counts.get(id) ?? 0
    const dismissedUpTo = dismissed.get(id) ?? 0
    return {
      enabled: settings.enabled,
      threshold: settings.threshold,
      count,
      dismissedUpTo,
      // 首问已免计，所以 count 从 0 起算；到阈值仍会提醒
      show: settings.enabled && settings.threshold > 0
        && count >= settings.threshold
        && count - dismissedUpTo >= settings.threshold,
    }
  }

  const sendJson = (res, status, body) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  /** 最小 CSRF 防护：带 Origin 的请求必须同源 */
  const trusted = (req) => {
    const origin = req.headers.origin
    if (origin === undefined) return true
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }

  const readJson = (req) => new Promise((resolve) => {
    let body = ''
    let tooBig = false
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 65536) {
        tooBig = true
        req.destroy()
      }
    })
    req.on('end', () => {
      if (tooBig) return resolve({})
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })

  const routes = [
    server.register({
      kind: 'exact',
      path: STATE_PATH,
      handler: (req, res) => {
        if (!trusted(req)) return sendJson(res, 403, { error: 'forbidden' })
        const url = new URL(req.url ?? '/', 'http://localhost')
        sendJson(res, 200, snapshot(url.searchParams.get('sessionId')))
      },
    }),
    server.register({
      kind: 'exact',
      path: SETTINGS_PATH,
      handler: (req, res) => {
        if (!trusted(req)) return sendJson(res, 403, { error: 'forbidden' })
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
        void readJson(req).then((patch) => {
          if (typeof patch.enabled === 'boolean') settings.enabled = patch.enabled
          if (patch.threshold !== undefined) settings.threshold = clampThreshold(patch.threshold, settings.threshold)
          flushNow()
          logger.info(`turn-reminder: 设置已更新 enabled=${settings.enabled} threshold=${settings.threshold}`)
          sendJson(res, 200, { enabled: settings.enabled, threshold: settings.threshold })
        })
      },
    }),
    server.register({
      kind: 'exact',
      path: DISMISS_PATH,
      handler: (req, res) => {
        if (!trusted(req)) return sendJson(res, 403, { error: 'forbidden' })
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
        void readJson(req).then((body) => {
          const id = String(body.sessionId ?? '')
          if (!id) return sendJson(res, 400, { error: 'sessionId' })
          dismissed.set(id, counts.get(id) ?? 0)
          persist()
          sendJson(res, 200, snapshot(id))
        })
      },
    }),
    server.register({
      kind: 'exact',
      path: RESET_PATH,
      handler: (req, res) => {
        if (!trusted(req)) return sendJson(res, 403, { error: 'forbidden' })
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method' })
        void readJson(req).then((body) => {
          const id = String(body.sessionId ?? '')
          if (!id) return sendJson(res, 400, { error: 'sessionId' })
          // 清零后保留键：该会话仍算"首问已用过"，清零不会把首问的免计再送一次
          counts.set(id, 0)
          dismissed.delete(id)
          flushNow()
          sendJson(res, 200, snapshot(id))
        })
      },
    }),
  ]

  ctx.effect(() => () => {
    for (const dispose of routes) {
      try {
        dispose()
      } catch {
        /* 忽略卸载期异常 */
      }
    }
    try {
      flushNow()
    } catch {
      /* 关闭期写盘失败不阻塞退出 */
    }
  }, 'turn-reminder: routes')

  logger.info(`turn-reminder: 已启用（每 ${settings.threshold} 次提问提醒一次，首问免计，当前 ${settings.enabled ? '开' : '关'}）`)
}
