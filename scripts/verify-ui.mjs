/**
 * UI 几何与交互态回归：大纲位置 / 树工具行 / 工作区弹窗 / 树骨架 / 文件菜单。
 *
 * 断言一律读 `getBoundingClientRect` 与 `getComputedStyle`，不读「元素存在」：
 * 大纲掉到窗口底部、按钮被换行挤到第二行、hover 时一半亮一半暗——这些情况
 * 元素都还在，只有坐标和算出来的颜色能说明问题。
 *
 * 这几处都是「改布局时很容易顺手改坏、看截图才发现」的位置。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireElectronBinary } from './lib/electron-bin.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const APP_DIR = join(ROOT, 'apps/desktop')
const ELECTRON = requireElectronBinary('verify-ui')
const wait = ms => new Promise(r => setTimeout(r, ms))

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.unref()
    s.on('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => ok(port))
    })
  })
}

const root = mkdtempSync(join(tmpdir(), 'docvi-ui-'))
const wsA = join(root, 'ws-a')
const wsB = join(root, 'ws-b')
for (const [dir, name] of [
  [wsA, 'A'],
  [wsB, 'B'],
]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'docs.config.yaml'),
    `title: 工作区${name}\nsidebar:\n  - text: 首页\n    path: index.md\n`,
  )
  writeFileSync(join(dir, 'index.md'), `# ${name} 首页\n\n## 第一节\n\n正文\n\n## 第二节\n\n正文\n`)
}

const dataDir = mkdtempSync(join(tmpdir(), 'docvi-ui-data-'))
const port = await freePort()
let child = null
let socket = null

try {
  child = spawn(ELECTRON, [APP_DIR, '--no-sandbox'], {
    env: {
      ...process.env,
      DOCVI_HEADLESS: '1',
      DOCVI_DATA_DIR: dataDir,
      DOCVI_INSTANCE: 'docvi-ui',
      DOCVI_DEBUG_PORT: String(port),
    },
    stdio: 'ignore',
  })

  let target = null
  for (let i = 0; i < 120; i += 1) {
    await wait(300)
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      target = list.find(x => x.type === 'page' && x.url.includes('index.html'))
      if (target) break
    } catch {
      /* 端口未开 */
    }
  }
  if (!target) throw new Error('调试端口没开')

  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => {
    socket.addEventListener('open', ok)
    socket.addEventListener('error', fail)
  })
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', e => {
    const m = JSON.parse(e.data)
    const cb = pending.get(m.id)
    if (cb) {
      pending.delete(m.id)
      cb(m)
    }
  })
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const n = ++id
      socket.send(JSON.stringify({ id: n, method, params }))
      pending.set(n, m => (m.error ? fail(new Error(m.error.message)) : ok(m.result)))
    })
  await send('Runtime.enable')
  const ev = async expr =>
    (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }))
      ?.result?.value

  // 视口固定成常见桌面尺寸：几何断言要有确定的参照
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await wait(800)

  await ev(`(async () => {
    let app = null
    for (let i = 0; i < 60; i += 1) {
      const el = document.querySelector('#app')
      app = el && el.__vue_app__
      if (app) break
      await new Promise(r => setTimeout(r, 200))
    }
    const pinia = app?.config?.globalProperties?.$pinia
    const store = pinia._s.get('app')
    await store.addWorkspaceAt(${JSON.stringify(wsA)})
    await store.addWorkspaceAt(${JSON.stringify(wsB)})
    return store.workspaces.length
  })()`)
  await wait(1500)

  // 打开一篇文档，让大纲有内容
  await ev(`(async () => {
    for (let i = 0; i < 40; i += 1) {
      const row = [...document.querySelectorAll('[data-tree-path]')].find(el =>
        (el.textContent || '').includes('首页'),
      )
      if (row) {
        row.click()
        await new Promise(r => setTimeout(r, 2200))
        return true
      }
      await new Promise(r => setTimeout(r, 200))
    }
    return false
  })()`)
  await wait(1200)

  const report = {}

  // ---- 1. 大纲必须在画布右侧，不是下方 ----
  report.outline = await ev(`(() => {
    // 大纲可能默认收起：先点标题栏的大纲开关
    const el = document.querySelector('.outline, [class*="outline"]')
    const canvas = document.querySelector('.canvas')
    if (!el || !canvas) return { present: Boolean(el), hasCanvas: Boolean(canvas), outlineHtml: document.querySelector('.shell__content')?.className }
    const o = el.getBoundingClientRect()
    const c = canvas.getBoundingClientRect()
    return {
      present: true,
      outline: { left: Math.round(o.left), top: Math.round(o.top), w: Math.round(o.width), h: Math.round(o.height) },
      canvas: { left: Math.round(c.left), right: Math.round(c.right), top: Math.round(c.top) },
      // 大纲应在画布右边界之外，且顶部与画布顶部接近（不是被推到窗口底部）
      toTheRight: o.left >= c.right - 1,
      topAligned: Math.abs(o.top - c.top) < 40,
    }
  })()`)

  // ---- 2. 树工具条与工作区名同一行、接在它右边 ----
  report.treeTools = await ev(`(() => {
    const wsBtn = document.querySelector('.sidebar__ws-btn')
    const tools = document.querySelector('.sidebar__ws-tools')
    const tree = document.querySelector('.tree')
    if (!wsBtn || !tools || !tree) return { error: '缺元素', hasButton: Boolean(wsBtn) }
    const b = wsBtn.getBoundingClientRect()
    const t = tools.getBoundingClientRect()
    const r = tree.getBoundingClientRect()
    return {
      sameLine: Math.abs(b.top + b.height / 2 - (t.top + t.height / 2)) < 4,
      toTheRight: t.left >= b.right - 1,
      // 工具右缘贴住左栏右缘（工作区那一行铺满整条侧栏）
      flushRight: Math.abs(t.right - r.right) < 16,
      // 树上方不该再有一条只剩右侧图标的空行
      noExtraHeader: Math.round(r.top - (b.top + b.height)) < 12,
    }
  })()`)

  // ---- 3. 工作区弹窗：两列 + 每卡自带操作 + hover 整卡点亮 ----
  report.dialog = await ev(`(async () => {
    document.querySelector('.sidebar__ws-btn')?.click()
    await new Promise(r => setTimeout(r, 500))
    const cards = [...document.querySelectorAll('.wscard')]
    const actions = document.querySelector('.wsdialog__actions')
    if (!actions) return { error: '弹窗没打开', cards: cards.length }
    const buttons = [...actions.querySelectorAll('.wsaction')].filter(b => b.offsetParent !== null)
    const tops = new Set(buttons.map(b => Math.round(b.getBoundingClientRect().top)))
    const panel = document.querySelector('.wsdialog')
    // 网格：至少两个卡片时，前两张应排在同一个 y 上（两列并排）
    const rects = cards.slice(0, 2).map(c => c.getBoundingClientRect())
    return {
      cardCount: cards.length,
      panelWidth: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
      actionCount: buttons.length,
      distinctRows: tops.size,
      // 底栏按钮必须一行；中文标签换行会让整排看起来像排版错了
      singleLine: tops.size === 1,
      // 两列并排：前两张卡片的顶端一致
      twoColumns: rects.length < 2 || Math.abs(rects[0].top - rects[1].top) < 2,
      // 每张卡片自带操作（分享 / 移除），不必先切过去
      perCardActions: cards.every(c => c.querySelectorAll('.wscard__act').length >= 1),
    }
  })()`)

  /*
   * ---- 3b. 卡片 hover：底色必须打在整块卡片上 ----
   *
   * 曾经的 bug：hover 底色只打在左侧的 `.wscard__pick` 按钮上，右侧操作区
   * 露出卡片裸底，中间还有 4px 透明缝——形成一条深色竖条。
   *
   * 用真实的鼠标移动事件（CDP Input.dispatchMouseEvent）而不是静态查 CSS：
   * 静态规则只能证明「写了什么」，证明不了「叠起来是什么色」——而这条 bug
   * 的本质正是两层底色叠加后的差异。
   */
  const cardBox = await ev(`(() => {
    const card = document.querySelector('.wscard')
    if (!card) return null
    const r = card.getBoundingClientRect()
    const acts = card.querySelector('.wscard__acts')
    const ar = acts?.getBoundingClientRect()
    return {
      card: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
      acts: ar ? { x: Math.round(ar.left + ar.width / 2), y: Math.round(ar.top + ar.height / 2) } : null,
    }
  })()`)
  if (cardBox) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: cardBox.card.x,
      y: cardBox.card.y,
      button: 'none',
    })
    await wait(300)
  }
  report.cardHover = await ev(`(() => {
    const card = document.querySelector('.wscard')
    if (!card) return { error: '没有卡片' }
    const acts = card.querySelector('.wscard__acts')
    const pick = card.querySelector('.wscard__pick')
    const style = el => (el ? getComputedStyle(el).backgroundColor : null)
    /*
     * 「与卡片同色」的判定要接受两种正确形态：
     *   - 完全透明（rgba(0,0,0,0)）：裸露出卡片的底色，视觉上就是同色；
     *   - 显式写成与卡片相同的色值。
     * 错误的形态只有一种：**给自己上了一个不同的不透明底色**，那正好就是
     * 曾经那条深色竖条。所以判据是「透明 或 等于卡片色」。
     */
    const transparent = c => !c || c === 'rgba(0, 0, 0, 0)' || c === 'transparent'
    return {
      cardBg: style(card),
      pickBg: style(pick),
      actsBg: style(acts),
      hovering: card.matches(':hover'),
      actsOk: transparent(style(acts)) || style(acts) === style(card),
      pickOk: transparent(style(pick)) || style(pick) === style(card),
    }
  })()`)

  // ---- 3c. 跨库切换时侧栏必须显示骨架，而不是旧树或假空态 ----
  report.treeSkeleton = await ev(`(async () => {
    const app = document.querySelector('#app')?.__vue_app__
    const store = app?.config?.globalProperties?.$pinia?._s?.get('app')
    if (!store) return { error: '取不到 store' }
    // 人造一个「树还没跟上」的状态：把 treeWorkspaceId 指到一个不存在的工作区
    const original = store.treeWorkspaceId
    store.treeWorkspaceId = '__nonexistent__'
    await new Promise(r => setTimeout(r, 120))
    const skeleton = document.querySelector('.tree__skeleton')
    const rows = document.querySelectorAll('.tree__skeleton-row')
    const treeRows = document.querySelectorAll('[data-tree-path]')
    const emptyHint = document.querySelector('.tree__empty')
    const result = {
      skeletonPresent: Boolean(skeleton),
      skeletonRows: rows.length,
      // 骨架期间不该渲染真实树（旧树套新展开集合会整棵折叠）
      treeRowsVisible: treeRows.length,
      // 也不该出现「此目录下没有 Markdown 文档」的假空态
      fakeEmptyState: Boolean(emptyHint),
    }
    store.treeWorkspaceId = original
    await new Promise(r => setTimeout(r, 120))
    // 还原后必须回到真实树
    result.restored = Boolean(document.querySelector('[data-tree-path]')) && !document.querySelector('.tree__skeleton')
    return result
  })()`)

  // ---- 4. Ctrl+1 打开工作区弹窗（命令面板那条也走同一入口）----
  report.hotkey = await ev(`(async () => {
    // 先确认弹窗是关着的，再按键——否则「本来开着」会被误判成按键生效
    document.querySelector('.wsdialog__close')?.click()
    await new Promise(r => setTimeout(r, 300))
    const before = Boolean(document.querySelector('.wsdialog'))
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true, cancelable: true }),
    )
    await new Promise(r => setTimeout(r, 500))
    return { before, after: Boolean(document.querySelector('.wsdialog')) }
  })()`)

  // ---- 5. 标题栏左侧：只有 logo + 菜单图标，不重复应用名 ----
  report.fileMenu = await ev(`(async () => {
    const btn = document.querySelector('.titlebar__file')
    if (!btn) return { error: '标题栏没有菜单按钮' }
    const r = btn.getBoundingClientRect()
    /*
     * 菜单按钮必须是**图标**形态：与右侧四个图标按钮同规格（28×28）。
     * 文字按钮会溢出这一规格，也会让标题栏出现两套视觉语言。
     */
    const iconSized = Math.abs(r.width - 28) < 2 && Math.abs(r.height - 28) < 2
    /*
     * 左上角既不该有应用名、也不该有品牌标：窗口本身已有系统级应用标识
     * （任务栏图标、窗口标题、Dock），标题栏里再画一个是第三次重复。
     * 判据是「标题栏里没有 logo 的 SVG 与对应样式类」，不是「看起来没有」。
     */
    const hasInlineLogo = Boolean(
      document.querySelector('.titlebar svg .logo__page, .titlebar .titlebar__logo'),
    )
    const titlebarText = (document.querySelector('.titlebar')?.textContent || '').trim()
    const hasAppName = titlebarText.toLowerCase().includes('docvi')
    // 菜单按钮应该就是左上角第一个交互元素（dev 徽标之外）
    const firstIcon = document.querySelector('.titlebar button')

    btn.click()
    await new Promise(r2 => setTimeout(r2, 400))
    const items = [...document.querySelectorAll('.menu__item')].map(el => (el.textContent || '').trim())
    const hasAddFolder = items.some(t => t.includes('添加文档目录'))
    return {
      visible: r.width > 0,
      iconSized,
      hasInlineLogo,
      hasAppName,
      isFirstIcon: firstIcon === btn,
      opened: items.length > 0,
      itemCount: items.length,
      hasAddFolder,
      items,
    }
  })()`)

  const failures = []
  const expect = (ok, message, detail) => {
    if (!ok) failures.push({ message, detail })
  }

  const outline = report.outline ?? {}
  expect(outline.present, '大纲面板应存在', report.outline)
  expect(outline.toTheRight, '大纲必须在画布右侧，不能掉到下方', {
    outline: outline.outline,
    canvas: outline.canvas,
  })
  expect(outline.topAligned, '大纲顶部应与画布顶部对齐', outline.outline)

  const tt = report.treeTools ?? {}
  expect(!tt.error, '树工具条探针应能跑通', tt)
  expect(tt.sameLine, '树工具应和工作区名在同一行', tt)
  expect(tt.toTheRight, '树工具应接在工作区名右边', tt)
  expect(tt.flushRight, '树工具右缘应贴住左栏右缘', tt)
  expect(tt.noExtraHeader, '树上方不该还留着一条空白的工具行', tt)

  const dlg = report.dialog ?? {}
  expect(!dlg.error, '工作区弹窗应能打开', dlg)
  expect(dlg.singleLine, '弹窗底栏按钮必须在一行（不能错开成两行）', {
    actionCount: dlg.actionCount,
    distinctRows: dlg.distinctRows,
  })
  expect(dlg.twoColumns, '工作区应两列并排，不再是一行一个的窄条', dlg)
  expect(dlg.perCardActions, '每个工作区卡片都应自带分享 / 移除操作', dlg)
  expect(dlg.panelWidth >= 640, '弹窗应放宽到足以容纳两列和完整路径', dlg)

  const hover = report.cardHover ?? {}
  expect(!hover.error, '卡片 hover 探针应能跑通', hover)
  expect(hover.hovering, '鼠标移动后卡片应处于 :hover 态（否则断言无效）', hover)
  // 关键判据：操作区不能有独立的不透明底色，否则露出卡片裸底形成深色竖条
  expect(hover.actsOk, '卡片 hover 时操作区必须透明或与卡片同色（不能有独立底色）', {
    cardBg: hover.cardBg,
    actsBg: hover.actsBg,
  })
  expect(hover.pickOk, '卡片 hover 时点击区必须透明或与卡片同色（不能单独上色）', {
    cardBg: hover.cardBg,
    pickBg: hover.pickBg,
  })

  const skel = report.treeSkeleton ?? {}
  expect(!skel.error, '树骨架探针应能跑通', skel)
  expect(skel.skeletonPresent, '跨库切换时侧栏应显示骨架占位', skel)
  expect(skel.skeletonRows >= 3, '骨架应有多行占位', skel.skeletonRows)
  expect(skel.treeRowsVisible === 0, '骨架期间不该渲染旧树（旧树会被新展开集合折叠）', skel)
  expect(!skel.fakeEmptyState, '骨架期间不该出现「此目录下没有 Markdown 文档」的假空态', skel)
  expect(skel.restored, '归属恢复后应回到真实树', skel)

  const fm = report.fileMenu ?? {}
  expect(!fm.error, '标题栏菜单按钮应存在', fm)
  expect(fm.visible, '菜单按钮应在 Windows/Linux 上渲染出来', fm)
  expect(fm.iconSized, '菜单入口必须是 28×28 图标按钮（与右侧图标同规格）', fm)
  expect(!fm.hasInlineLogo, '标题栏不该内联品牌标（窗口已有系统级应用标识）', fm)
  expect(!fm.hasAppName, '标题栏不该重复应用名', fm)
  expect(fm.isFirstIcon, '菜单按钮应是标题栏左上角第一个交互元素', fm)
  expect(fm.opened, '点击菜单图标应弹出菜单', fm)
  expect(fm.hasAddFolder, '菜单里必须有「添加文档目录」（这是用户找的入口）', fm)

  const hot = report.hotkey ?? {}
  expect(hot.before === false, '按键前弹窗应是关着的（否则断言无效）', hot)
  expect(hot.after === true, 'Ctrl+1 应打开工作区弹窗', hot)

  if (failures.length) {
    console.error(`[verify:ui-geometry] ${failures.length} 项不变量失守：`)
    for (const f of failures) {
      console.error(`  ✖ ${f.message}`)
      if (f.detail !== undefined) console.error(`    实际：${JSON.stringify(f.detail)}`)
    }
    process.exitCode = 1
  } else {
    console.log(
      '[verify:ui-geometry] 通过：大纲在右侧、树工具与工作区名同行、弹窗两列 + hover 整卡点亮、树骨架、标题栏只有菜单图标、Ctrl+1 打开弹窗',
    )
  }
} finally {
  try {
    socket?.close()
  } catch {
    /* 已断开 */
  }
  child?.kill()
  await wait(600)
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 })
}
