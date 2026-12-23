/**
 * 隔离 smoke test：用临时目录 + 假 ctx 跑完整的「清单 → dry-run → 真删 → 幂等」流程。
 * 不接触真实 ~/.dsh，不依赖运行中的 Harness。
 *
 *   node test/smoke.mjs
 *
 * 覆盖：
 *   1) 清单状态（ready / live / missing-log / format）
 *   2) dry-run 不产生写操作
 *   3) 真删：隔离区清理、缓存行、注册表、句柄关闭
 *   4) 被其它进程占用（独占句柄失败）→ 跳过，目录保持
 *   5) 非当前格式 → 拒绝且不迁移、不取句柄
 *   6) 仅清理注册表（日志已不存在）
 *   7) 路径穿越 id 被拒绝
 *   8) 新路由的认证 / 确认头 / content-type 边界
 *   9) 归档集合为空时的 no-op
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'das-smoke-'))
const sessionsRoot = path.join(tmp, 'sessions')
const cacheRoot = path.join(tmp, 'projcache')

async function makeSession(project, id, bytes) {
  const dir = path.join(sessionsRoot, project, id)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(bytes, 1))
  await fsp.writeFile(path.join(dir, 'session.lock'), '')
  return dir
}

const dirAaa = await makeSession('--proj-a--', 'session-aaa', 2048)
const dirBbb = await makeSession('--proj-a--', 'session-bbb', 1024)
const dirHeld = await makeSession('--proj-b--', 'session-held', 512)
const dirLocked = await makeSession('--proj-b--', 'session-locked', 256)
const dirOld = await makeSession('--proj-c--', 'session-old', 128)
const dirPending = await makeSession('--proj-d--', 'session-pending', 64)
await fsp.mkdir(cacheRoot, { recursive: true })
for (const id of ['session-aaa', 'session-bbb', 'session-held', 'session-locked', 'session-old']) {
  await fsp.writeFile(path.join(cacheRoot, `${id}.json`), '{}')
}

/* ── 假 ctx ───────────────────────────────────────────────────────────────── */

const state = {
  archived: ['session-aaa', 'session-bbb', 'session-held', 'session-locked', 'session-old', 'session-pending', 'session-ghost'],
  live: new Set(['session-held']),
  logs: new Set(['session-aaa', 'session-bbb', 'session-held', 'session-locked', 'session-old', 'session-pending']),
  pending: new Set(['session-pending']),
  formats: new Map([['session-old', 'legacy']]),
  workspaces: [{ id: 'ws1', title: 'Proj A', sessionIds: ['session-aaa', 'session-bbb'] }],
  detached: [],
  unarchived: [],
  closed: [],
  opened: []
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
  sessions: { get: (id) => (state.live.has(id) ? { id } : undefined) },
  agents: { get: () => undefined },
  workspaceRegistry: {
    list: () => state.workspaces.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      sessionIds: workspace.sessionIds,
      detachSession: async (id) => {
        state.detached.push(id)
        workspace.sessionIds = workspace.sessionIds.filter((item) => item !== id)
      }
    })),
    unarchiveSession: async (id) => {
      state.unarchived.push(id)
      state.archived = state.archived.filter((item) => item !== id)
    }
  },
  sessionPersistence: {
    stat: async (id) => {
      if (!state.logs.has(id)) return undefined
      const header = { id, createdAt: Date.parse('2026-01-01T00:00:00Z'), cwd: '/tmp/proj' }
      /* pending：已创建但未落盘，stat 只返回 header/revision，没有 formatStatus。 */
      if (state.pending.has(id)) return { header, revision: 3 }
      return { header, formatStatus: state.formats.get(id) || 'current', eventCount: 1 }
    },
    open: async (id, mode) => {
      state.opened.push(`${id}:${mode}`)
      if (state.live.has(id)) {
        const error = new Error('owned')
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      if (id === 'session-locked') {
        const error = new Error('owned by another writer')
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      if (!state.logs.has(id)) {
        const error = new Error('missing')
        error.name = 'SessionPersistenceNotFoundError'
        throw error
      }
      return { close: async () => { state.closed.push(id) } }
    }
  },
  sessionQuery: { readTitle: async (id) => ({ title: `Title ${id}` }) }
}

const ctx = {
  logger: { warn() {}, info() {} },
  get: (key) => services[key],
  effect: (fn) => fn()
}

apply(ctx, { sessionsRoot, projectCacheRoot: cacheRoot })

/* ── 假 HTTP ──────────────────────────────────────────────────────────────── */

function makeReq(method, body, headers) {
  const listeners = new Map()
  const req = {
    method,
    headers: headers || {},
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
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  return req
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.statusCode = code
      this.headers = headers || {}
    },
    end(data) {
      this.body = data || ''
    }
  }
}

async function call(pathname, method, body, options = {}) {
  const route = routes.get(pathname)
  assert.ok(route, `route ${pathname} 未注册`)
  const headers = { ...(options.headers || {}) }
  const raw = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = makeReq(method, raw, headers)
  const res = makeRes()
  await route.handler(req, res)
  let json = null
  try {
    json = JSON.parse(res.body)
  } catch (err) {
    json = null
  }
  return { status: res.statusCode, json, res }
}

const NEW = '/plugins/dsh-archived-sessions'
const OLD = '/archived-sessions'
const manifest = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'))

let passed = 0
function check(name, condition) {
  assert.ok(condition, `断言失败：${name}`)
  passed += 1
}

/* ── 0) 路由契约 ──────────────────────────────────────────────────────────── */
console.log('0) 路由契约')
{
  check('版本门禁在顶层 engines.dsh', manifest.engines.dsh === '^0.3.0-rc.4' && manifest.dsh.engines === undefined)
  check('只注册新路径', routes.size === 2 && routes.has(`${NEW}/list`) && routes.has(`${NEW}/purge`))
  check('所有路由显式要求认证', [...routes.values()].every((route) => route.auth === 'required'))
  check('旧裸路径已移除', !routes.has(`${OLD}/list`) && !routes.has(`${OLD}/purge`))
}

/* ── 1) 清单 ──────────────────────────────────────────────────────────────── */
console.log('1) 清单：状态与大小')
{
  const { status, json } = await call(`${NEW}/list`, 'GET')
  check('200', status === 200 && json.ok === true)
  const byId = Object.fromEntries(json.sessions.map((item) => [item.id, item]))
  check('aaa ready', byId['session-aaa'].state === 'ready')
  check('aaa 大小 2048+lock', byId['session-aaa'].sizeBytes === 2048)
  check('held live', byId['session-held'].state === 'live')
  check('ghost missing-log', byId['session-ghost'].state === 'missing-log')
  check('old format', byId['session-old'].state === 'format')
  check('pending 状态未知', byId['session-pending'].state === 'unknown')
  check('标题来自 sessionQuery', byId['session-aaa'].title === 'Title session-aaa')
  check('工作区索引', byId['session-aaa'].workspace && byId['session-aaa'].workspace.id === 'ws1')
}

/* ── 2) dry-run ───────────────────────────────────────────────────────────── */
console.log('2) dry-run 不产生写操作')
{
  const { json } = await call(`${NEW}/purge`, 'POST', { ids: ['session-aaa'], dryRun: true }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('结果状态 ready', json.results[0].status === 'ready')
  check('目录仍在', fs.existsSync(dirAaa))
  check('未取句柄', !state.opened.includes('session-aaa:write'))
  check('dryRun=true', json.summary.dryRun === true)
}

/* ── 3) 真删 ──────────────────────────────────────────────────────────────── */
console.log('3) 真删：隔离区 / 缓存行 / 注册表 / 句柄')
{
  const { json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-aaa'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('purged', json.results[0].status === 'purged')
  check('释放字节数', json.results[0].freedBytes === 2048)
  check('目录已删除', !fs.existsSync(dirAaa))
  check('缓存行已删除', !fs.existsSync(path.join(cacheRoot, 'session-aaa.json')))
  check('注册表 detach', state.detached.includes('session-aaa'))
  check('注册表 unarchive', state.unarchived.includes('session-aaa'))
  check('句柄已关闭', state.closed.includes('session-aaa'))
  check('cleanup 无错误', json.results[0].cleanup.errors.length === 0)
  const leftovers = (await fsp.readdir(tmp)).filter((entry) => entry.startsWith('.dsh-archived-sessions-delete-'))
  check('隔离区已清理', leftovers.length === 0)
}

/* ── 4) 被占用 ────────────────────────────────────────────────────────────── */
console.log('4) 独占句柄失败 → 跳过，目录保持')
{
  const { json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-locked'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('skipped-locked', json.results[0].status === 'skipped-locked')
  check('目录仍在', fs.existsSync(dirLocked))
}

/* ── 5) 非当前格式 ────────────────────────────────────────────────────────── */
console.log('5) 非当前格式 → 拒绝且不迁移、不取句柄')
{
  const { json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-old'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('skipped-format', json.results[0].status === 'skipped-format')
  check('目录仍在', fs.existsSync(dirOld))
  check('未取句柄', !state.opened.includes('session-old:write'))
  check('格式未被改写', state.formats.get('session-old') === 'legacy')
}

/* ── 5b) 未落盘（pending）会话 ────────────────────────────────────────────── */
console.log('5b) 未落盘会话 → 跳过，不猜测格式')
{
  const { json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-pending'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('skipped-format', json.results[0].status === 'skipped-format')
  check('目录仍在', fs.existsSync(dirPending))
  check('未取句柄', !state.opened.includes('session-pending:write'))
}

/* ── 6) 仅清理注册表 ──────────────────────────────────────────────────────── */
console.log('6) 日志已不存在 → registry-only（需显式 allowMissingLog）')
{
  const refused = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-ghost'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('默认拒绝', refused.json.results[0].status === 'error')

  const { json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-ghost'], dryRun: false, confirm: true, allowMissingLog: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('registry-only', json.results[0].status === 'registry-only')
  check('归档标记已清', !state.archived.includes('session-ghost'))
  check('没有日志目录可删', !fs.existsSync(path.join(sessionsRoot, '--proj-a--', 'session-ghost')))
}

/* ── 7) 路径穿越 ──────────────────────────────────────────────────────────── */
console.log('7) 路径穿越 id 被逐条拒绝')
{
  state.archived.push('../../etc')
  const { status, json } = await call(`${NEW}/purge`, 'POST', {
    ids: ['../../etc'], dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('200（逐条结果）', status === 200)
  check('invalid-id', json.results[0].status === 'invalid-id')
  check('没有越界删除', !fs.existsSync(path.join(tmp, 'etc')))
  state.archived = state.archived.filter((id) => id !== '../../etc')
}

/* ── 8) 新路由边界 ────────────────────────────────────────────────────────── */
console.log('8) 新路由：确认头 / content-type')
{
  const noHeader = await call(`${NEW}/purge`, 'POST', { ids: ['session-bbb'], dryRun: true }, {
    headers: { 'content-type': 'application/json' }
  })
  check('缺确认头 → 403', noHeader.status === 403 && noHeader.json.code === 'missing-confirmation')

  const badType = await call(`${NEW}/purge`, 'POST', { ids: ['session-bbb'], dryRun: true }, {
    headers: { 'content-type': 'text/plain', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('错误 content-type → 415', badType.status === 415 && badType.json.code === 'unsupported-media-type')

  const missingConfirm = await call(`${NEW}/purge`, 'POST', {
    ids: ['session-bbb'], dryRun: false
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('真删缺 confirm → 400', missingConfirm.status === 400 && missingConfirm.json.code === 'missing-confirm')

  check('旧 purge 路径不存在', routes.get(`${OLD}/purge`) === undefined)
}

/* ── 9) 空集合 no-op ──────────────────────────────────────────────────────── */
console.log('9) 归档集合为空时是干净的 no-op')
{
  state.archived = []
  const { status, json } = await call(`${NEW}/purge`, 'POST', {
    all: true, dryRun: false, confirm: true
  }, {
    headers: { 'content-type': 'application/json', 'x-dsh-archived-sessions-confirmation': 'purge' }
  })
  check('200（旧路由兼容路径）', status === 200)
  check('无结果', json.results.length === 0 && json.summary.requested === 0)
}

/* ── 10) 收尾 ─────────────────────────────────────────────────────────────── */
console.log('10) 清理测试目录')
{
  const leftovers = (await fsp.readdir(tmp)).filter((entry) => entry.startsWith('.dsh-archived-sessions-delete-'))
  check('没有遗留隔离区', leftovers.length === 0)
}

await fsp.rm(tmp, { recursive: true, force: true })
console.log(`\n全部通过：${passed} 项断言`)
