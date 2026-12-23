# dsh-archived-sessions

DeepSeek Harness 插件：在 **设置 → 归档会话** 里列出所有已归档会话，预览它们占用的空间，
并在二次确认后**彻底删除**：

- 会话日志目录 `$DSH_HOME/sessions/<project>/<sessionId>/`
- 投影缓存行 `$DSH_HOME/storages/session_projcache/sessions/<sessionId>.json`
- 工作区注册表引用（`archivedSessionIds` 与各 Workspace 的 `sessionIds`）

## 为什么需要它

宿主的会话持久化接口 `sessionPersistence` 只有 `create/open/stat/list` —— 没有删除 API
（persistence README: *"Nothing deletes session files"*）；workspace 注册表也只提供
`archive` / `unarchive`。所以"删干净"必须由外部能力完成。本插件把它做成受控操作。

## 删除流程（v0.2 安全骨架）

一条会话被真正删除前后，必须依次通过：

1. **集合校验** —— 只接受 `archivedSessionIds` 内的 id；任意 id 越界整体拒绝。
2. **活跃校验** —— 本进程内存在 / 被其它进程持有独占写句柄的会话直接跳过，从不 stop、从不杀。
3. **格式校验** —— 只删 `formatStatus === 'current'` 的会话；历史格式**拒绝且不迁移**。
4. **位置校验** —— 目录必须落在会话根目录内、必须是真实目录；拒绝符号链接与 `../` 越界，
   并与持久化记录的 `location` / `resolveCurrentLog` 交叉比对。
5. **身份校验** —— 目录与转录文件各取两次 `dev·ino·mode·birthtimeNs`，任何变化即中止。
6. **独占租约** —— 取官方 `persistence.open(id, 'write')` 句柄并**一直持有到删除结束**，
   句柄到手后重新 `stat` 复核 header / revision。
7. **隔离区** —— 先 `rename` 进 `.dsh-archived-sessions-delete-*` 临时目录，复核身份后再 `rm`；
   失败尽量搬回原位，搬不回来就保留隔离区并报 `storage-partial`，绝不谎报成功。
8. **收尾** —— 清空项目目录（可选）、删投影缓存行、`detachSession` + `unarchiveSession`；
   每步错误都进 `cleanup.errors` 并在界面上逐条展示。

任何一步"不确定"都中止并如实报告，不存在"看起来删了其实没删干净"的静默状态。

## 界面一致性

侧栏行来自「`workspace.sessionIds` ∩ 客户端 Session Controller 的摘要快照」。宿主不会在
外部删除文件后主动推送「这条会话没了」，所以删除成功后浏览器半侧会显式调用
`ctx.get('sessions').refresh()` 重拉官方基线，再刷新本页清单 —— 侧栏行立即消失，
不需要重启或整页刷新。

## 安装

从 GitHub 克隆后，通过 Harness 的 `plugin_manager` 的 `install_bundle` 指向克隆目录
（不要手改 profile 的 `package.json` / `cordis.patch.yml`）：

```bash
git clone https://github.com/cd-feng/dsh-archived-sessions.git
```

本插件只依赖 Harness 公开 API，没有 npm 依赖；`package.json` 里的 `dsh.bundle.patch`
与 `dsh.client` 就是宿主识别它的标准入口。

## 二次确认界面

- 点击「彻底删除所选」后，原生 `dialog.showModal()` 在窗口中央显示确认框，
  不随会话列表滚动、不受设置面板裁剪，背景暂时不可操作。
- 展示待删除数量、预计释放空间及不可恢复提示；默认聚焦「取消」，可按 Escape 取消。
  提交处理中会禁用按钮和 Escape 取消，避免重复操作。
- 危险按钮使用错误状态色的文字、边框和浅色填充，不将 `--dsw-alias-bg-base` 用作文字色，
  兼容将页面背景设为透明的皮肤。
- 请求失败时在确认框内展示错误，可重试或取消；关闭后恢复原来的按钮焦点。
- 删除结果里，`cleanup.errors`（例如 unarchive 失败）也会逐条显示，不再静默吞掉。

本插件在当前 profile 中以本地目录链接安装。修改客户端文件后需重新加载页面或重开
Desktop；只有切换设置页不保证加载新代码。

## 自测

```bash
node test/smoke.mjs         # 临时目录 + 假 ctx，覆盖删除语义，49 项断言
node test/client-smoke.mjs  # 假 ModuleLoader/React/Slots，验证 bundle 加载与注册，18 项断言
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/integration-0.3.mjs
                             # 用真实 DSH 0.3 JSONL 后端跑 list → dry-run → purge
```

两个脚本都不接触真实 `~/.dsh`，也不依赖运行中的 Harness。
第三条集成测试也从当前安装的 DSH 加载真实后端，只在临时目录创建会话，不会动真实数据。

## 可选配置

在 profile patch 的那一行里覆盖：

```yaml
- id: dsh-archived-sessions
  name: dsh-archived-sessions
  config:
    sessionsRoot: /absolute/path/to/sessions
    projectCacheRoot: /absolute/path/to/session_projcache/sessions
    maxBatch: 500
    keepEmptyProjectDirs: false
```

默认值跟随 `$DSH_HOME`（`~/.dsh`）。

## HTTP 接口（Host 半侧，供页面使用）

路由由 WebServer 以 `auth: 'required'` 保护；所有 purge 请求还要求
`Content-Type: application/json` 与确认头：

- `GET  /plugins/dsh-archived-sessions/list` — 归档清单与可删性预览（只读）
- `POST /plugins/dsh-archived-sessions/purge` — `{ ids?|all?, dryRun?, confirm?, allowMissingLog? }`
  - 必须带 `x-dsh-archived-sessions-confirmation: purge`，否则 403
  - 错误 content-type 返回 415；请求体上限 128 KB（批量最多 500 个 id）

历史裸路径 `/archived-sessions/*` 已移除；浏览器端不再探测或回退旧路由。
不依赖已被 DSH 移除的 `connection.requestRejection`。

## 兼容性

| 项 | 要求 |
| --- | --- |
| DeepSeek Harness | `^0.3.0-rc.4`（实测 0.3.0-rc.4） |
| Node.js | `>=24.9`（DSH 自 0.2.1-rc.2 起不再支持 Node 22） |

## 已知限制

- 不处理 Forge 工作树。DSH 0.2.2 起归档会话会连带删除干净的工作树（保留分支），而本插件
  只删日志、投影缓存与工作区引用，不认 `plugin:worktree/created` 事件：如果这个会话当年
  在 Forge bundle 下开过工作树，删除后检出目录可能留在磁盘上。桌面版默认组合不装 Forge /
  worktree 套件，一般遇不到；装了的用户请先清理工作树再归档删除。
- 父会话被删后，它的子会话日志不会跟着删（子会话是独立的会话记录），会变成孤儿日志。
- 非当前格式的会话会被拒绝而不是自动迁移；如需清理，先用宿主升级/迁移这些历史日志。
- 批量删除是逐条执行的串行流程，没有全局事务：中途失败时已成功的条目不会回滚。
