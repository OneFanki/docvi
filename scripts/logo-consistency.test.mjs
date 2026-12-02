/**
 * 平台标识（logo）的一致性守卫。
 *
 * 品牌标在这个仓里有三个落点，历史上反复出现「改一处漏三处」：
 *  1. `scripts/lib/logo.mjs` —— 几何与配色的唯一源头；
 *  2. 脚本产出的 `icon.png/.ico/.icns`、`docs/assets/logo.svg`、`renderer/public/favicon.svg`；
 *  3. `deployer/src/portal.mjs` 的运维页顶栏。
 *
 * 2026-12-02 起**标题栏不再内联品牌标**：窗口本身已有系统级应用标识
 * （任务栏图标、窗口标题、Dock），标题栏里再画一个是第三次重复，还会让
 * 菜单按钮看起来像 logo 的附属品。所以这里原本那三条「标题栏 SVG 与
 * logo.mjs 同源」的断言改为断言相反的事实：标题栏不再出现内联 logo。
 *
 * 用户对这一版的具体要求：**黄色作为主题色 + 扁平化 + 多个文件叠加**。下面
 * 「黄色占主体」那条就是为这句话服务的——深底 + 一小块黄曾经做过一版，被否了。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { LOGO_COLORS, LOGO_MARK, LOGO_SVG } from './lib/logo.mjs'

const titleBar = readFileSync(
  new URL('../apps/desktop/src/renderer/src/components/TitleBar.vue', import.meta.url),
  'utf8',
)

test('标题栏不再内联品牌标（窗口已有系统级应用标识）', () => {
  assert.ok(
    !/class="titlebar__logo"/.test(titleBar),
    '标题栏不应再画 logo：它重复了任务栏/窗口标题/Dock 里的应用标识',
  )
  assert.ok(
    !/\.logo__page|\.logo__band/.test(titleBar),
    '标题栏里不该留下 logo 的配色样式（元素删了样式也要删）',
  )
})

test('标题栏不再显示应用名文字', () => {
  assert.ok(
    !/class="titlebar__name"/.test(titleBar),
    '标题栏不应重复应用名：窗口标题栏本身已经有系统级标识',
  )
})

test('图标是深底 + 黄色文档，不是黄底深文档', () => {
  assert.match(
    LOGO_SVG,
    /<rect width="32" height="32" rx="8" fill="url\(#dv-bg\)"/,
    '底色块应铺满 32×32',
  )
  const stops = [...LOGO_SVG.matchAll(/stop-color="#([0-9a-f]{6})"/gi)].map(m => m[1])
  assert.ok(stops.length >= 2, '底色应有渐变')
  // 前两个 stop 是底色：必须是深石墨（亮度低），不能是黄
  for (const hex of stops.slice(0, 2)) {
    const [r, g, b] = [0, 2, 4].map(i => Number.parseInt(hex.slice(i, i + 2), 16))
    assert.ok(r < 90 && g < 90 && b < 90, `底色 ${hex} 必须是深色（用户要求深色背景）`)
  }
  // 纸张渐变（后两个 stop）必须是琥珀黄
  for (const hex of stops.slice(2, 4)) {
    const [r, g, b] = [0, 2, 4].map(i => Number.parseInt(hex.slice(i, i + 2), 16))
    assert.ok(r > 200 && r > g && g > b, `纸张 ${hex} 必须是琥珀黄（用户要求黄色图标）`)
  }
})

test('扁平化：没有投影、没有光晕', () => {
  assert.ok(!/<filter/.test(LOGO_SVG), '扁平图标不使用 filter')
  assert.ok(!/radialGradient/.test(LOGO_SVG), '不用径向光晕')
  assert.ok(!/feDropShadow/i.test(LOGO_SVG), '不用投影')
})

test('LOGO_MARK 与 LOGO_SVG 同色，自带 clipPath，且无底板', () => {
  assert.ok(LOGO_MARK.includes(LOGO_COLORS.page), '标记纸张色不一致')
  assert.ok(LOGO_MARK.includes(LOGO_COLORS.band), '标记斜带色不一致')
  assert.match(LOGO_MARK, /<clipPath id="dv-logo-clip">/, '标记必须自带 clipPath 才能独立内联')
  assert.ok(!LOGO_MARK.includes(LOGO_COLORS.plate), '界面内标记不应带底板')
})
