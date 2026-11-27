#!/usr/bin/env node
/**
 * 组件验收台的自动验收：用 Playwright 驱动真实 Chrome，打开 test/harness/index.html，
 * 断言渲染与交互，并各截一张明暗图。
 *
 * 覆盖：默认可见行数与卡片高度、隐藏内置面板、点目录开合、键盘走位、Enter 打开 review、
 * 「全部 N 个文件」展开、交付卡片的原生打开请求、交付标记与圆点。
 *
 * 前置：node test/harness/build.mjs 已生成 libs.js；本机有 Chrome。
 * playwright-core 从 DSH profile 借用（见 PLAYWRIGHT 常量），可用 PLAYWRIGHT 环境变量覆盖。
 *
 * 跑法：node dsh-delivery-tree/test/harness/drive.mjs
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLAYWRIGHT = process.env.PLAYWRIGHT
  ?? join(process.env.APPDATA ?? '', 'dsh-desktop/harness/profiles/web/node_modules/playwright-core/index.mjs')
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'

if (!existsSync(join(HERE, 'libs.js'))) {
  console.error('缺少 libs.js：先跑 node test/harness/build.mjs')
  process.exit(1)
}
if (!existsSync(PLAYWRIGHT)) {
  console.error(`找不到 playwright-core：${PLAYWRIGHT}（用 PLAYWRIGHT=<path> 指定）`)
  process.exit(1)
}

const { chromium } = await import(pathToFileURL(PLAYWRIGHT).href)

let passed = 0
let failed = 0
const ok = (condition, label, detail) => {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${label}${detail === undefined ? '' : `  (${detail})`}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}${detail === undefined ? '' : `  (${detail})`}`)
  }
}

const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--allow-file-access-from-files'],
})
const page = await browser.newPage({ viewport: { width: 820, height: 1400 } })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
await page.goto(pathToFileURL(join(HERE, 'index.html')).href, { waitUntil: 'load' })
await page.waitForFunction(() => typeof window.__STATE__ === 'function')
await page.waitForTimeout(400)

const idle = await page.evaluate(() => window.__STATE__())
ok(errors.length === 0, '页面无运行期异常', errors.join(' / ') || 'none')
ok(idle.rows.length === 8, '默认可见 8 行', String(idle.rows.length))
ok(idle.cardHeight === 325, '默认卡片高度 325px（28px 行高）', String(idle.cardHeight))
ok(idle.builtinVisible === false, '内置平铺卡片被隐藏')
ok(idle.presentedCount === 3, '交付卡片 3 张', String(idle.presentedCount))
ok(idle.dots === 3, '交付卡片互指圆点 3 个', String(idle.dots))
ok(idle.chips.includes('交付'), '树里出现「交付」标')
ok(idle.rows.some((row) => row.text.includes('个文件')), '目录行带文件数与聚合')

// 每一行都有图标：目录用文件夹、文件用类型图标
const glyphs = await page.evaluate(() => [...document.querySelectorAll('.dtree-row')].map((row) => ({
  kind: row.dataset.kind,
  hasGlyph: row.querySelector('.dtree-glyph svg') !== null,
  glyphSize: row.querySelector('.dtree-glyph svg')?.getAttribute('width') ?? null,
})))
ok(glyphs.every((row) => row.hasGlyph), '每行都有 16px 图标', glyphs.filter((r) => !r.hasGlyph).length + ' 缺图标')
ok(glyphs.every((row) => row.glyphSize === '16'), '图标统一 16px')

// 目录开合：≤4 文件的目录默认展开，点一下收起
const packagesDir = idle.rows.find((row) => row.kind === 'dir' && row.id.indexOf('packages') !== -1)
ok(packagesDir !== undefined && packagesDir.expanded === 'true', '小目录默认展开', packagesDir?.id)
await page.click(`.dtree-row[data-row-id="${packagesDir.id}"]`)
await page.waitForTimeout(120)
const collapsed = await page.evaluate((id) => document.querySelector(`.dtree-row[data-row-id="${id}"]`).getAttribute('aria-expanded'), packagesDir.id)
ok(collapsed === 'false', '点目录收起', `${packagesDir.id} → aria-expanded=${collapsed}`)
await page.click(`.dtree-row[data-row-id="${packagesDir.id}"]`)
await page.waitForTimeout(120)
const reopened = await page.evaluate((id) => document.querySelector(`.dtree-row[data-row-id="${id}"]`).getAttribute('aria-expanded'), packagesDir.id)
ok(reopened === 'true', '再点一次展开', `${packagesDir.id} → aria-expanded=${reopened}`)

// 键盘：↓ 走位，Enter 打开 review
await page.evaluate(() => document.querySelector('.dtree-row').focus())
await page.keyboard.press('ArrowDown')
await page.keyboard.press('ArrowDown')
const focused = await page.evaluate(() => document.activeElement?.dataset?.rowId ?? null)
ok(focused !== null && focused !== idle.rows[0].id, '方向键移动焦点', focused)
await page.keyboard.press('Enter')
await page.waitForTimeout(120)
const afterEnter = await page.evaluate(() => window.__STATE__())
ok(afterEnter.review !== null && String(afterEnter.review.address).startsWith('dsh-resource://changes-review/session/'), 'Enter 打开 review tab', afterEnter.review?.address)

// 全部 N 个文件
await page.click('.dtree-fold')
await page.waitForTimeout(150)
const expanded = await page.evaluate(() => window.__STATE__())
ok(expanded.rows.length === 15, '展开全树 15 行', String(expanded.rows.length))

// 原生打开
await page.click('.dtree-action')
await page.waitForTimeout(250)
const afterOpen = await page.evaluate(() => window.__STATE__())
ok(String(afterOpen.openedNative).startsWith('api/present.open?'), '交付卡片发起原生打开', afterOpen.openedNative)

await page.screenshot({ path: join(HERE, 'shot-light.png') })
await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
await page.waitForTimeout(150)
await page.screenshot({ path: join(HERE, 'shot-dark.png') })

ok(errors.length === 0, '交互全程无异常', errors.join(' / ') || 'none')
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
await browser.close()
process.exit(failed === 0 ? 0 : 1)



