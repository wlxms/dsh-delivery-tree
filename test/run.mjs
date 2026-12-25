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
ok(typeof mod.SessionReviewTree === 'function', 'exports.SessionReviewTree')
ok(typeof mod.sessionPendingEntries === 'function', 'exports.sessionPendingEntries')
ok(typeof mod.countLineDiffText === 'function', 'exports.countLineDiffText')
ok(typeof mod.renderActionIcon === 'function', 'exports.renderActionIcon')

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

// dsh-turn-changes 软集成：状态映射 + 补充 shell/嵌套仓库改动
const tcSnap = {
  entries: [{ path: 'src/a.ts', action: 'modified', resolution: 'pending', sessionId: 's1', turn: 2 }],
  turns: [{
    sessionId: 's1',
    turn: 2,
    changes: [
      { path: 'src/a.ts', action: 'modified', resolution: 'accepted' },
      { path: 'shell-new.txt', action: 'created', resolution: 'pending' },
    ],
  }],
}
const resMap = mod.buildResolutionMap(tcSnap, 's1', 2)
eq(resMap.get('src/a.ts')?.resolution, 'accepted', 'turnChanges 轮次记录覆盖全局状态')
eq(resMap.get('shell-new.txt')?.resolution, 'pending', 'turnChanges 保留额外新增文件状态')

const merged = mod.mergeSummaryWithTurnChanges(
  { turn: 2, total: 1, added: 5, deleted: 1, files: [{ path: 'src/a.ts', display: 'src/a.ts', added: 5, deleted: 1 }] },
  tcSnap.turns[0],
)
eq(merged.files.map((f) => f.path), ['src/a.ts', 'shell-new.txt'], '合并 ui-deliverables 与 turnChanges 额外文件')
eq(merged.total, 2, '合并后总数更新')

const synth = mod.mergeSummaryWithTurnChanges('missing', tcSnap.turns[0])
eq(synth.files.map((f) => f.path), ['src/a.ts', 'shell-new.txt'], '无 ui-deliverables summary 时由 turnChanges 合成树数据')

const dirBuilt = mod.buildForest([
  file('src/a.ts', 0, 1, 0),
  file('src/sub/b.ts', 1, 2, 0),
  file('docs/c.md', 2, 1, 0),
])
const dirResMap = mod.buildResolutionMap({
  entries: [
    { path: 'src/a.ts', resolution: 'pending', sessionId: 's1', turn: 2 },
    { path: 'src/sub/b.ts', resolution: 'pending', sessionId: 's1', turn: 2 },
    { path: 'docs/c.md', resolution: 'accepted', sessionId: 's1', turn: 2 },
  ],
  turns: [],
}, 's1', 2)
const srcNode = dirBuilt.forest[0].children.find((n) => n.name === 'src')
const docsNode = dirBuilt.forest[0].children.find((n) => n.name === 'docs')
eq(mod.collectPendingFiles(srcNode, dirResMap).map((r) => r.path), ['src/a.ts', 'src/sub/b.ts'], '目录递归收集全部待审子文件')
eq(mod.collectPendingFiles(docsNode, dirResMap), [], '已全部处理的目录待审列表为空')

const sessionSnap = {
  entries: [
    { path: 'a.ts', resolution: 'pending', sessionId: 's1', turn: 2, absolutePath: '/ws1/a.ts' },
    { path: 'a.ts', resolution: 'pending', sessionId: 's2', turn: 1, absolutePath: '/ws2/a.ts' },
    { path: 'done.ts', resolution: 'accepted', sessionId: 's1', turn: 1, absolutePath: '/ws1/done.ts' },
  ],
  turns: [],
}
eq(mod.sessionPendingEntries(sessionSnap, 's1').map((e) => e.absolutePath), ['/ws1/a.ts'], '会话待审严格按 sessionId 与 pending 过滤')
const resMapScoped = mod.buildResolutionMap(sessionSnap, 's1', 99)
eq(resMapScoped.get('a.ts')?.sessionId, 's1', 'resolutionMap 不串入其他会话同名文件')

eq(mod.countLineDiffText('', 'line1\nline2\n'), { added: 2, deleted: 0 }, '新建文件行数计算')
eq(mod.countLineDiffText('a\nb\nc\n', 'a\nb2\nc\nd\n'), { added: 2, deleted: 1 }, '修改文件增删行数计算')
eq(mod.countLineDiffText('x\ny\n', ''), { added: 0, deleted: 2 }, '删除文件行数计算')
eq(mod.countLineDiffText('same\n', 'same\n'), { added: 0, deleted: 0 }, '相同内容无差异')

const iconCreated = mod.renderActionIcon('created', (k) => k)
const iconModified = mod.renderActionIcon('modified', (k) => k)
const iconDeleted = mod.renderActionIcon('deleted', (k) => k)
eq(iconCreated.props['data-action'], 'created', '新增状态图标 [+]')
eq(iconModified.props['data-action'], 'modified', '修改状态图标 [~]')
eq(iconDeleted.props['data-action'], 'deleted', '删除状态图标 [−]')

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

eq(injections, ['conversation.chat.turnTail', 'conversation.input.dock'], '注册轮次只读尾槽与会话审阅 dock 槽')
eq(registrations.length, 2, '注册两个槽位条目')
const { spec, component } = registrations[0]
eq(spec.name, 'conversation.chat.turnTail', '条目槽位名')
eq(spec.id, 'dsh-delivery-tree', '条目 id')
eq(spec.locale, 'delivery-tree', '条目 locale')
eq(spec.inject('s-tail-1'), { sessionId: 's-tail-1' }, '轮次交付面板注入 sessionId')
ok(typeof spec.order === 'number' && spec.order < 0, '条目 order 排在默认条目之前')
ok(typeof component === 'function', '条目组件是函数')

const sessionReg = registrations[1]
eq(sessionReg.spec.name, 'conversation.input.dock', '会话审阅槽位名')
eq(sessionReg.spec.id, 'dsh-delivery-tree-session', '会话审阅 id')
eq(sessionReg.spec.locale, 'delivery-tree', '会话审阅 locale')
eq(sessionReg.spec.inject('s-42'), { sessionId: 's-42' }, '会话审阅注入 sessionId')
ok(typeof sessionReg.component === 'function', '会话审阅组件是函数')

const css = mod.CSS
ok(css.includes('[data-changed-files]{display:none!important}'), '隐藏内置改动卡片')
ok(css.includes('div:has(> [data-presented-files-row]){display:none!important}'), '隐藏内置交付区')
ok(css.includes('--dsh-composer-card-max-width'), '会话审阅宽度与聊天输入框一致')
ok(css.includes('.dtree-session-keep') && css.includes('--dsw-alias-state-success-primary'), '会话头绿色保留按钮')
ok(css.includes('.dtree-session-undo') && css.includes('background:transparent') && css.includes('min-height:28px'), '底部栏比文件行更小且撤销为无边框次要按钮')
ok(css.includes('.dtree-row.dtree-session-row{height:30px;padding:0 8px 0 var(--dtree-indent,10px)'), '文件行高度大于底部栏且右侧留白与左侧对称')
ok(!css.includes('dtree-file-row::before') && css.includes('.dtree-diff-bar') && css.includes('.dtree-mode-seg') && css.includes('.dtree-guide'), '已移除左侧状态竖条，保留比例条、缩进引导线与视图切换')
ok(css.includes('.dtree-session-head{') && css.includes('background:var(--dsw-alias-bg-layer-1)') && css.includes('body[data-ds-dark-theme] .dtree-session-panel{background:var(--dsw-static-neutral-850)}'), '标题栏浅底、文件项深底')
ok(css.includes('.dtree-icon-btn[data-tone="keep"]:hover') && css.includes('.dtree-icon-btn[data-tone="undo"]:hover'), '行级保留/撤销图标按钮 DSH 悬停态')
ok(!css.includes('.dtree-action-created') && !css.includes('.dtree-status-icon'), '变更面板与交付面板统一使用文件类型图标与 diff 数字')
ok(css.includes('font-variant-numeric:tabular-nums'), '行数差异等宽数字对齐')
ok(css.includes('body[data-ds-dark-theme] .dtree-session-keep{color:var(--dsw-static-neutral-900)}'), '深色模式下保留按钮文字高对比度')
ok(!css.includes('.dtree-row[data-kind="file"]:hover .dtree-count{display:none}') && !css.includes('.dtree-row[data-kind="file"]:focus-visible .dtree-count{display:none}'), '悬停时不隐藏变更数字')
ok(css.includes('.dtree-session-panel.is-open') && css.includes('interpolate-size:allow-keywords') && css.includes('prefers-reduced-motion:no-preference'), '从底向上平滑展开且尊重减少动态效果偏好')
ok(css.includes('dialog.dtree-confirm-dialog:modal') && css.includes('overscroll-behavior:contain'), '撤销确认使用原生 modal dialog 并隔离背景滚动')
ok(clientSource.includes('const openReview = useCallback('), 'DeliveryTreeTail 已恢复 openReview 回调')
ok(css.includes('@container (width<=620px)'), '交付网格容器查询')
ok(css.includes('@media (pointer:coarse)'), '触控行高')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), '样式不含颜色字面量（只用 token）')
ok(localeCalls[0].dict.zh['review.keep'] === '保留' && localeCalls[0].dict.zh['review.undo'] === '撤销', '中文文案为保留/撤销')
ok(typeof mod.CheckpointRollbackDialog === 'function' && typeof mod.refillComposerPrompt === 'function', '导出 CheckpointRollbackDialog 与 refillComposerPrompt')
ok(!css.includes('.dtree-rewind-btn') && css.includes('.dtree-rollback-bar') && css.includes('dialog.dtree-rollback-dialog'), '交付面板已移除回滚按钮，保留撤销回滚条与弹窗样式')
ok(css.includes('.dtree-dock-spacer') && css.includes('[data-composer-card="true"][data-dtree-docked="true"]') && css.includes('[data-chat-flow-kind="user"] [data-message-bubble]{cursor:pointer'), 'Copilot 式搬移真实输入框至用户气泡且悬停为手型光标')
ok(!css.includes('.dtree-dock-cancel') && !localeCalls[0].dict.zh['rollback.dockHint'].includes('Esc') && !localeCalls[0].dict.en['rollback.dockHint'].includes('Esc'), '移除取消按钮与 Esc 提示，改用点击空白处取消')
ok(css.includes('.dtree-dialog-close') && localeCalls[0].dict.zh['rollback.keepAndStart'] === '不回滚，从这里开始' && localeCalls[0].dict.zh['rollback.revertAndStart'] === '回滚并从这里开始', '3 项弹窗选择文案与右上角关闭按钮')
ok(css.includes('.dtree-rb-badge[data-tone="conflict"]') && css.includes('.dtree-rollback-checkbox'), '手动修改冲突徽章与无障碍复选框样式')
ok(localeCalls[0].dict.zh['rollback.overwriteLabel'].includes('默认勾选'), '手动修改冲突默认勾选覆盖文案')
ok(clientSource.includes('data-composer-input="true"') && clientSource.includes('selectNodeContents') && clientSource.includes('selectionchange') && !clientSource.includes('execCommand("selectAll"'), 'prompt 回填仅作用于 Lexical 输入框选区并替换旧文本')
ok(typeof mod.createTurnChangesUiService === 'function' && !clientSource.includes('__DSH_VSCODE_BRIDGE__'), '渲染层内置 turnChangesUi 且与 vscode-bridge 解耦')
const defaultOpened = []
const defaultSvc = mod.createTurnChangesUiService({
  get: (name) => name === 'sidebarRight' ? { openResource: (addr, opts) => defaultOpened.push({ addr, opts }) } : undefined,
})
ok(defaultSvc.openDiff({ path: 'src/a.ts', sessionId: 's1', turn: 2, seq: 9, index: 1 }) === true && defaultOpened[0]?.addr.startsWith('dsh-resource://changes-review/session/s1/9/2'), '默认 diff 回调打开 DSH 右侧栏代码 diff')
const customOpened = []
defaultSvc.setDiffOpener({ openDiff: (req) => customOpened.push(req) })
defaultSvc.openDiff({ path: 'src/b.ts', sessionId: 's1', turn: 2 })
eq(customOpened, [{ path: 'src/b.ts', sessionId: 's1', turn: 2 }], '宿主可通过 setDiffOpener 覆写 diff 回调')

// ── 汇总 ───────────────────────────────────────────────────────────────────
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(failures.map((label) => `  - ${label}`).join('\n'))
  process.exit(1)
}



