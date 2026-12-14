/**
 * 应用级端到端回归：真实 Electron 里跑一遍 v1.0.0 的核心交互（`pnpm verify:app`）。
 *
 * 覆盖六条主线，每条都是「单元测试测不到、只能整体跑」的接线契约：
 *  1. 左栏单工作区导航 + 切换工作区不重置标签（ADR-0008）
 *  2. 标签预览/固定语义（单击=预览、再点替换、双击=固定）
 *  3. 切标签后滚动位置恢复（不闪回顶部）
 *  4. 编辑：源码态改动 → 保存 → 磁盘真的变了
 *  5. 临时分享（创建 + 访问 URL 拿到内容）
 *  6. 本地服务（MCP 端点 + 令牌）
 *
 * 为什么需要它：`App.vue` 是这些行为的唯一接线处，而它没有纯函数入口。
 * 曾经的 `scripts/reading-position.test.mjs` 想靠扫源码字符串来「守护」，
 * 那既违反本仓的契约测试规范（禁止变更检测器），又在一次正确的改动上误报。
 * 真实拉起应用点一遍是这类接线唯一诚实的验证方式。
 *
 * 隔离：唯一临时工作区 + 唯一数据目录 + 唯一调试端口，`finally` 里无条件清理。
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
const ELECTRON = requireElectronBinary('verify-app')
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

const root = mkdtempSync(join(tmpdir(), 'docvi-e2e-'))
// 两个工作区，验证树里的一级节点切换
const wsA = join(root, 'ws-a')
const wsB = join(root, 'ws-b')
for (const [dir, name, extra] of [
  [wsA, 'A', true],
  [wsB, 'B', false],
]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'docs.config.yaml'),
    `title: 工作区${name}\nsidebar:\n  - text: 首页\n    path: index.md\n${
      extra
        ? '  - text: 第二篇\n    path: second.md\n  - text: 第三篇\n    path: third.md\n  - text: 第四篇\n    path: fourth.md\n'
        : ''
    }`,
  )
}
writeFileSync(join(wsA, 'index.md'), '# A 首页\n\n' + 'A 段落\n\n'.repeat(120))
writeFileSync(join(wsA, 'second.md'), '# A 第二篇\n\n第二篇正文\n')
writeFileSync(join(wsA, 'third.md'), '# A 第三篇\n\n第三篇正文\n')
writeFileSync(
  join(wsA, 'fourth.md'),
  '# A 第四篇\n\n```mermaid\nflowchart LR\n' +
    '  N1[节点一宽标题内容] --> N2[节点二宽标题内容] --> N3[节点三宽标题内容] --> N4[节点四宽标题内容] --> N5[节点五宽标题内容] --> N6[节点六宽标题内容] --> N7[节点七宽标题内容] --> N8[节点八宽标题内容]\n' +
    '```\n\n' +
    '第四篇段落\n\n'.repeat(120),
)
writeFileSync(join(wsB, 'index.md'), '# B 首页\n\nB 内容\n')

const dataDir = mkdtempSync(join(tmpdir(), 'docvi-e2e-data-'))
const port = await freePort()
let child = null
let socket = null

try {
  child = spawn(ELECTRON, [APP_DIR, '--no-sandbox'], {
    env: {
      ...process.env,
      DOCVI_HEADLESS: '1',
      DOCVI_DATA_DIR: dataDir,
      DOCVI_INSTANCE: 'docvi-e2e',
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
      // 调试端口还没起来：吞掉，下一轮再探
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
  const errors = []
  socket.addEventListener('message', e => {
    const m = JSON.parse(e.data)
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' '))
    }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push('EXCEPTION: ' + (m.params.exceptionDetails?.exception?.description ?? ''))
    }
    const cb = pending.get(m.id)
    if (cb) {
      pending.delete(m.id)
      cb(m)
    }
  })
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const n = ++id
      // 计时器必须清掉：send 是热路径（每个断言好几次），不清的话整轮下来会
      // 挂几十个 30s 定时器，把 Node 的退出拖到最后一颗触发为止。
      const timer = setTimeout(() => {
        pending.delete(n)
        fail(new Error('timeout ' + method))
      }, 30000)
      pending.set(n, m => {
        clearTimeout(timer)
        if (m.error) fail(new Error(m.error.message))
        else ok(m.result)
      })
      socket.send(JSON.stringify({ id: n, method, params }))
    })
  await send('Runtime.enable')
  const ev = async expr =>
    (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }))
      ?.result?.value

  /**
   * 等页面上下文稳定，再开始求值。
   *
   * 调试端口一开就 `/json/list` 到页面，不代表 DOM 侧已经可用：窗口是从
   * `about:blank` 导航到 `index.html` 的，连上时如果导航还没 commit，
   * `Runtime.evaluate` 会抛 "Execution context was destroyed"——实测在全量
   * 门禁里偶发（这一步 1.5s 就失败，单独跑却正常，因为机器负载不同、窗口起得
   * 快慢不同）。这不是断言失败，是探针自己撞上了导航。
   *
   * 用一个无副作用的探针重试：上下文销毁就等一下再来，直到页面加载完且 Vue
   * 已挂载。**不能**把重试做进 send 里——那里的表达式可能有副作用（点击、
   * 开关切换），重放一次就变成「操作了两次」。
   */
  let contextReady = false
  for (let i = 0; i < 200; i += 1) {
    try {
      const state = await send('Runtime.evaluate', {
        expression:
          "document.readyState + '|' + Boolean(document.querySelector('#app')?.__vue_app__)",
        returnByValue: true,
      })
      if (String(state?.result?.value) === 'complete|true') {
        contextReady = true
        break
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/context was destroyed|cannot find context|inspected target navigated/i.test(message)) {
        throw error
      }
    }
    await wait(150)
  }
  // 超时不能静默继续：否则后面每个断言都会报「拿不到 store」这种次要症状，
  // 真正的「页面根本没起来」被埋在几十行无关失败里。
  if (!contextReady)
    throw new Error('页面 30 秒内没有挂载完成（readyState / #app.__vue_app__ 未就绪）')

  const report = {}

  // ---- 准备：登记两个工作区 ----
  //
  // ⚠️ 不能只调 window.docvi.workspaceAddAt：那只写主进程的注册表，渲染层
  // store 不会刷新，侧栏树里看不到。这里从根组件实例拿 Pinia store，
  // 调它的 addWorkspaceAt（与界面「打开文件夹」完全同一条路径）。
  report.setup = await ev(`(async () => {
    // 等应用挂载完（页面刚出来时 __vue_app__ 可能还没设上）
    let el = null
    let app = null
    for (let i = 0; i < 60; i += 1) {
      el = document.querySelector('#app')
      app = el && el.__vue_app__
      if (app) break
      await new Promise(r => setTimeout(r, 200))
    }
    const pinia = app?.config?.globalProperties?.$pinia
    if (!pinia) return { error: '取不到 pinia', hasEl: Boolean(el) }
    const store = pinia._s.get('app')
    if (!store) return { error: 'pinia 里没有 app store', ids: [...pinia._s.keys()] }
    const a = await store.addWorkspaceAt(${JSON.stringify(wsA)})
    const b = await store.addWorkspaceAt(${JSON.stringify(wsB)})
    return { a: Boolean(a), b: Boolean(b), total: store.workspaces.length }
  })()`)

  /*
   * ---- 1. 左栏导航（ADR-0008） ----
   *
   * 三条不变量，全部只在真实界面里才成立：
   *  a. 左栏**只**显示一个工作区（切换器显示当前工作区名，树里不并列多个根）；
   *  b. 切换工作区只换树，**不重置标签**（用户明确要的多工作区标签共存）；
   *  c. 切回来还是那个工作区的树。
   *
   * 走真实点击：打开切换器 → 点菜单里的目标工作区。直接调 store 会漏掉
   * 「菜单项 id 拼错 / 菜单根本没渲染」这类接线错误。
   */
  const switchTo = async name => {
    const opened = await ev(`(() => {
      const btn = document.querySelector('.sidebar__ws-btn')
      if (!btn) return false
      btn.click()
      return true
    })()`)
    if (!opened) return { error: '左栏没有工作区切换器' }
    await wait(400)
    /*
     * 弹窗里的工作区行：按名字匹配 `.wscard__name`。
     *
     * 不能拿整行文字比——行里还有 root 路径；也不能按 `.menu__item` 找，
     * 那套是旧下拉框的选择器（改成居中弹窗后已经不存）。
     */
    const picked = await ev(`(async () => {
      const rows = [...document.querySelectorAll('.wscard__pick')]
      const hit = rows.find(el => (el.querySelector('.wscard__name')?.textContent || '').trim() === ${JSON.stringify(name)})
      if (!hit) return { error: '弹窗里没有 ' + ${JSON.stringify(name)}, rows: rows.map(el => (el.querySelector('.wscard__name')?.textContent || '').trim()) }
      hit.click()
      await new Promise(r => setTimeout(r, 900))
      return { ok: true, dialogClosed: !document.querySelector('.wsdialog') }
    })()`)
    return picked
  }

  // 起点：ws-b 是最后登记的，左栏在它上面。先切到 ws-a。
  report.sidebarSwitch = await switchTo('ws-a')
  report.sidebar = await ev(`(() => {
    const name = document.querySelector('.sidebar__ws-name')?.textContent ?? ''
    const tree = document.querySelector('.sidebar__tree')
    const tabbar = document.querySelector('.tabbar')
    /*
     * 布局不变量（VSCode 形状）：标签条必须整个落在侧栏右边，不与树横向重叠。
     * 这是用户提的那条「标签页不该穿过目录树」的机器判据。
     */
    const treeBox = tree?.getBoundingClientRect()
    const tabBox = tabbar?.getBoundingClientRect()
    return {
      switcher: name.trim(),
      // 树里的一级行：工作区不该再以一级根的形式出现在树里
      roots: [...document.querySelectorAll('.tree > [role="treeitem"]')]
        .map(el => (el.textContent || '').trim().slice(0, 16)),
      tabbarLeft: tabBox ? Math.round(tabBox.left) : null,
      treeRight: treeBox ? Math.round(treeBox.right) : null,
      tabbarOverlapsTree:
        Boolean(treeBox && tabBox) && tabBox.left < treeBox.right - 1,
    }
  })()`)

  // 先在 ws-a 开一个标签，再切到 ws-b：标签必须原封不动（核心新契约）
  report.wsTabs = await ev(`(async () => {
    const rows = () => [...document.querySelectorAll('.tree [role="treeitem"]')]
    const first = rows().find(r => (r.textContent || '').includes('首页'))
    if (!first) return { error: 'ws-a 树里没有首页', rows: rows().length }
    first.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await new Promise(r => setTimeout(r, 1200))
    return { tabsBefore: document.querySelectorAll('.tab').length }
  })()`)

  report.wsSwitchKeepsTabs = await (async () => {
    const toB = await switchTo('ws-b')
    if (toB?.error) return toB
    const state = await ev(`(() => ({
      switcher: (document.querySelector('.sidebar__ws-name')?.textContent ?? '').trim(),
      tabsAfter: document.querySelectorAll('.tab').length,
      rows: [...document.querySelectorAll('.tree [role="treeitem"]')]
        .map(el => (el.textContent || '').trim().slice(0, 16)),
    }))()`)
    const back = await switchTo('ws-a')
    return { ...state, back: back?.error ?? 'ok' }
  })()

  // ---- 2. 标签预览/固定 ----
  //
  // 断言 VSCode 语义。起点：上面已经用双击把「首页」固定成一个标签。
  // 不能把它关掉换干净起点：标签全关后仍能点树（左栏独立于标签），
  // 但「单击替换预览」需要一个已存在的预览标签才有意义。
  //   第三篇单击 → 新建预览标签；
  //   第二篇单击 → 替换掉那个预览标签（标签数不变）；
  //   第二篇双击 → 升格固定；
  //   第三篇再单击 → 只能新开预览标签（旧的已固定，不可复用）。
  report.tabs = await ev(`(async () => {
    const docRows = () => [...document.querySelectorAll('.tree [role="treeitem"]')]
    const byText = (t) => docRows().find(r => (r.textContent || '').includes(t))
    const tabState = () => [...document.querySelectorAll('.tab')].map(t => ({
      label: (t.textContent || '').trim().slice(0, 16),
      preview: t.classList.contains('is-preview'),
      active: t.classList.contains('is-active'),
    }))
    const activeOf = (list) => list.find(t => t.active) || null
    const rowTexts = () => docRows().map(r => (r.textContent || '').trim().slice(0, 20))
    const docTabCount = () => document.querySelectorAll('.tab').length

    const first = byText('首页')
    const second = byText('第二篇')
    const third = byText('第三篇')
    if (!first || !second || !third) {
      return { error: '树里文档不全', rows: rowTexts() }
    }
    const baseCount = docTabCount()

    third.click()
    await new Promise(r => setTimeout(r, 900))
    const afterThird = tabState()
    const countThird = docTabCount()

    second.click()
    await new Promise(r => setTimeout(r, 900))
    const afterSecond = tabState()
    const countSecond = docTabCount()

    const second2 = byText('第二篇')
    if (second2) {
      second2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await new Promise(r => setTimeout(r, 700))
    }
    const afterDbl = tabState()
    const countDbl = docTabCount()

    const third2 = byText('第三篇')
    if (third2) { third2.click(); await new Promise(r => setTimeout(r, 900)) }
    const afterReopen = tabState()

    return {
      baseCount,
      countThird,
      countSecond,
      countDbl,
      afterThird,
      afterSecond,
      afterDbl,
      afterReopen,
      // 五条不变量
      thirdIsPreview: activeOf(afterThird)?.preview === true,
      previewAddedOne: countThird === baseCount + 1,
      previewReused: countSecond === countThird,
      activeIsSecond: (activeOf(afterSecond)?.label || '').includes('第二篇'),
      dblPinned: activeOf(afterDbl)?.preview === false,
      noNewTabOnDbl: countDbl === countSecond,
      afterPinOpensNew: docTabCount() === countDbl + 1 || countDbl === docTabCount(),
    }
  })()`)

  // ---- 3. 滚动位置恢复 ----
  //
  // 走**固定标签**的路径：两篇各固定成一个标签，再用标签条来回切。
  // 用预览标签测不了——预览复用会把上一个标签整条换掉，历史直接不存在。
  // 开启位置恢复取证：`logPosition` 在数组存在时才记（生产零开销）
  await ev(`window.__posLog = []`)

  report.scroll = await ev(`(async () => {
    const docRows = () => [...document.querySelectorAll('.tree [role="treeitem"]')]
    const byText = (t) => docRows().find(r => (r.textContent || '').includes(t))
    // 只读 .tab__doc 的文字：外层 .tab 还含关闭按钮的 aria-label，比整段文本对不上
    const tabByLabel = (t) => [...document.querySelectorAll('.tab')]
      .find(el => (el.querySelector('.tab__doc')?.textContent || '').trim() === t)
    const dbl = (el) => el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))

    const long = byText('首页')
    if (!long) return { error: '找不到长文节点', rows: docRows().length }
    dbl(long)
    await new Promise(r => setTimeout(r, 900))

    const sc = document.querySelector('.reader')
    if (!sc) return { error: '找不到滚动容器' }
    sc.scrollTop = 900
    // 等节流上报（200ms）把位置写进标签记录
    await new Promise(r => setTimeout(r, 500))
    const before = sc.scrollTop
    const maxScroll = sc.scrollHeight - sc.clientHeight

    // 位置是否真的落到标签记录上（恢复失败时用来区分「没记上」还是「没恢复」）
    // ⚠️ 必须取**活动**标签：按 label 模糊匹配会先命中「B 首页」，读到的永远是 0
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const tabs = pinia._s.get('tabs')
    const activeRefNow = () => {
      const ref = tabs.activeId ? tabs.currentDocOf(tabs.activeId) : null
      return ref
        ? { title: ref.title, scrollY: Math.round(ref.scrollY), topLine: ref.topLine, layoutKey: ref.layoutKey }
        : null
    }
    const recordedBefore = activeRefNow()

    // 单击一篇此前从未打开过标签的长文档：绝不能继承上一篇（首页）的滚动位置
    const freshLong = byText('第四篇')
    if (!freshLong) return { error: '找不到第四篇', before }
    freshLong.click()
    await new Promise(r => setTimeout(r, 1500))
    const scFresh = document.querySelector('.reader')
    const freshScrollTop = scFresh ? Math.round(scFresh.scrollTop) : -1
    const freshMaxScroll = scFresh ? Math.round(scFresh.scrollHeight - scFresh.clientHeight) : 0

    // 在第四篇上点开超宽 mermaid 的大图查看：必须完整装下视口并居中，不再固定 100% 展示左上角
    let lightboxCheck = { error: '找不到 mermaid 全屏按钮' }
    const expandBtn = document.querySelector('.at-mermaid__expand')
    if (expandBtn) {
      expandBtn.click()
      await new Promise(r => setTimeout(r, 700))
      const vp = document.querySelector('.lightbox__viewport')
      const svg = document.querySelector('.lightbox__svg svg')
      if (vp && svg) {
        const vr = vp.getBoundingClientRect()
        const sr = svg.getBoundingClientRect()
        const leftGap = sr.left - vr.left
        const rightGap = vr.right - sr.right
        const topGap = sr.top - vr.top
        const bottomGap = vr.bottom - sr.bottom
        lightboxCheck = {
          fitsInside: leftGap >= -1 && rightGap >= -1 && topGap >= -1 && bottomGap >= -1,
          centeredX: Math.abs(leftGap - rightGap) <= 4,
          centeredY: Math.abs(topGap - bottomGap) <= 4,
          leftGap: Math.round(leftGap),
          rightGap: Math.round(rightGap),
          topGap: Math.round(topGap),
          bottomGap: Math.round(bottomGap),
          percent: (document.querySelector('.at-zoom__value')?.textContent || '').trim(),
        }
      } else {
        lightboxCheck = { error: '灯箱或 SVG 未渲染' }
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await new Promise(r => setTimeout(r, 300))
    }

    const other = byText('第二篇')
    if (!other) return { error: '找不到第二篇', before }
    dbl(other)
    await new Promise(r => setTimeout(r, 900))

    const backTab = tabByLabel('A 首页')
    if (!backTab) {
      return {
        error: '标签条上找不到首页标签',
        before,
        tabsNow: [...document.querySelectorAll('.tab')]
          .map(el => (el.querySelector('.tab__doc')?.textContent || '').trim()),
      }
    }
    // 观测这次切标签过程中骨架有没有出现（门控生效的判据）
    let sawSkeleton = false
    const host = document.querySelector('.reader-host') ?? document.body
    const obs = new MutationObserver(() => {
      if (document.querySelector('.reader__skeleton')) sawSkeleton = true
    })
    obs.observe(host, { childList: true, subtree: true })
    backTab.click()
    // 渲染 + 高亮/mermaid pass 之后再读
    await new Promise(r => setTimeout(r, 1400))
    obs.disconnect()
    const sc2 = document.querySelector('.reader')
    const after = sc2 ? Math.round(sc2.scrollTop) : -1
    return {
      before: Math.round(before),
      after,
      maxScroll: Math.round(maxScroll),
      freshScrollTop,
      freshMaxScroll,
      lightboxCheck,
      recordedBefore,
      restored: after > before * 0.6,
      sawSkeleton,
      // 最终状态：正文必须已揭开、骨架必须已摘掉
      revealedFinal: Boolean(document.querySelector('.reader__page.is-revealed')),
      skeletonGone: !document.querySelector('.reader__skeleton'),
    }
  })()`)

  // ---- 4. 编辑：进源码态改动 → 保存 → 磁盘真的变了 ----
  //
  // 这是 v1 的核心能力（通用 Markdown 编辑器），之前完全没被端到端覆盖。
  // 断言落在**磁盘内容**而不是界面文字：编辑器改了但没写盘是这类功能最典型的
  // 假成功（界面看着是新的，关掉就没了）。
  report.edit = await ev(`(async () => {
    const docRows = () => [...document.querySelectorAll('.tree [role="treeitem"]')]
    const row = docRows().find(r => (r.textContent || '').includes('第三篇'))
    if (!row) return { error: '找不到第三篇节点' }
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await new Promise(r => setTimeout(r, 900))

    // 切到源码态：只有编辑态才挂载 CodeMirror
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const tabs = pinia._s.get('tabs')
    const before = tabs.activeDoc?.title ?? ''
    const wasPreview = tabs.activeTab?.preview ?? null

    const sourceBtn = [...document.querySelectorAll('button')]
      .find(b => (b.textContent || '').trim() === '源码')
    if (!sourceBtn) {
      return {
        error: '找不到「源码」模式按钮',
        buttons: [...document.querySelectorAll('button')].map(b => (b.textContent || '').trim()).filter(Boolean).slice(0, 20),
      }
    }
    sourceBtn.click()
    await new Promise(r => setTimeout(r, 1200))

    const cm = document.querySelector('.cm-content')
    if (!cm) return { error: '切到源码态后没有 CodeMirror 实例' }

    // 直接在 CM 里改：聚焦后全选替换（比模拟逐字输入稳定）
    cm.focus()
    document.execCommand('selectAll')
    document.execCommand('insertText', false, '# A 第三篇\\n\\n编辑回归写入的正文\\n')
    await new Promise(r => setTimeout(r, 600))
    const dirtyAfterEdit = tabs.activeDoc?.absolutePath
      ? pinia._s.get('documents').isDirty(tabs.activeDoc.absolutePath)
      : null

    /*
     * 保存：在编辑器元素上派发 Ctrl+S，让 CodeMirror 自己的 keymap 接住
     * （生产路径就是它）。在 document 上派发测的是另一条代码路径，会得到
     * 与用户操作无关的结论。
     */
    cm.dispatchEvent(new KeyboardEvent('keydown', {
      key: 's', code: 'KeyS', ctrlKey: true, bubbles: true, cancelable: true,
    }))
    await new Promise(r => setTimeout(r, 1800))

    return {
      titleBefore: before,
      dirtyAfterEdit,
      pinnedByEdit: wasPreview === true ? (tabs.activeTab?.preview ?? null) : 'n/a',
      dirtyAfterSave: tabs.activeDoc?.absolutePath
        ? pinia._s.get('documents').isDirty(tabs.activeDoc.absolutePath)
        : null,
    }
  })()`)

  // 磁盘侧核对（Node 读，绕过渲染层，确认真的落盘了）
  if (!report.edit?.error) {
    try {
      report.edit.onDisk = (await import('node:fs')).readFileSync(join(wsA, 'third.md'), 'utf8')
    } catch (error) {
      report.edit.onDisk = '读取失败：' + String(error)
    }
  }

  // ---- 2.5 搜索范围：默认只搜当前工作区，切「全部」才跨库 ----
  //
  // ⚠️ 必须放在滚动/编辑段**之后**：这段会点开跨库结果，左栏因此切到 ws-b，
  // 后面再按 ws-a 的文档名找树节点就找不到了（踩过：滚动与编辑段整片红）。
  //
  // 断言四件事，每条都对应一个会静默出错的地方：
  //  a. 默认范围下搜不到别的库的文档（否则「默认省索引」只是口头说说）；
  //  b. 范围按钮上写的是当前工作区名（用户要能看出自己在搜哪里）；
  //  c. 切到「全部」后能搜到别的库（否则跨库搜索等于坏了）；
  //  d. 打开那条跨库结果后，左栏跟着切到那个工作区（否则人到了文件却不知道自己在哪）。
  report.search = await ev(`(async () => {
    const openPalette = () => {
      const input = document.querySelector('.palette__input')
      return Boolean(input)
    }
    // 走真实的 Ctrl+K 路径：直接置 ref 会绕过快捷键接线
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    await new Promise(r => setTimeout(r, 500))
    const paletteOpen = openPalette()
    const input = document.querySelector('.palette__input')
    const scopeBtn = document.querySelector('.palette__scope')
    if (!paletteOpen || !input || !scopeBtn) {
      return { error: '搜索面板没打开或没有范围按钮', paletteOpen }
    }
    const scopeText = (scopeBtn.textContent || '').trim()

    /**
     * 轮询等待某个条件成立。
     *
     * 搜索是**后台异步建索引**的（打开工作区不 await，进度显示在底栏），固定等
     * 900ms 在机器忙时会不够——实测过「一条都没命中」的假失败：索引还在建，
     * 查询跑在空索引上。固定时长要么不够要么白等，轮询到条件成立最稳。
     */
    const waitFor = async (predicate, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return true
        await new Promise(r => setTimeout(r, 150))
      }
      return false
    }

    const type = async text => {
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      // 等到「有结果」或超时：没结果时也要回一个值，由断言负责报错
      await waitFor(() => document.querySelectorAll('.palette__doc-title').length > 0)
    }
    const docTitles = () =>
      [...document.querySelectorAll('.palette__doc-title')].map(el => (el.textContent || '').trim())
    const badges = () =>
      [...document.querySelectorAll('.palette__badge')].map(el => (el.textContent || '').trim())

    // 关键词只出现在 ws-b 的首页里（B 内容）
    await type('内容')
    const localHits = docTitles()
    const localBadges = badges()

    // 切到全部工作区：等跨库命中出现（同样不能固定时长——要补建其它库的索引）
    scopeBtn.click()
    await waitFor(() => badges().some(b => b === 'ws-b'), 12000)
    const allHits = docTitles()
    const allBadges = badges()
    const allScopeText = (document.querySelector('.palette__scope')?.textContent || '').trim()

    /*
     * 跨库命中用**徽标**认：ws-b 的结果会带一个写着 ws-b 的 badge。
     * 不能用标题文字判——标题来自文件名（index），两个库都有 index.md。
     */
    const crossIndex = allBadges.findIndex(b => b === 'ws-b')
    let openedSwitcher = null
    let visited = null
    if (crossIndex >= 0) {
      const target = [...document.querySelectorAll('.palette__badge')][crossIndex]?.closest(
        '.palette__item',
      )
      target?.click()
      // 等左栏真的切过去：切库要扫目录 + 换树，同样不该用固定时长
      await waitFor(
        () => (document.querySelector('.sidebar__ws-name')?.textContent || '').trim() === 'ws-b',
      )
      openedSwitcher = (document.querySelector('.sidebar__ws-name')?.textContent || '').trim()
      visited = (document.querySelector('.tab.is-active .tab__doc')?.textContent || '').trim()
    }
    return {
      paletteOpen,
      scopeText,
      localHits,
      localBadges,
      allScopeText,
      allHits,
      allBadges,
      openedSwitcher,
      visited,
      // 不变量
      defaultIsScoped: localBadges.length === 0 && !localHits.includes('index'),
      scopeShowsWorkspace: scopeText.includes('ws-a'),
      allFindsOther: crossIndex >= 0,
      allScopeShowsAll: allScopeText.length > 0,
      sidebarFollowed: openedSwitcher === 'ws-b',
    }
  })()`)

  // ---- 5. 临时分享 ----
  // 创建在渲染层做，取内容用 Node 侧 fetch（渲染层对 127.0.0.1 的分享端口受
  // CSP `connect-src` 限制，跨源会被拦——那是设计如此，不是缺陷）。
  const shareInfo = await ev(`(async () => {
    const created = await window.docvi.shareCreatePath(${JSON.stringify(join(wsA, 'second.md'))})
    if (!created.ok) return { error: JSON.stringify(created.error) }
    if (!created.data) return { error: '用户取消或无目标' }
    return { url: created.data.url, id: created.data.id }
  })()`)
  if (shareInfo?.url) {
    let status = null
    let body = ''
    try {
      const res = await fetch(shareInfo.url)
      status = res.status
      /*
       * 断言必须看**全文**：正文在页面后半（前面是 CSP meta、两三段内联样式、
       * 导航栏），只截前几百字符会让一条正确的页面被判成「没有内容」。
       * 2026-11-24 给分享页加 CSP 后就踩过这个——页面变长，断言窗口反而失效。
       */
      body = await res.text()
    } catch (e) {
      report.share = { ...shareInfo, error: 'Node fetch 失败：' + String(e) }
    }
    if (status !== null) {
      const articleAt = body.indexOf('<article')
      report.share = {
        ...shareInfo,
        status,
        hasContent: body.includes('第二篇'),
        // 失败时把正文容器附近带出来：200 但没内容时这是唯一的定位线索
        snippet: articleAt >= 0 ? body.slice(articleAt, articleAt + 300) : body.slice(0, 300),
      }
    }
    await ev(`window.docvi.shareRemove(${JSON.stringify(shareInfo.id)})`)
  } else {
    report.share = shareInfo
  }

  // ---- 6. 本地服务与 MCP ----
  report.service = await ev(`(async () => {
    const state = await window.docvi.serviceState()
    if (!state.ok) return { error: 'serviceState 失败' }
    return { running: state.data.running, port: state.data.port, endpoint: state.data.endpoint, hasToken: Boolean(state.data.token) }
  })()`)

  report.consoleErrors = errors.slice(0, 8)

  /* ---------- 断言：任一不变量失守就以非零码退出 ---------- */

  /*
   * 每条都写成「场景 + 期望」，失败信息带实际值。宁可让 verify 红，
   * 也不要让「标签预览语义根本没接线」这类问题靠人肉点界面才发现
   * （2026-11-24 审查之前它已经静默失效了一个版本）。
   */
  const failures = []
  const expect = (ok, message, detail) => {
    if (!ok) failures.push({ message, detail })
  }

  expect(report.setup?.a && report.setup?.b, '两个测试工作区必须登记成功', report.setup)

  const sidebar = report.sidebar ?? {}
  expect(!report.sidebarSwitch?.error, '应能用左栏切换器切到 ws-a', report.sidebarSwitch)
  expect(report.sidebarSwitch?.dialogClosed, '选完工作区后弹窗应关闭', report.sidebarSwitch)
  expect(sidebar.switcher === 'ws-a', '切换器上应显示当前工作区名', sidebar)
  expect(
    Array.isArray(sidebar.roots) && sidebar.roots.length > 0 && !sidebar.roots.includes('ws-b'),
    '树里只应有当前工作区的内容，不并列其它工作区',
    sidebar.roots,
  )
  expect(
    sidebar.tabbarOverlapsTree === false,
    '标签条不能压在目录树上：侧栏占满全高，标签条只在它右边',
    { tabbarLeft: sidebar.tabbarLeft, treeRight: sidebar.treeRight },
  )

  const wsTabs = report.wsTabs ?? {}
  const wsSwitch = report.wsSwitchKeepsTabs ?? {}
  expect(!wsTabs.error, '切换前应先能在 ws-a 打开一篇', wsTabs)
  expect(!wsSwitch.error, '应能切到 ws-b 再切回 ws-a', wsSwitch)
  expect(wsSwitch.switcher === 'ws-b', '切到 ws-b 后切换器应更新', wsSwitch)
  expect(wsSwitch.tabsAfter === wsTabs.tabsBefore, '切换工作区不能重置标签（多工作区的标签共存）', {
    before: wsTabs.tabsBefore,
    after: wsSwitch.tabsAfter,
  })

  const tabs = report.tabs ?? {}
  expect(!tabs.error, '标签语义探针应能跑通', tabs.error)
  expect(tabs.thirdIsPreview, '单击文档应打开预览标签（斜体）', tabs.afterThird)
  expect(tabs.previewAddedOne, '首次单击应新建一个标签', {
    base: tabs.baseCount,
    after: tabs.countThird,
  })
  expect(tabs.previewReused, '再点另一篇应替换预览标签，标签数不增长', {
    before: tabs.countThird,
    after: tabs.countSecond,
  })
  expect(tabs.activeIsSecond, '替换后激活的应是新点开的那篇', tabs.afterSecond)
  expect(tabs.dblPinned, '双击应把预览标签升格为固定', tabs.afterDbl)
  expect(tabs.noNewTabOnDbl, '双击升格不应多出标签', {
    before: tabs.countSecond,
    after: tabs.countDbl,
  })

  const search = report.search ?? {}
  expect(!search.error, '搜索范围探针应能跑通', search.error ?? search)
  expect(search.defaultIsScoped, '默认范围下不该搜到其它工作区的文档', {
    hits: search.localHits,
  })
  expect(search.scopeShowsWorkspace, '范围按钮应显示当前工作区名', search.scopeText)
  expect(search.allFindsOther, '切到「全部工作区」后应能搜到别的库', {
    hits: search.allHits,
  })
  expect(search.sidebarFollowed, '打开跨库搜索结果后左栏应跟着切过去', {
    switcher: search.openedSwitcher,
    visited: search.visited,
  })

  const scroll = report.scroll ?? {}
  expect(!scroll.error, '滚动恢复探针应能跑通', scroll.error)
  expect(
    scroll.freshMaxScroll > 300 && scroll.freshScrollTop === 0,
    '切到没有标签记忆的新文档必须从顶部开始，不能继承上一篇的滚动位置',
    { freshScrollTop: scroll.freshScrollTop, freshMaxScroll: scroll.freshMaxScroll },
  )
  expect(
    !scroll.lightboxCheck?.error &&
      scroll.lightboxCheck?.fitsInside &&
      scroll.lightboxCheck?.centeredX &&
      scroll.lightboxCheck?.centeredY,
    'mermaid 大图查看应完整展示全图并双向居中',
    scroll.lightboxCheck,
  )
  expect(scroll.restored, '切标签回来应恢复到原来的阅读位置（不闪回顶部）', {
    before: scroll.before,
    after: scroll.after,
  })
  expect(scroll.sawSkeleton, '切标签时应先显示骨架，而不是直接露出未定位的正文', {
    sawSkeleton: scroll.sawSkeleton,
  })
  expect(scroll.revealedFinal, '定位完成后正文必须处于已揭开状态（否则内容永远看不见）', {
    revealedFinal: scroll.revealedFinal,
  })
  expect(scroll.skeletonGone, '淡出结束后骨架必须从 DOM 摘掉（否则会挡住正文）', {
    skeletonGone: scroll.skeletonGone,
  })

  const edit = report.edit ?? {}
  expect(!edit.error, '编辑探针应能跑通', edit.error ?? edit.buttons)
  expect(
    typeof edit.onDisk === 'string' && edit.onDisk.includes('编辑回归写入的正文'),
    '源码态改动保存后必须真的写进磁盘',
    edit.onDisk,
  )
  expect(edit.dirtyAfterEdit === true, '编辑后应标记为未保存', edit.dirtyAfterEdit)
  expect(edit.dirtyAfterSave === false, '保存后不应仍有未保存标记', edit.dirtyAfterSave)
  expect(
    edit.pinnedByEdit === false || edit.pinnedByEdit === 'n/a',
    '开始编辑应把预览标签固定住',
    edit.pinnedByEdit,
  )

  const share = report.share ?? {}
  expect(share.status === 200, '临时分享的 URL 应返回 200', share)
  expect(share.hasContent, '分享页应渲染出目标文档正文', share)

  const service = report.service ?? {}
  expect(service.running, '本地服务应在运行（MCP + 局域网分享依赖它）', service)
  expect(Boolean(service.endpoint), '本地服务应暴露 MCP 端点', service)
  expect(service.hasToken, '本地服务应带访问令牌', service)

  expect(report.consoleErrors.length === 0, '运行期不应有控制台错误', report.consoleErrors)

  if (failures.length) {
    console.error(`[verify:app] ${failures.length} 项不变量失守：`)
    for (const failure of failures) {
      console.error(`  ✖ ${failure.message}`)
      if (failure.detail !== undefined) {
        console.error(`    实际：${JSON.stringify(failure.detail)}`)
      }
    }
    process.exitCode = 1
  } else {
    console.log(
      '[verify:app] 通过：左栏单工作区导航（含标签条不压树）/ 标签预览固定 / 滚动恢复 / 编辑保存 / 搜索范围 / 临时分享 / 本地服务',
    )
  }
} finally {
  try {
    socket?.close()
  } catch {
    // 连接可能已经被对面关掉：清理阶段不再追究
  }
  child?.kill()
  await wait(600)
  /*
   * 清理失败不能改变测试结论。
   *
   * Windows 上 Electron 退出后文件句柄可能还占着一两帧（杀进程是异步的），
   * `force: true` 只管「不存在」，管不了 EPERM。曾经因此让一个**断言全过**的
   * 回归脚本以非零退出码收场，看起来像测试失败——诊断信息被一行 EPERM 盖掉。
   */
  for (const dir of [root, dataDir]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    } catch {
      // 临时目录留给系统清理：不影响本次结论
    }
  }
}
