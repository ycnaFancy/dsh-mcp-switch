// dsh-mcp-switch — Web half.
//
// One panel that lists every MCP server the Harness has mounted and lets you switch each one off.
// Off means the loader entry is disposed, so its mcp__<server>__* tools leave the context on the
// next request — no Harness restart, no YAML edit.
//
// Loaded by the Host's client-module scanner through window.__ModuleLoader__; no build step.
;(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return

  window.__ModuleLoader__.load({
    id: 'dsh-mcp-switch',
    factory(require) {
      const React = require('react')
      const h = React.createElement

      const PANEL_ID = 'mcp-switch'
      const BASE = '/mcp-switch/api'
      const TOKEN_ROUTE = `${BASE}/token`
      const STATE_ROUTE = `${BASE}/state`
      const TOGGLE_ROUTE = `${BASE}/toggle`
      const STATE_REFRESH_MS = 20_000
      const LANG_KEY = 'dsh-mcp-switch:lang'

      // --- text ---------------------------------------------------------------------------------

      const STRINGS = {
        zh: {
          pageTitle: 'MCP 服务',
          pageSubtitle: '关掉不用的 server，它的工具就不再占用每一轮的上下文',
          chipLabel: 'MCP',
          chipAllOff: 'MCP 全关',
          refresh: '刷新',
          allOn: '全部开启',
          allOff: '全部关闭',
          langToggle: 'EN',
          langToggleTitle: '切换为英文',
          on: '开',
          off: '关',
          runningLabel: '运行中',
          stoppedLabel: '已停止',
          toolsLabel: '工具',
          schemaLabel: 'schema',
          savedLabel: '已省下',
          inEveryRequest: '每次请求仍在付',
          empty: '这个 Harness 里没有挂载任何 MCP server。',
          note: '关闭只是把 loader 条目摘下来，工具立刻从上下文消失，不需要重启 DSH；DSH 重启后会按这里的选择恢复。',
          restartHint: '开启通常要 1–3 秒才看到工具回来，冷启动的 server 可能更久。',
          failed: '切换失败',
          warning: '注意',
          modeText: '共 {total} 个 · {on} 开 {off} 关',
        },
        en: {
          pageTitle: 'MCP servers',
          pageSubtitle: 'Switch off what you are not using; its tools stop riding in every request',
          chipLabel: 'MCP',
          chipAllOff: 'MCP all off',
          refresh: 'Refresh',
          allOn: 'All on',
          allOff: 'All off',
          langToggle: '中',
          langToggleTitle: 'Switch to Chinese',
          on: 'on',
          off: 'off',
          runningLabel: 'running',
          stoppedLabel: 'stopped',
          toolsLabel: 'tools',
          schemaLabel: 'schema',
          savedLabel: 'saved',
          inEveryRequest: 'still paid every request',
          empty: 'No MCP server is mounted in this Harness.',
          note: 'Switching off disposes the loader entry, so the tools leave the context at once — no DSH restart. The choice is remembered and re-applied after a restart.',
          restartHint: 'Switching on usually takes 1–3 s before the tools come back; a cold server can take longer.',
          failed: 'Switch failed',
          warning: 'Heads up',
          modeText: '{total} total · {on} on, {off} off',
        },
      }

      // One store for the whole plugin: the page owns the toggle, the composer chip has to follow
      // it without a reload, and both have to agree with what the last session remembered.
      const langStore = { value: undefined, listeners: new Set() }

      // localStorage normally hangs off `window`, but not every embedding hands us one — ask both
      // and let private mode fail softly rather than losing the toggle on a TypeError.
      function storageOf() {
        try {
          if (typeof window !== 'undefined' && window && window.localStorage) return window.localStorage
        } catch { /* blocked */ }
        try {
          if (typeof localStorage !== 'undefined' && localStorage) return localStorage
        } catch { /* blocked */ }
        return null
      }

      function readStoredLang() {
        const storage = storageOf()
        try {
          const stored = storage && storage.getItem(LANG_KEY)
          if (stored === 'zh' || stored === 'en') return stored
        } catch { /* private mode */ }
        const locale = (typeof navigator !== 'undefined' && navigator.language) || 'zh'
        return String(locale).toLowerCase().startsWith('zh') ? 'zh' : 'en'
      }

      function setLang(next) {
        if (langStore.value === next) return
        langStore.value = next
        const storage = storageOf()
        try { if (storage) storage.setItem(LANG_KEY, next) } catch { /* ignore */ }
        for (const listener of [...langStore.listeners]) {
          try { listener(next) } catch { /* ignore */ }
        }
      }

      function useLang() {
        const [lang, setLocal] = React.useState(() => langStore.value || readStoredLang())
        React.useEffect(() => {
          langStore.value = lang
          const listener = (next) => setLocal(next)
          langStore.listeners.add(listener)
          return () => { langStore.listeners.delete(listener) }
        }, [lang])
        return lang
      }

      // --- http ---------------------------------------------------------------------------------

      let tokenPromise = null

      async function fetchToken() {
        const response = await fetch(TOKEN_ROUTE, { credentials: 'same-origin' })
        if (!response.ok) throw new Error(`token request failed (${response.status})`)
        const body = await response.json()
        if (!body || typeof body.token !== 'string') throw new Error('token response had no token')
        return body.token
      }

      async function apiFetch(path, options = {}) {
        const run = async (token) => {
          const headers = { ...(options.headers || {}), authorization: `Bearer ${token}` }
          if (options.body !== undefined) headers['content-type'] = 'application/json'
          return fetch(path, { ...options, headers, credentials: 'same-origin' })
        }
        tokenPromise = tokenPromise || fetchToken()
        let response = await run(await tokenPromise)
        if (response.status === 401) {
          // The Harness restarted and minted a new token; drop the cached one and retry once.
          tokenPromise = fetchToken()
          response = await run(await tokenPromise)
        }
        const text = await response.text()
        let body
        try { body = text ? JSON.parse(text) : undefined } catch { body = undefined }
        if (!response.ok || (body && body.ok === false)) {
          const reason = (body && body.error) || `${response.status} ${response.statusText || ''}`.trim()
          throw new Error(reason || 'request failed')
        }
        return body
      }

      // --- data ---------------------------------------------------------------------------------

      function useServers() {
        const [phase, setPhase] = React.useState('loading')
        const [data, setData] = React.useState(null)
        const [error, setError] = React.useState(null)

        const load = React.useCallback(async () => {
          try {
            const next = await apiFetch(STATE_ROUTE)
            setData(next)
            setError(null)
            setPhase('ready')
            return next
          } catch (problem) {
            setError(problem && problem.message ? problem.message : String(problem))
            setPhase('error')
            return null
          }
        })

        React.useEffect(() => {
          load()
          const timer = setInterval(() => {
            if (document.visibilityState === 'visible') load()
          }, STATE_REFRESH_MS)
          // A backgrounded window stops painting, and a stale panel is worse than no polling: wake
          // up the moment it is visible again instead of waiting out the interval.
          const onVisible = () => {
            if (document.visibilityState === 'visible') load()
          }
          document.addEventListener('visibilitychange', onVisible)
          return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
          }
        }, [])

        const toggle = React.useCallback(async (selector, enabled) => {
          const body = await apiFetch(TOGGLE_ROUTE, { method: 'POST', body: JSON.stringify({ ...selector, enabled }) })
          setTimeout(() => { load() }, 1200)
          return body
        })

        return { phase, data, error, load, toggle }
      }

      // --- formatting ---------------------------------------------------------------------------

      function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
        if (bytes < 1024) return `${bytes} B`
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
      }

      // --- styles -------------------------------------------------------------------------------

      const CSS = `
.dsh-ms-page { display: flex; flex-direction: column; gap: 16px; padding: 20px 22px 32px; height: 100%; overflow: auto; }
.dsh-ms-head { display: flex; align-items: flex-start; gap: 12px; }
.dsh-ms-titles { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.dsh-ms-title { font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary, #e8e8ea); }
.dsh-ms-sub { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #9a9aa2); }
.dsh-ms-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.dsh-ms-btn { font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 6px; cursor: pointer; background: var(--dsw-alias-bg-layer-2, #26262b); color: var(--dsw-alias-label-primary, #e8e8ea); border: 1px solid var(--dsw-alias-border-l1, #35353c); }
.dsh-ms-btn:hover { background: var(--dsw-alias-bg-overlay, #2f2f36); }
.dsh-ms-btn[disabled] { opacity: .55; cursor: default; }
.dsh-ms-lang { min-width: 30px; font-size: 11px; letter-spacing: .04em; }
.dsh-ms-card { border: 1px solid var(--dsw-alias-border-l1, #35353c); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, #1c1c20); overflow: hidden; }
.dsh-ms-totals { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1px; background: var(--dsw-alias-border-l1, #35353c); }
.dsh-ms-cell { background: var(--dsw-alias-bg-layer-1, #1c1c20); padding: 10px 12px; display: flex; flex-direction: column; gap: 3px; }
.dsh-ms-cell-label { font-size: 11px; color: var(--dsw-alias-label-secondary, #9a9aa2); }
.dsh-ms-cell-value { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary, #e8e8ea); font-variant-numeric: tabular-nums; }
.dsh-ms-cell-value.is-saved { color: var(--dsw-alias-state-success-primary, #3fb950); }
.dsh-ms-row { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border-top: 1px solid var(--dsw-alias-border-l1, #35353c); }
.dsh-ms-row-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
.dsh-ms-name { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #e8e8ea); }
.dsh-ms-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary, #9a9aa2); font-variant-numeric: tabular-nums; }
.dsh-ms-badge { font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, #45454e); color: var(--dsw-alias-label-secondary, #9a9aa2); text-transform: uppercase; letter-spacing: .03em; }
.dsh-ms-badge[data-tone="on"] { color: var(--dsw-alias-state-success-primary, #3fb950); border-color: var(--dsw-alias-state-success-primary, #3fb950); }
.dsh-ms-badge[data-tone="off"] { color: var(--dsw-alias-state-idle-primary, #8b8b94); }
.dsh-ms-badge[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary, #d29922); border-color: var(--dsw-alias-state-warn-primary, #d29922); }
.dsh-ms-switch { position: relative; width: 40px; height: 22px; flex-shrink: 0; border-radius: 999px; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2, #45454e); background: var(--dsw-alias-bg-layer-2, #26262b); transition: background .16s ease, border-color .16s ease; }
.dsh-ms-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-secondary, #9a9aa2); transition: transform .16s ease, background .16s ease; }
.dsh-ms-switch[data-on="true"] { background: var(--dsw-alias-brand-primary, #4c8dff); border-color: var(--dsw-alias-brand-primary, #4c8dff); }
.dsh-ms-switch[data-on="true"]::after { transform: translateX(18px); background: #fff; }
.dsh-ms-switch[disabled] { opacity: .5; cursor: default; }
.dsh-ms-note { font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #9a9aa2); padding: 0 2px; }
.dsh-ms-bad { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary, #f85149); border: 1px solid var(--dsw-alias-state-error-primary, #f85149); border-radius: 8px; padding: 8px 10px; }
.dsh-ms-empty { padding: 22px 14px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary, #9a9aa2); }
.dsh-ms-chip { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px; border-radius: 999px; cursor: pointer; font: inherit; font-size: 11px; font-weight: 600; letter-spacing: .01em; border: 1px solid var(--dsw-alias-border-l1, #35353c); background: var(--dsw-alias-bg-layer-2, #26262b); color: var(--dsw-alias-label-secondary, #9a9aa2); transition: color .16s ease, border-color .16s ease; }
.dsh-ms-chip[data-live="true"] { color: var(--dsw-alias-state-success-primary, #3fb950); border-color: var(--dsw-alias-state-success-primary, #3fb950); }
.dsh-ms-chip[data-live="false"] { color: var(--dsw-alias-state-idle-primary, #8b8b94); }
.dsh-ms-chip[data-failed="true"] { color: var(--dsw-alias-state-error-primary, #f85149); border-color: var(--dsw-alias-state-error-primary, #f85149); }
.dsh-ms-chip[disabled] { opacity: .6; cursor: default; }
`

      function ensureStyles() {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById && document.getElementById('dsh-mcp-switch-style')) return
        if (document.__dshMcpSwitchStyle) return
        try {
          const style = document.createElement('style')
          style.id = 'dsh-mcp-switch-style'
          style.textContent = CSS
          document.head.appendChild(style)
          document.__dshMcpSwitchStyle = style
        } catch { /* a styled-less panel beats a broken one */ }
      }

      // --- presenter ----------------------------------------------------------------------------

      function ServerRow({ row, lang, s, busy, onFlip }) {
        const enabled = row.enabled === true
        const badgeTone = enabled ? 'on' : 'off'
        const stateLabel = enabled ? (row.running ? s.runningLabel : s.on) : s.off
        return h('div', { className: 'dsh-ms-row', 'data-dsh-mcp-switch': 'row', 'data-server': row.serverName },
          h('div', { className: 'dsh-ms-row-main' },
            h('div', { className: 'dsh-ms-name' },
              h('span', null, row.serverName),
              h('span', { className: 'dsh-ms-badge', 'data-tone': badgeTone }, stateLabel),
              h('span', { className: 'dsh-ms-badge' }, row.id),
            ),
            h('div', { className: 'dsh-ms-meta' },
              h('span', null, `${row.toolCount} ${s.toolsLabel}`),
              h('span', null, formatBytes(row.schemaBytes)),
              h('span', null, row.transport),
              h('span', null, enabled ? (row.running ? s.runningLabel : s.off) : s.stoppedLabel),
            ),
          ),
          h('button', {
            type: 'button',
            className: 'dsh-ms-switch',
            'data-dsh-mcp-switch': 'row-switch',
            'data-on': String(enabled),
            'aria-pressed': String(enabled),
            'aria-label': `${row.serverName}: ${enabled ? s.off : s.on}`,
            disabled: busy,
            onClick: () => onFlip(row),
          }),
        )
      }

      function SwitchPage() {
        ensureStyles()
        const lang = useLang()
        const s = STRINGS[lang] || STRINGS.zh
        const { phase, data, error, load, toggle } = useServers()
        const [busy, setBusy] = React.useState(false)
        const [actionError, setActionError] = React.useState(null)

        const rows = (data && data.servers) || []
        const totals = (data && data.totals) || { enabledServers: 0, disabledServers: 0, tools: 0, schemaBytes: 0, savedTools: 0, savedSchemaBytes: 0 }
        const allOn = rows.length > 0 && totals.disabledServers === 0

        const run = async (selector, enabled) => {
          setBusy(true)
          setActionError(null)
          try {
            await toggle(selector, enabled)
            await load()
          } catch (problem) {
            setActionError(problem && problem.message ? problem.message : String(problem))
          } finally {
            setBusy(false)
          }
        }

        const flip = (row) => {
          // One field only: sending both id and server is an ambiguous request the Host rejects.
          const selector = row.id ? { id: row.id } : { server: row.serverName }
          return run(selector, !row.enabled)
        }

        return h('div', { className: 'dsh-ms-page', 'data-dsh-mcp-switch': 'page' },
          h('div', { className: 'dsh-ms-head' },
            h('div', { className: 'dsh-ms-titles' },
              h('div', { className: 'dsh-ms-title' }, s.pageTitle),
              h('div', { className: 'dsh-ms-sub' }, s.pageSubtitle),
            ),
            h('div', { className: 'dsh-ms-actions' },
              h('button', { type: 'button', className: 'dsh-ms-btn', 'data-dsh-mcp-switch': 'refresh', onClick: () => { load() } }, s.refresh),
              h('button', { type: 'button', className: 'dsh-ms-btn', 'data-dsh-mcp-switch': 'all-on', disabled: busy || rows.length === 0, onClick: () => { run({ all: true }, true) } }, s.allOn),
              h('button', { type: 'button', className: 'dsh-ms-btn', 'data-dsh-mcp-switch': 'all-off', disabled: busy || rows.length === 0, onClick: () => { run({ all: true }, false) } }, s.allOff),
              h('button', {
                type: 'button',
                className: 'dsh-ms-btn dsh-ms-lang',
                'data-dsh-mcp-switch': 'lang',
                title: s.langToggleTitle,
                'aria-label': s.langToggleTitle,
                onClick: () => setLang(lang === 'zh' ? 'en' : 'zh'),
              }, s.langToggle),
            ),
          ),
          data && data.warning ? h('div', { className: 'dsh-ms-bad' }, `${s.warning}: ${data.warning}`) : null,
          actionError ? h('div', { className: 'dsh-ms-bad', 'data-dsh-mcp-switch': 'error' }, `${s.failed}: ${actionError}`) : null,
          phase === 'error' && error ? h('div', { className: 'dsh-ms-bad', 'data-dsh-mcp-switch': 'error' }, `${s.failed}: ${error}`) : null,
          h('div', { className: 'dsh-ms-card' },
            h('div', { className: 'dsh-ms-totals' },
              h('div', { className: 'dsh-ms-cell' },
                h('span', { className: 'dsh-ms-cell-label' }, s.modeText.replace('{total}', String(rows.length)).replace('{on}', String(totals.enabledServers)).replace('{off}', String(totals.disabledServers))),
                h('span', { className: 'dsh-ms-cell-value' }, `${totals.enabledServers}/${rows.length || 0}`),
              ),
              h('div', { className: 'dsh-ms-cell' },
                h('span', { className: 'dsh-ms-cell-label' }, `${s.toolsLabel} · ${s.inEveryRequest}`),
                h('span', { className: 'dsh-ms-cell-value' }, String(totals.tools)),
              ),
              h('div', { className: 'dsh-ms-cell' },
                h('span', { className: 'dsh-ms-cell-label' }, `${s.schemaLabel} · ${s.inEveryRequest}`),
                h('span', { className: 'dsh-ms-cell-value' }, formatBytes(totals.schemaBytes)),
              ),
              h('div', { className: 'dsh-ms-cell' },
                h('span', { className: 'dsh-ms-cell-label' }, s.savedLabel),
                h('span', { className: 'dsh-ms-cell-value is-saved' }, `${formatBytes(totals.savedSchemaBytes)} · ${totals.savedTools} ${s.toolsLabel}`),
              ),
            ),
            rows.length === 0
              ? h('div', { className: 'dsh-ms-empty' }, phase === 'loading' ? '…' : s.empty)
              : rows.map((row) => h(ServerRow, { key: row.id, row, lang, s, busy, onFlip: flip })),
          ),
          h('div', { className: 'dsh-ms-note' }, s.note),
          h('div', { className: 'dsh-ms-note' }, s.restartHint),
        )
      }

      // --- side panel entry --------------------------------------------------------------------

      function SwitchIcon() {
        return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
          h('path', { d: 'M4 8h10', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
          h('path', { d: 'M4 16h6', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
          h('circle', { cx: 17.5, cy: 8, r: 2.6, stroke: 'currentColor', strokeWidth: 1.8 }),
          h('circle', { cx: 13.5, cy: 16, r: 2.6, stroke: 'currentColor', strokeWidth: 1.8 }),
        )
      }

      // --- composer chip ------------------------------------------------------------------------
      //
      // One click for the everyday case: everything off when the work is done, everything back
      // when it starts again. A failed switch has to be visible — a chip that swallows the error
      // leaves the user believing the context was cleared when it was not.

      function SwitchChip() {
        ensureStyles()
        const lang = useLang()
        const s = STRINGS[lang] || STRINGS.zh
        const { data, toggle } = useServers()
        const [busy, setBusy] = React.useState(false)
        const [failed, setFailed] = React.useState(null)

        const rows = (data && data.servers) || []
        const totals = (data && data.totals) || { enabledServers: 0, disabledServers: 0 }
        const allOff = rows.length > 0 && totals.enabledServers === 0
        const label = rows.length === 0
          ? s.chipLabel
          : allOff
            ? s.chipAllOff
            : `${s.chipLabel} ${totals.enabledServers}/${rows.length}`

        const onClick = async () => {
          if (busy || rows.length === 0) return
          setBusy(true)
          setFailed(null)
          try {
            await toggle({ all: true }, allOff)
          } catch (problem) {
            setFailed(problem && problem.message ? problem.message : String(problem))
          } finally {
            setBusy(false)
          }
        }

        return h('button', {
          type: 'button',
          className: 'dsh-ms-chip',
          'data-dsh-mcp-switch': 'chip',
          'data-live': String(!allOff),
          'data-failed': failed ? 'true' : 'false',
          title: failed ? `${s.failed}: ${failed}` : allOff ? s.allOn : s.allOff,
          'aria-label': label,
          disabled: busy || rows.length === 0,
          onClick,
        }, label)
      }

      return {
        inject: ['slots'],
        apply(ctx) {
          ensureStyles()
          const slots = ctx.slots
          slots.inject('sidebar.panellist', () => slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 56,
            label: () => 'MCP',
          }, SwitchIcon))
          slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, SwitchPage))
          slots.inject('conversation.input.left', () => slots.register({
            name: 'conversation.input.left',
            id: `${PANEL_ID}/chip`,
            order: 83,
            label: () => 'MCP',
          }, SwitchChip))
        },
      }
    },
  })
})()
