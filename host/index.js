// dsh-mcp-switch — Host half.
//
// One switchboard for every MCP server the Harness has mounted.
//
// A dsh-mcp-client entry registers every tool its server lists, and those schemas ride in
// every model request for the whole session. When you are not using a server, that is
// pure context tax. This plugin finds every mcp-client entry in the running loader tree
// and turns individual ones on or off *at runtime*:
//
//   entry.update({ disabled: true })   → entry.fiber.dispose() → the tools deregister
//   entry.update({ disabled: false })  → entry.init()          → the server starts again
//
// Nothing is edited on disk at switch time: the tree is never re-written, no YAML is
// rewritten, and the Harness is not restarted. Choices land in
// <root>/state.json and are re-applied on every boot, so they outlive a restart without
// fighting whichever patch layer happens to define the entry.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const PLUGIN_ID = 'dsh-mcp-switch'
const MCP_CLIENT_MODULE = '@deepseek-ai/dsh-mcp-client'
const BASE = '/mcp-switch/api'
const TOKEN_ROUTE = `${BASE}/token`
const STATE_ROUTE = `${BASE}/state`
const TOGGLE_ROUTE = `${BASE}/toggle`
const HTTP_TOKEN_MIN_LENGTH = 32

export const name = PLUGIN_ID
export const inject = ['tools', 'loader']

// --- small helpers -----------------------------------------------------------------------------

/** An error carrying the HTTP status the management routes should answer with. */
function badRequest(message, status = 400) {
  const error = new Error(message)
  error.status = status
  return error
}

/**
 * Booleans only. A missing, null, 0 or misspelled value is an error — never a silent "true",
 * which would switch a 200-tool server back on because someone forgot an argument.
 */
function parseEnabled(value) {
  // Boolean only. A JSON body has real booleans, and the tool schema declares one, so a string
  // ("false"), a number (0) or a missing key is a client mistake — guessing the direction here is
  // exactly how a missing key once turned a server on.
  if (typeof value === 'boolean') return value
  return undefined
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// --- install root + persisted choices ----------------------------------------------------------

function rootDir() {
  // An explicit root keeps test runs and side-by-side Harnesses off the real state file; without
  // it everything lands under the plugin's own data directory as usual.
  const override = typeof process.env.DSH_MCP_SWITCH_ROOT === 'string' ? process.env.DSH_MCP_SWITCH_ROOT.trim() : ''
  if (override) return path.resolve(override)
  return path.join(os.homedir(), '.dsh', 'plugins-data', PLUGIN_ID)
}

function stateFile() {
  return path.join(rootDir(), 'state.json')
}

function backupFile() {
  return path.join(rootDir(), 'state.json.bak')
}

/**
 * Read persisted choices. A missing file is normal (nothing switched yet); an unreadable or
 * corrupt one is NOT — reporting it as an empty state would silently drop every choice and let
 * reconcile() mount all the servers the user had deliberately turned off.
 */
function readState() {
  const file = stateFile()
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { version: 1, servers: {}, error: null }
    return { version: 1, servers: {}, error: `could not read ${file}: ${error && error.message ? error.message : String(error)}` }
  }
  const parse = (text) => {
    const parsed = JSON.parse(text)
    if (!isPlainObject(parsed) || !isPlainObject(parsed.servers)) throw new Error('state.json has no servers object')
    return parsed.servers
  }
  try {
    return { version: 1, servers: parse(raw), error: null }
  } catch (primary) {
    // Corruption: try the last good copy before giving up on the choices entirely.
    try {
      const servers = parse(fs.readFileSync(backupFile(), 'utf8'))
      return {
        version: 1,
        servers,
        error: `state.json was unreadable (${primary && primary.message ? primary.message : primary}); recovered the last good copy from ${backupFile()}`,
      }
    } catch {
      return {
        version: 1,
        servers: {},
        error: `state.json is corrupt (${primary && primary.message ? primary.message : primary}) and there is no usable backup — earlier switches are lost`,
      }
    }
  }
}

function writeState(state) {
  const dir = rootDir()
  const file = stateFile()
  const tmp = `${file}.tmp`
  const text = `${JSON.stringify({ version: 1, servers: state.servers }, null, 2)}\n`
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    // Keep the previous good copy before replacing it: readState() falls back to it if the
    // main file is ever truncated.
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, backupFile())
    } catch { /* a missing backup only costs the recovery path, not the write */ }
    fs.renameSync(tmp, file)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* the temp file may not exist */ }
    throw new Error(`could not persist MCP switch state: ${error && error.message ? error.message : String(error)}`)
  }
}

// --- loader tree inspection --------------------------------------------------------------------

/**
 * The running loader. `loader` is in our inject list, so the service is also reachable as
 * `ctx.loader`; `ctx.get()` is the older spelling and still worth trying first-class here so a
 * profile that provides it differently does not silently yield an empty server list.
 */
function loaderOf(ctx) {
  if (!ctx) return undefined
  if (ctx.loader && typeof ctx.loader.entries === 'function') return ctx.loader
  if (typeof ctx.get === 'function') {
    try {
      const loader = ctx.get('loader')
      if (loader && typeof loader.entries === 'function') return loader
    } catch {
      /* service not provided in this context */
    }
  }
  return undefined
}

/**
 * Every non-group entry that loads the mcp-client plugin, in tree order.
 * Matches either the exact module specifier or the plugin's own `name` export, so
 * entries that reach the module through a path alias are still recognised.
 */
function isMcpEntry(entry) {
  const specifier = entry.options && typeof entry.options.name === 'string' ? entry.options.name : ''
  if (specifier === MCP_CLIENT_MODULE) return true
  const exported = entry.moduleNamespace && typeof entry.moduleNamespace.name === 'string' ? entry.moduleNamespace.name : ''
  return exported === 'mcp-client'
}

function mcpEntries(loader) {
  const rows = []
  if (!loader || typeof loader.entries !== 'function') return rows
  for (const entry of loader.entries()) {
    if (!entry || !entry.options || entry.options.group) continue
    if (!isMcpEntry(entry)) continue
    rows.push(entry)
  }
  return rows
}

function serverNameOf(entry) {
  const config = entry.options && entry.options.config ? entry.options.config : {}
  if (typeof config.serverName === 'string' && config.serverName) return config.serverName
  return typeof entry.options.id === 'string' ? entry.options.id : 'unknown'
}

function transportOf(entry) {
  const config = entry.options && entry.options.config ? entry.options.config : {}
  // dsh-mcp-client >= 0.3 requires an explicit transport. Prefer it over guessing from
  // optional command/url fields, which older profiles may still carry alongside it.
  if (config.transport === 'stdio') return 'stdio'
  if (config.transport === 'streamable-http') return 'http'
  if (typeof config.command === 'string' && config.command) return 'stdio'
  if (typeof config.url === 'string' && config.url) return 'http'
  return 'unknown'
}

function isRunning(entry) {
  return Boolean(entry.fiber && entry.fiber.uid != null)
}

/**
 * Project a live ToolDefinition to the fields the model actually receives.
 * dsh-tools >= 0.3 exposes full definitions through getAll() and no longer has schemas().
 * Old kernels returned already-projected schemas from schemas(); projecting those again is a no-op.
 */
function projectForModel(definition) {
  const { name, description, parameters, deferLoading } = definition
  return {
    name,
    description,
    parameters,
    ...(deferLoading === true ? { deferLoading } : {}),
  }
}

function liveToolSchemas(ctx) {
  const tools = ctx && ctx.tools
  if (!tools) return []
  if (typeof tools.getAll === 'function') {
    const definitions = tools.getAll()
    return Array.isArray(definitions) ? definitions.map(projectForModel) : []
  }
  if (typeof tools.schemas === 'function') {
    const schemas = tools.schemas()
    return Array.isArray(schemas) ? schemas : []
  }
  return []
}

/** Tool count and schema cost of one server, measured from the live tool registry. */
function measure(ctx, serverName) {
  const prefix = `mcp__${serverName}__`
  let toolCount = 0
  let schemaBytes = 0
  let schemas = []
  try {
    schemas = liveToolSchemas(ctx)
  } catch {
    schemas = []
  }
  for (const schema of schemas) {
    if (!schema || typeof schema.name !== 'string') continue
    if (!schema.name.startsWith(prefix)) continue
    toolCount += 1
    try {
      schemaBytes += JSON.stringify(schema).length
    } catch {
      /* an unserialisable projection still counts as a tool */
    }
  }
  return { toolCount, schemaBytes }
}

function describe(ctx, entry, state) {
  const id = typeof entry.options.id === 'string' ? entry.options.id : ''
  const serverName = serverNameOf(entry)
  const record = state.servers[id]
  const running = isRunning(entry)
  const live = running ? measure(ctx, serverName) : { toolCount: 0, schemaBytes: 0 }
  return {
    id,
    serverName,
    transport: transportOf(entry),
    module: MCP_CLIENT_MODULE,
    enabled: !entry.disabled,
    running,
    managed: record !== undefined,
    toolCount: running ? live.toolCount : (record && Number.isFinite(record.toolCount) ? record.toolCount : 0),
    schemaBytes: running ? live.schemaBytes : (record && Number.isFinite(record.schemaBytes) ? record.schemaBytes : 0),
    lastSwitchedAt: record && typeof record.at === 'string' ? record.at : null,
  }
}

function snapshot(ctx) {
  const state = readState()
  const rows = mcpEntries(loaderOf(ctx)).map((entry) => describe(ctx, entry, state))
  // tools/schemaBytes are what the NEXT request actually carries, so they only count rows that
  // are on. A switched-off server keeps its measurements in savedTools/savedSchemaBytes — that
  // is the whole point of the plugin, and mixing the two would overstate the live tax.
  const totals = rows.reduce((acc, row) => {
    if (row.enabled) {
      acc.enabledServers += 1
      acc.tools += row.toolCount
      acc.schemaBytes += row.schemaBytes
    } else {
      acc.disabledServers += 1
      acc.savedTools += row.toolCount
      acc.savedSchemaBytes += row.schemaBytes
    }
    return acc
  }, { enabledServers: 0, disabledServers: 0, tools: 0, schemaBytes: 0, savedTools: 0, savedSchemaBytes: 0 })
  const payload = { ok: true, plugin: PLUGIN_ID, servers: rows, totals, statePath: stateFile(), at: new Date().toISOString() }
  // A corrupt state file is not a normal empty one: say so instead of letting the caller believe
  // nothing was ever switched.
  if (state.error) payload.warning = state.error
  return payload
}

// --- switching ---------------------------------------------------------------------------------

/**
 * Which entries a selector means. `id` wins when it matches; `serverName` is only the fallback,
 * so a call that names both can never fan out to two servers. If both are given and they point
 * at different entries, that is an ambiguous request and the caller has to pick one.
 */
function resolveEntries(ctx, selector) {
  const all = mcpEntries(loaderOf(ctx))
  if (selector && selector.all === true) return all

  const wantedId = selector && typeof selector.id === 'string' ? selector.id.trim() : ''
  const wantedServer = selector && typeof selector.server === 'string' ? selector.server.trim() : ''
  if (!wantedId && !wantedServer) {
    throw badRequest('a selector is required: pass server, id, or all:true — call mcp_switch_list to see what is mounted')
  }

  const byId = wantedId
    ? all.filter((entry) => {
      const id = typeof entry.options.id === 'string' ? entry.options.id : ''
      return id === wantedId || id.endsWith(`:${wantedId}`)
    })
    : []
  const byServer = wantedServer ? all.filter((entry) => serverNameOf(entry) === wantedServer) : []

  if (byId.length > 0 && byServer.length > 0) {
    const overlap = byId.filter((entry) => byServer.includes(entry))
    if (overlap.length === 0) {
      const ids = byServer.map((entry) => entry.options.id).join(', ')
      throw badRequest(`id "${wantedId}" and server "${wantedServer}" name different entries (${ids}); pass one of them, not both`)
    }
    return overlap
  }
  const hits = byId.length > 0 ? byId : byServer
  if (hits.length === 0) {
    const known = all.map((entry) => `${serverNameOf(entry)} (${entry.options.id})`).join(', ') || 'none'
    throw badRequest(`no MCP server entry matches ${wantedId ? `id "${wantedId}"` : `server "${wantedServer}"`}; mounted: ${known}`, 404)
  }
  return hits
}

/**
 * Measure after the server comes back. The tools only appear once the handshake finishes and the
 * server has listed them, so an immediate measurement reads 0 and makes the panel claim the
 * server costs nothing. Poll and keep the first non-empty reading.
 *
 * The budget is 12 s, not 3 s: a cold `rea.mjs` needs ~3.8 s just to list its 207 tools, so the
 * old 3 s window recorded 0/0 for every ON and a later OFF then had nothing to remember.
 */
async function measureWhenSettled(ctx, serverName, timeoutMs = 12_000, stepMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last = measure(ctx, serverName)
  while (last.toolCount === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, stepMs))
    last = measure(ctx, serverName)
  }
  return last
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** The measurements already on disk, used when the live server cannot be measured any more. */
function previousMeasure(record) {
  return {
    toolCount: record && Number.isFinite(record.toolCount) ? record.toolCount : 0,
    schemaBytes: record && Number.isFinite(record.schemaBytes) ? record.schemaBytes : 0,
  }
}

/**
 * Ghost mount: the fiber exists so `isRunning()` says yes, but no tool was ever registered —
 * a rollback that disposed the entry mid-handshake leaves the loader convinced it already
 * mounted, and the next `disabled:false` only rebuilds the fiber shell. Taking the entry down,
 * waiting for the fiber to actually leave, and bringing it back is what makes the handshake run
 * again.
 */
async function remount(entry) {
  await entry.update({ disabled: true })
  const deadline = Date.now() + 3000
  while (entry.fiber && Date.now() < deadline) await sleep(50)
  await entry.update({ disabled: false })
}

/**
 * One switch at a time, process-wide.
 *
 * Two requests in flight each read the same old snapshot, each build their own `next`, and the
 * later write wins — while the earlier one already changed the live tree. A restart then
 * "restores" the loser's choice. A double click on a panel row is enough to hit this, so every
 * path that touches state.json queues here.
 */
let switchChain = Promise.resolve()

function serialize(task) {
  const run = switchChain.then(task, task)
  switchChain = run.then(() => {}, () => {})
  return run
}

async function applySwitch(ctx, entry, enabled) {
  const id = typeof entry.options.id === 'string' ? entry.options.id : ''
  const serverName = serverNameOf(entry)
  const state = readState()
  const previous = state.servers[id]
  const wasDisabled = entry.disabled

  if (!enabled) {
    // Remember what this server was costing before its tools disappear. If it is already off, or
    // the live registry has nothing to show, keep the earlier numbers instead of zeroing the only
    // evidence of what the switch bought.
    const live = isRunning(entry) ? measure(ctx, serverName) : { toolCount: 0, schemaBytes: 0 }
    const remembered = previousMeasure(previous)
    const before = live.toolCount > 0 ? live : remembered
    const next = {
      version: 1,
      servers: {
        ...state.servers,
        [id]: { serverName, enabled: false, toolCount: before.toolCount, schemaBytes: before.schemaBytes, at: new Date().toISOString() },
      },
    }
    // Persist first: a disk failure must not leave memory switched and the file claiming
    // otherwise, which would silently roll back on the next boot.
    writeState(next)
    try {
      await entry.update({ disabled: true })
    } catch (error) {
      try { writeState({ version: 1, servers: state.servers }) } catch { /* the original error matters more */ }
      throw error
    }
    return { id, serverName, enabled: false, restarted: false }
  }

  const expected = previousMeasure(previous)
  await entry.update({ disabled: false })
  // `Entry._init()` swallows an import failure (it only logs), so the update resolving proves
  // nothing on its own. Ask the tree whether the fiber actually came back before claiming so.
  const running = isRunning(entry)
  // A server that has never been measured gets the shorter budget so a queue of ONs is not held
  // for 12 s each; one with a known size is worth waiting out, because the number is what a later
  // OFF falls back on.
  let live = running
    ? await measureWhenSettled(ctx, serverName, expected.toolCount > 0 ? 12_000 : 8_000)
    : { toolCount: 0, schemaBytes: 0 }
  // Running but no tools at all: a ghost mount, not a cheap server. Rebuild it and measure again.
  if (running && live.toolCount === 0 && expected.toolCount > 0) {
    await remount(entry)
    if (isRunning(entry)) live = await measureWhenSettled(ctx, serverName, 12_000)
  }
  // Recording 0 for a live server is what made a later OFF zero the saved numbers, so fall back
  // to what the file already knew.
  const record = live.toolCount > 0 ? live : expected
  const next = {
    version: 1,
    servers: {
      ...state.servers,
      [id]: { serverName, enabled: true, toolCount: record.toolCount, schemaBytes: record.schemaBytes, at: new Date().toISOString() },
    },
  }
  try {
    writeState(next)
  } catch (error) {
    // Put the entry back where it was so the running tree matches the disk the caller still has.
    // Take it all the way down first: leaving a fiber that began a handshake behind is exactly
    // the ghost mount the next attempt would have to heal.
    try {
      await entry.update({ disabled: true })
      const deadline = Date.now() + 3000
      while (entry.fiber && Date.now() < deadline) await sleep(50)
      if (wasDisabled !== true) await entry.update({ disabled: false })
    } catch { /* best effort */ }
    throw error
  }
  const outcome = { id, serverName, enabled: true, restarted: running }
  if (!running) {
    outcome.warning =
      'the entry was re-enabled but its plugin did not mount — the module probably cannot be resolved from this profile; check the Host log'
  } else if (record.toolCount === 0) {
    outcome.warning =
      'the entry is running but never listed a tool — the server may still be starting, or it lists nothing'
  }
  return outcome
}

async function switchMany(ctx, selector, enabled) {
  // Validate outside the queue: a bad selector should answer immediately instead of waiting
  // behind a slow handshake.
  const entries = resolveEntries(ctx, selector)
  const outcomes = await serialize(async () => {
    const rows = []
    for (const entry of entries) {
      try {
        rows.push(await applySwitch(ctx, entry, enabled))
      } catch (error) {
        rows.push({
          id: typeof entry.options.id === 'string' ? entry.options.id : '',
          serverName: serverNameOf(entry),
          enabled: !entry.disabled,
          error: error && error.message ? error.message : String(error),
        })
      }
    }
    return rows
  })
  // Report a persist failure as a failed call, not as a success with an error buried in a field.
  const failed = outcomes.filter((row) => row.error)
  if (failed.length === outcomes.length && outcomes.length > 0) {
    throw badRequest(failed.map((row) => row.error).join('; '), 500)
  }
  return outcomes
}

/**
 * Re-apply persisted choices to the live tree. Runs at boot and again shortly after, because
 * the loader mounts entries concurrently and one may still be starting when we first look.
 *
 * It shares the switch queue and reads the state file inside it: boot-time restore and a user
 * click arriving together would otherwise read the same snapshot and split memory from disk —
 * the exact divergence P1-A was about.
 */
async function reconcile(ctx) {
  return serialize(async () => {
    const state = readState()
    if (state.error) {
      // Never "restore" from a state we could not read: with no records every entry looks like it
      // was never switched, and the pass would mount exactly the servers the user turned off.
      try { ctx.logger?.warn?.(`${PLUGIN_ID}: skipping restore — ${state.error}`) } catch { /* ignore */ }
      return
    }
    const ids = Object.keys(state.servers)
    if (ids.length === 0) return
    for (const entry of mcpEntries(loaderOf(ctx))) {
      const id = typeof entry.options.id === 'string' ? entry.options.id : ''
      const record = state.servers[id]
      if (!record) continue
      const wantEnabled = record.enabled !== false
      if (wantEnabled === !entry.disabled) continue
      try {
        await entry.update({ disabled: !wantEnabled })
      } catch (error) {
        try {
          ctx.logger?.warn?.(`${PLUGIN_ID}: could not restore ${id}: ${error && error.message ? error.message : error}`)
        } catch { /* logging must never break reconcile */ }
      }
    }
  })
}

// --- formatting for the model ------------------------------------------------------------------

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function renderList(value) {
  const lines = []
  if (!value.servers || value.servers.length === 0) {
    lines.push('No MCP server is mounted in this Harness: no loader entry imports @deepseek-ai/dsh-mcp-client.')
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const saved = value.totals.savedSchemaBytes > 0
    ? ` Off switches are saving ${value.totals.savedTools} tool(s) and ${formatBytes(value.totals.savedSchemaBytes)}.`
    : ''
  lines.push(`${value.servers.length} MCP server(s): ${value.totals.enabledServers} on, ${value.totals.disabledServers} off — ${value.totals.tools} tools, ${formatBytes(value.totals.schemaBytes)} of schema in every request.${saved}`)
  if (value.warning) lines.push(`! ${value.warning}`)
  lines.push('')
  for (const row of value.servers) {
    const mark = row.enabled ? 'ON ' : 'OFF'
    const running = row.running ? 'running' : 'stopped'
    lines.push(`[${mark}] ${row.serverName}  (id ${row.id || '(no id)'}, ${row.transport}, ${running})`)
    lines.push(`      ${row.toolCount} tool(s), ${formatBytes(row.schemaBytes)}${row.managed ? `, switched ${row.lastSwitchedAt || ''}` : ''}`)
  }
  lines.push('')
  lines.push('Turn one off with mcp_switch_set (server or id + enabled:false): the tools leave the context immediately, the Harness keeps running.')
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderSwitch(value) {
  const lines = (value.outcomes || []).map((row) => {
    if (row.error) return `✗ ${row.serverName} (${row.id}): ${row.error}`
    if (row.enabled) {
      const head = row.restarted ? `✓ ${row.serverName} (${row.id}): on, server restarted` : `! ${row.serverName} (${row.id}): on, but the plugin did not mount`
      return row.warning ? `${head}\n      ${row.warning}` : head
    }
    return `✓ ${row.serverName} (${row.id}): off, its tools left the context`
  })
  if (lines.length === 0) lines.push('Nothing changed.')
  return [{ type: 'text', text: lines.join('\n') }]
}

// --- tools -------------------------------------------------------------------------------------

function listTool(ctx) {
  return {
    name: 'mcp_switch_list',
    description:
      'List every MCP server mounted in this Harness (one dsh-mcp-client entry each), whether it is on, and how many tools and how many schema bytes it costs in every request. Read-only. Use it before mcp_switch_set to see the exact serverName or entry id.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => renderList(value),
    },
    async execute() {
      return snapshot(ctx)
    },
  }
}

function setTool(ctx) {
  return {
    name: 'mcp_switch_set',
    description:
      'Turn one MCP server on or off at runtime. Off disposes its loader entry, which deregisters every mcp__<server>__* tool immediately — no Harness restart, no YAML edit; the choice is remembered and re-applied on the next boot. On starts the server again (fresh handshake, tools come back after it lists them).',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'MCP serverName, e.g. "rea" or "craft" (the middle part of mcp__<server>__<tool>).' },
        id: { type: 'string', description: 'Loader entry id instead of serverName, e.g. "rea-mcp" or "craft-anything-mcp".' },
        enabled: { type: 'boolean', description: 'true = mount the server, false = unmount its tools from the context.' },
      },
      required: ['enabled'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => renderSwitch(value),
    },
    async execute(args) {
      const enabled = parseEnabled(args && args.enabled)
      if (enabled === undefined) throw badRequest('enabled must be a boolean (true or false)')
      const hasId = Boolean(args && typeof args.id === 'string' && args.id.trim())
      const hasServer = Boolean(args && typeof args.server === 'string' && args.server.trim())
      if (!hasId && !hasServer) {
        throw badRequest('pass server or id to say which MCP server to switch; call mcp_switch_list to see what is mounted')
      }
      const outcomes = await switchMany(ctx, { id: args && args.id, server: args && args.server }, enabled)
      return { ok: true, outcomes }
    },
  }
}

function setAllTool(ctx) {
  return {
    name: 'mcp_switch_all',
    description:
      'Turn every MCP server on or off in one call — the "I am not doing reverse engineering today, stop paying for those schemas" switch. Same runtime mechanism as mcp_switch_set, and the choice is remembered across restarts.',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true = mount every MCP server, false = unmount every MCP tool from the context.' },
      },
      required: ['enabled'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => renderSwitch(value),
    },
    async execute(args) {
      const enabled = parseEnabled(args && args.enabled)
      if (enabled === undefined) throw badRequest('enabled must be a boolean (true or false)')
      const outcomes = await switchMany(ctx, { all: true }, enabled)
      return { ok: true, outcomes }
    },
  }
}

// --- HTTP management interface ----------------------------------------------------------------
// Same four fences as the rest of the ecosystem: loopback Host, same-origin, DSH connection
// admission for browser requests, and a per-process Bearer token the page bootstraps itself.

function createHttpAuth(ctx) {
  const override = typeof process.env.DSH_MCP_SWITCH_HTTP_TOKEN === 'string' ? process.env.DSH_MCP_SWITCH_HTTP_TOKEN.trim() : ''
  const token = override.length >= HTTP_TOKEN_MIN_LENGTH ? override : randomBytes(32).toString('hex')
  const tokenFile = path.join(rootDir(), 'http.token')
  try {
    fs.mkdirSync(rootDir(), { recursive: true })
    // Two files: http.token always names the token of the instance that booted last, and
    // http.<pid>.token pins this instance's own token. Two Harnesses sharing one home would
    // otherwise overwrite each other's file and leave the page presenting a stale bearer.
    const files = [tokenFile, path.join(rootDir(), `http.${process.pid}.token`)]
    for (const file of files) {
      fs.writeFileSync(file, `${token}\n`, { mode: 0o600 })
      try { fs.chmodSync(file, 0o600) } catch { /* Windows ignores POSIX modes */ }
    }
    // Drop per-pid files whose process is gone, so the directory does not accumulate them.
    for (const name of fs.readdirSync(rootDir())) {
      const match = /^http\.(\d+)\.token$/.exec(name)
      if (!match) continue
      const pid = Number(match[1])
      if (pid === process.pid) continue
      try { process.kill(pid, 0) } catch { try { fs.unlinkSync(path.join(rootDir(), name)) } catch { /* ignore */ } }
    }
  } catch { /* the in-memory token still guards the routes */ }
  return {
    token,
    tokenFile,
    connection: () => {
      try {
        const connection = ctx.get('connection')
        return connection && (typeof connection.admit === 'function' || typeof connection.requestRejection === 'function')
          ? connection
          : undefined
      } catch {
        return undefined
      }
    },
  }
}

function headerOf(headers, key) {
  if (!headers) return undefined
  const value = headers[key] ?? headers[key.toLowerCase()]
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : undefined
}

function authorityOf(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try { return new URL(`http://${value}`) } catch { return undefined }
}

function isLoopbackHostname(hostname) {
  const normal = String(hostname || '').toLowerCase()
  if (normal === 'localhost' || normal === '::1' || normal === '[::1]') return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normal)
  if (!match) return false
  const octets = match.slice(1).map(Number)
  return octets.every((part) => part >= 0 && part <= 255) && octets[0] === 127
}

function hostAllowed(req) {
  const authority = authorityOf(headerOf(req.headers, 'host'))
  return authority !== undefined && isLoopbackHostname(authority.hostname)
}

function originAllowed(req) {
  const origin = headerOf(req.headers, 'origin')
  if (origin === undefined) return true
  let parsed
  try { parsed = new URL(origin) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!isLoopbackHostname(parsed.hostname)) return false
  const authority = authorityOf(headerOf(req.headers, 'host'))
  if (!authority) return false
  return parsed.host.toLowerCase() === authority.host.toLowerCase()
}

function isBrowserRequest(req) {
  const site = headerOf(req.headers, 'sec-fetch-site')
  if (site !== undefined) return site !== 'none'
  return headerOf(req.headers, 'origin') !== undefined || headerOf(req.headers, 'referer') !== undefined
}

function bearerOf(req) {
  const value = headerOf(req.headers, 'authorization')
  if (typeof value !== 'string') return undefined
  const match = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]{8,4096})$/i.exec(value.trim())
  return match ? match[1] : undefined
}

function constantEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('vary', 'Origin')
  res.end(JSON.stringify(payload))
}

async function rejectRequest(req, auth, options = {}) {
  const requireToken = options.requireToken !== false
  if (!hostAllowed(req)) return 403
  if (!originAllowed(req)) return 403
  if (isBrowserRequest(req)) {
    const connection = auth.connection()
    if (!connection) return 401
    const request = { headers: req.headers, method: req.method, url: req.url, socket: req.socket }
    try {
      if (typeof connection.admit === 'function') {
        // dsh-client-connection >= 0.3: the host owns trust + authentication and returns
        // { peer } on success or { rejection: 401 | 403 | 503 }. Anything malformed fails closed.
        const admission = await connection.admit(request)
        const admitted = Boolean(admission && typeof admission === 'object' && admission.peer)
        if (!admitted) {
          const rejection = admission && admission.rejection
          return rejection === 403 || rejection === 503 ? rejection : 401
        }
        // Admitted browser connection; the per-process Bearer check below still applies
        // to state/toggle. The token bootstrap route opts out of that second check.
      } else {
        // Pre-0.3 connection service. Keep the old fallback for profiles on older kernels.
        const rejection = await connection.requestRejection({ headers: req.headers })
        if (rejection === 401 || rejection === 403) return rejection
      }
    } catch {
      return 401
    }
  }
  if (requireToken && !constantEquals(bearerOf(req), auth.token)) return 401
  return undefined
}

function guarded(handler, auth, options = {}) {
  return async (req, res) => {
    const rejection = await rejectRequest(req, auth, options)
    if (rejection !== undefined) {
      sendJson(res, rejection, {
        ok: false,
        error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'service_unavailable' : 'forbidden',
        hint: rejection === 401 ? `management routes require Authorization: Bearer <token> from ${TOKEN_ROUTE}` : undefined,
      })
      return
    }
    try {
      await handler(req, res)
    } catch (error) {
      const status = error && Number.isInteger(error.status) ? error.status : 500
      if (status >= 500) {
        try { ctx.logger?.warn?.(`${PLUGIN_ID}: ${error && error.message ? error.message : error}`) } catch { /* logging must not mask the response */ }
      }
      sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error) })
    }
  }
}

async function readJsonBody(req, limit = 16 * 1024) {
  const type = headerOf(req.headers, 'content-type')
  // Only JSON: a text/plain body is a cross-site simple request, and executing it would leave
  // an entry point that never sees a preflight.
  if (type === undefined || !/^application\/json\b/i.test(type.trim())) {
    throw badRequest(`content-type must be application/json (got ${type === undefined ? 'none' : type})`, 415)
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw badRequest(`request body exceeds ${limit} bytes`, 413)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw badRequest(`invalid JSON body: ${error && error.message ? error.message : String(error)}`)
  }
  if (!isPlainObject(parsed)) throw badRequest('body must be a JSON object such as {"server":"rea","enabled":false}')
  return parsed
}

/** Turn a toggle body into a validated { selector, enabled } pair, or throw a 400. */
function parseToggleBody(body) {
  const enabled = parseEnabled(body.enabled)
  if (enabled === undefined) {
    throw badRequest('enabled must be a boolean (true or false); omit nothing — a missing value is not "on"')
  }
  const hasAll = body.all === true
  const hasId = typeof body.id === 'string' && body.id.trim().length > 0
  const hasServer = typeof body.server === 'string' && body.server.trim().length > 0
  if (hasAll && (hasId || hasServer)) {
    throw badRequest('use either all:true or id/server, not both')
  }
  if (!hasAll && !hasId && !hasServer) {
    throw badRequest('pass all:true, or a server name, or an entry id')
  }
  const known = ['all', 'id', 'server', 'enabled']
  const unknown = Object.keys(body).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw badRequest(`unknown field(s): ${unknown.join(', ')}; accepted: ${known.join(', ')}`)
  }
  return { selector: hasAll ? { all: true } : { id: body.id, server: body.server }, enabled }
}

// --- plugin ------------------------------------------------------------------------------------

export function apply(ctx, config) {
  const settings = config || {}

  ctx.effect(() => {
    const disposers = []
    for (const definition of [listTool(ctx), setTool(ctx), setAllTool(ctx)]) {
      disposers.push(ctx.tools.register(definition))
    }
    return () => {
      while (disposers.length > 0) {
        try { disposers.pop()?.() } catch { /* ignore */ }
      }
    }
  }, 'dsh-mcp-switch: switchboard tools')

  // Restore persisted choices. The loader mounts entries concurrently, so look again shortly
  // after boot — the second pass is what catches an entry that was still starting the first time.
  ctx.effect(() => {
    const timers = []
    const run = () => { reconcile(ctx).catch(() => {}) }
    run()
    for (const delay of [400, 2000, 6000]) timers.push(setTimeout(run, delay))
    return () => { for (const timer of timers) clearTimeout(timer) }
  }, 'dsh-mcp-switch: restore persisted switches')

  // Profile reconfiguration re-creates MCP entries from YAML defaults. recompose() emits this
  // after the loader settles, so enforce persisted choices again: entries switched off at runtime
  // may just have been remounted, while this plugin's boot effect and one-shot timers will not
  // run a second time.
  ctx.on('app-boot/config-reload', () => reconcile(ctx).catch((error) => {
    try {
      ctx.logger?.warn?.(`${PLUGIN_ID}: reconcile after config reload failed: ${error && error.message ? error.message : error}`)
    } catch { /* ignore */ }
  }))

  const auth = createHttpAuth(ctx)

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: TOKEN_ROUTE,
        auth: 'anonymous',
        handler: guarded(async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'GET only' })
            return
          }
          sendJson(res, 200, { ok: true, token: auth.token })
        }, auth, { requireToken: false }),
      }),
      'dsh-mcp-switch: token route',
    )

    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: STATE_ROUTE,
        auth: 'anonymous',
        handler: guarded(async (req, res) => {
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'GET only' })
            return
          }
          sendJson(res, 200, snapshot(ctx))
        }, auth),
      }),
      'dsh-mcp-switch: state route',
    )

    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: TOGGLE_ROUTE,
        auth: 'anonymous',
        handler: guarded(async (req, res) => {
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST only' })
            return
          }
          const body = await readJsonBody(req)
          const { selector, enabled } = parseToggleBody(body)
          const outcomes = await switchMany(ctx, selector, enabled)
          sendJson(res, 200, { ok: true, outcomes, state: snapshot(ctx) })
        }, auth),
      }),
      'dsh-mcp-switch: toggle route',
    )
  })

  if (settings.debug === true) {
    try { ctx.logger?.info?.(`${PLUGIN_ID}: mounted, state at ${stateFile()}`) } catch { /* ignore */ }
  }
}

export { parseEnabled, resolveEntries, parseToggleBody, readJsonBody, badRequest, isPlainObject, serverNameOf, transportOf }
