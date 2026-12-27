import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { apply } from '../host/index.js'

// The installed desktop kernel is read-only test input. DSH_KERNEL_NODE_MODULES can point at
// another @deepseek-ai installation (for example the sibling node_modules of the current dsh).
const KERNEL_MODULES = process.env.DSH_KERNEL_NODE_MODULES
  || 'D:/Agent/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai'
const TOOLS_ENTRY = path.join(KERNEL_MODULES, 'dsh-tools', 'lib', 'index.js')
const CORDIS_ENTRY = path.join(KERNEL_MODULES, 'cordis', 'lib', 'index.js')
const TOOLS_MANIFEST = path.join(KERNEL_MODULES, 'dsh-tools', 'package.json')
const HOST_MANIFEST = path.join(KERNEL_MODULES, 'dsh', 'package.json')
const SEMVER_MANIFEST = path.join(path.dirname(KERNEL_MODULES), 'semver', 'package.json')

test('the installed DSH kernel accepts and projects all three host tool definitions', async (t) => {
  if (!fs.existsSync(TOOLS_ENTRY) || !fs.existsSync(CORDIS_ENTRY) || !fs.existsSync(TOOLS_MANIFEST)) {
    t.skip(`DSH kernel modules not present at ${KERNEL_MODULES}`)
    return
  }
  const { Context } = await import(pathToFileURL(CORDIS_ENTRY).href)
  const { ToolsService, projectToolSchema } = await import(pathToFileURL(TOOLS_ENTRY).href)
  const kernel = JSON.parse(fs.readFileSync(TOOLS_MANIFEST, 'utf8'))
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools() { return () => {} } })
  const tools = new ToolsService(ctx)

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-switch-runtime-'))
  const previousRoot = process.env.DSH_MCP_SWITCH_ROOT
  process.env.DSH_MCP_SWITCH_ROOT = root
  const cleanups = []
  const definitions = []
  const outer = {
    tools: {
      register(definition) {
        definitions.push(definition)
        // This is the real dsh-tools validator/pipeline registration, not a shape mock.
        return tools.register(definition)
      },
    },
    loader: { entries: () => [] },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return cleanup
    },
    on() { return () => {} },
    inject() {},
    get() { return undefined },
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

  apply(outer)
  assert.deepEqual(definitions.map((definition) => definition.name), ['mcp_switch_list', 'mcp_switch_set', 'mcp_switch_all'])
  for (const definition of definitions) {
    assert.equal(typeof definition.output.render, 'function')
    const projected = projectToolSchema(definition)
    assert.deepEqual(Object.keys(projected).sort(), ['description', 'name', 'parameters'])
    assert.deepEqual(JSON.parse(JSON.stringify(projected)), projected)
  }

  // Execution returns a plain projection value which the definition can render through the
  // current output contract. An empty fixture needs no root selection or MCP process.
  const list = definitions.find((definition) => definition.name === 'mcp_switch_list')
  const value = await list.execute({})
  assert.deepEqual(value.servers, [])
  const blocks = list.output.render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /No MCP server is mounted/)
  t.diagnostic(`validated against @deepseek-ai/dsh-tools ${kernel.version} at ${TOOLS_ENTRY}`)
})

test('plugin manifests declare a semver range satisfied by the installed DSH rc', (t) => {
  if (!fs.existsSync(SEMVER_MANIFEST) || !fs.existsSync(HOST_MANIFEST)) {
    t.skip('installed semver or DSH manifest not present')
    return
  }
  const require = createRequire(import.meta.url)
  const semver = require(path.dirname(SEMVER_MANIFEST))
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(new URL('../dsh.plugin.json', import.meta.url), 'utf8'))
  const hostVersion = JSON.parse(fs.readFileSync(HOST_MANIFEST, 'utf8')).version
  assert.equal(pkg.version, manifest.version)
  assert.equal(pkg.engines.dsh, manifest.engines.dsh)
  assert.ok(semver.satisfies(hostVersion, pkg.engines.dsh), `${pkg.engines.dsh} must admit ${hostVersion}`)
  assert.ok(semver.satisfies('0.4.0', pkg.engines.dsh), 'stable 0.4.x must remain inside the supported range')
  assert.ok(!semver.satisfies('0.3.0-rc.4', pkg.engines.dsh), 'the 0.3 line is no longer declared compatible')
  t.diagnostic(`dsh-mcp-switch ${pkg.version}: engines.dsh ${pkg.engines.dsh} admits @deepseek-ai/dsh ${hostVersion}`)
})
