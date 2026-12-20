import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../host/index.js'

test('config reload re-applies persisted OFF after a hot-reloaded entry mounts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-switch-test-'))
  const previousRoot = process.env.DSH_MCP_SWITCH_ROOT
  process.env.DSH_MCP_SWITCH_ROOT = root
  const stamp = '2026-12-20T11:54:08.551Z'
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
    version: 1,
    servers: {
      'rust-anything-mcp': {
        serverName: 'rustany',
        enabled: false,
        toolCount: 24,
        schemaBytes: 29545,
        at: stamp,
      },
    },
  }))

  const updateCalls = []
  const entry = {
    options: {
      id: 'rust-anything-mcp',
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'rustany', command: 'rust-anything.exe' },
    },
    disabled: true,
    fiber: undefined,
    moduleNamespace: undefined,
    async update(options) {
      updateCalls.push(options)
      this.disabled = options.disabled === true
      this.fiber = this.disabled ? undefined : { uid: 1 }
    },
  }

  const listeners = new Map()
  const cleanups = []
  const toolDefs = []
  const ctx = {
    tools: {
      register(definition) {
        toolDefs.push(definition)
        return () => {}
      },
      schemas: () => [],
    },
    loader: { entries: () => [entry] },
    effect(fn) {
      const cleanup = fn()
      cleanups.push(cleanup)
      return cleanup
    },
    on(event, listener) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => {}
    },
    inject() {},
    get() {
      return undefined
    },
    logger: { warn() {}, info() {} },
  }

  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup?.()
      } catch {
        /* best effort */
      }
    }
    if (previousRoot === undefined) delete process.env.DSH_MCP_SWITCH_ROOT
    else process.env.DSH_MCP_SWITCH_ROOT = previousRoot
    fs.rmSync(root, { recursive: true, force: true })
  })

  apply(ctx)
  assert.equal(toolDefs.length, 3)
  assert.equal(listeners.get('app-boot/config-reload')?.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(updateCalls, [], 'startup restore must leave an already-disabled entry alone')

  // HMR: EntryGroup.update() re-creates entries from YAML defaults. rust-anything is enabled in
  // YAML, so its fiber is mounted again while state.json still says OFF.
  entry.disabled = false
  entry.fiber = { uid: 1 }
  const reloads = listeners.get('app-boot/config-reload').map((listener) => listener())
  await Promise.all(reloads)

  assert.deepEqual(updateCalls, [{ disabled: true }])
  assert.equal(entry.disabled, true)
  assert.equal(entry.fiber, undefined)
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  assert.equal(persisted.servers['rust-anything-mcp'].enabled, false)
  assert.equal(persisted.servers['rust-anything-mcp'].at, stamp)
})
