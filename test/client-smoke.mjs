/**
 * 浏览器半侧 smoke test：用最小假 ModuleLoader / React / Slots 验证 bundle 能加载、
 * 注册到正确的 slot、声明了 sessions 注入，并且文案回退正确。
 *
 * 不渲染真实 DOM（渲染路径由宿主 UI 承担），只守住"加载即注册"这条契约——
 * 它一旦破坏，宿主会报 "loaded without registering dsh-archived-sessions"，
 * 用户在设置页看不到入口。
 *
 *   node test/client-smoke.mjs
 */
import assert from 'node:assert/strict'

let loaded
const reactStub = {
  createElement: (...args) => ({ args }),
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: () => ({ current: null }),
  useId: () => 'id'
}

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      loaded = entry
    }
  }
}
globalThis.require = (id) => {
  if (id === 'react') return reactStub
  throw new Error(`unexpected require: ${id}`)
}

await import('../client.js')

let passed = 0
function check(name, condition) {
  assert.ok(condition, `断言失败：${name}`)
  passed += 1
}

check('loader 已调用', loaded !== undefined)
check('加载 id 等于包名', loaded.id === 'dsh-archived-sessions')
check('factory 是函数', typeof loaded.factory === 'function')

const plugin = loaded.factory(globalThis.require)
check('factory 返回 inject', Array.isArray(plugin.inject))
check('注入 sessions（删除后刷新官方基线）', plugin.inject.includes('sessions'))
check('注入 slots', plugin.inject.includes('slots'))
check('注入 locale', plugin.inject.includes('locale'))
check('apply 是函数', typeof plugin.apply === 'function')

/* ── 注册 ─────────────────────────────────────────────────────────────────── */
const registrations = []
const ctx = {
  slots: {
    inject(name, callback) {
      check('slot 名正确', name === 'settings.section')
      callback()
    },
    register(config, component) {
      registrations.push({ config, component })
      return () => {}
    }
  },
  get() {
    return undefined
  }
}

plugin.apply(ctx)

check('注册了一个 settings.section', registrations.length === 1)
const [{ config, component }] = registrations
check('slot name', config.name === 'settings.section')
check('slot id', config.id === 'archived-sessions')
check('slot order', config.order === 30)
check('label 是函数', typeof config.label === 'function')
check('component 是函数', typeof component === 'function')

/* ── 文案回退 ─────────────────────────────────────────────────────────────── */
const locale = (active) => ({ getSnapshot: () => ({ active }) })
const zhCtx = { get: () => locale('zh-CN') }
const enCtx = { get: () => locale('en-US') }
check('默认无 locale 时回退英文', config.label() === 'Archived Sessions')

const zhPlugin = loaded.factory(globalThis.require)
const enPlugin = loaded.factory(globalThis.require)
let zhLabel
let enLabel
const capture = (ctx2, set) => {
  const local = {
    slots: {
      inject(name, callback) { callback() },
      register(cfg) { set(cfg.label()) ; return () => {} }
    },
    get: ctx2.get
  }
  return local
}
zhPlugin.apply(capture(zhCtx, (value) => { zhLabel = value }))
enPlugin.apply(capture(enCtx, (value) => { enLabel = value }))
check('zh 标签', zhLabel === '归档会话')
check('en 标签', enLabel === 'Archived Sessions')

console.log(`\n全部通过：${passed} 项断言`)
