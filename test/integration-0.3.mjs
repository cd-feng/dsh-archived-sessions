/**
 * 真实 DSH 0.3.0-rc.4 JSONL 后端集成测试。
 *
 * 不碰真实 ~/.dsh：在临时目录用真实的 dsh-session-persistence-jsonl 创建一个 current
 * 会话（v4 格式），再走本插件的 HTTP handler 完成 list → dry-run → purge，并核对
 * sessionPersistence、日志目录、投影缓存文件和注册表 stub。
 *
 * 需要从 Electron 的 Node 启动（app.asar 只能由运行中的 Electron 读取）：
 *
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/integration-0.3.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../index.js'

const installDir = process.env.DSH_INSTALL_DIR
if (installDir === undefined) {
  console.log('跳过：需要 DSH_INSTALL_DIR（由运行中的 DSH 或 Electron Node 环境设置）')
  process.exit(0)
}
const packages = path.dirname(installDir)
const importDsh = (name) => import(pathToFileURL(path.join(packages, name)).href)
const { Context } = await importDsh('cordis/lib/index.js')
const jsonlSource = path.join(packages, 'dsh-session-persistence-jsonl', 'lib', 'index.js')
const sessionSource = path.join(packages, 'dsh-session', 'lib', 'index.js')
const Jsonl = await import(pathToFileURL(jsonlSource).href)
const { SESSION_FORMAT_VERSION } = await import(pathToFileURL(sessionSource).href)

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'das-integration-'))
const sessionsRoot = path.join(tmp, 'sessions')
const cacheRoot = path.join(tmp, 'session_projcache', 'sessions')
const id = 'session-integration-0.3'
const context = new Context()

try {
  const backend = context.plugin(Jsonl, { root: sessionsRoot, compression: 'none' })
  await backend.await()
  const header = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    delegationDepth: 0
  }
  const handle = await context.sessionPersistence.create(header)
  await handle.flush()
  await handle.close()
  const before = await context.sessionPersistence.stat(id)
  assert.equal(before?.formatStatus, 'current', '真实 JSONL 后端应报告 current')
  assert.match(before.location.path, /session\.v4\.jsonl$/)

  await fs.mkdir(cacheRoot, { recursive: true })
  const cacheRow = path.join(cacheRoot, `${id}.json`)
  await fs.writeFile(cacheRow, '{}')

  const state = {
    archived: [id],
    detached: [],
    unarchived: []
  }
  const routes = new Map()
  const services = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      }
    },
    storageDomain: {
      get: () => ({ global: { get: () => ({ archivedSessionIds: [...state.archived] }) } })
    },
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    workspaceRegistry: {
      list: () => [{
        id: 'integration-workspace',
        title: 'Integration Workspace',
        sessionIds: [id],
        detachSession: async (sessionId) => { state.detached.push(sessionId) }
      }],
      unarchiveSession: async (sessionId) => {
        state.unarchived.push(sessionId)
        state.archived = state.archived.filter((value) => value !== sessionId)
      }
    },
    sessionPersistence: context.sessionPersistence,
    sessionQuery: { readTitle: async () => ({ title: 'Integration Session' }) }
  }
  const pluginContext = {
    logger: { warn() {}, info() {} },
    get: (key) => services[key],
    effect: (run) => run()
  }
  apply(pluginContext, { sessionsRoot, projectCacheRoot: cacheRoot, maxBatch: 500 })

  assert.equal(routes.size, 2)
  assert.deepEqual([...routes.values()].map((route) => route.auth), ['required', 'required'])
  assert.equal(routes.has('/archived-sessions/list'), false)

  async function call(pathname, method, body) {
    const route = routes.get(pathname)
    assert.ok(route, `route ${pathname} 未注册`)
    const listeners = new Map()
    const req = {
      method,
      headers: {
        'content-type': 'application/json',
        'x-dsh-archived-sessions-confirmation': 'purge'
      },
      on(event, callback) {
        const list = listeners.get(event) || []
        list.push(callback)
        listeners.set(event, list)
        return req
      },
      destroy() {},
      emit(event, value) {
        for (const callback of listeners.get(event) || []) callback(value)
      }
    }
    const res = {
      statusCode: 200,
      headers: {},
      body: '',
      writeHead(statusCode, headers) {
        this.statusCode = statusCode
        this.headers = headers || {}
      },
      end(data) {
        this.body = data || ''
      }
    }
    queueMicrotask(() => {
      if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
    await route.handler(req, res)
    return { status: res.statusCode, json: JSON.parse(res.body) }
  }

  const listed = await call('/plugins/dsh-archived-sessions/list', 'GET')
  assert.equal(listed.status, 200)
  assert.equal(listed.json.sessions[0].state, 'ready')
  assert.equal(listed.json.sessions[0].title, 'Integration Session')

  const dryRun = await call('/plugins/dsh-archived-sessions/purge', 'POST', {
    ids: [id], dryRun: true
  })
  assert.equal(dryRun.status, 200)
  assert.equal(dryRun.json.results[0].status, 'ready')
  assert.equal(await context.sessionPersistence.stat(id) !== undefined, true)

  const purged = await call('/plugins/dsh-archived-sessions/purge', 'POST', {
    ids: [id], dryRun: false, confirm: true
  })
  assert.equal(purged.status, 200)
  assert.equal(purged.json.results[0].status, 'purged')
  assert.equal(purged.json.results[0].cleanup.errors.length, 0)
  assert.equal(await context.sessionPersistence.stat(id), undefined)
  assert.equal(await fs.stat(path.join(sessionsRoot, '_no-cwd', id)).then(() => true, () => false), false)
  assert.equal(await fs.stat(cacheRow).then(() => true, () => false), false)
  assert.deepEqual(state.detached, [id])
  assert.deepEqual(state.unarchived, [id])

  console.log('真实 DSH 0.3.0-rc.4 JSONL 集成测试通过：list → dry-run → purge，日志/缓存/注册表均已清理')
} finally {
  await context.stop?.()
  await fs.rm(tmp, { recursive: true, force: true })
}
