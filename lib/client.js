// dsh-turn-reminder — Client 半边（浏览器）v1.3.0
//
// 设计原则（都是踩出来的）：
//   ① **不用 <style> 标签，全部内联样式**。
//      早先版本把 CSS 字符串塞进 document.head，结果在插件宿主里根本不生效——
//      药丸退化成一行裸文字、弹窗变成左上角挤着的卡片、按钮没有底色。
//      内联样式绕开 shadow DOM / 样式隔离 / 加载时序整类问题。
//   ② **药丸用原生 DOM 挂到 slot 所在根节点**（body 或 shadow root）。
//      这样 position:fixed 不会被某个 transform 祖先当成相对容器，能真正贴视口；
//      顺带主题变量也能解析（变量定义在 app 根上，挂在 body 上就取不到）。
//   ③ **计数走 1 秒轮询**，页面重新可见时立刻拉一次；不用等 4 秒那种"半实时"。
//
// 药丸交互：拖动任意位置（钳在窗口内、记住坐标）、单击开关提醒、双击回默认位。

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: 'dsh-turn-reminder',
    factory: (require) => {
      'use strict'
      var module = { exports: {} }
      var exports = module.exports
      var React = require('react')

      var STATE_PATH = '/api/turn-reminder/state'
      var SETTINGS_PATH = '/api/turn-reminder/settings'
      var DISMISS_PATH = '/api/turn-reminder/dismiss'
      var RESET_PATH = '/api/turn-reminder/reset'
      var POLL_MS = 1000
      var POS_KEY = 'dsh-turn-reminder:pill-pos'

      // 主题令牌取不到时的兜底（浅色/深色都能看）
      var C = {
        bg: 'var(--dsw-alias-bg-overlay,#1f2227)',
        bg2: 'var(--dsw-alias-bg-layer-2,#24272d)',
        layer1: 'var(--dsw-alias-bg-layer-1,#2b2f36)',
        label: 'var(--dsw-alias-label-primary,#e9ebef)',
        label2: 'var(--dsw-alias-label-secondary,#a8adb6)',
        idle: 'var(--dsw-alias-state-idle-primary,#8b9099)',
        warn: 'var(--dsw-alias-state-warn-primary,#e0a13a)',
        border: 'var(--dsw-alias-border-l1,rgba(255,255,255,.14))',
        border2: 'var(--dsw-alias-border-l2,rgba(255,255,255,.24))',
        info: 'var(--dsw-alias-button-info-fill,#4176e6)',
      }

      // ---- 按会话隔离的状态 ----
      var stores = new Map()     // sessionId -> { data, error }
      var pending = new Set()
      var activeSessionId = ''
      var subscribers = new Set()
      var suppressClickUntil = 0

      var storeOf = function (id) {
        var found = stores.get(id)
        if (!found) { found = { data: null, error: '' }; stores.set(id, found) }
        return found
      }
      var emit = function () {
        subscribers.forEach(function (fn) {
          try { fn() } catch (e) { /* 单个订阅者出错不影响其他 */ }
        })
      }
      var useTick = function () {
        var pair = React.useState(0)
        React.useEffect(function () {
          var fn = function () { pair[1](function (n) { return n + 1 }) }
          subscribers.add(fn)
          return function () { subscribers.delete(fn) }
        }, [])
        return true
      }

      // ---- 位置记忆 ----
      var loadPos = function () {
        try {
          var raw = window.localStorage.getItem(POS_KEY)
          if (!raw) return null
          var p = JSON.parse(raw)
          if (p && typeof p.left === 'number' && typeof p.top === 'number') return p
        } catch (e) { /* 隐私模式 / 坏数据当没存过 */ }
        return null
      }
      var savePos = function (p) {
        try {
          if (p) window.localStorage.setItem(POS_KEY, JSON.stringify(p))
          else window.localStorage.removeItem(POS_KEY)
        } catch (e) { /* 存不了不挡功能 */ }
      }

      var fetchState = function (id) {
        if (!id || pending.has(id)) return
        pending.add(id)
        fetch(STATE_PATH + '?sessionId=' + encodeURIComponent(id), { cache: 'no-store' })
          .then(function (res) { return res.json() })
          .then(function (data) {
            var entry = storeOf(id)
            entry.data = data
            entry.error = ''
            emit()
          })
          .catch(function (error) {
            var entry = storeOf(id)
            entry.error = String(error && error.message ? error.message : error)
            emit()
          })
          .finally(function () { pending.delete(id) })
      }

      var postJson = function (path, body) {
        return fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        }).then(function (res) { return res.json() })
      }

      var usePolling = function (id) {
        React.useEffect(function () {
          if (!id) return undefined
          fetchState(id)
          var timer = setInterval(function () {
            if (!document.hidden) fetchState(id)
          }, POLL_MS)
          var onVisible = function () { if (!document.hidden) fetchState(id) }
          document.addEventListener('visibilitychange', onVisible)
          window.addEventListener('focus', onVisible)
          return function () {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
            window.removeEventListener('focus', onVisible)
          }
        }, [id])
      }

      // ---- 药丸：原生 DOM，挂在 slot 的根节点上 ----
      var pillEl = null
      var pillCtl = null

      var pillCss = function (extra) {
        return [
          'position:fixed',
          'z-index:2147482000',
          'display:inline-flex',
          'align-items:center',
          'gap:6px',
          'padding:4px 11px 4px 9px',
          'border-radius:999px',
          'box-sizing:border-box',
          'white-space:nowrap',
          'cursor:grab',
          'user-select:none',
          '-webkit-user-select:none',
          'touch-action:none',
          'font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif',
          'font-size:11.5px',
          'line-height:18px',
          'font-variant-numeric:tabular-nums',
          'box-shadow:0 2px 10px rgba(0,0,0,.28)',
          'transition:background .15s ease,color .15s ease,border-color .15s ease',
        ].join(';') + ';' + (extra || '')
      }

      var createPill = function (rootNode, sessionId) {
        if (pillEl && pillEl.parentNode) pillEl.parentNode.removeChild(pillEl)
        var el = document.createElement('div')
        el.setAttribute('data-turn-reminder', 'pill')
        var emoji = document.createElement('span')
        emoji.textContent = '🌱'
        emoji.style.cssText = 'font-size:12px;line-height:1'
        var label = document.createElement('span')
        label.textContent = '新会话提醒'
        var num = document.createElement('span')
        num.style.cssText = 'font-weight:600;font-size:12px'
        el.appendChild(emoji)
        el.appendChild(label)
        el.appendChild(num)

        var pos = loadPos()
        var applyPos = function (p) {
          if (p) {
            el.style.left = p.left + 'px'
            el.style.top = p.top + 'px'
            el.style.right = 'auto'
            el.style.bottom = 'auto'
          } else {
            el.style.left = 'auto'
            el.style.top = 'auto'
            el.style.right = '18px'
            el.style.bottom = '104px'
          }
        }

        var st = {
          enabled: true, count: 0, threshold: 50, near: false,
          bg: C.bg2, fg: C.label2, bd: C.border,
        }
        var paint = function () {
          el.style.cssText = pillCss(
            applyPosText() +
            'color:' + st.fg + ';' +
            'background:' + st.bg + ';' +
            'border:1px solid ' + st.bd + ';'
          )
        }
        var applyPosText = function () {
          if (pos) return 'left:' + pos.left + 'px;top:' + pos.top + 'px;'
          return 'right:18px;bottom:104px;'
        }

        // ---- 拖动 ----
        var drag = null
        el.addEventListener('pointerdown', function (e) {
          if (e.button !== undefined && e.button !== 0) return
          var rect = el.getBoundingClientRect()
          drag = {
            id: e.pointerId,
            startX: e.clientX, startY: e.clientY,
            left: rect.left, top: rect.top,
            width: Math.max(el.offsetWidth, 60),
            height: Math.max(el.offsetHeight, 24),
            moved: false,
            last: { left: rect.left, top: rect.top },
          }
          el.style.cursor = 'grabbing'
          try { el.setPointerCapture(e.pointerId) } catch (err) { /* 老浏览器 */ }
          e.preventDefault()
        })
        el.addEventListener('pointermove', function (e) {
          if (!drag || drag.id !== e.pointerId) return
          var dx = e.clientX - drag.startX
          var dy = e.clientY - drag.startY
          if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return
          drag.moved = true
          var maxLeft = Math.max(0, window.innerWidth - drag.width - 2)
          var maxTop = Math.max(0, window.innerHeight - drag.height - 2)
          var next = {
            left: Math.min(Math.max(2, drag.left + dx), maxLeft),
            top: Math.min(Math.max(2, drag.top + dy), maxTop),
          }
          drag.last = next
          pos = next
          el.style.left = next.left + 'px'
          el.style.top = next.top + 'px'
          el.style.right = 'auto'
          el.style.bottom = 'auto'
        })
        var endDrag = function (e) {
          if (!drag) return
          if (e && drag.id !== undefined && e.pointerId !== drag.id) return
          var moved = drag.moved
          var last = drag.last
          drag = null
          el.style.cursor = 'grab'
          if (!moved) return
          suppressClickUntil = Date.now() + 250
          pos = last
          savePos(last)
        }
        el.addEventListener('pointerup', endDrag)
        el.addEventListener('pointercancel', endDrag)

        // ---- 点击 / 双击 ----
        el.addEventListener('click', function () {
          if (Date.now() < suppressClickUntil) return
          var next = !st.enabled
          postJson(SETTINGS_PATH, { enabled: next })
            .then(function (r) {
              st.enabled = r && typeof r.enabled === 'boolean' ? r.enabled : next
              refresh()
              paint()
            })
            .catch(function () { /* 网络失败保持原样 */ })
        })
        el.addEventListener('dblclick', function () {
          pos = null
          savePos(null)
          el.style.left = 'auto'
          el.style.top = 'auto'
          el.style.right = '18px'
          el.style.bottom = '104px'
        })

        // 窗口尺寸变化后把药丸拉回可视区
        var onResize = function () {
          if (!pos) return
          var w = Math.max(el.offsetWidth, 60)
          var h = Math.max(el.offsetHeight, 24)
          var next = {
            left: Math.min(pos.left, Math.max(2, window.innerWidth - w - 2)),
            top: Math.min(pos.top, Math.max(2, window.innerHeight - h - 2)),
          }
          if (next.left !== pos.left || next.top !== pos.top) {
            pos = next
            savePos(next)
            el.style.left = next.left + 'px'
            el.style.top = next.top + 'px'
          }
        }
        window.addEventListener('resize', onResize)

        var refresh = function () { if (sessionId) fetchState(sessionId) }

        pillEl = el
        // 挂到 slot 所在根节点：shadow root 里主题变量才解析得到
        rootNode.appendChild(el)
        paint()

        return {
          update: function (data) {
            // 多个 Tracker 实例（主会话 + 侧栏聊天）并存时，可能已经换了一颗药丸：
            // 已经脱离文档的那个不再更新，避免把旧数据写到一个看不见的节点上。
            if (!el.parentNode) return
            var enabled = data.enabled !== false
            var count = Number(data.count) || 0
            var threshold = Number(data.threshold) || 50
            var near = enabled && count >= threshold
            st.enabled = enabled
            st.count = count
            st.threshold = threshold
            st.near = near
            // near 时只换前景/描边色，底色保持原样：color-mix 在部分内核里不支持，
            // 一旦解析失败 background 整条被丢掉，药丸就变透明了。
            st.bg = C.bg2
            st.fg = near ? C.warn : (enabled ? C.label2 : C.idle)
            st.bd = near ? C.warn : C.border
            num.textContent = enabled ? count + '/' + threshold : '已关'
            el.title = enabled
              ? '本会话已计入 ' + count + ' 次提问（首问免计），到 ' + threshold + ' 次提醒开新会话。\n单击关闭提醒，拖动换位置，双击回原位。'
              : '提醒已关闭。单击重新开启。\n可拖动换位置，双击回原位。'
            paint()
          },
          destroy: function () {
            window.removeEventListener('resize', onResize)
            if (el.parentNode) el.parentNode.removeChild(el)
            if (pillEl === el) pillEl = null
          },
        }
      }

      // ---- ① dock 里的挂载点（本身 0 高度，只用来拿 sessionId 和根节点）----
      function Tracker(props) {
        var session = props && props.session
        var sessionId = String((session && session.sessionId) || (props && props.sessionId) || '')
        useTick()
        usePolling(sessionId)
        var hostRef = React.useRef(null)
        var posedRef = React.useRef(null)
        // 兜底：万一拿不到根节点/挂不上去，就在槽位里直接画一颗内联样式的药丸，
        // 至少不会"什么都没有"。
        var fbPair = React.useState(false)
        var fallback = fbPair[0]
        var setFallback = fbPair[1]

        React.useEffect(function () {
          if (!sessionId) return undefined
          activeSessionId = sessionId
          emit()
          return function () {
            if (activeSessionId === sessionId) {
              activeSessionId = ''
              emit()
            }
          }
        }, [sessionId])

        // 建/销药丸
        React.useEffect(function () {
          if (!sessionId) return undefined
          var node = hostRef.current
          var root = node && node.getRootNode ? node.getRootNode() : null
          // ⚠️ 光 DOM 里 getRootNode() 返回的是 **Document**，对 Document 直接
          // appendChild(div) 会抛 HierarchyRequestError（一个文档只允许一个
          // 文档元素）。这一抛发生在 effect 里，React 会把整格卸载 →
          // 槽位里留下 active:false，界面上什么也不显示。
          // 所以 Document 一律改投 body；ShadowRoot 才原地挂。
          if (!root || root.nodeType === 9) root = (root && root.body) || document.body
          if (!root || typeof root.appendChild !== 'function') root = document.body
          var ctl = null
          try {
            ctl = createPill(root, sessionId)
          } catch (error) {
            // 挂载失败也不能让槽位陪葬：吞掉、留控制台痕迹、改成槽位内兜底药丸
            if (typeof console !== 'undefined' && console.error) {
              console.error('[turn-reminder] 药丸挂载失败，改用槽位内兜底', error)
            }
            setFallback(true)
            return undefined
          }
          setFallback(false)
          posedRef.current = ctl
          pillCtl = ctl
          var data = storeOf(sessionId).data
          if (data) ctl.update(data)
          return function () {
            posedRef.current = null
            if (pillCtl === ctl) pillCtl = null
            try { ctl.destroy() } catch (error) { /* 卸载期异常忽略 */ }
          }
        }, [sessionId])

        // 每次 emit 重渲染时把数据推进药丸
        React.useEffect(function () {
          if (!sessionId) return
          var data = storeOf(sessionId).data
          if (data && pillCtl) pillCtl.update(data)
        })

        // 锚点：拿 sessionId 和根节点用，本身不占位
        var anchor = React.createElement('div', {
          key: 'anchor',
          ref: hostRef,
          'data-turn-reminder': 'anchor',
          style: { display: 'none' },
        })
        if (!fallback) return anchor

        var fbData = storeOf(sessionId).data
        var fbEnabled = !fbData || fbData.enabled !== false
        var fbCount = fbData ? Number(fbData.count) || 0 : 0
        var fbThreshold = fbData ? Number(fbData.threshold) || 50 : 50
        var fbNear = fbEnabled && fbCount >= fbThreshold
        var fbToggle = function () {
          postJson(SETTINGS_PATH, { enabled: !fbEnabled })
            .then(function () { fetchState(sessionId) })
            .catch(function () { })
        }

        return React.createElement('div', {
          key: 'wrap',
          style: { display: 'flex', justifyContent: 'flex-end', padding: '2px 2px 0' },
        },
        anchor,
        React.createElement('div', {
          onClick: fbToggle,
          role: 'button',
          tabIndex: 0,
          title: '药丸没能浮起（详见控制台），这是槽位内的兜底样式',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '6px',
            padding: '4px 11px 4px 9px', borderRadius: '999px',
            fontSize: '11.5px', lineHeight: '18px', cursor: 'pointer',
            fontVariantNumeric: 'tabular-nums',
            color: fbNear ? C.warn : (fbEnabled ? C.label2 : C.idle),
            background: C.bg2,
            border: '1px solid ' + (fbNear ? C.warn : C.border),
          },
        },
        React.createElement('span', { style: { fontSize: '12px', lineHeight: 1 } }, '🌱'),
        React.createElement('span', null, '新会话提醒'),
        React.createElement('span', { style: { fontWeight: 600, fontSize: '12px' } },
          fbEnabled ? fbCount + '/' + fbThreshold : '已关')))
      }

      // ---- ② 到阈值后的整帧弹窗（React，但同样内联样式）----
      function ReminderModal() {
        useTick()
        var sessionId = activeSessionId
        if (!sessionId) return null
        var data = storeOf(sessionId).data
        if (!data || !data.show) return null

        var count = Number(data.count) || 0
        var threshold = Number(data.threshold) || 50
        var ratio = threshold > 0 ? Math.min(1, count / threshold) : 0

        var dismiss = function () {
          postJson(DISMISS_PATH, { sessionId: sessionId })
            .then(function (next) { storeOf(sessionId).data = next; emit() })
            .catch(function () { })
        }
        var disable = function () {
          postJson(SETTINGS_PATH, { enabled: false })
            .then(function () { fetchState(sessionId) })
            .catch(function () { })
        }
        var reset = function () {
          postJson(RESET_PATH, { sessionId: sessionId })
            .then(function (next) { storeOf(sessionId).data = next; emit() })
            .catch(function () { })
        }

        var btn = function (label, primary, onClick) {
          return React.createElement('button', {
            onClick: onClick,
            style: {
              fontFamily: 'inherit',
              fontSize: '12.5px',
              padding: '7px 14px',
              borderRadius: '9px',
              cursor: 'pointer',
              border: '1px solid ' + (primary ? 'transparent' : C.border),
              background: primary ? C.info : 'transparent',
              color: primary ? '#0f1115' : C.label2,
              fontWeight: primary ? 600 : 400,
            },
          }, label)
        }

        return React.createElement('div', {
          onClick: dismiss,
          style: {
            position: 'fixed', inset: 0, zIndex: 2147483000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '24px', background: 'rgba(6,8,12,.42)',
            backdropFilter: 'blur(3px)', WebkitBackdropFilter: 'blur(3px)',
          },
        }, React.createElement('div', {
          onClick: function (e) { e.stopPropagation() },
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '建议开新会话',
          style: {
            width: 'min(430px,calc(100vw - 40px))',
            borderRadius: '16px', padding: '20px 20px 16px',
            background: C.bg, color: C.label,
            border: '1px solid ' + C.border2,
            boxShadow: '0 24px 64px rgba(0,0,0,.42)',
            fontFamily: 'ui-sans-serif,system-ui,"Segoe UI",sans-serif',
          },
        },
        React.createElement('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '0 0 10px' },
        },
        React.createElement('div', {
          style: { fontSize: '15px', fontWeight: 650, letterSpacing: '.01em' },
        }, '这个话题已经聊了很久'),
        React.createElement('div', {
          style: {
            marginLeft: 'auto', fontSize: '11px', color: C.label2,
            background: C.bg2, border: '1px solid ' + C.border,
            padding: '2px 8px', borderRadius: '999px',
          },
        }, count + ' / ' + threshold)),
        React.createElement('div', {
          style: { fontSize: '12.5px', lineHeight: 1.72, color: C.label2, margin: '0 0 12px' },
        },
        '本会话已计入 ',
        React.createElement('b', { style: { color: C.label } }, String(count)),
        ' 次提问（第一条不计）。会话越长，每次请求都要重发全部历史，token 越滚越大，越容易撞上 ',
        React.createElement('b', { style: { color: C.label } }, '429 限流'),
        '。'),
        React.createElement('div', {
          style: { height: '5px', borderRadius: '999px', background: C.bg2, overflow: 'hidden', margin: '0 0 10px' },
        }, React.createElement('i', {
          style: { display: 'block', height: '100%', borderRadius: '999px', background: C.info, width: Math.round(ratio * 100) + '%' },
        })),
        React.createElement('div', {
          style: { fontSize: '11px', color: C.idle, margin: '0 0 14px' },
        }, '建议开一个新会话继续聊，旧记录随时能回去看。'),
        React.createElement('div', {
          style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' },
        },
        btn('本会话清零', false, reset),
        btn('不再提醒', false, disable),
        btn('知道了', true, dismiss))))
      }

      var inject = ['slots']

      function apply(ctx) {
        var slots = ctx.slots

        ctx.effect(function () {
          return slots.inject('conversation.input.dock', function () {
            return slots.register(
              { name: 'conversation.input.dock', id: 'turn-reminder-tracker', order: 46 },
              function (props) { return React.createElement(Tracker, props) }
            )
          })
        }, 'dsh-turn-reminder: tracker pill')

        ctx.effect(function () {
          return slots.inject('shell.overlay', function () {
            return slots.register(
              { name: 'shell.overlay', id: 'turn-reminder-modal', order: 900 },
              function () { return React.createElement(ReminderModal, null) }
            )
          })
        }, 'dsh-turn-reminder: reminder modal')
      }

      exports.inject = inject
      exports.apply = apply
      return module.exports
    },
  })
}
