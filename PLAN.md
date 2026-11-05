# dsh-archived-sessions 改造方案

> 本文是「归档删除」插件下一步的施工图：前半是已确认的问题清单（含根因与证据），
> 后半是可参照 `dsh-chat-manager` 的设计与分阶段落地顺序。
>
> - 本地插件：`dsh-archived-sessions@0.1.0`（desktop profile 以本地目录 link 安装）
> - 参照对象：[WSL043/dsh-chat-manager](https://github.com/WSL043/dsh-chat-manager)
>   - `stable` 分支 = npm `latest` = `1.5.21`（支持 DSH `0.2.2-alpha.3 / alpha.2 / 0.2.1-rc.5 / rc.4 / rc.3`）
>   - `main` 分支 = 未发布候选 `2.0.0-alpha.1`（只认 DSH `0.2.2-alpha.2`，**不要装**）
> - 本机 DSH Desktop：`0.2.1-rc.5`（`app.asar` 内 `@deepseek-ai/dsh-base` = `0.2.1-rc.5`）

---

## 实施状态（2026-11-05，v0.2.0）

阶段 A / B / C 已落地，E 已完成测试与文档部分；D 为可选项，未动。

| 阶段 | 内容 | 状态 | 落点 |
|---|---|---|---|
| A | 删除后 `sessions.refresh()` + `cleanup.errors` 上屏 | ✅ | `client.js`：`inject` 加 `sessions`、`refreshOfficialSessions()`、`runPurge()`、`outcomeBox` |
| B | 独占写租约贯穿 + 格式拒绝 + 前后身份比对 + 隔离区回滚 + `storage-partial` | ✅ | `index.js`：`purgeOne()` 重写（约 700–900 行区段） |
| C | `connection` 移出 inject、命名空间路由、确认头、content-type、体积上限 | ✅ | `index.js`：`apply()` / `acceptPost()` / 双路径注册 |
| E | 行为测试 + 客户端加载测试 | ✅ | `test/smoke.mjs`（46 断言）、`test/client-smoke.mjs`（18 断言）、`npm test` |
| E | `engines.dsh` 版本声明 | ⬜ | 暂缓：先确认宿主对 `engines.dsh` 的校验方式，避免加错区间导致插件被拒绝装载 |
| D | 恢复入口 / 归档内容搜索 / 侧栏菜单入口 | ⬜ | 可选增强，未开始 |

与方案的两处偏差（有意为之）：

1. **请求体上限 8KB → 128KB**：本插件支持一次最多 500 个 session id，8KB 装不下批量请求；
   真正的边界由 `maxBatch` 与归档集合校验负责。
2. **路由前缀 `/archived-sessions` → `/plugins/dsh-archived-sessions`**：新路径强制确认头与
   JSON content-type；旧裸路径保留一版且保持宽容，避免已加载的旧页面在整页刷新前失效。

已用真实宿主源码核对过（`app.asar` 内 `dsh-session-persistence-jsonl`）：

- `stat()` 返回 `{ header, formatStatus, revision, sizeBytes }`（无 `location`）；
  pending 会话只返回 `{ header, revision }`（无 `formatStatus`）→ 按「状态未知/未落盘」拒绝。
- `SessionAlreadyOwnedError` / `SessionPersistenceNotFoundError` 的 `name` 稳定，错误分类可靠。
- `resolveCurrentLog()` 存在时用于交叉验证转录文件所在目录；不存在时自动跳过。
- 真实会话目录形态：`session.lock` + `session.v4.jsonl.zstd`（与身份正则一致）。

激活方式：浏览器半侧改动需**整页刷新**，Host 半侧改动需**重开 Desktop**（或重启 Harness 进程）。
新版 Host 未重启前，新客户端请求新路径会 404 并自动回退到旧路径，不会中断使用。

---

## 0. 一页结论

| 优先级 | 事项 | 性质 | 预估 |
|---|---|---|---|
| **P0** | 删除后调用官方 `sessions.refresh()`，修掉「幽灵标题」 | Bug 修复 | 0.5–1h |
| **P0** | 把 `cleanup.errors` 显示到界面（现在被吞掉） | Bug 修复 | 0.5h |
| **P1** | 隔离区 rename → 复核 → 再删；失败可回滚 | 删除安全 | 4–6h |
| **P1** | 官方独占写 handle 贯穿删除全程（而非探测后释放） | 删除安全 | 2–3h |
| **P1** | 拒绝非 current 格式，不再「迁移后删」 | 删除安全 | 1h |
| **P1** | 前后 `stat` + 目录身份比对（堵 TOCTOU） | 删除安全 | 2–3h |
| **P1** | `connection` 改为按请求解析（Cordis 4 兼容） | 兼容性 | 0.5h |
| **P2** | 专用确认头 + content-type + 8KB 上限 + 保留 401/403 | 边界加固 | 1–2h |
| **P2** | 恢复（取消归档）入口 | 功能补全 | 2–3h |
| **P2** | 归档内容搜索 | 功能补全 | 4–8h |
| **P3** | 侧栏行菜单「永久删除」入口 | 功能补全 | 2–3h |
| **P3** | `compatibility.json` + peer 版本区间（**不锁死**） | 工程化 | 1h |
| **P3** | 测试矩阵：行为测试 / 客户端测试 / UI 烟测 / 包契约 | 工程化 | 1–2 天 |

改 client 代码后必须**整页刷新**（或重开 Desktop）才生效；只切设置页不保证加载新 bundle。

---

## 1. 已确认的问题清单

### P0-1 幽灵标题：删掉的归档会话在侧栏留一条点不开的标题

**现象**：归档 → 在设置页删除 → 左侧工作区仍显示该会话标题；单击提示「不存在该会话」；
只有关闭并重启 Desktop 后才消失。

**根因（已定位到宿主源码）**

侧栏每一行 = `workspace.sessionIds` ∩ 客户端 Session Controller 的 `summaries` 快照。
侧栏渲染源码（从本机 `app.asar` 解出 `@deepseek-ai/dsh-client-ui-workspace/lib/client.js`）：

```js
function groupByWorkspace(list, workspaces, archived, archivedFilter, ungroupedOrder) {
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id];
      if (summary === void 0) continue;   // ← 没有 summary 就不渲染
      ...
```

我们的删除只动磁盘：宿主不会向 Session Controller 发「这条会话没了」的 control frame
（它不是 live session，本来就没有帧可发）。而浏览器半侧 `runPurge()` 成功后只做了：

```js
// client.js:336-339
setOutcome(payload)
setConfirming(false)
setSelected([])
await load()          // load() 只刷插件自己的 /list，官方列表一个字节没动
```

于是 `summaries` 里那条仍在 → 侧栏照渲 → 点开时宿主去持久化层取 → 取不到 → 报「不存在」。
重启时重连会走 `handleConnected() → refreshList() → remote.session.list({})` 重新拉基线，
`summaries` 里没了这条，`groupByWorkspace` 直接 `continue`，行才消失。

**服务端侧已排除嫌疑**（实测本机账本）：

```
~/.dsh/storages/workspace.json
  workspaces: 5   accounted sessions: 11   disk sessions: 177
  ghost accounted (no dir): 0
  archivedSessionIds: []
```

即 `detachSession` + `unarchiveSession` 实际是成功落盘的，**问题纯在前端缓存没刷新**。

**修复**：删除成功后让官方客户端重拉会话基线。

```js
// client.js
const inject = ['slots', 'locale', 'sessions']          // ① 新增 sessions

async function refreshOfficialLists(ctx) {              // ② 新增
  try {
    const sessions = ctx.get('sessions')
    if (sessions && typeof sessions.refresh === 'function') await sessions.refresh()
  } catch (err) { /* 刷新失败不影响结果展示 */ }
}

// ③ runPurge() 成功后、load() 之前：
setOutcome(payload)
await refreshOfficialLists(props.ctx)
await load()
```

`refresh()` 在本机 `0.2.1-rc.5` 的客户端服务里确认存在：
`@deepseek-ai/dsh-api-session-controller` 浏览器半侧 `refresh() { return this.manager.refreshList() }`，
内部即 `remote.session.list`。上游插件用的也是同一方法（见 §2 F1）。

> 备选：`sessions.handleSessionRemoved(id)` 可以只摘一条，但注释写明是给「远程转发帧」用的
> 传输层接口，不建议插件直接调。优先用 `refresh()`。

**验收**：删完侧栏当场消失；整页刷新后仍不出现；开「全部会话」筛选也不出现。

---

### P0-2 清理失败被吞掉，界面只报「部分失败」或干脆不报

`cleanupRegistry()`（`index.js:320`）会把 `detachSession` / `unarchiveSession` 的异常收进
`cleanup.errors`，并通过 `results[].cleanup` 返回；但浏览器半侧只渲染 `item.error`：

```js
// client.js:447
(outcome.results || []).filter((item) => item.error).map((item) => ( ... ))
```

**修复**：结果区同时展示 `item.cleanup.errors`（去重、截断），失败条目用 error 色；
`purged` 但 `cleanup.errors.length > 0` 的条目单独标「已删记录，注册表未清干净，请重试」。

---

### P1-3 write-open 探测会迁移历史格式（副作用）

`probeWriteOwnership()`（`index.js:282-287`）注释自述：

> 注意 write-open 可能顺带把历史版本迁移成当前格式——反正马上就要删掉，这个副作用可以接受。

问题：如果用户只是**预览**（dry-run 不探测，但真实删除里探测先于删除），一旦后续删除被取消或失败，
旧格式已经被升级，属于不可逆的副作用；且「为了删而迁移」本身就是危险默认。
上游明确拒绝：`before.formatStatus !== 'current'` → `unsupported-format`。

**修复**：`purgeOne` 在拿到 `persistence.stat(id)` 后先判 `formatStatus !== 'current'` 直接拒绝，
并且不再用 write-open 做「探测」，改为「拿句柄即删除」（见 P1-5）。

---

### P1-4 直接 `rm -r`，没有隔离区/回滚/部分失败语义

`index.js:421`：

```js
await fsp.rm(located.dir, { recursive: true, force: true })
if (fs.existsSync(located.dir)) throw new Error('删除后目录仍然存在')
```

删到一半失败（文件被占用、权限、杀进程）就是不可描述的半成品；也没有「已隔离但未清理」这种状态。
上游的做法是 `rename` 进 `.dsh-session-delete-*` 隔离目录 → 复核身份 → 再 `rm`；任何一步不确定
都保留隔离区并报 `storage-partial`。

**修复**：见 §3 阶段 B 的删除流程。

---

### P1-5 探测与删除之间没有锁（TOCTOU）

现在 `probeWriteOwnership()` 拿到 write handle 后**立刻 close**，真正 `rm` 时没有任何所有权保护。
期间另一个 DSH 实例/其它写入者可以把会话重新打开，甚至继续写日志，而我们在删。

**修复**：`persistence.open(id, 'write')` 的 handle 一直持有到删除结束（`finally` 里 close），
期间 `stat`/`resolveCurrentLog` 复核，拒绝变化。

---

### P1-6 `connection` 是 eager 注入，Cordis 4 下会炸

`index.js:30`：`const inject = ['webServer', 'connection']`。

上游明确踩过这个坑（`src/index.js:31` 注释）：某些宿主在插件 apply 之后才注册 `connection`，
而 Cordis 4 里读未注入属性会抛。上游改为按请求 `ctx.get('connection')`。

**修复**：`inject` 去掉 `connection`；`rejected()` 里每次 `service(ctx, 'connection')`（已经是这样），
只在 `requestRejection` 不存在时放行/拒绝二选一，行为保持不变。

---

### P1-7 HTTP 防护偏弱

现状：只有 `connection.requestRejection`；`confirm: true` 放在 body 里；body 上限 64KB
（`index.js:550`）；没有 content-type 校验；路由是裸的 `/archived-sessions/*`。

风险：普通 HTML 表单/恶意脚本可以在同一 origin 下构造 `{all:true, dryRun:false, confirm:true}`
的 POST（虽然仍过 `requestRejection` 的浏览器信任栅栏，但缺乏「只允许本插件 UI 调用」的第二道锁）。

**修复**（对齐上游）：POST + `content-type: application/json` 校验 + body ≤ 8KB +
专用头 `x-dsh-archived-sessions-confirmation: purge` + 保留 401/403 语义 + 路由迁到
`/plugins/dsh-archived-sessions/...`（旧路径保留一个版本做兼容）。

---

### P2-8 没有任何版本兼容声明

`package.json` 只有 `engines.node >= 20`，没有 DSH/Cordis peer 区间，也没有 `compatibility.json`。
宿主升级后插件是「静默半坏」还是「装不上」全凭运气。

**修复**：用宿主认的 `engines.dsh` 字段声明**区间**（同目录的 `dsh-wallpaper` 就是这么做的），
**不要**学上游精确锁死单版本：

```json
"engines": { "node": ">=20", "dsh": ">=0.2.1-rc.3 <0.2.3" }
```

---

### P2-9 测试覆盖太薄

现在只有 `test/smoke.mjs`（38 断言，假 ctx）。上游有 13 个测试文件 1877 行 + Playwright UI 烟测 + 包契约测试。

**修复**：见 §3 阶段 E。

---

### P2-10 宿主 header index 残留（不是必须修，但要记录）

删完文件后，宿主 `workspaceRegistry` 的内存 `headers` / `sessionPaths` 里仍持有该 id，直到重启重建。
副作用：在重启前，`archiveSession(deletedId)` 仍会通过 `sessionKnown()` 校验（因为它查内存 header 索引）。
对用户不可见（P0-1 修复后侧栏已正确），但属于「宿主内存状态与磁盘不一致」。
可选加固：删除后通过 `sessions.refresh()`（客户端）与下次 mutation 的自动 prune 自然收敛，不额外改宿主。

---

## 2. 可参照 `dsh-chat-manager` 的设计（逐项裁决）

| # | 设计 | 上游实现位置 | 我们现状 | 裁决 |
|---|---|---|---|---|
| F1 | 删除后 `sessions.refresh()` | `scripts/official-session-actions.mjs` `confirm()` | 只刷自己 `/list` | **必做（P0）** |
| F2 | 隔离区 `rename` → 复核 → `rm`，失败保留并报 partial | `src/host/delete-session.mjs:207+` | 直接 `rm` | **必做（P1）** |
| F3 | 官方独占写 handle 贯穿删除全程 | `delete-session.mjs:185` | 探测后立刻 close | **必做（P1）** |
| F4 | 拒绝非 current 格式，绝不迁移 | `delete-session.mjs:170` | 迁移后删 | **必做（P1）** |
| F5 | 身份前后比对（header/revision/path + dev·ino·mode·birthtimeNs + realpath） | `delete-session.mjs:192-205` | 一次性 `isInside` + 非符号链接 | **必做（P1）** |
| F6 | 语义化错误码 + 逐条结果 + partial 可见 | `failure('storage-partial' / 'session-reopened' / 'unsafe-location' …)` | 有 status，但 cleanup 错误被吞 | **必做（P0 部分）** |
| F7 | `connection` 延迟解析 | `src/index.js:31-34` | eager 注入 | **必做（P1）** |
| F8 | 专用确认头 + content-type + 8KB + 保留 401/403 | `delete-session.mjs` `createDeleteRequestHandler` | 只有 requestRejection | **建议（P2）** |
| F9 | 归档内容搜索（先限定 archived IDs 再 limit；20 条；无索引回退；可取消） | `src/host/archive-manager.mjs` | 无 | **建议（P2）** |
| F10 | 恢复（取消归档）入口 | `restoreArchivedSession()` | 无 UI | **建议（P2）** |
| F11 | 侧栏行菜单「永久删除」+ 带会话名的确认 | `scripts/official-session-actions.mjs` | 只有设置页批量 | **可选（P3）** |
| F12 | 路由命名空间 `/plugins/<pkg>/...` | `src/index.js` | `/archived-sessions/*` | **建议（P2，保留旧路径）** |
| F13 | `compatibility.json` + peer 区间 + 上游自动巡检 | `compatibility.json` / CI | 无 | **建议（P3，只取区间）** |
| F14 | 测试矩阵（host 行为 / client 行为 / UI 烟测 / 包契约） | `tests/` 1877 行 | 1 个 smoke | **建议（P3）** |
| F15 | 只用公共 API + 公共 slot，不复制/补丁官方 UI | `docs/UNRELEASED-v2.md` | 已符合 | **保持** |

### 明确不抄

- ❌ **精确锁死单版本**（`peerDependencies` 写死 `0.2.2-alpha.2`）：本机 `0.2.1-rc.5` 会被挡；
  我们只声明区间。
- ❌ **只允许单条删除、无批量**：我们是批量清理工具，批量是产品优势，保留。
- ❌ **`installAgentHandleTracker`**（stable 1.5.21 劫持 `agents.create/resume/enter` 先停任务再删）：
  侵入性太强，上游 v2 自己都放弃了。我们继续「只删已卸载的会话」。
- ❌ **不删 projcache 行**：上游不删（认为可重建），我们删得更干净，保留我们的做法。
- ❌ **跟着装 `main` 分支 v2 候选**：未发布、只认 `0.2.2-alpha.2`。

---

## 3. 分阶段实施

### 阶段 A：修幽灵标题 + 让失败可见（先上，约 1h）

改动文件：`client.js`（唯一）。

1. `const inject = ['slots', 'locale']` → `['slots', 'locale', 'sessions']`（`client.js:506`）
2. 新增 `refreshOfficialLists(ctx)` 辅助函数（放在 `request()` 附近）
3. `runPurge()`（`client.js:323`）成功后调用 `await refreshOfficialLists(props.ctx)`，再 `await load()`
4. `outcomeBox`（`client.js:439-455`）扩展：
   - `item.cleanup?.errors?.length` → 显示「已删除，但注册表未清干净：…」
   - 过滤条件从 `item.error` 改为 `item.error || item.cleanup?.errors?.length`
5. 文案表 `ZH` / `EN` 各加 1–2 条（`cleanupPartial`、`refreshFailed` 可选）

验收：删一条归档会话 → 侧栏立刻消失；点不到「不存在」；整页刷新后也不回来。

回滚：`git checkout client.js` 或恢复备份；纯前端改动，不涉及数据。

---

### 阶段 B：删除安全骨架（P1，约 1–2 天）

改动文件：`index.js`（`purgeOne` / `probeWriteOwnership` / 新增 `deleteSessionSafely`）。

目标流程（对齐上游，但保留我们的批量与 projcache 清理）：

```
1  archived? 否 → 拒绝（保持现状）
2  sessions/agents 中活着? 是 → 拒绝
3  before = persistence.stat(id)
     - undefined → 走「日志已不存在」分支（现有 allowMissingLog 逻辑保留）
     - before.formatStatus !== 'current' → 拒绝，不迁移          ← F4
     - before.header.id !== id → 拒绝
4  transcript = persistence.resolveCurrentLog(id)
     校验路径格式 <project>/<sessionId>/session*.jsonl[.zstd] 且落在 sessionsRoot 内
5  handle = persistence.open(id, 'write')   ← 句柄持有到流程结束   ← F3
6  after = persistence.stat(id)
     - after.header / revision / resolveCurrentLog 与 before 不一致 → 拒绝
7  目录身份校验（lstat bigint：dev/ino/mode/birthtimeNs）+ realpath 在 root 内   ← F5
8  quarantineRoot = mkdtemp(<sessionsRoot 同级>/.dsh-archived-sessions-delete-)
   rename(会话目录 → quarantineRoot/<name>)                     ← F2
9  复核隔离后的目录/transcript 身份；不一致 → 尝试 rename 回原路径 → 报 unsafe-location
10 若 live() 或 archived() 在删除期间变化 → rename 回原路径 → 报 session-reopened
11 rm(quarantinedDirectory)
     仍存在 → 报 storage-partial（隔离区保留，路径写进结果里方便排查）
12 rm(quarantineRoot)
13 finally close handle
14 成功后再 cleanupRegistry()（detach + unarchive）             ← 保持「先删后清账」
```

错误码建议（前端按码给中文文案）：

| code | 含义 | 处理 |
|---|---|---|
| `session-not-archived` | 不在归档集合 | 拒绝 |
| `session-active` | 被宿主加载 | 拒绝 |
| `unsupported-format` | 非当前格式 | 拒绝，**不迁移** |
| `unsafe-location` | 路径/身份校验失败 | 拒绝，不动文件 |
| `session-reopened` | 删除期间被重新加载/取消归档 | 回滚，报错 |
| `storage-partial` | 已隔离但清理未完成 | **保留隔离区**，报错并给出路径 |
| `storage-state-unknown` | 无法确认状态 | 拒绝 |

验收：见 §4。

---

### 阶段 C：边界与兼容加固（P2，约半天）

1. `inject` 去掉 `connection`，请求内 `ctx.get('connection')`（`index.js:30` / `rejected()`）
2. `POST /purge` 增加：
   - `content-type` 必须 `application/json`
   - body ≤ 8KB（现在 64KB）
   - 头 `x-dsh-archived-sessions-confirmation: purge`（缺 → 403）
   - `requestRejection` 返回 401/403 时原样保留
3. 新路由 `/plugins/dsh-archived-sessions/{list,purge}`；旧 `/archived-sessions/*` 保留一个版本
4. `client.js` 的 `API` 常量同步，旧路径作为 fallback

验收：错误的 content-type / 缺确认头 → 403/415；正常 UI 调用不受影响。

---

### 阶段 D：功能补全（P2/P3，按需）

**D1 恢复入口（P2，2–3h）**
- host：`POST /restore { id }` → `workspaceRegistry.unarchiveSession(id)`（无存在性检查，官方语义）
- client：列表行加「恢复」按钮；成功后 `refreshOfficialLists()` + `load()`

**D2 归档内容搜索（P2，4–8h）**
- host：`searchArchivedSessions()`：先取 `archivedSessionIds`，用
  `sessionQuery.searchSessions({ query, sessionFilters: [{kind:'id', values: archivedIds}],
  eventFilters: [{kind:'type', values:['user/message','assistant/message']}, {kind:'surface', values:['current']}],
  limit: 20 })`
- 索引关闭（`SESSION_QUERY_SEARCH_DISABLED`）时回退 `filterEvents` 四路并发扫描
- 请求取消：`AbortController`，客户端新查询/关闭面板时 abort
- client：设置页顶部搜索框 + 结果列表（片段 + 会话名 + 「跳转/恢复」）

**D3 侧栏行菜单入口（P3，2–3h）**
- slot：`sidebar.workspaces.session.menu.item`（`0.2.1-rc.5` 已支持，官方 README 明确这是可扩展 slot 列表）
- 只对已归档行显示「永久删除」；复用现有确认弹窗
- 与批量删除并存，不替换

---

### 阶段 E：工程化（P3）

1. 测试
   - `test/host.test.mjs`：格式拒绝 / 运行中拒绝 / quarantine 回滚 / 身份变化 / 部分失败 / 注册表清理
   - `test/client.test.mjs`：refresh 调用、cleanup 错误展示、确认弹窗取消不请求
   - `test/package.test.mjs`：exports/files/compatibility 契约
   - `test/smoke.mjs` 保留并扩展
2. 版本声明：`package.json` 的 `engines.dsh` 写区间（参考 `dsh-wallpaper` 的写法）
   ```json
   "engines": { "node": ">=20", "dsh": ">=0.2.1-rc.3 <0.2.3" }
   ```
   可选再附一份 `compatibility.json` 记录已验证版本（`verified: ["0.2.1-rc.5"]`），但**不锁死**。
3. CI（可选）：`node --test test/`，不引入重量级依赖

---

## 4. 验收清单

- [ ] 归档 → 删除 → 侧栏**当场**消失，不重启、不刷新
- [ ] 强制整页刷新后仍不出现
- [ ] 「全部会话」筛选下也不出现
- [ ] 设置页列表同步更新，无「不存在该会话」
- [ ] 运行中的会话：拒绝删除，提示明确，文件未动
- [ ] 历史格式会话：拒绝删除，且删前删后 `formatStatus` 不变（未被迁移）
- [ ] 删除途中被重新加载：目录回到原路径，报 `session-reopened`
- [ ] 模拟 rm 失败：报 `storage-partial`，隔离区保留且路径可见
- [ ] `detachSession` / `unarchiveSession` 失败时，UI 能看到具体错误
- [ ] 错误的 content-type / 缺确认头 → 403/415，不执行删除
- [ ] `node test/smoke.mjs` 通过；新增测试通过
- [ ] 改完 client 后整页刷新，插件正常加载（`ModuleLoader` id 仍等于包名）

---

## 5. 风险与回滚

| 风险 | 说明 | 对策 |
|---|---|---|
| **不可逆删除** | 阶段 B 动的是删除主路径 | 只用生成的**一次性测试会话**验证；不拿真实历史试；先在 `/tmp` 假 sessionsRoot 跑通 |
| 本地 link 安装 | 改 `client.js` 需整页刷新或重开 Desktop | 改完提示重启；README 已写明 |
| profile 配置 | `plugin_manager` 安装的 profile patch | 改动前备份 `~/.dsh/profiles/desktop/cordis.patch.yml` 与 `package.json` |
| 与上游插件并存 | 两套删除逻辑同时操作同一会话 | 二选一启用；阶段 B 完成后我们的隔离区与上游句柄不会互相踩（仍建议只开一套） |
| 宿主升级 | Cordis 4 / DSH 新版可能改 API | 阶段 C 的延迟解析 + 区间声明降低风险；必要时以宿主 README 为准更新 |
| 回滚 | 阶段 A 纯前端；阶段 B 改 host | 保留 `index.js.bak` 或 git 提交；回滚后重启 DSH |

---

## 6. 附录：证据来源

1. **上游代码**：`git clone --depth 1 https://github.com/WSL043/dsh-chat-manager`
   - `src/host/delete-session.mjs`、`src/host/archive-manager.mjs`、`scripts/official-session-actions.mjs`
   - `stable` 分支：`git fetch --depth 1 origin stable:stable`
2. **宿主源码**：从 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar` 解出
   - `@deepseek-ai/dsh-client-ui-workspace/lib/client.js`（`groupByWorkspace`）
   - `@deepseek-ai/dsh-api-session-controller` 浏览器半侧（`refresh()` → `refreshList()`）
   - `@deepseek-ai/dsh-workspace/lib/index.js`（`detachSession` / `unarchiveSession` / `candidateMatches`）
   - 解包命令：`npx @electron/asar extract-file app.asar <path>`
3. **本机状态**：`~/.dsh/storages/workspace.json`（`archivedSessionIds` 为空、0 个孤儿 account）
4. **版本**：`app.asar` 内 `@deepseek-ai/dsh-base` = `0.2.1-rc.5`；npm `dsh-chat-manager@latest` = `1.5.21`
