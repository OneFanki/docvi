import { defineStore } from 'pinia'
import { ref, computed, toRaw, watch } from 'vue'

import { BUILTIN_APPEARANCE } from '@docvi/shared'

import { setPerfTracing } from '../lib/perf'
import type {
  AppSettings,
  ContentWidth,
  EditorWrap,
  DocPayload,
  FontFamily,
  MonoForLatin,
  RecentEntry,
  TreeNode,
  WorkspaceEntry,
  WorkspaceProbeResult,
} from '@docvi/shared'

/**
 * 主题状态：三个维度独立选择。
 *
 * 为什么分成三个而不是一个：UI（窗口 chrome）、文档（正文渲染）、编辑器（编辑区）
 * 是三个不同的对象，各自可以独立切换。典型场景——白天用浅色 UI + 深色文档
 * （夜间护眼阅读），或深色 UI + 浅色文档（截屏/投影时正文更清楚）。
 *
 * 三者共用的只有「外观档位」这个概念（graphite 深 / paper 浅），
 * 各自有独立的变量命名空间，互不覆盖。
 */

/**
 * 主题键：内置两档 + 插件主题（`plugin-<插件>-<主题 id>`）。
 *
 * 用 string 而不是 union：插件主题是运行时才知道的，union 会把它挡在类型层外面。
 */
export type ThemeKey = string

const BUILTIN_KEYS = new Set(['graphite', 'paper', 'slate', 'mist'])

/** 旧版 localStorage 键：只作为一次性迁移来源读取 */
const LEGACY_KEYS = {
  ui: 'docvi.ui.theme',
  doc: 'docvi.doc.theme',
  editor: 'docvi.editor.theme',
} as const

function readLegacy(key: string): ThemeKey | null {
  try {
    const value = localStorage.getItem(key)
    return value && value.trim() ? value : null
  } catch {
    return null
  }
}

/**
 * 设置补丁的写队列。
 *
 * 连点主题按钮会在一帧内产生多次写入：串行化后每次都在上一次结果上合并，
 * 避免「后发的覆盖先发的」导致磁盘值与界面不一致。
 */
let writeChain: Promise<unknown> = Promise.resolve()
function patchSettings(patch: Parameters<typeof window.docvi.settingsWrite>[0]): void {
  writeChain = writeChain.then(() => window.docvi.settingsWrite(patch)).catch(() => undefined)
}

export const useThemeStore = defineStore('theme', () => {
  // 首帧用 preload 同步取到的快照：与磁盘一致，不会闪默认主题
  const boot = window.docvi.bootSettings
  /** 当前主题 id：一个主题 = 一整套变量（界面 + 正文 + 编辑器 + 组件） */
  const theme = ref<ThemeKey>(boot.theme)
  /** 字体族：随包分发的鸿蒙黑体 / 系统自带 */
  const fontFamily = ref<FontFamily>(boot.fontFamily)
  /** 界面与正文的英数是否走等宽（默认开，纯排版口味） */
  const monoLatin = ref<MonoForLatin>(boot.monoLatin)
  /** 正文 / 编辑区宽度：铺满画布，或限制在可读行宽 */
  const contentWidth = ref<ContentWidth>(boot.contentWidth)
  /** 侧栏折叠：状态在 settings.json，首帧即按偏好渲染，不闪一下再收 */
  const sidebarCollapsed = ref(boot.sidebarCollapsed)
  /** 源码模式折行（默认折行；关掉 = 横向滚动） */
  const editorWrap = ref<EditorWrap>(boot.editorWrap)

  /** 当前主题的明暗（响应式状态，随 applyAppearance 更新） */
  const appearance = ref<'light' | 'dark'>(BUILTIN_APPEARANCE[boot.theme] ?? 'dark')

  /** 正在应用外部设置：此时 watch 触发的写回要跳过（否则回写覆盖外部修改） */
  let applyingExternal = false

  watch(
    theme,
    value => {
      document.documentElement.dataset.theme = value
      void applyAppearance()
      if (!applyingExternal) patchSettings({ theme: value })
    },
    { flush: 'sync' },
  )
  /*
   * 字体：只在**切到 system** 时写属性，harmony 时删掉。
   *
   * 属性缺失 = 鸿蒙（见 theme.css 的 `:root` 分支）。这样全新安装、设置文件里
   * 还没有这个键、导出产物没写属性——三种情况都直接落在鸿蒙上，不需要额外
   * 的兜底分支。若反过来「harmony 时写 data-font='harmony'」，那任何漏写属性的
   * 场景都会掉回系统字体且无人察觉。
   */
  watch(
    fontFamily,
    value => {
      if (value === 'system') document.documentElement.dataset.font = 'system'
      else delete document.documentElement.dataset.font
      if (!applyingExternal) patchSettings({ fontFamily: value })
    },
    { flush: 'sync' },
  )
  /*
   * 英数等宽：关闭时写 `off`，开启时删掉属性。
   *
   * 与字体族同一套「缺失即默认」的打法，理由也一样：默认值是**开启**，所以
   * 属性缺失必须等于开启。写 `data-mono-latin="on"` 会让任何漏写属性的场景
   * （全新安装、老设置文件、导出产物）都静默掉回非等宽。
   */
  watch(
    monoLatin,
    value => {
      if (value) delete document.documentElement.dataset.monoLatin
      else document.documentElement.dataset.monoLatin = 'off'
      if (!applyingExternal) patchSettings({ monoLatin: value })
    },
    { flush: 'sync' },
  )
  watch(
    contentWidth,
    value => {
      // 挂到根节点：阅读列与编辑区都读这一个属性，切模式不会一宽一窄
      document.documentElement.dataset.contentWidth = value
      if (!applyingExternal) patchSettings({ contentWidth: value })
    },
    { flush: 'sync' },
  )
  watch(
    sidebarCollapsed,
    value => {
      document.documentElement.dataset.sidebar = value ? 'collapsed' : 'expanded'
      if (!applyingExternal) patchSettings({ sidebarCollapsed: value })
    },
    { flush: 'sync' },
  )
  watch(
    editorWrap,
    value => {
      if (!applyingExternal) patchSettings({ editorWrap: value })
    },
    { flush: 'sync' },
  )

  function setTheme(value: ThemeKey): void {
    theme.value = value
  }

  /** 插件被停用/卸载后，把指向它的选择回退到内置档位 */
  function dropPluginThemes(isGone: (key: ThemeKey) => boolean): void {
    if (!BUILTIN_KEYS.has(theme.value) && isGone(theme.value)) theme.value = 'graphite'
  }

  /** 启动时把已存值写进 DOM，避免首帧闪烁 */
  function applyToDom(): void {
    document.documentElement.dataset.contentWidth = contentWidth.value
    document.documentElement.dataset.sidebar = sidebarCollapsed.value ? 'collapsed' : 'expanded'
    document.documentElement.dataset.theme = theme.value
    // harmony 是属性缺失态（见 watch 里的说明），只处理 system
    if (fontFamily.value === 'system') document.documentElement.dataset.font = 'system'
    else delete document.documentElement.dataset.font
    // 等宽默认开启，同样用「缺失 = 开启」表达
    if (monoLatin.value) delete document.documentElement.dataset.monoLatin
    else document.documentElement.dataset.monoLatin = 'off'
    // 首帧就把明暗写进 DOM 并推给主进程：否则浅色主题启动会闪一帧深色外观
    void applyAppearance()
  }

  /**
   * 解析当前主题的明暗，写进 `data-appearance`，再推给主进程。
   *
   * `data-appearance` 是**插件主题的继承基底**：插件只声明局部变量时，其余部分
   * 按明暗从对应内置主题继承（见 theme.css 第 1 节）。所以这一步必须跟着主题走，
   * 不能只在设置里存着。
   *
   * 主进程只认明暗（Windows 的 titleBarOverlay 是原生绘制，不读页面 CSS），
   * 它按主题 id 猜不出插件主题的深浅，只能由这里推解析后的结果。查不到时按深色
   * 处理——内置默认档位是深色，插件缺 appearance 时也偏向深色，避免白底黑字按钮。
   */
  async function applyAppearance(): Promise<void> {
    const { pluginThemes } = await import('../lib/plugin-themes')
    const loaded = pluginThemes.themes.value.find(item => item.id === theme.value)
    const next = loaded?.appearance ?? BUILTIN_APPEARANCE[theme.value] ?? 'dark'
    appearance.value = next
    document.documentElement.dataset.appearance = next
    await window.docvi.setWindowAppearance(next)
  }

  /** 应用一份外部设置（settings.json 被 AI/用户改了，或启动时校准） */
  function applySettings(next: AppSettings): void {
    applyingExternal = true
    contentWidth.value = next.contentWidth
    sidebarCollapsed.value = next.sidebarCollapsed
    editorWrap.value = next.editorWrap
    theme.value = next.theme
    fontFamily.value = next.fontFamily
    monoLatin.value = next.monoLatin
    // 埋点开关跟着设置走：外部改了 settings.json 也要立刻生效（含关掉时断开 observer）
    setPerfTracing(next.perfTracing === true)
    applyingExternal = false
  }

  /**
   * 一次性迁移旧 localStorage 主题到 settings.json。
   *
   * 旧版存了 ui / doc / editor 三个键。统一后只取 ui：它是最先被感知的一层；
   * 迁移完删旧键，下次启动就是空操作。
   */
  function migrateLegacy(): void {
    const legacy =
      readLegacy(LEGACY_KEYS.ui) ?? readLegacy(LEGACY_KEYS.doc) ?? readLegacy(LEGACY_KEYS.editor)
    if (!legacy) return
    if (legacy !== boot.theme) {
      patchSettings({ theme: legacy })
      applySettings({ ...boot, theme: legacy })
    }
    try {
      for (const key of Object.values(LEGACY_KEYS)) localStorage.removeItem(key)
    } catch {
      // 清不掉也无害：已迁移过，下次启动不会再读
    }
  }

  return {
    theme,
    appearance,
    fontFamily,
    monoLatin,
    contentWidth,
    sidebarCollapsed,
    editorWrap,
    setTheme,
    dropPluginThemes,
    applyToDom,
    applySettings,
    migrateLegacy,
  }
})

/**
 * 应用主状态：工作区 / 目录树 / 当前文档内容 / 最近打开。
 *
 * 标签的「有哪些、哪个激活」属于 tabs store；这里只管「打开某个内容要拿到
 * 什么数据」。两者分开的原因是：窗口重开后标签能立刻画出来（纯内存状态），
 * 内容再异步补齐。
 */
export const useAppStore = defineStore('app', () => {
  const workspaces = ref<WorkspaceEntry[]>([])
  const activeWorkspaceId = ref<string | null>(null)
  const tree = ref<TreeNode[]>([])
  /**
   * 当前 `tree` 属于哪个工作区。
   *
   * 为什么需要它：树是**按工作区**的数据，而 activeWorkspaceId 只表示「最近
   * 打开过谁」。启动时我们不再预扫树（省一次目录遍历），于是「activeWorkspaceId
   * 已经是 A」与「A 的树已加载」是两件事——只看前者会让首个工作区打开后树是空的。
   */
  const treeWorkspaceId = ref<string | null>(null)
  /**
   * 每个工作区的目录展开态（ADR-0008）。
   *
   * 树是**工作区的属性**，不是标签的：切标签时不该重排目录。存成按工作区
   * 分组的映射，切回去还能看见原来展开的分支；工作区被移除时随手清掉。
   *
   * 只在内存里活：重启后回到「顶层目录展开」。持久化要处理「目录已删除 /
   * 工作区已移除」的失效清理，等有实际抱怨再加（见 ADR-0008 的代价段）。
   */
  const treeExpanded = ref<Record<string, string[]>>({})
  /** 已给哪个工作区播种过「顶层目录默认展开」（用户手动折叠后不再重置） */
  const treeExpandedSeeded = ref<Set<string>>(new Set())
  const recent = ref<RecentEntry[]>([])
  const loading = ref(false)
  const error = ref<string | null>(null)

  const activeWorkspace = computed(
    () => workspaces.value.find(w => w.id === activeWorkspaceId.value) ?? null,
  )

  function setError(message: string | null): void {
    error.value = message
  }

  function unwrap<T>(
    result: { ok: true; data: T } | { ok: false; error: { message: string } },
  ): T | null {
    if (result.ok) return result.data
    error.value = result.error.message
    return null
  }

  async function loadWorkspaces(): Promise<void> {
    /*
     * 置 loading 再由 finally 收起：容器版的工作区清单要走一次 HTTP（/api/portal），
     * 这期间列表是空的。不标加载态的话首页会先闪一屏「还没有文档目录」——
     * 对着一堆已有仓库说没有，比什么都不显示更糟。
     */
    loading.value = true
    try {
      /*
       * 最近打开与仓库清单**并发**：两者互不依赖（一个读 localStorage / 磁盘、
       * 一个是 HTTP / 扫盘）。串行会让启动白等一个来回。
       */
      const [list] = await Promise.all([window.docvi.workspaceList(), loadRecent()])
      const entries = unwrap(list)
      if (!entries) return
      workspaces.value = entries
      if (!activeWorkspaceId.value && entries[0]) activeWorkspaceId.value = entries[0].id
      /*
       * 首屏不预扫目录树：文档库首页只显示仓库卡片。树在「打开工作区」时由
       * ensureTabReady 装载——启动时多扫一遍目录树是纯浪费，仓库大时还很明显。
       */
    } finally {
      loading.value = false
    }
  }

  async function loadRecent(): Promise<void> {
    const list = unwrap(await window.docvi.recentList())
    if (list) recent.value = list
  }

  /**
   * 把一个已知路径加进工作区列表并激活（两个添加入口共用）。
   *
   * 必须走 `openWorkspace` 而不是直接 `loadTree`：后者没有「归属被抢就重扫」
   * 的保护。实测过的场景是启动期——窗口一出现用户就点「打开文件夹」，
   * 而 `onMounted` 的落地页逻辑还在跑，它并发发起的 `loadTree` 世代号更大，
   * 把本次结果挤掉，`treeWorkspaceId` 停在旧工作区，左栏**永久显示骨架**。
   */
  async function adoptWorkspace(entry: WorkspaceEntry): Promise<WorkspaceEntry> {
    workspaces.value = [entry, ...workspaces.value.filter(w => w.id !== entry.id)]
    await openWorkspace(entry.id)
    return entry
  }

  /** 只弹目录框、返回路径；添加前的探测流程从这里开始 */
  async function pickWorkspace(): Promise<string | null> {
    return unwrap(await window.docvi.workspacePick())
  }

  /** 按已知路径添加（探测后选定了候选内容根） */
  async function addWorkspaceAt(root: string): Promise<WorkspaceEntry | null> {
    const entry = unwrap(await window.docvi.workspaceAddAt(root))
    return entry ? adoptWorkspace(entry) : null
  }

  /** 探测目录：是否内容根 / 一层子目录里的候选 */
  async function probeWorkspace(root: string): Promise<WorkspaceProbeResult | null> {
    return unwrap(await window.docvi.workspaceProbe(root))
  }

  /**
   * 原地替换一条工作区记录（不重新排序）。
   *
   * 用于「改属性」而不是「增删工作区」：改排序方式、切分支这类操作不该让
   * 卡片在列表里跳动——那会让人以为自己点错了什么。
   */
  function applyWorkspace(entry: WorkspaceEntry): void {
    const index = workspaces.value.findIndex(item => item.id === entry.id)
    if (index >= 0) workspaces.value.splice(index, 1, entry)
    else workspaces.value = [entry, ...workspaces.value]
  }

  async function removeWorkspace(id: string): Promise<boolean> {
    const result = await window.docvi.workspaceRemove(id)
    if (!result.ok) {
      error.value = result.error.message
      return false
    }
    workspaces.value = workspaces.value.filter(w => w.id !== id)
    // 树的状态跟着工作区走：移除就一起清，否则同名 id 复用时会出现幽灵展开态
    delete treeExpanded.value[id]
    treeExpandedSeeded.value.delete(id)
    if (activeWorkspaceId.value === id) {
      const next = workspaces.value[0]?.id ?? null
      activeWorkspaceId.value = next
      tree.value = []
      // 同样走 openWorkspace：直接 loadTree 没有归属保护，可能与在途刷新撞车
      if (next) await openWorkspace(next)
      else treeWorkspaceId.value = null
    } else if (treeWorkspaceId.value === id) {
      tree.value = []
      treeWorkspaceId.value = null
    }
    return true
  }

  /** 当前工作区里哪些目录是展开的 */
  const currentExpanded = computed(() => {
    const id = activeWorkspaceId.value
    return id ? (treeExpanded.value[id] ?? []) : []
  })

  /**
   * 直接设定当前树的展开集合（DocTree 每次变化都调）。
   *
   * 归档键用 `treeWorkspaceId` 而不是 `activeWorkspaceId`：树是单槽位数据，
   * 换库窗口里 `activeWorkspaceId` 已经指向新库、`tree` 还是旧库，此时用户在
   * 旧树上点折叠，按 activeWorkspaceId 归档会把旧库的相对路径写进新库的展开
   * 集合（跨库污染：新库打开时一批同名目录被错误展开，旧库的折叠也丢了）。
   *
   * 首次调用时顺带播种「顶层目录默认展开」：树刚扫出来时用户还没做过任何操作，
   * 全部收起等于「树是空的」。播种只做一次，之后用户的折叠意图说了算。
   */
  function setTreeExpanded(expanded: string[]): void {
    const id = treeWorkspaceId.value
    if (!id) return
    if (!treeExpandedSeeded.value.has(id)) {
      treeExpandedSeeded.value.add(id)
      treeExpanded.value[id] = expanded.length
        ? expanded
        : tree.value.filter(node => node.type === 'dir').map(node => node.path)
      return
    }
    treeExpanded.value[id] = expanded
  }

  /**
   * 手动折叠前先确保已播种，避免「用户折叠了却被默认展开覆盖」。
   *
   * `workspaceId` 默认取树的归属，且必须与树的归属一致：播种用的是 `tree.value`
   * 的顶层目录，拿旧树给新工作区播种会把旧库的目录名写进新库的展开集合
   * （与 setTreeExpanded 同一个跨库污染问题）。
   */
  function ensureTreeExpandedSeeded(workspaceId = treeWorkspaceId.value): void {
    if (!workspaceId || workspaceId !== treeWorkspaceId.value) return
    if (treeExpandedSeeded.value.has(workspaceId)) return
    treeExpandedSeeded.value.add(workspaceId)
    treeExpanded.value[workspaceId] = tree.value
      .filter(node => node.type === 'dir')
      .map(node => node.path)
  }

  /**
   * 把一组目录并进**当前树**所属工作区的展开集合（只加不减）。
   *
   * 「定位当前文档」「展开所选」「移动后展开目标目录」都走这条：折叠会打乱用户
   * 的浏览现场，这些入口只负责把要看的行露出来。
   *
   * 归档键同样用 `treeWorkspaceId`：换库窗口里这些路径描述的是眼前这棵旧树，
   * 写进新库的集合就是跨库污染。
   */
  function expandTreePaths(paths: string[]): void {
    if (!paths.length) return
    const id = treeWorkspaceId.value
    if (!id) return
    ensureTreeExpandedSeeded()
    const current = treeExpanded.value[id] ?? []
    const merged = new Set([...current, ...paths])
    if (merged.size !== current.length) treeExpanded.value[id] = [...merged]
  }

  /** 全部收起：顶层行保留在树里，其余折叠（折叠的是眼前这棵树，不是 activeWorkspaceId 的） */
  function collapseTree(): void {
    ensureTreeExpandedSeeded()
    const id = treeWorkspaceId.value
    if (id) treeExpanded.value[id] = []
  }

  async function openWorkspace(id: string): Promise<void> {
    activeWorkspaceId.value = id
    await window.docvi.workspaceTouch(id)
    await loadTree(id)
    /*
     * 树的归属被并发刷新抢走时重扫。
     *
     * 目录监视的 quiet 刷新会 `++treeSeq`：本次扫描还在途时若来了这类后台刷新，
     * 它的世代号更大，本次结果回来时被当作过时丢弃，`treeWorkspaceId` 就停在
     * 旧工作区——界面会**永久**显示骨架（`treeReady` 永远为假，没有任何东西
     * 会再触发一次扫描）。
     *
     * 重扫用循环而不是 `if` 重试一次：启动期同时有「恢复落地页」的扫描在跑，
     * 单次重试仍可能被它挤掉（实测约五分之一概率）。循环到归属拿回来或用户
     * 已经切走别的库为止，上限 3 次——真到了 3 次说明调度出了别的问题，
     * 无限重试只会把故障表现变成 CPU 空转。
     */
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (activeWorkspaceId.value !== id || treeWorkspaceId.value === id) break
      await loadTree(id)
    }
    // 树扫完即播种「顶层目录默认展开」：调用方（ensureTabReady）现在与正文并行，
    // 拿到结果时树可能还没落地，播种只能跟在扫描后面做。
    ensureTreeExpandedSeeded(id)
  }

  /**
   * 目录扫描的世代号：**最后一次调用胜出**。
   *
   * 目录监视会在后台触发重扫，可能与用户切换工作区并发：先发起的扫描后返回时
   * 会把新工作区的树覆盖成旧工作区的。树是单槽位数据，只能让最新一次落地。
   */
  let treeSeq = 0

  /**
   * 非 quiet 扫描的在途计数（决定 loading 何时落下）。
   *
   * 不能用「seq 是否仍是最新」判断收尾：一次非 quiet 扫描被 quiet 刷新抢先时，
   * 它在 finally 里发现 seq 已过时就跳过收尾，而 quiet 那次本来就不碰 loading——
   * loading 就永远悬在 true（界面一直显示加载态）。计数器只回答「还有几次前台
   * 扫描没回来」，与世代号无关。
   */
  let treeLoadingCount = 0

  /**
   * 重扫目录树。
   *
   * `quiet` 用于后台自动刷新（目录监视推送）：不点亮全局 loading——那是给
   * 「用户点了打开、界面还没内容」准备的；保存一次文档就闪一下加载态是噪音。
   *
   * 结构没变时**保持原数组引用**：目录树是嵌套的响应式数据，每次保存都换一份
   * 新对象会让整棵树重新 diff（大库上肉眼可见地卡一下），而绝大多数保存
   * （正文改动、frontmatter 没动 order）根本不改变树的形状。
   */
  /** 零分配对比两棵目录树是否完全一致，避免大库每次静默刷新做整树 JSON.stringify */
  function sameTree(a: readonly TreeNode[], b: readonly TreeNode[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      const left = a[i]!
      const right = b[i]!
      if (
        left.path !== right.path ||
        left.name !== right.name ||
        left.type !== right.type ||
        left.landing !== right.landing
      ) {
        return false
      }
      const leftChildren = left.children
      const rightChildren = right.children
      if (leftChildren || rightChildren) {
        if (!leftChildren || !rightChildren || !sameTree(leftChildren, rightChildren)) {
          return false
        }
      }
    }
    return true
  }

  async function loadTree(workspaceId: string, options: { quiet?: boolean } = {}): Promise<void> {
    const seq = ++treeSeq
    const quiet = options.quiet === true
    if (!quiet) {
      treeLoadingCount += 1
      loading.value = true
      error.value = null
    }
    try {
      const result = await window.docvi.treeList(workspaceId)
      // 期间又发起了新的扫描：这次结果已经过时，丢弃（含错误）
      if (seq !== treeSeq) return
      const nodes = unwrap(result) ?? []
      const sameShape = treeWorkspaceId.value === workspaceId && sameTree(toRaw(tree.value), nodes)
      if (!sameShape) tree.value = nodes
      treeWorkspaceId.value = workspaceId
    } finally {
      // 收尾只看在途计数，不看 seq：被抢先的那次也必须把自己的 loading 份额还掉
      if (!quiet) {
        treeLoadingCount -= 1
        loading.value = treeLoadingCount > 0
      }
    }
  }

  /** 读工作区内文档（不改变当前文档状态，调用方决定挂到哪个标签） */
  async function readDoc(workspaceId: string, relPath: string): Promise<DocPayload | null> {
    loading.value = true
    try {
      return unwrap(await window.docvi.docRead(workspaceId, relPath))
    } finally {
      loading.value = false
    }
  }

  /** 读工作区外的单文件（拖放 / 命令行 / 关联） */
  async function readFile(absolutePath: string): Promise<DocPayload | null> {
    loading.value = true
    try {
      return unwrap(await window.docvi.fileRead(absolutePath))
    } finally {
      loading.value = false
    }
  }

  async function touchRecent(payload: Omit<RecentEntry, 'openedAt'>): Promise<void> {
    const list = unwrap(await window.docvi.recentTouch(payload))
    if (list) recent.value = list
  }

  async function clearRecent(): Promise<void> {
    const list = unwrap(await window.docvi.recentClear())
    if (list) recent.value = list
  }

  /* ---------- 工作区内文件操作 ---------- */

  /**
   * 每个操作成功后都重扫目录树。
   *
   * 不自己改内存里的树：真实结构（落地页、order 排序、空目录剔除）由
   * scanTree 决定，手工同步一份必然与磁盘漂移——而这里正是「以磁盘为准」的场景。
   */
  async function refreshAfterFsOp(workspaceId: string): Promise<void> {
    if (workspaceId === activeWorkspaceId.value) await loadTree(workspaceId)
  }

  async function createEntry(
    workspaceId: string,
    dirRelPath: string,
    name: string,
    kind: 'file' | 'dir',
  ): Promise<string | null> {
    const result = await window.docvi.fsCreate(workspaceId, dirRelPath, name, kind)
    if (!result.ok) {
      error.value = result.error.code === 'E_EXISTS' ? '这个名字已经被占用了' : result.error.message
      return null
    }
    await refreshAfterFsOp(workspaceId)
    return result.data.relPath
  }

  async function renameEntry(
    workspaceId: string,
    relPath: string,
    nextName: string,
  ): Promise<string | null> {
    const result = await window.docvi.fsRename(workspaceId, relPath, nextName)
    if (!result.ok) {
      error.value = result.error.code === 'E_EXISTS' ? '目标位置已有同名条目' : result.error.message
      return null
    }
    await refreshAfterFsOp(workspaceId)
    return result.data.relPath
  }

  async function moveEntry(
    workspaceId: string,
    relPath: string,
    targetDir: string,
  ): Promise<string | null> {
    const result = await window.docvi.fsMove(workspaceId, relPath, targetDir)
    if (!result.ok) {
      error.value = result.error.message
      return null
    }
    await refreshAfterFsOp(workspaceId)
    return result.data.relPath
  }

  async function copyEntry(
    workspaceId: string,
    relPath: string,
    targetDir: string,
  ): Promise<string | null> {
    const result = await window.docvi.fsCopy(workspaceId, relPath, targetDir)
    if (!result.ok) {
      error.value = result.error.message
      return null
    }
    await refreshAfterFsOp(workspaceId)
    return result.data.relPath
  }

  async function trashEntry(workspaceId: string, relPath: string): Promise<boolean> {
    const result = await window.docvi.fsTrash(workspaceId, relPath)
    if (!result.ok) {
      error.value = `删除失败：${result.error.message}`
      return false
    }
    await refreshAfterFsOp(workspaceId)
    return true
  }

  return {
    workspaces,
    activeWorkspaceId,
    activeWorkspace,
    tree,
    treeWorkspaceId,
    currentExpanded,
    setTreeExpanded,
    ensureTreeExpandedSeeded,
    expandTreePaths,
    collapseTree,
    recent,
    loading,
    error,
    loadWorkspaces,
    loadRecent,
    adoptWorkspace,
    pickWorkspace,
    addWorkspaceAt,
    probeWorkspace,
    applyWorkspace,
    removeWorkspace,
    openWorkspace,
    loadTree,
    readDoc,
    readFile,
    touchRecent,
    clearRecent,
    createEntry,
    renameEntry,
    moveEntry,
    copyEntry,
    trashEntry,
    setError,
  }
})
