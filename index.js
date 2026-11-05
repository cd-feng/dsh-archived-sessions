/**
 * dsh-archived-sessions — Host 半侧
 * ----------------------------------------------------------------------------
 * 只做一件事：把「已归档会话」彻底清掉。
 *
 * 删除的对象（一个会话的三处痕迹）：
 *   1) 会话日志目录       $DSH_HOME/sessions/<project>/<sessionId>/
 *   2) 投影缓存行         $DSH_HOME/storages/session_projcache/sessions/<sessionId>.json
 *   3) 注册表引用         workspace 域的 archivedSessionIds，以及各 Workspace 的 sessionIds
 *
 * 为什么必须由插件做：宿主的 sessionPersistence 只有 create/open/stat/list，
 * 没有删除 API（README 原话 "Nothing deletes session files"）；workspace 也只
 * 提供 archive/unarchive。删除文件与清理注册表必须由外部能力完成，本插件就是
 * 这个外部能力，并且把它做成"只碰归档集合 + 二次确认 + 逐条结果"的受控操作。
 *
 * 安全契约（对齐 @deepseek-ai/dsh-workspace README 对破坏性文件操作的要求）：
 *   - 只处理 archivedSessionIds 里的 id，绝不接受任意 id
 *   - 活着/被其它进程持锁的会话一律跳过，从不 stop、从不杀
 *   - 只删当前格式（formatStatus === 'current'）的会话，绝不为删除而迁移历史格式
 *   - 先取官方独占写句柄并一直持有到删除结束，句柄到手后重新校验身份
 *   - 路径必须落在会话根目录内、必须是真实目录（拒绝符号链接与越界）
 *   - 目录与转录文件前后各取一次 dev·ino·mode·birthtime 身份，变化即中止
 *   - 先 rename 进隔离区复核，确认无误再 rm；失败保留隔离区并如实报告
 *   - 真实删除要求 confirm=true；默认永远 dry-run
 *   - 不注册 agent 工具：删除用户历史是 user-only 授权，不给模型递刀
 *
 * 兼容性：
 *   - `connection` 不 inject：某些宿主在插件 apply 之后才注册它，Cordis 4 里读
 *     未注入属性会抛，所以按请求 ctx.get('connection') 现取（与 dsh-chat-manager 同策略）。
 *   - 路由同时挂在 /plugins/dsh-archived-sessions 与历史裸路径 /archived-sessions：
 *     新路径要求确认头，旧路径保持宽容，方便旧页面平滑过渡。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const name = 'dsh-archived-sessions'
// connection 不在此列：见文件头「兼容性」。
const inject = ['webServer']

const ROUTE_BASE = '/plugins/dsh-archived-sessions'
const LEGACY_ROUTE_BASE = '/archived-sessions'
const CONFIRMATION_HEADER = 'x-dsh-archived-sessions-confirmation'
const CONFIRMATION_VALUE = 'purge'
// 批量最大 500 个 id，128KB 足以容纳最坏情况下的请求体。
const MAX_BODY_BYTES = 128 * 1024
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const WORKSPACE_STATE_FILE = path.join(DSH_HOME, 'storages', 'workspace.json')

const DEFAULTS = {
  sessionsRoot: path.join(DSH_HOME, 'sessions'),
  projectCacheRoot: path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions'),
  maxBatch: 500,
  keepEmptyProjectDirs: false
}

/* ── 小工具 ──────────────────────────────────────────────────────────────── */

/** 取一个可选服务；取不到或抛错都返回 undefined，绝不让插件因为缺服务崩掉。 */
function service(ctx, key) {
  try {
    if (typeof ctx.get === 'function') return ctx.get(key)
  } catch (err) {
    /* 服务尚未就绪 */
  }
  return undefined
}

function errorText(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message
  return String(err)
}

/** child 是否严格位于 parent 之内（用于路径越界校验）。 */
function isInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 会话 id 必须是一个普通路径段，杜绝 ../ 与绝对路径注入。 */
function isPlainSessionId(id) {
  if (typeof id !== 'string') return false
  if (id.length === 0 || id.length > 200) return false
  if (id === '.' || id === '..') return false
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false
  return id === path.basename(id)
}

/** 合并 profile patch 传来的 config；相对路径按 DSH_HOME 解析。 */
function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const root = typeof src.sessionsRoot === 'string' && src.sessionsRoot.trim()
    ? path.resolve(DSH_HOME, src.sessionsRoot.trim())
    : DEFAULTS.sessionsRoot
  const cache = typeof src.projectCacheRoot === 'string' && src.projectCacheRoot.trim()
    ? path.resolve(DSH_HOME, src.projectCacheRoot.trim())
    : DEFAULTS.projectCacheRoot
  const maxBatch = Number(src.maxBatch)
  return {
    sessionsRoot: root,
    projectCacheRoot: cache,
    maxBatch: Number.isFinite(maxBatch) && maxBatch >= 1 ? Math.min(5000, Math.floor(maxBatch)) : DEFAULTS.maxBatch,
    keepEmptyProjectDirs: src.keepEmptyProjectDirs === true
  }
}

function isLiveInProcess(ctx, id) {
  const sessions = service(ctx, 'sessions')
  if (sessions && typeof sessions.get === 'function') {
    try {
      if (sessions.get(id) !== undefined) return true
    } catch (err) {
      /* noop */
    }
  }
  const agents = service(ctx, 'agents')
  if (agents && typeof agents.get === 'function') {
    try {
      if (agents.get(id) !== undefined) return true
    } catch (err) {
      /* noop */
    }
  }
  return false
}

const isMissing = (err) => Boolean(err) && err.code === 'ENOENT'

/* ── 归档集合 ────────────────────────────────────────────────────────────── */

/**
 * 读归档集合。首选 workspace 域的 global 状态（宿主权威、与内存一致），
 * 退化为读持久化的 workspace.json。两者都失败才算失败——绝不当成空集合，
 * 否则会把"读不到"误判为"没有归档会话"。
 *
 * @returns {{ ids: string[], source: 'domain' | 'file' }}
 */
function readArchiveSet(ctx) {
  const storageDomain = service(ctx, 'storageDomain')
  if (storageDomain && typeof storageDomain.get === 'function') {
    try {
      const domain = storageDomain.get('workspace')
      const state = domain && domain.global && typeof domain.global.get === 'function'
        ? domain.global.get()
        : undefined
      if (state && Array.isArray(state.archivedSessionIds)) {
        return { ids: state.archivedSessionIds.map(String), source: 'domain' }
      }
    } catch (err) {
      /* 落到文件兜底 */
    }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(WORKSPACE_STATE_FILE, 'utf8'))
    const ids = parsed && parsed.global && Array.isArray(parsed.global.archivedSessionIds)
      ? parsed.global.archivedSessionIds
      : []
    return { ids: ids.map(String), source: 'file' }
  } catch (err) {
    throw new Error(`读不到归档集合（workspace 域与 ${WORKSPACE_STATE_FILE} 都失败）：${errorText(err)}`)
  }
}

/** 已归档会话归属哪个 Workspace（同一 id 只可能属于一个）。 */
function buildWorkspaceIndex(ctx) {
  const index = new Map()
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') return index
  try {
    for (const workspace of registry.list()) {
      const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
      for (const id of ids) if (!index.has(id)) index.set(id, { id: workspace.id, title: workspace.title })
    }
  } catch (err) {
    /* 索引只用于展示，读不到就留空 */
  }
  return index
}

/* ── 磁盘 ────────────────────────────────────────────────────────────────── */

/**
 * 在会话根目录下定位某个 id 的日志目录。
 * 项目目录名由 cwd 归一化而来、不透明，所以按 "一级项目目录 / id" 扫描。
 *
 * @returns {Promise<{ dir: string, projectDir: string, root: string } | undefined>}
 */
async function locateSessionDir(root, id) {
  const rootPath = path.resolve(root)
  let rootStat
  try {
    rootStat = await fsp.lstat(rootPath)
  } catch (err) {
    throw new Error(`会话根目录不可用：${rootPath}（${errorText(err)}）`)
  }
  if (!rootStat.isDirectory()) throw new Error(`会话根目录不是目录：${rootPath}`)

  /* 根目录自身可能位于符号链接路径下（例如 macOS 的 /var → /private/var），
     所以越界校验同时接受"字面父路径"和"真实父路径"两种写法。 */
  const rootReal = await fsp.realpath(rootPath).catch(() => rootPath)

  const entries = await fsp.readdir(rootPath, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const projectDir = path.join(rootPath, entry.name)
    const candidate = path.join(projectDir, id)
    let stat
    try {
      stat = await fsp.lstat(candidate)
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) continue
      throw err
    }
    /* 必须是真实目录：符号链接一律不承认。 */
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue
    const real = await fsp.realpath(candidate).catch(() => undefined)
    if (!real || !(isInside(rootPath, real) || isInside(rootReal, real))) continue
    return { dir: candidate, projectDir, root: rootPath }
  }
  return undefined
}

async function directoryBytes(dir) {
  let total = 0
  let entries = []
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch (err) {
    return 0
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name)
    try {
      const stat = await fsp.lstat(target)
      if (stat.isFile()) total += stat.size
    } catch (err) {
      /* 文件刚被别处删掉，忽略 */
    }
  }
  return total
}

/* ── 身份校验 ────────────────────────────────────────────────────────────── */

/** 当前/历史 JSONL 转录文件命名：session.jsonl、session.v3.jsonl、…，可带 .zstd。 */
const TRANSCRIPT_PATTERN = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/

function sameHeader(left, right) {
  return left?.id === right?.id
    && left?.version === right?.version
    && left?.createdAt === right?.createdAt
    && left?.cwd === right?.cwd
    && left?.parentSession === right?.parentSession
    && left?.seedLength === right?.seedLength
    && left?.origin === right?.origin
    && (left?.delegationDepth ?? 0) === (right?.delegationDepth ?? 0)
    && left?.agentPreset === right?.agentPreset
    && left?.isSeeded === right?.isSeeded
}

function sameDirectory(left, right) {
  return left !== undefined && right !== undefined
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.birthtimeNs === right.birthtimeNs
}

function sameFile(left, right) {
  return left !== undefined && right !== undefined
    && left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.birthtimeNs === right.birthtimeNs
}

function sameIdentity(left, right) {
  if (!left || !right) return false
  if (!sameDirectory(left.directory, right.directory)) return false
  if (left.files.size !== right.files.size) return false
  for (const [fileName, fileStat] of left.files) {
    if (!sameFile(fileStat, right.files.get(fileName))) return false
  }
  return true
}

/**
 * 采集一次「目录 + 转录文件」的物理身份（bigint，避免大 inode 精度丢失）。
 * 目录必须真实、非符号链接，且至少包含一个当前命名的转录文件。
 *
 * @param {string} directory 绝对路径
 * @param {string[]} roots 允许的根目录写法（字面 + realpath）
 * @returns {Promise<{ directory: fs.BigIntStats, files: Map<string, fs.BigIntStats> } | undefined>}
 */
async function captureIdentity(directory, roots) {
  let directoryStat
  try {
    directoryStat = await fsp.lstat(directory, { bigint: true })
  } catch (err) {
    return undefined
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return undefined

  let real
  try {
    real = await fsp.realpath(directory)
  } catch (err) {
    return undefined
  }
  if (!roots.some((root) => isInside(root, real))) return undefined

  let entries
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true })
  } catch (err) {
    return undefined
  }
  const transcripts = entries.filter((entry) => (
    entry.isFile() && !entry.isSymbolicLink() && TRANSCRIPT_PATTERN.test(entry.name)
  ))
  if (transcripts.length === 0) return undefined

  const files = new Map()
  for (const entry of transcripts) {
    const filePath = path.join(directory, entry.name)
    let fileStat
    try {
      fileStat = await fsp.lstat(filePath, { bigint: true })
    } catch (err) {
      return undefined
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return undefined
    files.set(entry.name, fileStat)
  }
  return { directory: directoryStat, files }
}

/** 会话根目录的两种合法写法，用于越界判定。 */
async function rootVariants(config) {
  const literal = path.resolve(config.sessionsRoot)
  const real = await fsp.realpath(literal).catch(() => undefined)
  return real === undefined || real === literal ? [literal] : [literal, real]
}

/** 把目录解析成真实路径；解析失败退回字面值。用于跨来源的路径比对。 */
async function normalizeDirectory(directory) {
  const literal = path.resolve(directory)
  try {
    return await fsp.realpath(literal)
  } catch (err) {
    return literal
  }
}

/* ── 读取会话元信息 ──────────────────────────────────────────────────────── */

function pickTitle(value) {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  const candidates = [value.title, value.value && value.value.title, value.snapshot && value.snapshot.title]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

async function readSessionTitle(ctx, id) {
  const query = service(ctx, 'sessionQuery')
  if (!query || typeof query.readTitle !== 'function') return ''
  try {
    return pickTitle(await query.readTitle(id))
  } catch (err) {
    return ''
  }
}

/**
 * @returns {Promise<{ snapshot: object | undefined, error: unknown }>}
 *   snapshot 存在表示持久化层认识它；error 非空表示 stat 本身失败
 *   （例如未来格式抛 SessionFormatUnsupportedError）。
 */
async function readPersistenceSnapshot(ctx, id) {
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') {
    return { snapshot: undefined, error: new Error('sessionPersistence 不可用') }
  }
  try {
    return { snapshot: await persistence.stat(id), error: undefined }
  } catch (err) {
    return { snapshot: undefined, error: err }
  }
}

/** 一条归档会话的展示与可删性描述（不会有任何写操作）。 */
async function describeSession(ctx, id, config, workspaceIndex) {
  const { snapshot, error } = await readPersistenceSnapshot(ctx, id)
  const header = snapshot && snapshot.header ? snapshot.header : undefined
  const located = await locateSessionDir(config.sessionsRoot, id).catch(() => undefined)
  const bytes = located ? await directoryBytes(located.dir) : 0
  const live = isLiveInProcess(ctx, id)

  /* 与 purgeOne 的判定保持一致：
     - stat 成功且 formatStatus === 'current' → ready
     - stat 成功但格式非当前（历史/未来）→ format
     - stat 成功但缺 formatStatus（本进程 pending、尚未落盘）→ unknown
     - stat 失败或返回空但磁盘上有目录 → unknown（拒绝猜测） */
  let state
  if (live) state = 'live'
  else if (!located) state = 'missing-log'
  else if (snapshot !== undefined && snapshot.formatStatus === 'current') state = 'ready'
  else if (snapshot !== undefined && snapshot.formatStatus !== undefined) state = 'format'
  else state = 'unknown'

  return {
    id,
    title: await readSessionTitle(ctx, id),
    cwd: header && typeof header.cwd === 'string' ? header.cwd : '',
    createdAt: header && typeof header.createdAt === 'number' ? header.createdAt : undefined,
    formatStatus: snapshot ? snapshot.formatStatus : undefined,
    eventCount: snapshot && typeof snapshot.eventCount === 'number' ? snapshot.eventCount : undefined,
    statError: error === undefined ? undefined : errorText(error),
    sizeBytes: bytes,
    logPath: located ? located.dir : undefined,
    workspace: workspaceIndex.get(id) || null,
    state
  }
}

/* ── 注册表收尾 ──────────────────────────────────────────────────────────── */

/**
 * 日志删掉之后，把注册表里的引用也摘掉。
 * 放在删除之后是因为 detachSession 不校验会话存在；反过来的顺序会出现
 * "已取消归档但日志还在" 的可见残留。
 *
 * @returns {{ detached: number, unarchived: boolean, archivedReconciled: boolean, errors: string[] }}
 */
async function cleanupRegistry(ctx, id) {
  const errors = []
  let detached = 0
  let unarchived = false
  const registry = service(ctx, 'workspaceRegistry')

  if (!registry || typeof registry.list !== 'function') {
    errors.push('workspaceRegistry 不可用')
  } else {
    let workspaces = []
    try {
      workspaces = registry.list()
    } catch (err) {
      errors.push(`workspaceRegistry.list 失败：${errorText(err)}`)
    }
    for (const workspace of workspaces) {
      if (!workspace || typeof workspace.detachSession !== 'function') continue
      try {
        await workspace.detachSession(id)
        detached += 1
      } catch (err) {
        errors.push(`workspace ${workspace.id} detach 失败：${errorText(err)}`)
      }
    }
  }

  if (registry && typeof registry.unarchiveSession === 'function') {
    try {
      await registry.unarchiveSession(id)
      unarchived = true
    } catch (err) {
      errors.push(`unarchive 失败：${errorText(err)}`)
    }
  } else if (!registry) {
    errors.push('workspaceRegistry 不可用，归档集合未清理')
  }

  return { detached, unarchived, archivedReconciled: unarchived, errors }
}

/* ── 单条删除 ────────────────────────────────────────────────────────────── */

const STATUS_TEXT = {
  purged: '已彻底删除',
  'registry-only': '仅清理注册表（日志已不存在）',
  'skipped-live': '运行中，已跳过',
  'skipped-locked': '被其它进程占用，已跳过',
  'skipped-not-archived': '不在归档集合，已跳过',
  'skipped-format': '非当前格式，已跳过（不会为了删除而迁移）',
  'invalid-id': '会话 id 非法',
  'storage-partial': '已隔离但清理未完成',
  error: '失败'
}

const refuse = (base, status, message, freedBytes) => ({
  ...base,
  status,
  statusText: STATUS_TEXT[status] || STATUS_TEXT.error,
  error: message,
  ...(freedBytes === undefined ? {} : { freedBytes })
})

async function removeProjectDirIfEmpty(located, config) {
  if (config.keepEmptyProjectDirs) return
  try {
    const rest = await fsp.readdir(located.projectDir)
    if (rest.length === 0) await fsp.rmdir(located.projectDir)
  } catch (err) {
    /* 空目录清理是锦上添花，失败不影响结果 */
  }
}

async function removeProjectionCacheRow(config, id) {
  const cacheRow = path.join(config.projectCacheRoot, `${id}.json`)
  try {
    if (!fs.existsSync(cacheRow)) return false
    await fsp.rm(cacheRow, { force: true })
    return true
  } catch (err) {
    /* 缓存行残留是无害的，不阻断整体结果 */
    return false
  }
}

/** 日志目录已经不在：只允许显式 allowMissingLog 时清理注册表残留。 */
async function purgeRegistryOnly(ctx, id, options, base) {
  if (options.allowMissingLog !== true) {
    return refuse(
      base,
      'error',
      `找不到会话日志目录（根目录 ${options.config.sessionsRoot}）；若要仅清理注册表残留，请显式允许 missing-log`
    )
  }
  const cacheRemoved = await removeProjectionCacheRow(options.config, id)
  const cleanup = await cleanupRegistry(ctx, id)
  return {
    ...base,
    status: 'registry-only',
    statusText: STATUS_TEXT['registry-only'],
    logRemoved: false,
    cacheRemoved,
    cleanup
  }
}

/* 进程内删除中的会话：防止两个请求并发删同一条（第二次会看到 AlreadyOwned，
   但给出更准确的「删除进行中」而不是「被其它进程占用」）。 */
const inFlightDeletions = new Set()

/**
 * 单条删除主流程（对齐 dsh-chat-manager 的安全骨架）：
 *
 *   归档/未加载校验 → 只读 stat 拒绝历史格式 → 定位目录 → 采集身份
 *   → 取官方独占写句柄（持有到结束）→ 复核 stat/身份/路径
 *   → rename 进隔离区 → 复核身份 → rm → 清缓存行 → 清注册表
 *
 * 任何一步不确定都中止；已经移入隔离区的失败会尽量搬回原位，搬不回来就
 * 保留隔离区并报 storage-partial，绝不谎报成功。
 */
async function purgeOne(ctx, id, options) {
  if (inFlightDeletions.has(id)) {
    return {
      id: String(id),
      status: 'error',
      statusText: '删除进行中',
      error: '该会话正在删除中，请等待当前操作完成。'
    }
  }
  inFlightDeletions.add(id)
  try {
    return await purgeOneUnlocked(ctx, id, options)
  } finally {
    inFlightDeletions.delete(id)
  }
}

async function purgeOneUnlocked(ctx, id, options) {
  const base = { id: String(id) }

  if (!isPlainSessionId(id)) {
    return refuse(base, 'invalid-id', '会话 id 不是一个合法的路径段')
  }
  if (!options.archive.has(id)) {
    return { ...base, status: 'skipped-not-archived', statusText: STATUS_TEXT['skipped-not-archived'] }
  }
  if (isLiveInProcess(ctx, id)) {
    return { ...base, status: 'skipped-live', statusText: STATUS_TEXT['skipped-live'] }
  }

  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function' || typeof persistence.open !== 'function') {
    return refuse(base, 'error', '当前存储不支持经过验证的独占写入删除（sessionPersistence 缺少 stat/open）')
  }

  let before
  try {
    before = await persistence.stat(id)
  } catch (err) {
    return refuse(base, 'error', `读取会话状态失败，未删除任何内容：${errorText(err)}`)
  }

  let located
  try {
    located = await locateSessionDir(options.config.sessionsRoot, id)
  } catch (err) {
    return refuse(base, 'error', errorText(err))
  }

  if (located === undefined) {
    /* 持久化层也认为它不存在 → 只清注册表；持久化认识它但我们定位不到 → 拒绝。 */
    if (before === undefined) return purgeRegistryOnly(ctx, id, options, base)
    return refuse(base, 'error', '无法定位该会话的独立 JSONL 目录，未删除任何文件。')
  }
  if (before === undefined) {
    /* 磁盘上有同名目录，但持久化层不认识它：可能是损坏/迁移中的残留，拒绝而不是猜。 */
    return refuse(base, 'error', '磁盘上存在该会话目录，但持久化层不认识它，未删除任何文件。')
  }
  if (before.formatStatus !== 'current') {
    if (before.formatStatus === undefined) {
      /* pending：本进程创建但尚未落盘，stat 只返回 header/revision。 */
      return refuse(base, 'skipped-format', '会话在持久化层还没有格式信息（尚未落盘），已跳过。')
    }
    return refuse(base, 'skipped-format', '只支持当前格式的会话；不会为了删除而迁移历史格式。')
  }
  if (before.header?.id !== id) {
    return refuse(base, 'error', '会话存储身份未通过校验，未删除任何文件。')
  }

  const roots = await rootVariants(options.config)
  const identityBefore = await captureIdentity(located.dir, roots)
  if (identityBefore === undefined) {
    return refuse(base, 'error', '会话存储位置未通过安全校验，未删除任何文件。')
  }

  /* 官方独占写句柄：一直持有到删除结束，期间不接受其它写入者。 */
  let handle
  try {
    handle = await persistence.open(id, 'write')
  } catch (err) {
    const kind = err && err.name ? String(err.name) : ''
    if (kind.includes('AlreadyOwned')) {
      return { ...base, status: 'skipped-locked', statusText: STATUS_TEXT['skipped-locked'] }
    }
    if (kind.includes('NotFound')) {
      return refuse(base, 'error', '取得写入权限时会话已不存在，未删除任何内容。')
    }
    return refuse(base, 'error', `无法取得该会话的独占写入权限，未删除任何内容：${errorText(err)}`)
  }

  try {
    /* 句柄到手后复核：格式、身份、路径、活跃性。 */
    let after
    try {
      after = await persistence.stat(id)
    } catch (err) {
      after = undefined
    }
    if (after === undefined || after.formatStatus !== 'current' || !sameHeader(before.header, after.header)) {
      return refuse(base, 'error', '会话在取得写入权限期间发生变化，未删除任何文件。')
    }
    if (handle.header !== undefined && !sameHeader(handle.header, before.header)) {
      return refuse(base, 'error', '独占写句柄看到的会话身份与预期不一致，未删除任何文件。')
    }
    if (before.revision !== undefined && !Object.is(before.revision, after.revision)) {
      return refuse(base, 'error', '会话在取得写入权限期间发生变化，未删除任何文件。')
    }
    const expectedDir = await normalizeDirectory(located.dir)
    if (before.location !== undefined && before.location !== null) {
      const location = before.location
      const locationPath = location && typeof location.path === 'string' ? path.resolve(location.path) : undefined
      const locationDir = locationPath === undefined ? undefined : await normalizeDirectory(path.dirname(locationPath))
      if (locationDir === undefined || locationDir !== expectedDir) {
        return refuse(base, 'error', '会话存储位置与持久化记录不一致，未删除任何文件。')
      }
    }
    if (typeof persistence.resolveCurrentLog === 'function') {
      let transcript
      try {
        transcript = await persistence.resolveCurrentLog(id)
      } catch (err) {
        return refuse(base, 'error', `读取当前日志位置失败，未删除任何内容：${errorText(err)}`)
      }
      const transcriptDir = typeof transcript === 'string'
        ? await normalizeDirectory(path.dirname(path.resolve(transcript)))
        : undefined
      if (transcriptDir === undefined || transcriptDir !== expectedDir) {
        return refuse(base, 'error', '无法验证该会话的独立 JSONL 存储位置，未删除任何文件。')
      }
    }
    const identityAfter = await captureIdentity(located.dir, roots)
    if (!sameIdentity(identityBefore, identityAfter)) {
      return refuse(base, 'error', '会话存储身份发生变化，未删除任何文件。')
    }
    if (isLiveInProcess(ctx, id)) {
      return { ...base, status: 'skipped-live', statusText: STATUS_TEXT['skipped-live'] }
    }
    if (!options.archive.has(id)) {
      return { ...base, status: 'skipped-not-archived', statusText: STATUS_TEXT['skipped-not-archived'] }
    }

    /* 先 rename 进隔离区，复核通过再真正删除；任何不确定都留证据。 */
    let quarantineRoot
    let quarantined
    let detached = false
    try {
      quarantineRoot = await fsp.mkdtemp(
        path.join(path.dirname(located.root), '.dsh-archived-sessions-delete-')
      )
      quarantined = path.join(quarantineRoot, path.basename(located.dir))
      await fsp.rename(located.dir, quarantined)
      detached = true

      /* 隔离区位于会话根目录之外，所以身份校验同时接受它自己的两种路径写法。 */
      const quarantineReal = await fsp.realpath(quarantineRoot).catch(() => undefined)
      const moved = await captureIdentity(quarantined, [
        ...roots,
        quarantineRoot,
        ...(quarantineReal === undefined ? [] : [quarantineReal])
      ])
      if (!sameIdentity(identityBefore, moved)) {
        if (!fs.existsSync(located.dir)) await fsp.rename(quarantined, located.dir)
        await fsp.rm(quarantineRoot, { recursive: true, force: true })
        return refuse(base, 'error', '会话目录在移动期间发生身份变化，已回滚，未删除任何文件。')
      }

      if (isLiveInProcess(ctx, id) || !options.archive.has(id)) {
        if (!fs.existsSync(located.dir)) {
          await fsp.rename(quarantined, located.dir)
          detached = false
        }
        await fsp.rm(quarantineRoot, { recursive: true, force: true })
        return refuse(base, 'error', '会话在删除期间被重新加载或取消归档，已恢复原目录。')
      }

      const freedBytes = await directoryBytes(quarantined)
      await fsp.rm(quarantined, { recursive: true, force: false })
      if (fs.existsSync(quarantined)) {
        return refuse(
          base,
          'storage-partial',
          `会话目录已移入隔离区，但清理未完成；隔离区保留在 ${quarantineRoot}，请手动处理。`,
          freedBytes
        )
      }
      await fsp.rm(quarantineRoot, { recursive: true, force: true })
      detached = false

      await removeProjectDirIfEmpty(located, options.config)
      const cacheRemoved = await removeProjectionCacheRow(options.config, id)
      const cleanup = await cleanupRegistry(ctx, id)
      return {
        ...base,
        status: 'purged',
        statusText: STATUS_TEXT.purged,
        freedBytes,
        logRemoved: true,
        cacheRemoved,
        cleanup
      }
    } catch (err) {
      if (detached && quarantined !== undefined) {
        let remains = true
        try {
          remains = fs.existsSync(quarantined)
        } catch (rollbackError) {
          /* 无法确认就按"仍在"处理，保留隔离区 */
        }
        if (remains) {
          if (!fs.existsSync(located.dir)) {
            try {
              await fsp.rename(quarantined, located.dir)
              if (quarantineRoot !== undefined) await fsp.rm(quarantineRoot, { recursive: true, force: true })
              return refuse(base, 'error', `删除失败，已把目录恢复到原位置：${errorText(err)}`)
            } catch (rollbackError) {
              /* 恢复不了就保留隔离区并如实报告 */
            }
          }
          return refuse(
            base,
            'storage-partial',
            `会话目录已移入隔离区，但存储清理未完成；隔离区保留在 ${quarantineRoot}，请手动处理。`
          )
        }
      }
      if (quarantineRoot !== undefined) {
        await fsp.rm(quarantineRoot, { recursive: true, force: true }).catch(() => undefined)
      }
      if (isMissing(err)) return refuse(base, 'error', '会话不存在或已经删除。')
      return refuse(base, 'error', `存储删除失败，未删除任何文件：${errorText(err)}`)
    }
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch (err) {
        /* 句柄关闭失败不影响删除结果 */
      }
    }
  }
}

/* ── 批量操作 ────────────────────────────────────────────────────────────── */

function summarize(results, dryRun) {
  const summary = {
    requested: results.length,
    ready: 0,
    purged: 0,
    registryOnly: 0,
    skipped: 0,
    failed: 0,
    freedBytes: 0
  }
  for (const result of results) {
    if (result.status === 'purged') summary.purged += 1
    else if (result.status === 'registry-only') summary.registryOnly += 1
    else if (result.status === 'ready') summary.ready += 1
    else if (result.status === 'missing-log') summary.registryOnly += 1
    else if (result.status === 'error' || result.status === 'invalid-id' || result.status === 'storage-partial') summary.failed += 1
    else summary.skipped += 1
    if (typeof result.freedBytes === 'number') summary.freedBytes += result.freedBytes
  }
  summary.dryRun = dryRun !== false
  return summary
}

function resolveTargets(ctx, body, config) {
  const archive = readArchiveSet(ctx)
  const archiveSet = new Set(archive.ids)
  const requested = Array.isArray(body.ids) ? body.ids.map(String) : []
  if (requested.length === 0 && body.all !== true) {
    throw new Error('请提供 ids 数组，或传 all: true 清理全部归档会话')
  }
  const ids = requested.length > 0 ? requested : archive.ids
  if (ids.length === 0) return { archive, archiveSet, ids: [] }
  if (ids.length > config.maxBatch) {
    throw new Error(`一次最多处理 ${config.maxBatch} 个会话，本次 ${ids.length} 个；请分批处理`)
  }
  const unknown = ids.filter((id) => !archiveSet.has(id))
  return { archive, archiveSet, ids, unknown }
}

async function previewAll(ctx, config) {
  const archive = readArchiveSet(ctx)
  const workspaceIndex = buildWorkspaceIndex(ctx)
  const sessions = []
  for (const id of archive.ids) {
    sessions.push(await describeSession(ctx, id, config, workspaceIndex))
  }
  sessions.sort((left, right) => {
    const leftTime = left.createdAt || 0
    const rightTime = right.createdAt || 0
    return rightTime - leftTime
  })
  return { archive, sessions }
}

/* ── HTTP 边界 ───────────────────────────────────────────────────────────── */

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length)
  })
  res.end(body)
}

/** 统一失败体：error 保持字符串（兼容旧页面），code 供新页面区分原因。 */
function sendFailure(res, statusCode, code, message) {
  sendJson(res, statusCode, { ok: false, error: message, code })
}

/**
 * 宿主浏览器信任栅栏。`connection` 每次现取，兼容晚注册它的宿主。
 * @returns {number | undefined} 拒绝状态码；undefined 表示放行。
 */
function rejectionStatus(ctx, req) {
  try {
    const connection = service(ctx, 'connection')
    if (!connection || typeof connection.requestRejection !== 'function') return undefined
    const code = connection.requestRejection(req)
    if (code === undefined || code === null || code === false) return undefined
    return typeof code === 'number' ? code : 403
  } catch (err) {
    /* 栅栏自身异常时放行给 handler，由 handler 决定；不在这里制造 500 */
    return undefined
  }
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        reject(new Error('request-too-large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', (err) => reject(err))
  })
}

function acceptPost(req, res, ctx, { requireConfirmation }) {
  if (req.method !== 'POST') {
    sendFailure(res, 405, 'method-not-allowed', '只接受 POST')
    return false
  }
  const rejection = rejectionStatus(ctx, req)
  if (rejection !== undefined) {
    sendFailure(res, rejection === 401 ? 401 : 403, 'forbidden', '请求未通过宿主认证。')
    return false
  }
  if (requireConfirmation) {
    if (req.headers[CONFIRMATION_HEADER] !== CONFIRMATION_VALUE) {
      sendFailure(res, 403, 'missing-confirmation', '缺少删除确认标记。')
      return false
    }
    const contentType = req.headers['content-type']
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      sendFailure(res, 415, 'unsupported-media-type', '请求必须使用 JSON。')
      return false
    }
  }
  return true
}

async function readJsonBody(req, res) {
  let text
  try {
    text = await readBody(req)
  } catch (err) {
    const tooLarge = errorText(err) === 'request-too-large'
    sendFailure(res, tooLarge ? 413 : 400, tooLarge ? 'request-too-large' : 'invalid-json',
      tooLarge ? '请求体过大。' : '请求体不是合法 JSON')
    return undefined
  }
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (err) {
    sendFailure(res, 400, 'invalid-json', '请求体不是合法 JSON')
    return undefined
  }
}

/** 只读清单：无副作用。 */
function createListHandler(ctx, config) {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendFailure(res, 405, 'method-not-allowed', '只接受 GET')
      return
    }
    const rejection = rejectionStatus(ctx, req)
    if (rejection !== undefined) {
      sendFailure(res, rejection === 401 ? 401 : 403, 'forbidden', '请求未通过宿主认证。')
      return
    }
    const { archive, sessions } = await previewAll(ctx, config)
    sendJson(res, 200, {
      ok: true,
      archiveSetSource: archive.source,
      sessionsRoot: config.sessionsRoot,
      projectCacheRoot: config.projectCacheRoot,
      totalBytes: sessions.reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
      sessions
    })
  }
}

/** dry-run 预览或真实删除。 */
function createPurgeHandler(ctx, config, { requireConfirmation }) {
  return async (req, res) => {
    if (!acceptPost(req, res, ctx, { requireConfirmation })) return

    const body = await readJsonBody(req, res)
    if (body === undefined) return

    const dryRun = body.dryRun !== false
    if (!dryRun && body.confirm !== true) {
      sendFailure(res, 400, 'missing-confirm', '真实删除必须显式传 confirm: true')
      return
    }

    let resolved
    try {
      resolved = resolveTargets(ctx, body, config)
    } catch (err) {
      sendFailure(res, 400, 'invalid-targets', errorText(err))
      return
    }
    const { archiveSet, ids, unknown } = resolved
    if (unknown && unknown.length > 0) {
      sendFailure(res, 400, 'not-archived', '只能清理归档集合内的会话；存在不在归档集合中的 id，已整体拒绝')
      return
    }

    if (ids.length === 0) {
      sendJson(res, 200, { ok: true, dryRun, results: [], summary: summarize([], dryRun) })
      return
    }

    const results = []
    const workspaceIndex = buildWorkspaceIndex(ctx)
    for (const id of ids) {
      if (dryRun) {
        const described = await describeSession(ctx, id, config, workspaceIndex)
        results.push({
          id: described.id,
          status: described.state,
          statusText: described.state === 'ready'
            ? '可清理'
            : described.state === 'live'
              ? '运行中，已跳过'
              : described.state === 'format'
                ? '非当前格式，已跳过'
                : described.state === 'unknown'
                  ? '状态未知，已跳过'
                  : '日志已不存在',
          freedBytes: described.state === 'ready' ? described.sizeBytes : 0,
          title: described.title,
          logPath: described.logPath
        })
      } else {
        results.push(await purgeOne(ctx, id, {
          archive: archiveSet,
          config,
          allowMissingLog: body.allowMissingLog === true
        }))
      }
    }

    sendJson(res, 200, { ok: true, dryRun, results, summary: summarize(results, dryRun) })
  }
}

/* ── 插件入口 ────────────────────────────────────────────────────────────── */

function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const log = ctx.logger || console

  const webServer = service(ctx, 'webServer')
  if (!webServer || typeof webServer.register !== 'function') {
    try {
      log.warn(`[${name}] 当前 profile 没有可注册路由的 webServer，清理入口不可用。`)
    } catch (err) {
      /* noop */
    }
    return
  }

  const disposers = []

  /** 注册一条同源路由，统一兜住 handler 异常。 */
  function route(pathname, handler) {
    const dispose = webServer.register({
      kind: 'exact',
      path: pathname,
      handler: async (req, res) => {
        try {
          await handler(req, res)
        } catch (err) {
          try {
            sendFailure(res, 500, 'internal', `处理失败：${errorText(err)}`)
          } catch (sendError) {
            /* 响应可能已发出 */
          }
        }
      }
    })
    disposers.push(dispose)
  }

  const listHandler = createListHandler(ctx, config)
  /* 新路径：要求确认头与 JSON content-type。 */
  const strictPurge = createPurgeHandler(ctx, config, { requireConfirmation: true })
  /* 旧路径：保持宽容，避免已加载的旧页面在整页刷新前失效。 */
  const legacyPurge = createPurgeHandler(ctx, config, { requireConfirmation: false })

  route(`${ROUTE_BASE}/list`, listHandler)
  route(`${ROUTE_BASE}/purge`, strictPurge)
  route(`${LEGACY_ROUTE_BASE}/list`, listHandler)
  route(`${LEGACY_ROUTE_BASE}/purge`, legacyPurge)

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (err) {
        /* noop */
      }
    }
  }, 'archived-sessions.routes')
}

export { apply, inject, name }
