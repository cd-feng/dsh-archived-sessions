/**
 * dsh-archived-sessions — 浏览器半侧（设置页「归档会话」）
 * ----------------------------------------------------------------------------
 * 手写 ModuleLoader bundle，无需构建。加载 id 必须等于包名（loader entry 名），
 * 否则宿主会报 "loaded without registering dsh-archived-sessions"。
 *
 * 页面只做三件事：读清单、勾选、二次确认后调 Host 的 /archived-sessions/purge。
 * 所有删除逻辑都在 Host 半侧，这里不重复实现。
 */
window.__ModuleLoader__.load({
  id: 'dsh-archived-sessions',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    /* 新路由带命名空间并要求确认头；探测到 404 时回退到历史裸路径。 */
    const API = '/plugins/dsh-archived-sessions'
    const LEGACY_API = '/archived-sessions'
    const CONFIRMATION_HEADER = 'x-dsh-archived-sessions-confirmation'
    const CONFIRMATION_VALUE = 'purge'
    let apiBase = API

    /* ── 文案 ────────────────────────────────────────────────────────────── */
    const ZH = {
      nav: '归档会话',
      title: '归档会话清理',
      intro: '这里只处理已归档的会话。彻底删除会移除会话日志、投影缓存与工作区引用，释放磁盘空间，且不可恢复。仍被当前进程占用的会话会被跳过——重启 Harness 后再来即可清理。',
      refresh: '刷新',
      selectAll: '全选可清理项',
      clear: '清空选择',
      remove: '彻底删除所选',
      confirmTitle: '确认彻底删除',
      confirmBody: '将永久删除 {n} 个归档会话，预计释放 {size}。删除后无法恢复，也无法从工作区找回。',
      confirmMissing: '其中 {n} 个会话的日志已不在磁盘上，只会清理注册表残留。',
      cancel: '取消',
      confirm: '确认彻底删除',
      empty: '没有已归档的会话。',
      loading: '读取中…',
      total: '{n} 个归档会话 · 共 {size}',
      selectedCount: '已选 {n} 个',
      ready: '可清理',
      live: '占用中',
      missing: '日志已不存在',
      busy: '处理中…',
      done: '完成：彻底删除 {n} 个，释放 {size}；跳过 {s} 个，失败 {f} 个。',
      noSelection: '请先勾选要删除的会话。',
      footnote: '会话根目录：{root}',
      partFailed: '部分失败：',
      cleanupPartial: '已删除，但注册表未清理：{error}',
      format: '非当前格式',
      unknown: '状态未知',
      stateError: '失败'
    }
    const EN = {
      nav: 'Archived Sessions',
      title: 'Archived session cleanup',
      intro: 'Only archived sessions appear here. Permanent deletion removes the session log, its projection cache and every workspace reference, and cannot be undone. Sessions still held by this process are skipped \u2014 restart Harness and return to clean them.',
      refresh: 'Refresh',
      selectAll: 'Select deletable',
      clear: 'Clear selection',
      remove: 'Delete selected',
      confirmTitle: 'Confirm permanent deletion',
      confirmBody: 'This permanently deletes {n} archived sessions and is expected to free {size}. It cannot be undone and cannot be recovered from a workspace.',
      confirmMissing: '{n} of them have no log on disk; only their registry entries are cleaned.',
      cancel: 'Cancel',
      confirm: 'Delete permanently',
      empty: 'No archived sessions.',
      loading: 'Loading…',
      total: '{n} archived sessions · {size}',
      selectedCount: '{n} selected',
      ready: 'Ready',
      live: 'In use',
      missing: 'Log missing',
      busy: 'Working…',
      done: 'Done: {n} deleted, {size} freed; {s} skipped, {f} failed.',
      noSelection: 'Select at least one session first.',
      footnote: 'Session root: {root}',
      partFailed: 'Failures: ',
      cleanupPartial: 'Deleted, but registry cleanup failed: {error}',
      format: 'Legacy format',
      unknown: 'Unknown state',
      stateError: 'Failed'
    }

    function pickText(locale) {
      const active = locale && typeof locale.active === 'string' ? locale.active : ''
      return active.toLowerCase().indexOf('zh') === 0 ? ZH : EN
    }

    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (
        values && values[key] !== undefined && values[key] !== null ? String(values[key]) : match
      ))
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(2)} MB`
    }

    function formatTime(ms, locale) {
      if (!ms) return ''
      try {
        return new Date(ms).toLocaleString(
          pickText(locale) === ZH ? 'zh-CN' : 'en-US',
          { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
        )
      } catch (err) {
        return ''
      }
    }

    /* ── 数据访问 ────────────────────────────────────────────────────────── */
    async function rawRequest(base, pathname, options) {
      const init = { headers: { Accept: 'application/json' }, cache: 'no-store' }
      if (options && options.body !== undefined) {
        init.method = 'POST'
        init.headers['Content-Type'] = 'application/json'
        init.headers[CONFIRMATION_HEADER] = CONFIRMATION_VALUE
        init.body = JSON.stringify(options.body)
      }
      const response = await fetch(base + pathname, init)
      let payload = null
      try {
        payload = await response.json()
      } catch (err) {
        payload = null
      }
      return { response, payload }
    }

    async function request(pathname, options) {
      let { response, payload } = await rawRequest(apiBase, pathname, options)
      /* 新路由未注册（旧版 Host）时回退到历史路径。 */
      if (response.status === 404 && apiBase !== LEGACY_API) {
        apiBase = LEGACY_API
        ;({ response, payload } = await rawRequest(apiBase, pathname, options))
      }
      if (!response.ok || !payload || payload.ok !== true) {
        const detail = payload && payload.error
        const message = typeof detail === 'string'
          ? detail
          : (detail && typeof detail.message === 'string' ? detail.message : `HTTP ${response.status}`)
        throw new Error(message)
      }
      return payload
    }

    /**
     * 删除成功后让官方客户端重拉会话基线。
     *
     * 关键：侧栏行来自「workspace.sessionIds ∩ 客户端 sessions 摘要快照」。
     * 我们只删磁盘文件，宿主不会主动向 Session Controller 推送「这条会话没了」，
     * 所以必须显式 refresh()，否则侧栏会留下一条点开报「不存在」的幽灵行，
     * 直到整页重载/重启（与 dsh-chat-manager 的做法一致）。
     */
    async function refreshOfficialSessions(ctx) {
      try {
        if (!ctx || typeof ctx.get !== 'function') return false
        const sessions = ctx.get('sessions')
        if (!sessions || typeof sessions.refresh !== 'function') return false
        await sessions.refresh()
        return true
      } catch (err) {
        /* 刷新失败不阻断删除结果的展示 */
        return false
      }
    }

    /** 客户端 Cordis 禁止访问未 inject 的服务属性；locale 走 get() 并额外注入。 */
    function localeService(ctx) {
      if (!ctx) return undefined
      try {
        if (typeof ctx.get === 'function') return ctx.get('locale')
      } catch (err) {
        /* noop */
      }
      try {
        return ctx.locale
      } catch (err) {
        return undefined
      }
    }

    function useLocale(ctx) {
      const service = localeService(ctx)
      const read = () => {
        try {
          return service && typeof service.getSnapshot === 'function' ? service.getSnapshot() : null
        } catch (err) {
          return null
        }
      }
      const holder = React.useState(read)
      React.useEffect(() => {
        if (!service || typeof service.subscribe !== 'function') return undefined
        return service.subscribe(() => holder[1](read()))
      }, [ctx])
      return holder[0]
    }

    /* ── 组件 ────────────────────────────────────────────────────────────── */
    const CSS = [
      '.__das_root{max-width:760px;display:flex;flex-direction:column;gap:14px;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.__das_head{display:flex;flex-direction:column;gap:5px}',
      '.__das_title{font-size:15px;font-weight:600;letter-spacing:.01em}',
      '.__das_hint{font-size:11px;line-height:1.65;color:var(--dsw-alias-label-secondary)}',
      '.__das_bar{display:flex;align-items:center;gap:9px;flex-wrap:wrap}',
      '.__das_grow{flex:1 1 auto}',
      '.__das_count{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.__das_btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;border-radius:8px;padding:5px 11px;cursor:pointer;transition:border-color .12s ease,opacity .12s ease}',
      '.__das_btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}',
      '.__das_btn:disabled{opacity:.45;cursor:not-allowed}',
      '.__das_btnDanger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}',
      '.__das_btnDanger:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary);background:transparent}',
      '.__das_btnConfirm{border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-state-error-primary);font-weight:600}',
      '.__das_btnConfirm:hover:not(:disabled){border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,var(--dsw-alias-bg-layer-1))}',
      '.__das_btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px}',
      '.__das_list{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1)}',
      '.__das_row{display:flex;align-items:center;gap:10px;padding:9px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.__das_row:last-child{border-bottom:none}',
      '.__das_check{width:14px;height:14px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary)}',
      '.__das_main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.__das_name{font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.__das_sub{font-size:11px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.__das_meta{display:flex;flex-direction:column;align-items:flex-end;gap:3px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.__das_tag{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 7px;font-size:10px;color:var(--dsw-alias-label-secondary)}',
      '.__das_tagOk{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.__das_tagWarn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.__das_tagError{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      // 原生 dialog 的顶层不受设置面板的滚动、裁剪或变换影响；关闭时保持浏览器默认隐藏。
      'dialog.__das_confirm{position:fixed;inset:0;margin:auto;box-sizing:border-box;width:min(460px,calc(100% - 32px));max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:24px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;text-align:start;box-shadow:0 16px 48px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent)}',
      'dialog.__das_confirm[open]{display:flex;flex-direction:column;gap:16px}',
      'dialog.__das_confirm::backdrop{background:color-mix(in srgb,var(--dsw-alias-bg-overlay) 70%,transparent)}',
      '.__das_confirmTitle{margin:0;font-weight:600;font-size:16px;color:var(--dsw-alias-state-error-primary)}',
      '.__das_confirmBody{margin:0;font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.__das_confirmActions{display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;padding-top:4px}',
      '.__das_confirmActions .__das_btn{min-height:40px;padding:8px 14px}',
      '@media(max-width:480px){dialog.__das_confirm{padding:20px}.__das_confirmActions .__das_btn{flex:1 1 auto}}',
      '.__das_empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:22px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.__das_error{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.65;word-break:break-word}',
      '.__das_results{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;font-size:12px;background:var(--dsw-alias-bg-layer-1)}',
      '.__das_resultRow{display:flex;gap:10px;justify-content:space-between;align-items:baseline}',
      '.__das_resultName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:60%}',
      '.__das_resultState{color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap}',
      '.__das_foot{font-size:10px;color:var(--dsw-alias-label-secondary);word-break:break-all;line-height:1.6}'
    ].join('\n')

    function stateMeta(state, t) {
      if (state === 'ready') return { label: t.ready, className: '__das_tag __das_tagOk' }
      if (state === 'live') return { label: t.live, className: '__das_tag __das_tagWarn' }
      if (state === 'format') return { label: t.format, className: '__das_tag __das_tagWarn' }
      if (state === 'unknown') return { label: t.unknown, className: '__das_tag __das_tagWarn' }
      if (state === 'missing-log') return { label: t.missing, className: '__das_tag __das_tagWarn' }
      return { label: t.stateError, className: '__das_tag __das_tagError' }
    }

    /**
     * showModal() 把组件内的 dialog 提升到浏览器顶层，保留设置页的主题继承，
     * 同时由浏览器约束焦点、屏蔽背景交互；不另挂 body portal 或依赖宿主私有组件。
     */
    function ConfirmDialog({ t, count, bytes, missing, busy, error, onCancel, onConfirm }) {
      const dialogRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const titleId = React.useId()
      const bodyId = React.useId()

      React.useEffect(() => {
        const dialog = dialogRef.current
        const opener = document.activeElement
        dialog.showModal()
        // 危险操作默认聚焦「取消」，避免打开后按 Enter 就误删。
        cancelRef.current.focus({ preventScroll: true })
        return () => {
          if (dialog.open) dialog.close()
          if (opener && opener.isConnected && typeof opener.focus === 'function') {
            opener.focus({ preventScroll: true })
          }
        }
      }, [])

      return h('dialog', {
        ref: dialogRef,
        className: '__das_confirm',
        role: 'alertdialog',
        'aria-modal': true,
        'aria-labelledby': titleId,
        'aria-describedby': bodyId,
        'aria-busy': busy,
        // 防止设置页的外层键盘处理抢走本弹窗的 Tab / Escape。
        onKeyDown: (event) => event.stopPropagation(),
        onCancel: (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!busy) onCancel()
        }
      },
      h('h2', { id: titleId, className: '__das_confirmTitle' }, t.confirmTitle),
      h('p', { id: bodyId, className: '__das_confirmBody' },
        fill(t.confirmBody, { n: count, size: formatBytes(bytes) }),
        missing > 0 ? ` ${fill(t.confirmMissing, { n: missing })}` : ''
      ),
      error ? h('div', { className: '__das_error', role: 'alert' }, error) : null,
      h('div', { className: '__das_confirmActions' },
        h('button', {
          ref: cancelRef,
          type: 'button',
          className: '__das_btn',
          onClick: onCancel,
          disabled: busy
        }, t.cancel),
        h('button', {
          type: 'button',
          className: '__das_btn __das_btnConfirm',
          onClick: onConfirm,
          disabled: busy
        }, busy ? t.busy : t.confirm)
      ))
    }

    function Panel(props) {
      const locale = useLocale(props.ctx)
      const t = pickText(locale)

      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [data, setData] = React.useState(null)
      const [selected, setSelected] = React.useState([])
      const [confirming, setConfirming] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [outcome, setOutcome] = React.useState(null)

      const load = React.useCallback(async () => {
        setLoading(true)
        setError('')
        try {
          const payload = await request('/list')
          setData(payload)
          setSelected((current) => current.filter((id) => (
            payload.sessions.some((item) => item.id === id && (item.state === 'ready' || item.state === 'missing-log'))
          )))
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const sessions = data && Array.isArray(data.sessions) ? data.sessions : []
      const selectable = sessions.filter((item) => item.state === 'ready' || item.state === 'missing-log')
      const selectedSet = new Set(selected)
      const selectedItems = sessions.filter((item) => selectedSet.has(item.id))
      const selectedBytes = selectedItems.reduce((sum, item) => sum + (item.sizeBytes || 0), 0)
      const selectedMissing = selectedItems.filter((item) => item.state === 'missing-log').length

      function toggle(id) {
        setSelected((current) => (
          current.indexOf(id) >= 0 ? current.filter((item) => item !== id) : current.concat(id)
        ))
      }

      function selectAll() {
        setSelected(selectable.map((item) => item.id))
      }

      async function runPurge() {
        if (selected.length === 0) return
        setBusy(true)
        setError('')
        try {
          const payload = await request('/purge', {
            body: {
              ids: selected,
              dryRun: false,
              confirm: true,
              allowMissingLog: selectedMissing > 0
            }
          })
          setOutcome(payload)
          setConfirming(false)
          setSelected([])
          // 先让官方侧栏/归档页重拉会话基线，再刷新本页清单。
          await refreshOfficialSessions(props.ctx)
          await load()
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }

      const header = h('div', { className: '__das_head' },
        h('div', { className: '__das_title' }, t.title),
        h('div', { className: '__das_hint' }, t.intro)
      )

      const bar = h('div', { className: '__das_bar' },
        h('button', {
          type: 'button',
          className: '__das_btn',
          onClick: load,
          disabled: loading || busy
        }, t.refresh),
        h('button', {
          type: 'button',
          className: '__das_btn',
          onClick: selectAll,
          disabled: busy || selectable.length === 0
        }, t.selectAll),
        h('button', {
          type: 'button',
          className: '__das_btn',
          onClick: () => setSelected([]),
          disabled: busy || selected.length === 0
        }, t.clear),
        h('span', { className: '__das_grow' }),
        h('span', { className: '__das_count' }, fill(t.total, {
          n: sessions.length,
          size: formatBytes(data ? data.totalBytes : 0)
        })),
        h('button', {
          type: 'button',
          className: '__das_btn __das_btnDanger',
          onClick: () => {
            if (selected.length === 0) {
              setError(t.noSelection)
              return
            }
            setError('')
            setConfirming(true)
          },
          disabled: busy || selected.length === 0
        }, selected.length > 0
          ? `${t.remove} (${selected.length})`
          : t.remove)
      )

      const list = sessions.length === 0
        ? h('div', { className: '__das_empty' }, loading ? t.loading : t.empty)
        : h('div', { className: '__das_list' }, sessions.map((item) => {
          const meta = stateMeta(item.state, t)
          const checked = selectedSet.has(item.id)
          const disabled = !(item.state === 'ready' || item.state === 'missing-log')
          const title = item.title || item.id
          const sub = item.workspace && item.workspace.title
            ? `${item.workspace.title} · ${item.id}`
            : item.id
          return h('label', {
            key: item.id,
            className: '__das_row',
            style: { cursor: disabled ? 'default' : 'pointer' }
          },
          h('input', {
            type: 'checkbox',
            className: '__das_check',
            checked,
            disabled: busy || disabled,
            onChange: () => toggle(item.id)
          }),
          h('span', { className: '__das_main' },
            h('span', { className: '__das_name', title }, title),
            h('span', { className: '__das_sub', title: sub }, sub)
          ),
          h('span', { className: '__das_meta' },
            h('span', { className: meta.className }, meta.label),
            h('span', null, formatBytes(item.sizeBytes || 0)),
            h('span', null, formatTime(item.createdAt, locale))
          ))
        }))

      const confirmBox = confirming && selected.length > 0
        ? h(ConfirmDialog, {
          t,
          count: selected.length,
          bytes: selectedBytes,
          missing: selectedMissing,
          busy,
          error,
          onCancel: () => setConfirming(false),
          onConfirm: runPurge
        })
        : null

      /* 逐条展示失败与"删了但注册表没清干净"的残局，避免静默失败。 */
      const problems = []
      for (const item of (outcome && outcome.results) || []) {
        const name = item.title || item.id
        if (item.error) {
          problems.push({ key: `${item.id}:error`, name, text: `${t.partFailed}${item.error}` })
        }
        const cleanupErrors = item.cleanup && Array.isArray(item.cleanup.errors) ? item.cleanup.errors : []
        for (const entry of cleanupErrors) {
          problems.push({
            key: `${item.id}:cleanup:${problems.length}`,
            name,
            text: fill(t.cleanupPartial, { error: entry })
          })
        }
      }

      const outcomeBox = outcome && outcome.summary
        ? h('div', { className: '__das_results' },
          h('div', null, fill(t.done, {
            n: (outcome.summary.purged || 0) + (outcome.summary.registryOnly || 0),
            size: formatBytes(outcome.summary.freedBytes || 0),
            s: outcome.summary.skipped || 0,
            f: outcome.summary.failed || 0
          })),
          problems.map((item) => (
            h('div', { key: item.key, className: '__das_resultRow' },
              h('span', { className: '__das_resultName', title: item.name }, item.name),
              h('span', { className: '__das_resultState', title: item.text }, item.text)
            )
          ))
        )
        : null

      const foot = data && data.sessionsRoot
        ? h('div', { className: '__das_foot' }, fill(t.footnote, { root: data.sessionsRoot }))
        : null

      return h('div', { className: '__das_root' },
        h('style', null, CSS),
        header,
        bar,
        selected.length > 0
          ? h('div', { className: '__das_hint' }, fill(t.selectedCount, { n: selected.length }))
          : null,
        error && !confirming ? h('div', { className: '__das_error', role: 'alert' }, error) : null,
        list,
        confirmBox,
        outcomeBox,
        foot
      )
    }

    function navLabel(ctx) {
      try {
        const service = localeService(ctx)
        const locale = service && typeof service.getSnapshot === 'function' ? service.getSnapshot() : null
        return pickText(locale).nav
      } catch (err) {
        return ZH.nav
      }
    }

    /**
     * 一次性清理：已卸载插件 dsh-startup-screen 留在浏览器里的本地标记。
     * 它只影响那个插件的启动动画去重，插件没了就是死键；直接改 Chromium 的
     * LevelDB 有损坏风险，所以在页面里用 localStorage 正常删。
     */
    function cleanupLegacyStartupKeys() {
      const keys = ['dsh-startup-screen:shown', 'dsh-startup-screen:day']
      for (const key of keys) {
        try {
          if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
        } catch (err) {
          /* 存储不可用时忽略 */
        }
        try {
          if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key)
        } catch (err) {
          /* 存储不可用时忽略 */
        }
      }
    }

    // sessions 用于删除成功后刷新官方会话基线（见 refreshOfficialSessions）。
    const inject = ['slots', 'locale', 'sessions']

    function apply(ctx) {
      cleanupLegacyStartupKeys()
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        {
          name: 'settings.section',
          id: 'archived-sessions',
          order: 30,
          label: () => navLabel(ctx)
        },
        () => h(Panel, { ctx })
      ))
    }

    return { inject, apply }
  }
})
