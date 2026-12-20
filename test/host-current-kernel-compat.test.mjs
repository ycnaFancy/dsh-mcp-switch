import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, transportOf } from '../host/index.js'

const TOKEN_ROUTE = '/mcp-switch/api/token'
const STATE_ROUTE = '/mcp-switch/api/state'
const TOGGLE_ROUTE = '/mcp-switch/api/toggle'

function makeHarness(t, { entries = [], tools = { getAll: () => [] }, connection } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-switch-compat-'))
  const previousRoot = process.env.DSH_MCP_SWITCH_ROOT
  process.env.DSH_MCP_SWITCH_ROOT = root
  const cleanups = []
  const definitions = []
  const listeners = new Map()
  const routes = []

  const ctx = {
    tools: {
      register(definition) {
        definitions.push(definition)
        return tools.register ? tools.register(definition) : () => {}
      },
      ...tools,
    },
    loader: { entries: () => entries },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on(event, listener) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => {}
    },
    inject(names, callback) {
      if (!names.includes('webServer')) return
      const webCtx = {
        effect(fn) {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
          return cleanup
        },
        webServer: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        },
      }
      callback(webCtx)
    },
    get(name) {
      return name === 'connection' ? connection : undefined
    },
    logger: { warn() {}, info() {} },
  }

  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup() } catch { /* best effort */ }
    }
    if (previousRoot === undefined) delete process.env.DSH_MCP_SWITCH_ROOT
    else process.env.DSH_MCP_SWITCH_ROOT = previousRoot
    fs.rmSync(root, { recursive: true, force: true })
  })

  apply(ctx)
  return { ctx, root, definitions, routes, listeners }
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
    json() { return JSON.parse(this.body) },
  }
}

async function invoke(route, request) {
  const response = fakeResponse()
  await route.handler(request, response)
  return response
}

function request(pathname, headers = {}, method = 'GET') {
  const socket = { remoteAddress: '127.0.0.1' }
  return { method, url: pathname, headers, socket }
}

function fixtureEntry() {
  return {
    options: {
      id: 'rea-mcp',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'rea', transport: 'streamable-http', url: 'http://127.0.0.1:9123/mcp' },
    },
    disabled: false,
    fiber: { uid: 1 },
    async update(options) {
      this.disabled = options.disabled === true
      this.fiber = this.disabled ? undefined : { uid: 2 }
    },
  }
}

test('live MCP measurements use current getAll() definitions and persist real savings', async (t) => {
  const entry = fixtureEntry()
  const active = { value: true }
  const mcpDefinitions = [
    {
      name: 'mcp__rea__search',
      description: 'Search indexed documents',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    },
    {
      name: 'mcp__rea__fetch',
      description: 'Fetch one document',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      deferLoading: true,
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    },
  ]
  const otherDefinitions = [
    {
      name: 'mcp__other__ping',
      description: 'Another server',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    },
    {
      name: 'ordinary_tool',
      description: 'Not an MCP tool',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    },
  ]
  const originalUpdate = entry.update.bind(entry)
  entry.update = async function update(options) {
    await originalUpdate(options)
    active.value = !this.disabled
  }
  const calls = { getAll: 0, schemas: 0 }
  const tools = {
    getAll() {
      calls.getAll += 1
      return active.value ? [...mcpDefinitions, ...otherDefinitions] : otherDefinitions
    },
    schemas() {
      calls.schemas += 1
      throw new Error('removed legacy API must not be called when getAll exists')
    },
  }
  const { definitions, root } = makeHarness(t, { entries: [entry], tools })
  assert.deepEqual(definitions.map((definition) => definition.name), ['mcp_switch_list', 'mcp_switch_set', 'mcp_switch_all'])
  const list = definitions.find((definition) => definition.name === 'mcp_switch_list')
  const set = definitions.find((definition) => definition.name === 'mcp_switch_set')
  const expectedBytes = mcpDefinitions.map((definition) => JSON.stringify({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    ...(definition.deferLoading === true ? { deferLoading: true } : {}),
  }).length).reduce((sum, length) => sum + length, 0)

  const before = await list.execute({})
  assert.equal(before.servers[0].transport, 'http')
  assert.equal(before.servers[0].toolCount, 2)
  assert.equal(before.servers[0].schemaBytes, expectedBytes)
  assert.equal(before.totals.enabledServers, 1)
  assert.equal(before.totals.tools, 2)
  assert.equal(before.totals.schemaBytes, expectedBytes)
  assert.equal(calls.schemas, 0)

  const off = await set.execute({ id: 'rea-mcp', enabled: false })
  assert.equal(off.outcomes[0].enabled, false)
  assert.equal(off.outcomes[0].error, undefined)
  assert.equal(calls.schemas, 0)
  const storedOff = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).servers['rea-mcp']
  assert.equal(storedOff.enabled, false)
  assert.equal(storedOff.toolCount, 2)
  assert.equal(storedOff.schemaBytes, expectedBytes)

  const afterOff = await list.execute({})
  assert.equal(afterOff.servers[0].running, false)
  assert.equal(afterOff.servers[0].enabled, false)
  assert.equal(afterOff.servers[0].toolCount, 2)
  assert.equal(afterOff.servers[0].schemaBytes, expectedBytes)
  assert.equal(afterOff.totals.enabledServers, 0)
  assert.equal(afterOff.totals.tools, 0)
  assert.equal(afterOff.totals.savedTools, 2)
  assert.equal(afterOff.totals.savedSchemaBytes, expectedBytes)

  const on = await set.execute({ id: 'rea-mcp', enabled: true })
  assert.equal(on.outcomes[0].enabled, true)
  assert.equal(on.outcomes[0].restarted, true)
  assert.equal(on.outcomes[0].warning, undefined)
  assert.equal(calls.schemas, 0)
  const storedOn = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).servers['rea-mcp']
  assert.equal(storedOn.enabled, true)
  assert.equal(storedOn.toolCount, 2)
  assert.equal(storedOn.schemaBytes, expectedBytes)
  // list(ON), the live snapshot taken before switching OFF, and the post-remount measurement.
  // Reading the stopped entry uses the persisted record instead of querying the registry again.
  assert.ok(calls.getAll >= 3)
})

test('legacy registries exposing only schemas() remain measurable', async (t) => {
  const entry = fixtureEntry()
  const schemas = [
    { name: 'mcp__rea__search', description: 'old projected schema', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__other__ping', description: 'not rea', parameters: { type: 'object', properties: {} } },
  ]
  const { definitions } = makeHarness(t, {
    entries: [entry],
    tools: { schemas: () => schemas },
  })
  const list = definitions.find((definition) => definition.name === 'mcp_switch_list')
  const value = await list.execute({})
  assert.equal(value.servers[0].toolCount, 1)
  assert.equal(value.servers[0].schemaBytes, JSON.stringify(schemas[0]).length)
})

test('transportOf prefers the explicit dsh-mcp-client 0.3 transport field', () => {
  const entry = (config) => ({ options: { id: 'x', config } })
  assert.equal(transportOf(entry({ transport: 'stdio', command: 'server.exe' })), 'stdio')
  assert.equal(transportOf(entry({ transport: 'streamable-http', url: 'http://127.0.0.1:9000/mcp' })), 'http')
  assert.equal(transportOf(entry({ transport: 'stdio', url: 'http://stale.invalid/mcp' })), 'stdio')
  assert.equal(transportOf(entry({ transport: 'streamable-http', command: 'stale.exe' })), 'http')
  assert.equal(transportOf(entry({ command: 'legacy.exe' })), 'stdio')
  assert.equal(transportOf(entry({ url: 'http://legacy.invalid/mcp' })), 'http')
  assert.equal(transportOf(entry({ transport: 'unknown-kind' })), 'unknown')
})

test('management routes opt out of framework auth and use current connection.admit()', async (t) => {
  const admissions = []
  const connection = {
    async admit(request) {
      admissions.push(request)
      const decision = request.headers['x-test-admit']
      if (decision === '403') return { rejection: 403 }
      if (decision === '503') return { rejection: 503 }
      if (decision === '401') return { rejection: 401 }
      if (decision === 'throw') throw new Error('connection disposed')
      return { peer: { id: 'browser-peer' } }
    },
  }
  const { routes } = makeHarness(t, { connection })
  assert.deepEqual(routes.map((route) => [route.path, route.kind, route.auth]), [
    [TOKEN_ROUTE, 'exact', 'anonymous'],
    [STATE_ROUTE, 'exact', 'anonymous'],
    [TOGGLE_ROUTE, 'exact', 'anonymous'],
  ])
  const tokenRoute = routes.find((route) => route.path === TOKEN_ROUTE)
  const stateRoute = routes.find((route) => route.path === STATE_ROUTE)
  const base = { host: '127.0.0.1:3010' }

  const bootstrap = request(TOKEN_ROUTE, { ...base, 'sec-fetch-site': 'same-origin' })
  const tokenResponse = await invoke(tokenRoute, bootstrap)
  assert.equal(tokenResponse.statusCode, 200)
  const token = tokenResponse.json().token
  assert.match(token, /^[a-f0-9]{64}$/)
  assert.equal(admissions.length, 1)
  assert.equal(admissions[0].headers['sec-fetch-site'], 'same-origin')
  assert.equal(admissions[0].method, 'GET')
  assert.equal(admissions[0].url, TOKEN_ROUTE)
  assert.equal(admissions[0].socket, bootstrap.socket)

  const curlBootstrap = await invoke(tokenRoute, request(TOKEN_ROUTE, base))
  assert.equal(curlBootstrap.statusCode, 200)
  assert.equal(admissions.length, 1, 'non-browser CLI bootstrap must not depend on browser admission')

  const browserHeaders = { ...base, 'sec-fetch-site': 'same-origin' }
  const noBearer = await invoke(stateRoute, request(STATE_ROUTE, browserHeaders))
  assert.equal(noBearer.statusCode, 401)
  assert.equal(admissions.length, 2)
  const withBearer = await invoke(stateRoute, request(STATE_ROUTE, { ...browserHeaders, authorization: `Bearer ${token}` }))
  assert.equal(withBearer.statusCode, 200)
  assert.deepEqual(withBearer.json().servers, [])

  const cliState = await invoke(stateRoute, request(STATE_ROUTE, { ...base, authorization: `Bearer ${token}` }))
  assert.equal(cliState.statusCode, 200)
  assert.equal(admissions.length, 3, 'curl state request with Bearer must not require browser admission')
  const badCliToken = await invoke(stateRoute, request(STATE_ROUTE, { ...base, authorization: 'Bearer wrong-token-000000' }))
  assert.equal(badCliToken.statusCode, 401)

  for (const [decision, expected] of [['401', 401], ['403', 403], ['503', 503], ['throw', 401]]) {
    const denied = await invoke(stateRoute, request(STATE_ROUTE, {
      ...browserHeaders,
      authorization: `Bearer ${token}`,
      'x-test-admit': decision,
    }))
    assert.equal(denied.statusCode, expected)
    assert.equal(denied.json().ok, false)
  }
  const unavailable = await invoke(stateRoute, request(STATE_ROUTE, {
    ...browserHeaders,
    authorization: `Bearer ${token}`,
    'x-test-admit': '503',
  }))
  assert.equal(unavailable.json().error, 'service_unavailable')

  const before = admissions.length
  const wrongHost = await invoke(stateRoute, request(STATE_ROUTE, {
    host: 'attacker.invalid:3010',
    authorization: `Bearer ${token}`,
  }))
  assert.equal(wrongHost.statusCode, 403)
  assert.equal(admissions.length, before)
  const wrongOrigin = await invoke(stateRoute, request(STATE_ROUTE, {
    ...browserHeaders,
    origin: 'http://attacker.invalid',
    authorization: `Bearer ${token}`,
  }))
  assert.equal(wrongOrigin.statusCode, 403)
  assert.equal(admissions.length, before)
})

test('pre-0.3 connection.requestRejection() remains a guarded fallback', async (t) => {
  const calls = []
  const connection = {
    requestRejection(request) {
      calls.push(request)
      return request.headers['x-old-deny'] ? 401 : undefined
    },
  }
  const { routes } = makeHarness(t, { connection })
  const tokenRoute = routes.find((route) => route.path === TOKEN_ROUTE)
  const stateRoute = routes.find((route) => route.path === STATE_ROUTE)
  const base = { host: 'localhost:3010', 'sec-fetch-site': 'same-origin' }

  const tokenResponse = await invoke(tokenRoute, request(TOKEN_ROUTE, base))
  assert.equal(tokenResponse.statusCode, 200)
  const token = tokenResponse.json().token
  assert.equal(calls.length, 1)
  assert.ok(calls[0].headers)

  const denied = await invoke(stateRoute, request(STATE_ROUTE, {
    ...base,
    authorization: `Bearer ${token}`,
    'x-old-deny': '1',
  }))
  assert.equal(denied.statusCode, 401)
  const allowed = await invoke(stateRoute, request(STATE_ROUTE, { ...base, authorization: `Bearer ${token}` }))
  assert.equal(allowed.statusCode, 200)
  assert.equal(calls.length, 3)
  const cli = await invoke(stateRoute, request(STATE_ROUTE, {
    host: 'localhost:3010',
    authorization: `Bearer ${token}`,
  }))
  assert.equal(cli.statusCode, 200)
  assert.equal(calls.length, 3, 'non-browser requests never invoke the legacy hook')
})
