#!/usr/bin/env node
/**
 * dsh-delivery-tree 自带测试（零依赖，退出码 0/1）
 *
 * 三层覆盖：
 *   ① 契约层：package.json / dsh.plugin.json / cordis.patch.yml 的形状，
 *      以及 lib/client.js 的浏览器 bundle 包裹格式。
 *   ② 纯函数层：路径拆分、建树、聚合、单链压缩、排序、可见行、交付去重。
 *   ③ 挂载层：在 vm 里用 fake `window.__ModuleLoader__` + fake `require` 执行
 *      lib/client.js，用 fake ctx 断言槽位注册（name/id/order/locale）、
 *      字典双语键对齐、样式注入、以及两条「隐藏内置面板」的 CSS 规则。
 *
 * 跑法：node dsh-delivery-tree/test/run.mjs
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

let passed = 0
let failed = 0
const failures = []

/** 断言。 */
function ok(condition, label, detail) {
  if (condition) {
    passed += 1
    console.log(`  \u2713 ${label}${detail === undefined ? '' : `  (${detail})`}`)
  } else {
    failed += 1
    failures.push(label)
    console.log(`  \u2717 ${label}${detail === undefined ? '' : `  (${detail})`}`)
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  ok(a === b, label, a === b ? undefined : `got ${a} want ${b}`)
}

function readJson(relative) {
  return JSON.parse(readFileSync(join(ROOT, relative), 'utf8'))
}

// ── ① 契约层 ────────────────────────────────────────────────────────────────
console.log('\n① 契约层')

const pkg = readJson('package.json')
ok(pkg.name === 'dsh-delivery-tree', 'package.json name')
ok(pkg.type === 'module', 'package.json type=module')
ok(pkg.main === 'lib/index.js', 'package.json main')
ok(pkg.exports?.['.'] === './lib/index.js', 'exports "." → lib/index.js')
ok(pkg.exports?.['./client'] === './lib/client.js', 'exports "./client" → lib/client.js')
ok(pkg.dsh?.client?.platform === 'web', 'dsh.client.platform=web')
ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.length > 0, 'dsh.client.inject 非空')
ok(pkg.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch')

const manifest = readJson('dsh.plugin.json')
ok(manifest.id === 'local/dsh-delivery-tree', 'dsh.plugin.json id')
ok(manifest.main === './lib/index.js', 'dsh.plugin.json main')

const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
ok(/^-\s+insert:/m.test(patch), 'cordis.patch.yml 有 insert 列表')
ok(/id:\s*delivery-tree/.test(patch), 'cordis.patch.yml row id=delivery-tree')
ok(/name:\s*'dsh-delivery-tree'/.test(patch), 'cordis.patch.yml row name')

const clientSource = readFileSync(join(ROOT, 'lib/client.js'), 'utf8')
ok(clientSource.startsWith('window.__ModuleLoader__.load({'), 'client bundle 包裹格式')
ok(/id:\s*"dsh-delivery-tree"/.test(clientSource), 'client bundle id')
ok(/factory:\s*\(require\)\s*=>/.test(clientSource), 'client bundle factory')
ok(!/^\s*import\s/m.test(clientSource), 'client bundle 不使用 ESM import')

// ── 载入 browser bundle ────────────────────────────────────────────────────
let captured = null
const styleTags = []
const documentStub = {
  head: { appendChild: (tag) => styleTags.push(tag) },
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  documentElement: { setAttribute: () => {} },
}
const sandboxWindow = {
  __ModuleLoader__: {
    load(spec) {
      captured = spec
    },
  },
}
const sandbox = {
  window: sandboxWindow,
  document: documentStub,
  console,
  setTimeout,
  clearTimeout,
  URLSearchParams,
  Intl,
  Set,
  Map,
  Symbol,
  Object,
  Array,
  Number,
  String,
  JSON,
  Math,
  Promise,
  fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
}
const stubComponent = () => null
const fakePrimitives = new Proxy(
  { FileTypeIcon: stubComponent },
  { get: (target, key) => (key in target ? target[key] : stubComponent) },
)
const fakeJsx = (type, props) => ({ type, props })
const fakeReact = {
  Fragment: { toString: () => 'Fragment' },
  useState: () => [undefined, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: () => ({ current: null }),
  useCallback: (fn) => fn,
}
const runtime = vm.createContext(sandbox)
vm.runInContext(clientSource, runtime, { filename: 'lib/client.js' })
ok(captured !== null, 'bundle 调用了 __ModuleLoader__.load')
const factory = captured.factory
const mod = factory((id) => {
  if (id === 'react') return fakeReact
  if (id === 'react/jsx-runtime') return { jsx: fakeJsx, jsxs: fakeJsx, Fragment: fakeReact.Fragment }
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives
  throw new Error(`unexpected require: ${id}`)
})

ok(typeof mod.apply === 'function', 'exports.apply')
ok(Array.isArray(mod.inject) && mod.inject.includes('slots'), 'exports.inject 含 slots')
ok(typeof mod.buildForest === 'function', 'exports.buildForest')
ok(typeof mod.DeliveryTreeTail === 'function', 'exports.DeliveryTreeTail')

// ── ② 纯函数层 ─────────────────────────────────────────────────────────────
console.log('\n② 纯函数层')

eq(mod.normalizePath('src\\client\\a.ts'), 'src/client/a.ts', '反斜杠归一')
eq(mod.normalizePath('.//src//a.ts'), 'src/a.ts', '折叠双斜杠并去掉 ./')

eq(mod.splitDisplay('packages/a/b.ts'), { rootKey: 'ws', rootLabel: '', segs: ['packages', 'a', 'b.ts'] }, '工作区相对路径')
eq(mod.splitDisplay('~/Downloads/x.xlsx'), { rootKey: 'home', rootLabel: '~', segs: ['Downloads', 'x.xlsx'] }, '家目录根')
eq(mod.splitDisplay('C:/Users/me/t.txt'), { rootKey: 'abs', rootLabel: 'C:', segs: ['Users', 'me', 't.txt'] }, '盘符根')
eq(mod.splitDisplay('/tmp/a.log'), { rootKey: 'abs', rootLabel: '/', segs: ['tmp', 'a.log'] }, 'POSIX 绝对路径根')
eq(mod.splitDisplay('../shared/x.css'), { rootKey: 'ws', rootLabel: '', segs: ['..', 'shared', 'x.css'] }, '上级目录保留 ..')
eq(mod.splitDisplay(''), null, '空路径返回 null')

/** 造一条 summary 文件记录。 */
function file(display, index, added = 1, deleted = 0, extra = {}) {
  return { path: display, display, added, deleted, index, ...extra }
}

const files = [
  file('packages/client/ui-deliverables/src/client/ChangedFiles.tsx', 0, 61, 23),
  file('packages/client/ui-deliverables/src/client/FileTree.tsx', 1, 142, 0),
  file('packages/client/ui-deliverables/tests/tree.spec.ts', 2, 132, 0),
  file('docs/web-styling.zh.md', 3, 6, 1),
  file('package.json', 4, 1, 1),
]
const built = mod.buildForest(files)

ok(built.singleWorkspaceRoot === true, '单工作区根')
eq(built.forest.length, 1, '只有一个根')
const top = built.forest[0].children.map((node) => `${node.kind}:${node.name}`)
eq(top, ['dir:docs', 'dir:packages/client/ui-deliverables', 'file:package.json'], '目录在前、单链压缩、文件在后')
eq(built.forest[0].added, 342, '根聚合 added')
eq(built.forest[0].deleted, 25, '根聚合 deleted')
eq(built.forest[0].count, 5, '根聚合文件数')

const clientDir = built.forest[0].children.find((node) => node.name === 'packages/client/ui-deliverables')
eq(clientDir.count, 3, 'ui-deliverables 后代文件数')
eq(clientDir.added, 335, 'ui-deliverables 聚合 added')
eq(clientDir.deleted, 23, 'ui-deliverables 聚合 deleted')

const rowsDefault = mod.visibleRows(built, (node) => mod.autoOpen(node))
const kindsDefault = rowsDefault.map((row) => `${row.depth}:${row.node.kind}:${row.node.name}`)
eq(kindsDefault, [
  '0:dir:docs',
  '1:file:web-styling.zh.md',
  '0:dir:packages/client/ui-deliverables',
  '1:dir:src/client',
  '2:file:ChangedFiles.tsx',
  '2:file:FileTree.tsx',
  '1:dir:tests',
  '2:file:tree.spec.ts',
  '0:file:package.json',
], '默认可见行：≤4 文件的目录逐层展开')

const rowsAll = mod.visibleRows(built, () => true)
eq(rowsAll.length, 9, '全展开行数 = 5 文件 + 4 目录')
eq(rowsAll.filter((row) => row.node.kind === 'file').length, 5, '全展开叶子数')
ok(rowsAll.every((row, index) => index === 0 || row.node.id !== rowsAll[index - 1].node.id), '行 id 唯一')

const leaf = rowsAll.find((row) => row.node.name === 'FileTree.tsx')
eq(leaf.node.index, 1, '叶子保留原始下标（review 定位用）')
eq(leaf.depth, 2, '叶子深度')

// 多根：工作区 + 家目录 + 盘符
const multi = mod.buildForest([
  file('src/a.ts', 0),
  file('~/Downloads/x.xlsx', 1, 0, 0),
  file('C:/Users/me/t.txt', 2, 0, 0),
])
eq(multi.singleWorkspaceRoot, false, '多根时 singleWorkspaceRoot=false')
const roots = multi.forest.map((node) => node.name)
eq(roots, ['src', '~/Downloads', 'C:/Users/me'], '多根 + 家目录压缩 + 盘符压缩')
const multiRows = mod.visibleRows(multi, () => true)
eq(multiRows.map((row) => row.depth), [0, 1, 0, 1, 0, 1], '多根时根行渲染且子级缩进')

// 根被压缩成一条链：不跳过根行，否则会丢掉整条前缀
const single = mod.buildForest([file('tree-demo/a.txt', 0), file('tree-demo/b/c.txt', 1)])
eq(single.singleWorkspaceRoot, false, '根与唯一子目录压缩时不跳过根行')
const singleRows = mod.visibleRows(single, () => true)
eq(singleRows.map((row) => `${row.depth}:${row.node.kind}:${row.node.name}`), [
  '0:dir:tree-demo',
  '1:file:a.txt',
  '1:dir:b',
  '2:file:c.txt',
], '压缩后的根链作为第一行')

// 二进制目录聚合
const bin = mod.buildForest([
  file('assets/logo.png', 0, 0, 0, { binary: true }),
  file('assets/readme.md', 1, 3, 0),
])
const assets = bin.forest[0]
eq(assets.binary, true, '目录 binary 聚合')
eq(assets.added, 3, '目录 added 聚合')

// 交付去重与收尾过滤
const presented = mod.presentedBefore(
  [
    { path: 'a.html', seq: 3, index: 0 },
    { path: 'A.HTML', seq: 5, index: 0, description: 'later' },
    { path: 'a.html', seq: 9, index: 0, description: 'after closing' },
    { path: 'b.docx', seq: 4, index: 0 },
    { path: '', seq: 4, index: 0 },
  ],
  8,
)
eq(presented.map((entry) => entry.description), ['later', undefined], '交付按路径去重、过滤收尾之后、忽略空路径')
eq(presented.length, 2, '交付去重后数量')

// ── ③ 挂载层 ───────────────────────────────────────────────────────────────
console.log('\n③ 挂载层')

const registrations = []
const localeCalls = []
let effectCount = 0
const ctx = {
  locale: {
    register(namespace, dict) {
      localeCalls.push({ namespace, dict })
      return () => {}
    },
    bind: () => (key) => key,
  },
  effect(fn) {
    effectCount += 1
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  on() {
    return () => {}
  },
  slots: {
    inject(name, register) {
      injections.push(name)
      return register()
    },
    register(spec, component) {
      registrations.push({ spec, component })
      return () => {}
    },
  },
}
const injections = []
mod.apply(ctx)

ok(effectCount >= 1, 'apply 注册了 effect')
eq(localeCalls.length, 1, 'locale 注册一次')
eq(localeCalls[0].namespace, 'delivery-tree', 'locale 命名空间')
const zhKeys = Object.keys(localeCalls[0].dict.zh).sort()
const enKeys = Object.keys(localeCalls[0].dict.en).sort()
eq(zhKeys, enKeys, '中英字典键对齐')
ok(zhKeys.includes('tree.files') && zhKeys.includes('tree.delivered'), '新增 tree.* 文案')
ok(styleTags.length === 1, '样式只注入一次')
ok(styleTags[0]?.dataset?.plugin === 'dsh-delivery-tree', '样式带 data-plugin')
ok(styleTags[0]?.dataset?.pluginCss === 'dsh-delivery-tree/client.css', '样式带 data-plugin-css')

eq(injections, ['conversation.chat.turnTail'], '只接管收尾槽')
eq(registrations.length, 1, '注册一个条目')
const { spec, component } = registrations[0]
eq(spec.name, 'conversation.chat.turnTail', '条目槽位名')
eq(spec.id, 'dsh-delivery-tree', '条目 id')
eq(spec.locale, 'delivery-tree', '条目 locale')
ok(typeof spec.order === 'number' && spec.order < 0, '条目 order 排在默认条目之前')
ok(typeof component === 'function', '条目组件是函数')

const css = mod.CSS
ok(css.includes('[data-changed-files]{display:none!important}'), '隐藏内置改动卡片')
ok(css.includes('div:has(> [data-presented-files-row]){display:none!important}'), '隐藏内置交付区')
ok(css.includes('@container (width<=620px)'), '交付网格容器查询')
ok(css.includes('@media (pointer:coarse)'), '触控行高')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), '样式不含颜色字面量（只用 token）')

// ── 汇总 ───────────────────────────────────────────────────────────────────
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(failures.map((label) => `  - ${label}`).join('\n'))
  process.exit(1)
}



