#!/usr/bin/env node
/**
 * 组件验收台的依赖装配：从本机 DSH Desktop 的 app.asar 里取出 React 18 的
 * CJS 开发版（react / react-jsx-runtime / scheduler / react-dom），打包成一个
 * 用 `new Function` 逐模块隔离作用域的 `libs.js`。
 *
 * 为什么不用 <script src> 直接串：这些 CJS 构建共享全局 `module`/`exports`，
 * 串起来会让前一个模块的 `exports` 绑定泄漏到后一个模块（scheduler 的
 * `exports.unstable_now` 就是这么坏掉的）。逐模块函数作用域是唯一稳的加载方式。
 *
 * 跑法：node dsh-delivery-tree/test/harness/build.mjs
 */

import { closeSync, existsSync, openSync, readSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// DSH Desktop 的 node 会拦截 .asar 路径（当成虚拟目录）；这里要原始字节，关掉那层包装。
process.noAsar = true
process.env.ELECTRON_NO_ASAR = '1'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'libs.js')

/** 按 DSH Desktop 的默认安装位置找 app.asar。 */
const CANDIDATES = [
  'C:/Program Files/DSH Desktop/resources/app.asar',
  'C:/Program Files (x86)/DSH Desktop/resources/app.asar',
  process.env.DSH_ASAR ?? '',
]
const ASAR = CANDIDATES.find((candidate) => candidate !== '' && existsSync(candidate))
if (ASAR === undefined) {
  console.error('找不到 app.asar；用 DSH_ASAR=<path> 指定')
  process.exit(1)
}

/** 读取 asar 头与文件表（纯 Node，不需要 Electron）。 */
function openAsar(path) {
  const fd = openSync(path, 'r')
  const head = Buffer.alloc(16)
  readSync(fd, head, 0, 16, 0)
  const sizeBuf = Buffer.alloc(4)
  readSync(fd, sizeBuf, 0, 4, 12)
  const headerSize = sizeBuf.readUInt32LE(0)
  const headerBuf = Buffer.alloc(headerSize)
  readSync(fd, headerBuf, 0, headerSize, 16)
  const header = JSON.parse(headerBuf.toString('utf8').replace(/\u0000+$/, ''))
  const files = new Map()
  const walk = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const next = prefix === '' ? name : `${prefix}/${name}`
      if (entry.files) walk(entry, next)
      else files.set(next, { size: entry.size, offset: Number(entry.offset) })
    }
  }
  walk(header, '')
  return { fd, files, dataOffset: 16 + headerSize }
}

const { fd, files, dataOffset } = openAsar(ASAR)
const read = (entryPath) => {
  const entry = files.get(entryPath)
  if (entry === undefined) throw new Error(`asar 缺少 ${entryPath}`)
  const buffer = Buffer.alloc(entry.size)
  readSync(fd, buffer, 0, entry.size, dataOffset + entry.offset)
  return buffer.toString('utf8')
}

const sources = {
  react: read('node_modules/react/cjs/react.development.js'),
  'react/jsx-runtime': read('node_modules/react/cjs/react-jsx-runtime.development.js'),
  scheduler: read('node_modules/scheduler/cjs/scheduler.development.js'),
  'react-dom': read('node_modules/react-dom/cjs/react-dom.development.js'),
}
closeSync(fd)

const out = `window.__LIBS__ = (function () {
  var sources = ${JSON.stringify(sources)};
  var cache = {};
  var process = { env: { NODE_ENV: 'development' } };
  function require(id) {
    if (!(id in sources)) throw new Error('harness: missing module ' + id);
    if (cache[id]) return cache[id];
    var module = { exports: {} };
    cache[id] = module.exports;
    new Function('module', 'exports', 'require', 'process', sources[id])(
      module, module.exports, require, process
    );
    cache[id] = module.exports;
    return cache[id];
  }
  return { require: require };
})();
`

writeFileSync(OUT, out)
console.log(`libs.js 已生成（${(out.length / 1024 / 1024).toFixed(2)} MB，来源 ${ASAR}）`)
console.log(`直接打开 ${join(HERE, 'index.html')} 看组件；或 node test/harness/drive.mjs 自动验收`)

