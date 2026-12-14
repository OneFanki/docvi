<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsDownUp,
  ClockArrowDown,
  FilePlus2,
  FolderOpen,
  Link2,
  LocateFixed,
  ListOrdered,
  X,
} from 'lucide-vue-next'
import type {
  DocPayload,
  ExportFormat,
  TreeNode,
  TreeSortMode,
  UpdateCheckResult,
  WorkspaceFilesChange,
} from '@docvi/shared'
import { isStandaloneDoc } from '@docvi/shared'
import type { OutlineEntry } from '@docvi/renderer-core'

import { useAppStore, useThemeStore } from './stores/app'
import { isRealScopeLabel, useTabsStore, type DocRef, type TabRecord } from './stores/tabs'
import { useDocumentStore } from './stores/documents'
import { useCommands } from './lib/commands'
import { buildExportHtml, countRichComponents, exportNotice, suggestedName } from './lib/export-doc'
import { searchIndex } from './lib/search'
import { pluginThemes } from './lib/plugin-themes'
import { useThemeOptions } from './lib/theme-options'
import { usePluginStore } from './stores/plugins'
import { useServiceStore } from './stores/service'
import { useI18n, applyExternalLocale, migrateLegacyLocale } from './lib/i18n'
import { MOD_LABEL, TAB_MOD_LABEL } from './lib/shortcuts'
import { decideExternalChange, sameDocumentPath } from './lib/external-change'
import { chooseRestoreStrategy } from './lib/reader-position'
import { startPerfTimer, setPerfTracing } from './lib/perf'
import { findShareForDoc } from './lib/share-match'
import { affectsDocument, affectsTree } from './lib/workspace-change'
import {
  ancestorDirs,
  baseNameOf,
  collectExpandPaths,
  filterMoveTargets,
  TREE_DND_TYPE,
} from './lib/tree-selection'
import {
  createHandoff,
  forgetDocument,
  invalidateState,
  leaveView,
  peekAnchor,
  rememberState,
  renameDocument,
  stateOf,
  takeAnchor,
} from './lib/view-handoff'
import TitleBar from './components/TitleBar.vue'
import TabBar from './components/TabBar.vue'
import TabSwitcher from './components/TabSwitcher.vue'
import DocTree, { type TreeFsAction } from './components/DocTree.vue'
import ContextMenu, { type MenuItem } from './components/ContextMenu.vue'
import WorkspaceDialog from './components/WorkspaceDialog.vue'
import ReaderView from './components/ReaderView.vue'
import OutlinePanel from './components/OutlinePanel.vue'
import StatusBar from './components/StatusBar.vue'
import CommandPalette from './components/CommandPalette.vue'
import PluginsView from './components/PluginsView.vue'
import SettingsView from './components/SettingsView.vue'
import ShortcutsPanel from './components/ShortcutsPanel.vue'
/*
 * 编辑器按需加载。
 *
 * CodeMirror 全家桶（view / state / language / commands / search + lezer 各语言
 * 语法）实测占主 chunk 原始体积约 1.1MB，而它**只在编辑态才用得上**——用户
 * 大部分时间在阅读。静态 import 会让冷启动就必须解析这 1.1MB 才能显示出正文。
 *
 * 这里用 `defineAsyncComponent` 而不是路由级拆分：编辑器与阅读视图共用同一个
 * 文档缓冲区，切换模式时不该整页重建。所有 `editorRef.value?.` 调用点本来就
 * 带可选链，加载中为 null 也不会出错。
 */
const EditorView = defineAsyncComponent(() => import('./components/EditorView.vue'))
import ConfirmDialog, { type ConfirmAction } from './components/ConfirmDialog.vue'
import UpdateDialog from './components/UpdateDialog.vue'
import PromptDialog from './components/PromptDialog.vue'
import ContentRootDialog from './components/ContentRootDialog.vue'
// 相对路径：别名把 @docvi/editor 精确映射到 src/index.ts，'@docvi/editor/editor.css' 会解析失败
import '../../../../../packages/editor/src/styles/editor.css'

type View = 'reader' | 'plugins' | 'settings'

/**
 * 应用根。
 *
 * 标签模型（v2）在这里落地：**一个标签 = 一个工作现场**。
 *  - 文档库是钉住的首页标签，从它打开工作区 = 新建标签（点两次 = 两个标签）；
 *  - 标签内部的文档切换只替换内容与历史，不新增标签；
 *  - 每个标签有自己的文档历史（Alt+←/→）与目录树展开状态；
 *  - 文档正文按路径共享（documents store），多个标签看同一文件时内容一致。
 */
const store = useAppStore()
const theme = useThemeStore()
const tabs = useTabsStore()
const documents = useDocumentStore()
const plugins = usePluginStore()
const service = useServiceStore()
const { t, locale } = useI18n()
const { register } = useCommands()

const view = computed<View>(() => {
  const kind = activeTab.value?.kind
  if (kind === 'settings') return 'settings'
  if (kind === 'plugins') return 'plugins'
  return 'reader'
})
const outline = ref<OutlineEntry[]>([])
const showOutline = ref(true)
/**
 * 目录树显隐：与大纲同级的面板开关，都在标题栏右上角。
 *
 * 状态落在 settings.json（`sidebarCollapsed`）而不是组件内 ref——折叠一次就该
 * 一直是折叠的，每次重启都要重新点一下是纯摩擦。
 */
const showTree = computed({
  get: () => !theme.sidebarCollapsed,
  set: (visible: boolean) => {
    theme.sidebarCollapsed = !visible
  },
})
const paletteOpen = ref(false)
const shortcutsOpen = ref(false)
const readerRef = ref<InstanceType<typeof ReaderView> | null>(null)
const editorRef = ref<InstanceType<typeof EditorView> | null>(null)
const statusBarRef = ref<InstanceType<typeof StatusBar> | null>(null)
const tabBarRef = ref<InstanceType<typeof TabBar> | null>(null)

/**
 * 阅读 / 实时预览 / 源码 / 分屏 四种模式。
 *
 * 模式是**视图状态**，不改变文档格式：任何模式写出的都是同一份 Markdown。
 * 切标签时回到阅读态——编辑器实例随标签切换销毁，但缓冲区留在文档模型里。
 *
 * 「分屏」= 左源码 + 右渲染，同步滚动。它不是第五种编辑语义，而是把
 * 「源码模式」和「阅读模式」并排放——左侧走 source 语义（绝不显示 Live
 * Preview 的装饰），右侧渲染的是同一份缓冲区。
 */
type DocMode = 'read' | 'live' | 'source' | 'split'
const docMode = ref<DocMode>('read')
/**
 * 正在进行的视图切换计时器（切到阅读时由 onRendered 收尾）。
 *
 * 切到编辑态时直接收尾，切到阅读态时正文还没出来——只有渲染完成回调
 * 才知道「真的可见了」。所以这里暂存一个收尾函数，两边各自负责调用。
 */
let pendingSwitchTimer: (() => void) | null = null
const editing = computed(() => docMode.value !== 'read')
/** 分屏时左窗占比（0.3–0.7，拖动分隔条调整） */
const splitRatio = ref(0.5)

/**
 * 视图切换要保管的两样东西：阅读位置锚点（源行）与编辑器状态（含撤销栈）。
 *
 * 为什么不能用 scrollTop：阅读态与编辑态的排版高度完全不同（源码里一行表格
 * 渲染后可能是几十行），把像素值搬过去必然落错地方。源行是唯一稳定的坐标系——
 * 切换前记下「视口顶部是第几行」，切换后在新视图里把同一行滚到顶部。
 *
 * 为什么必须保管 EditorState：它承载 CM6 的撤销栈。编辑器实例随模式切换销毁，
 * 状态不留下来，「没保存、切个视图就撤不回」——用户会以为改动被吞了。
 *
 * 时序规则（锚点用一次即清、外部改动作废快照）收在 `lib/view-handoff.ts`，
 * 那里是纯函数、有单测覆盖。
 */
const handoff = createHandoff()
/** 供模板读取的响应式计数器：handoff 内部的 Map 不是响应式的，靠它触发重渲染 */
const handoffEpoch = ref(0)
function touched(): void {
  handoffEpoch.value += 1
}

/** 待恢复的源行（编辑器挂载时读一次；阅读侧渲染完成后由 onRendered 消费） */
const restoreAnchor = computed(() => {
  void handoffEpoch.value
  return peekAnchor(handoff, activeRef.value?.absolutePath ?? '')
})

/** 当前文档的编辑器状态快照（含撤销栈）；没有则为 null */
const currentEditorState = computed(() => {
  void handoffEpoch.value
  const path = activeRef.value?.absolutePath ?? ''
  return path ? stateOf(handoff, path) : null
})

/* ---------- 当前标签 / 当前文档 ---------- */

const activeTab = computed(() => tabs.activeTab)
const activeRef = computed(() => tabs.activeDoc)

/** 当前文档记录（来自文档模型；切标签不丢未保存内容） */
const currentRecord = computed(() => {
  const ref = activeRef.value
  return ref ? documents.get(ref.absolutePath) : null
})

/** 阅读/编辑视图需要的载荷形状（阅读渲染的是缓冲区，不是磁盘内容） */
const currentDoc = computed<DocPayload | null>(() => {
  const record = currentRecord.value
  if (!record) return null
  return {
    path: record.relPath || record.absolutePath,
    absolutePath: record.absolutePath,
    title: record.name,
    text: record.text,
    mtime: record.mtime,
    size: record.size,
    ...(record.assetPrefix ? { assetPrefix: record.assetPrefix } : {}),
  }
})

/**
 * 正文里相对资源的解析基准（编辑器的图片预览、链接解析都读它）。
 *
 * 单文件必须只给文件名：`relPath` 此时等于绝对路径，拿它当基准会把
 * `C:/Users/…` 拼进图片 URL（见 ReaderView 的 renderPath 说明）。
 */
const docBasePath = computed(() => {
  const record = currentRecord.value
  if (!record) return ''
  const standalone = isStandaloneDoc({ path: record.relPath, absolutePath: record.absolutePath })
  return standalone ? record.name : record.relPath
})

const dirty = computed(() => {
  const record = currentRecord.value
  return record ? record.text !== record.savedText : false
})

/**
 * 分屏右侧渲染用的文档：输入时防抖。
 *
 * 每个按键都重跑一遍 md + 高亮 + mermaid 会让打字明显发涩；250ms 是人能
 * 感知「跟着变」又不必每次输入都跑满渲染的折中。非分屏模式直接跟随。
 */
const splitDoc = ref<DocPayload | null>(null)
let splitTimer: number | null = null
watch(
  () => [docMode.value, currentDoc.value] as const,
  ([mode, doc]) => {
    if (splitTimer !== null) {
      window.clearTimeout(splitTimer)
      splitTimer = null
    }
    if (mode !== 'split') {
      splitDoc.value = doc
      return
    }
    splitTimer = window.setTimeout(() => {
      splitDoc.value = doc
    }, 250)
  },
  { immediate: true },
)

/**
 * 窗口标题（只进系统任务栏/Alt+Tab，不进窗口内）。
 *
 * 窗口内不再显示文档标题——标题栏中间留给搜索框。系统层仍要能认出这是哪篇文档，
 * 否则任务栏会永远只有 "docvi"。未保存时前面加圆点，与标签上的脏标记语义一致。
 */
const windowTitle = computed(() => {
  const name = activeRef.value?.title ?? ''
  const prefix = dirty.value && name ? '• ' : ''
  return name ? `${prefix}${name} · docvi` : 'docvi'
})

watch(windowTitle, value => {
  document.title = value
})

/**
 * 左栏是否**有内容可显示**：只要有工作区就成立（ADR-0008）。
 *
 * 不再看活动标签的类型——设置页 / 插件页下左栏必须还在，否则「切去看一眼设置」
 * 会把导航整个抽走，回来还得重新找位置。这与 VSCode 一致：左侧永远在。
 */
const treeAvailable = computed(() => store.workspaces.length > 0)

/** 侧栏实际渲染条件：可用 + 用户没折叠 */
const showSidebar = computed(() => treeAvailable.value && showTree.value)

/** 侧栏的树是否已经属于当前工作区（false = 正在换库，应显示骨架） */
const treeReady = computed(
  () => Boolean(store.activeWorkspaceId) && store.treeWorkspaceId === store.activeWorkspaceId,
)

/** 大纲只在阅读态有意义；编辑态下右侧面板会被收起 */
const outlineAvailable = computed(() => view.value === 'reader' && !editing.value)
const showOutlinePanel = computed(() => outlineAvailable.value && showOutline.value)

/** 树顶部的工作区名：从注册表实时取，快照不可信（可能为空串或 id） */
const activeScopeLabel = computed(() => {
  const tab = activeTab.value
  const fromRegistry = tab?.workspaceId
    ? store.workspaces.find(item => item.id === tab.workspaceId)?.name
    : undefined
  if (fromRegistry) return fromRegistry
  return isRealScopeLabel(tab?.scopeLabel ?? '') ? (tab?.scopeLabel ?? '') : ''
})

/** 搜索面板用的工作区名表（结果分组与徽标都靠它） */
const workspaceNames = computed(() => new Map(store.workspaces.map(item => [item.id, item.name])))

/**
 * 站内链接前缀：桌面端没有仓库段，链接就是工作区相对路径。
 */
const docLinkPrefix = computed(() => '')

/**
 * 正文内相对图片的前缀。
 *
 * 桌面端**必须**给出 `docvi://asset/<工作区>/`：渲染管线把图片归一成根相对
 * 路径（`/img/a.png`），留空就会被浏览器解析到 `docvi://app/img/a.png`——
 * 渲染产物目录里没有这篇文档的图片，结果是破图。主进程按登记的工作区 id
 * 把根目录换出来，URL 里不出现任何磁盘路径。
 *
 * 单文件文档没有工作区 id，它的前缀由主进程在 `fileRead` 时登记并回传
 * （`docvi://local/<id>`）——没有这一条，单文件里的相对图片全部是破图。
 */
const docAssetPrefix = computed(() => {
  const id = activeTab.value?.workspaceId
  if (id) return `docvi://asset/${id}`
  return currentRecord.value?.assetPrefix ?? ''
})

const unregisters: Array<() => void> = []

/**
 * 主题命令的注销函数（与 unregisters 分开）。
 *
 * 主题清单是**运行期变化**的：插件装上/停用都会增减条目，因此这批命令不能
 * 像内置命令那样在启动时注册一次就完事，只能跟着清单重建。
 */
let themeCommandUnregisters: Array<() => void> = []

/** 错误提示 8 秒自动收起；新错误重新计时 */
let errorTimer: ReturnType<typeof setTimeout> | null = null
watch(
  () => store.error,
  message => {
    if (errorTimer) clearTimeout(errorTimer)
    errorTimer = null
    if (!message) return
    errorTimer = setTimeout(() => {
      store.setError(null)
      errorTimer = null
    }, 8000)
  },
)

/**
 * 成功提示（拉取到新提交、切分支完成）。
 *
 * 与错误分开：错误是「出事了」，必须停留到用户看见；成功只是确认动作生效，
 * 3.5 秒就够。共用一条通道会让两者互相抢占计时器，还会把成功消息染成错误配色。
 */
const notice = ref<string | null>(null)
/**
 * 成功提示上的可选操作。
 *
 * 只给「下一步必然要做的事」用，不是通用按钮位。目前唯一的使用者是导出：
 * 用户拿到「已导出 xxx.pdf」之后，下一个动作几乎总是去看那个文件，
 * 而主进程知道它落在哪——没这个按钮，用户只能自己去资源管理器里翻。
 */
const noticeAction = ref<{ label: string; run: () => void } | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 显示成功提示。
 *
 * `durationMs` 默认 3.5 秒——纯通知读一眼就够。带操作按钮时要给更长时间，
 * 因为用户得先读完路径、再判断要不要点；导出那条传 8 秒。
 */
function showNotice(
  message: string,
  action: { label: string; run: () => void } | null = null,
  durationMs = 3500,
): void {
  notice.value = message
  noticeAction.value = action
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.value = null
    noticeAction.value = null
    noticeTimer = null
  }, durationMs)
}

/* ---------- 添加目录时的内容根候选 ---------- */

const candidateState = ref<{
  open: boolean
  /** 用户实际选中的目录（「就用这个目录」按钮用） */
  root: string
  candidates: Array<{ name: string; path: string }>
}>({ open: false, root: '', candidates: [] })

/** 候选里挑一个：用候选路径添加 */
async function pickCandidate(path: string): Promise<void> {
  candidateState.value = { open: false, root: '', candidates: [] }
  const entry = await store.addWorkspaceAt(path)
  if (entry) await openWorkspaceTab(entry.id)
}

/** 坚持用所选目录本身（虽然它自己不是内容根） */
async function keepPickedRoot(): Promise<void> {
  const root = candidateState.value.root
  candidateState.value = { open: false, root: '', candidates: [] }
  if (!root) return
  const entry = await store.addWorkspaceAt(root)
  if (entry) await openWorkspaceTab(entry.id)
}

/* ---------- 通用确认框（关闭脏标签等） ---------- */

const confirmState = ref<{
  open: boolean
  title: string
  message: string
  actions: ConfirmAction[]
}>({
  open: false,
  title: '',
  message: '',
  actions: [],
})
let confirmResolve: ((id: string | null) => void) | null = null

function askConfirm(
  title: string,
  message: string,
  actions: ConfirmAction[],
): Promise<string | null> {
  /*
   * 询问类操作恒带显式「取消」：Esc 和点遮罩虽然也能放弃，但那是看不见的
   * 通道——用户实测「移动确认框没有取消按钮」（2026-10-28）。取消走 close
   * 通道（choice 为 null），各调用处的「不等于确认 id 即放弃」天然兼容。
   */
  confirmState.value = {
    open: true,
    title,
    message,
    actions: [...actions, { id: 'cancel', label: t('dialog.cancel') }],
  }
  return new Promise(resolve => {
    confirmResolve = resolve
  })
}

function resolveConfirm(id: string | null): void {
  confirmState.value = { ...confirmState.value, open: false }
  const resolve = confirmResolve
  confirmResolve = null
  resolve?.(id)
}

/* ---------- 启动 ---------- */

onMounted(async () => {
  theme.applyToDom()
  theme.migrateLegacy()
  migrateLegacyLocale()

  // 语言可能在运行中切换：索引进度是后台任务的展示文案，必须跟着走
  searchIndex.setLabels({ indexing: t('status.indexing') })
  watch(locale, () => searchIndex.setLabels({ indexing: t('status.indexing') }))

  // 设置：主题 / 语言已由 preload 快照初始化；这里把外部修改接上
  const unsubscribeSettings = window.docvi.onSettingsChanged(next => {
    theme.applySettings(next)
    applyExternalLocale(next.locale)
    tabs.setPreferences(next.tabs)
  })
  unregisters.push(unsubscribeSettings)
  tabs.setPreferences(window.docvi.bootSettings.tabs)
  /*
   * 启动时也要走一遍采集开关。
   *
   * 上面只挂载了「外部改动」的监听——启动本身不会触发它。所以之前只有
   * 「本次会话里点过开关」才生效，重载 / 重启后开关看着是开的、实际不采集。
   * 这一行是必需的，别因为「applySettings 看起来像外部专用」而删掉。
   */
  setPerfTracing(window.docvi.bootSettings.perfTracing === true)

  // 标签脏检查：上限策略关闭标签时不能用有未保存修改的（文档模型是真相源）
  tabs.setDirtyCheck(tab => {
    const ref = tabs.currentDocOf(tab.id)
    return ref ? documents.isDirty(ref.absolutePath) : false
  })

  // 会话恢复：session.json 优先；没有则沿用 localStorage 迁移结果
  const session = await window.docvi.sessionRead()
  if (session.ok && session.data) tabs.hydrate(session.data)

  await store.loadWorkspaces()
  // 标签上存的作用域名只是快照：旧会话可能是空串或工作区 id，统一按注册表纠正
  tabs.syncWorkspaceNames(new Map(store.workspaces.map(item => [item.id, item.name])))

  await plugins.load()
  await syncPluginThemes(plugins.records, false)
  pluginsBooted = true

  /*
   * 启动落点（ADR-0008）：不再有文档库首屏。
   *  - 有可恢复的标签 → 直接装载它；
   *  - 没有（首次启动 / 会话过期）→ 在当前工作区的落地页开一个预览标签，
   *    「打开应用就看见内容」；
   *  - 一个工作区都没有 → 右侧显示空态引导（左栏也只有「打开文件夹」）。
   */
  const tab = activeTab.value
  if (tab && (tab.kind === 'workspace' || tab.kind === 'file')) {
    await ensureTabReady(tab)
  } else if (!tab && store.activeWorkspaceId) {
    /*
     * 树必须自己扫一次：`loadWorkspaces` 刻意不预扫（ADR-0008 之前是为了首页卡片），
     * 而现在左栏恒显示树，落地页也得从树里挑。
     */
    const workspaceId = store.activeWorkspaceId
    if (store.treeWorkspaceId !== workspaceId) await store.openWorkspace(workspaceId)
    const landing = findLanding(store.tree)
    if (landing) await openDoc(landing)
  }

  // 服务状态要在启动时就拿到：状态栏的 MCP 芯片常驻显示运行与否
  void service.load()
  unregisters.push(service.subscribe())

  const unsubscribe = window.docvi.onOpenPath(path => void openStandalone(path))
  unregisters.push(unsubscribe)
  /*
   * 原生应用菜单动作（⌘W 关标签 / ⌘, 设置 / ⌘O 打开文件 / ⌘⇧O 添加目录 / ⌘/ 快捷键）。
   * 菜单加速键由主进程接管，页面收不到同名按键，只能由这条通道执行。
   */
  unregisters.push(
    window.docvi.onMenuAction?.(action => {
      if (action === 'settings') openSettings('general')
      else if (action === 'shortcuts') shortcutsOpen.value = true
      else if (action === 'openFile') void openFileDialog()
      else if (action === 'openFolder') void addWorkspace()
      else if (action === 'closeTab' && tabs.activeId) void closeTab(tabs.activeId)
    }) ?? (() => undefined),
  )
  // 外部改动：主进程 watcher 只推路径，读盘与「采用 / 冲突」判定都在渲染层
  unregisters.push(window.docvi.onExternalChange(path => void onExternalChange(path)))
  // 目录结构变化：AI / git 新建或删了文件，侧栏与搜索索引都要跟上
  unregisters.push(
    window.docvi.onWorkspaceFilesChanged(change => void onWorkspaceFilesChanged(change)),
  )
  const pending = await window.docvi.appPendingPaths()
  if (pending.ok) {
    for (const path of pending.data) await openStandalone(path)
  }

  registerCommands()
})

/**
 * 监视「当前正在看的**单文件**文档」（工作区外的）。
 *
 * 归属收在 App 而不是 EditorView：阅读态也要能看到外部改动，而编辑器实例
 * 在阅读态根本不存在。两处都调 docWatch 会被主进程按路径去重，但任一方卸载
 * 时的 unwatch 会把另一方的监视一起关掉——只有一处调用才可维护。
 *
 * 工作区内的文档不在这里挂句柄：整棵内容根已有递归监视（见
 * `syncWorkspaceWatchers`），再挂一个单文件 watcher 会让同一次改盘走两条链路，
 * 结果是读两遍盘、弹两条「已在磁盘上更新」。
 */
/**
 * 刚刚在本次切文档动作里新鲜读过盘的绝对路径。
 *
 * `openDoc` / `navigateInTab` / `openStandalone` 在激活新文档前已经 `readDoc` +
 * `documents.load(payload)`；紧接着 `watch(activeRef.absolutePath)` 会同步触发，
 * 跳过这次多余的重读，既省一次 IPC 读盘，也从源头避免切文档瞬间触发外部改动流程。
 */
let freshlyLoadedPath: string | null = null

watch(
  () => activeRef.value?.absolutePath ?? null,
  async (path, previous) => {
    // 切走时解除：主进程按路径去重，但累计的 watcher 会一直占句柄
    if (previous && (!path || !sameDocumentPath(previous, path))) {
      void window.docvi.docUnwatch(previous)
    }
    if (!path) {
      freshlyLoadedPath = null
      return
    }
    if (!activeRef.value?.workspaceId) void window.docvi.docWatch(path)
    const justLoaded = freshlyLoadedPath
    freshlyLoadedPath = null
    if (justLoaded && sameDocumentPath(justLoaded, path)) return
    // 切回已装载的文档：先补读一次。后台标签期间收不到事件（只监视当前文档），
    // 不补读就会看到别人改过之前的旧正文
    if (documents.get(path)) await onExternalChange(path)
  },
  { immediate: true },
)

/**
 * 工作区级监视：开着标签的工作区都要盯住整个内容根。
 *
 * 用「打开中的标签集合」做引用计数：同一工作区开两个标签不会建两个 watcher
 * （主进程也按 id 幂等），全部关掉才解除，句柄不会随开关标签累积。
 *
 * 只盯「开着的工作区」而不是全部：递归 watcher 在大仓库上要占不少句柄，
 * 用户看不见的内容根没有实时刷新的价值（下次打开时会重扫）。
 */
const watchingWorkspaces = new Set<string>()

async function syncWorkspaceWatchers(): Promise<void> {
  const desired = new Set<string>()
  for (const tab of tabs.tabs) {
    if (tab.kind === 'workspace' && tab.workspaceId) desired.add(tab.workspaceId)
  }
  for (const id of [...watchingWorkspaces]) {
    if (desired.has(id)) continue
    watchingWorkspaces.delete(id)
    void window.docvi.workspaceUnwatch(id)
  }
  for (const id of desired) {
    if (watchingWorkspaces.has(id)) continue
    watchingWorkspaces.add(id)
    const result = await window.docvi.workspaceWatch(id)
    // 监视不可用（句柄耗尽 / 目录已删）静默降级：手动刷新仍然可用
    if (!result.ok) watchingWorkspaces.delete(id)
  }
}

watch(
  // 只看「哪些工作区开着」：标签内切换文档、滚动、展开都不该重配监视
  () => tabs.tabs.map(tab => (tab.kind === 'workspace' ? (tab.workspaceId ?? '') : '')).join('|'),
  () => void syncWorkspaceWatchers(),
  { immediate: true },
)

onBeforeUnmount(() => {
  for (const off of unregisters) off()
  const current = activeRef.value
  if (current) void window.docvi.docUnwatch(current.absolutePath)
  for (const id of watchingWorkspaces) void window.docvi.workspaceUnwatch(id)
  watchingWorkspaces.clear()
  for (const off of themeCommandUnregisters) off()
  searchIndex.dispose()
  if (errorTimer) {
    clearTimeout(errorTimer)
    errorTimer = null
  }
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
  if (shareToastTimer) {
    clearTimeout(shareToastTimer)
    shareToastTimer = null
  }
  if (splitTimer !== null) {
    window.clearTimeout(splitTimer)
    splitTimer = null
  }
})

/* ---------- 文档装载 ---------- */

/** 确保某篇文档已在文档模型里（没有才读盘；已有则保留缓冲区） */
async function ensureDocLoaded(ref: DocRef): Promise<boolean> {
  if (documents.get(ref.absolutePath)) return true
  const payload = ref.workspaceId
    ? await store.readDoc(ref.workspaceId, ref.relPath)
    : await store.readFile(ref.absolutePath)
  if (!payload) return false
  const record = documents.load(payload)
  // 工作区文档要记回 workspaceId（DocPayload.path 是相对路径）
  if (ref.workspaceId) record.workspaceId = ref.workspaceId
  return true
}

/* ---------- 磁盘外部改动 ---------- */

/**
 * 找到某个绝对路径对应的标签引用。
 *
 * 读盘必须走 `workspaceId + relPath` 或绝对路径两条之一，取决于这份文档当初
 * 是怎么打开的（工作区文档 / 单文件）。路径反推归属不可靠，所以从标签历史里
 * 取回原始引用。
 */
function docRefOf(absolutePath: string): DocRef | null {
  for (const tab of tabs.tabs) {
    const found = tab.history.find(ref => sameDocumentPath(ref.absolutePath, absolutePath))
    if (found) return found
  }
  return null
}

/**
 * 按磁盘重读一篇已装载文档，交给文档模型裁决。
 *
 * 三种来源共用这一条路径：主进程 watcher 推送、手动刷新、切回标签时补读。
 * 各写一套必然出现「同一个文件在不同入口下处理不一致」。
 *
 * 读失败返回 null 而不写 store.error：自动路径上的失败常常是「写入方正在
 * 临时文件 + rename」，260ms 后多半已恢复，弹一条错误属于打扰。手动刷新
 * 由调用方按需报错。
 */
async function readLatest(absolutePath: string): Promise<DocPayload | null> {
  const record = documents.get(absolutePath)
  if (!record) return null
  const ref = docRefOf(record.absolutePath)
  const result = ref?.workspaceId
    ? await window.docvi.docRead(ref.workspaceId, ref.relPath)
    : await window.docvi.fileRead(record.absolutePath)
  return result.ok ? result.data : null
}

/**
 * watcher 推送的处理。
 *
 * 编辑态下冲突框由 EditorView 自己弹（它监听 record.conflict）；阅读态没有
 * 编辑器实例，必须在这里说一句，否则用户面对的是「磁盘变了但界面不动」的
 * 假象。静默采用（缓冲区干净）时也给一条轻提示：文件在眼前自己变了却不作声，
 * 用户会怀疑是不是自己看错了。
 */
async function onExternalChange(absolutePath: string): Promise<void> {
  const record = documents.get(absolutePath)
  if (!record) return
  const payload = await readLatest(record.absolutePath)
  const active = activeRef.value
  const isVisible = active ? sameDocumentPath(active.absolutePath, record.absolutePath) : false
  if (!payload) {
    // 可见文档读不到磁盘内容：多半是文件被移走/删除。保持沉默会让界面一直显示旧内容
    if (isVisible) store.setError(t('doc.reloadFailed'))
    return
  }
  /*
   * 只有「即将真的替换正文」且「ReaderView 当前 DOM 正在显示的就是这篇文档」时，
   * 才在 applyExternal 之前记录源行锚点：
   *  - 切文档瞬间 `watch(activeRef.absolutePath)` 早于 ReaderView 重渲染触发，此时
   *    ReaderView 里还是上一篇文档的 DOM；无条件记锚点会把上一篇的 topLine 贴到
   *    新文档路径上，导致新文档一打开就滚到上一篇的位置（2026-12-10 踩坑）；
   *  - 内容没变（ignored）或冲突不替换正文（conflict）时绝不能往 handoff 塞孤儿锚点。
   */
  const willAdopt = decideExternalChange(record, payload) === 'adopted'
  const renderedPath = readerRef.value?.getRenderedPath() ?? ''
  if (
    willAdopt &&
    isVisible &&
    !editing.value &&
    sameDocumentPath(renderedPath, record.absolutePath)
  ) {
    leaveView(handoff, record.absolutePath, {
      topLine: readerRef.value?.getTopLine() ?? -1,
      scrollTop: readerRef.value?.getScroll() ?? 0,
    })
    touched()
  }
  const verdict = documents.applyExternal(record.absolutePath, {
    text: payload.text,
    mtime: payload.mtime,
    size: payload.size,
  })
  if (!isVisible) return
  if (verdict === 'adopted') showNotice(t('doc.externalAdopted', { name: active?.title ?? '' }))
  else if (verdict === 'conflict' && !editing.value) {
    store.setError(t('doc.externalConflict', { name: active?.title ?? '' }))
  }
}

/**
 * 目录结构变化的处理（AI / git / 外部编辑器写盘）。
 *
 * 与 `onExternalChange` 的分工：那条回答「当前这一篇变了吗」，覆盖工作区外的
 * 单文件；这条覆盖**整个工作区**——侧栏树、搜索索引、以及所有已打开文档的
 * 缓冲区。三件事必须一起做：只刷树会「搜不到刚新建的文件」；只刷当前文档会
 * 「切到别的标签还是旧正文」；只作废索引不重扫树会「树是新的、点开是空的」。
 */
async function onWorkspaceFilesChanged(change: WorkspaceFilesChange): Promise<void> {
  // 工作区刚被移除：主进程的监视也会随之关闭，这里什么都不必做
  if (!store.workspaces.some(item => item.id === change.workspaceId)) return

  /*
   * 只有目录树/索引关心的路径才有前两步的成本。
   * 图片、附件写进来不改变树的形状，也不进搜索语料——为其整树重扫 + 全库重建
   * 索引是纯浪费（大库上一次扫描要几百毫秒）。已打开文档仍要逐篇判断：
   * 图片改了，引用它的文档不需要重读（正文没变）。
   */
  if (affectsTree(change.paths)) {
    // 1) 侧栏目录树。树是单槽位：显示的是最近打开的工作区，不是它就不必重扫。
    /*
     * 还必须同时是**当前激活**的工作区：换库窗口里 treeWorkspaceId 仍指向旧库，
     * 此时旧库的文件事件会抢走 treeSeq，把新库在途的扫描结果当作过时挤掉，
     * 树就会永久停在旧库。
     */
    if (
      store.treeWorkspaceId === change.workspaceId &&
      store.activeWorkspaceId === change.workspaceId
    ) {
      await store.loadTree(change.workspaceId, { quiet: true })
    }
    // 2) 搜索索引：先作废，等这批写盘安静下来再重建
    searchIndex.invalidateSoon(change.workspaceId)
  }

  // 3) 已打开文档的缓冲区。按路径过滤，只重读真正受影响的
  const seen = new Set<string>()
  const missing: string[] = []
  for (const tab of tabs.tabs) {
    for (const ref of tab.history) {
      if (ref.workspaceId !== change.workspaceId) continue
      if (!affectsDocument(ref.relPath, change.paths)) continue
      const record = documents.get(ref.absolutePath)
      if (!record) continue
      // 同一篇文档可能出现在多个标签的历史里：只读一次
      const key = record.absolutePath.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)

      const payload = await readLatest(record.absolutePath)
      if (!payload) {
        // 读不到 = 被删或改名。标签保留、内容停在旧版本，但必须让用户知道
        missing.push(ref.title)
        continue
      }
      const currentActivePath = activeRef.value?.absolutePath ?? null
      const isVisible = currentActivePath
        ? sameDocumentPath(currentActivePath, record.absolutePath)
        : false
      /*
       * 可见文档即将替换正文并重渲染：先确认真的会采用（adopted）且 ReaderView
       * 当前 DOM 显示的确实是这一篇，再把「正在看哪一行」记成锚点，防止把上一篇
       * 文档的滚动行号错贴到新文档或留下未消费的孤儿锚点。
       */
      const willAdopt = decideExternalChange(record, payload) === 'adopted'
      const renderedPath = readerRef.value?.getRenderedPath() ?? ''
      if (
        willAdopt &&
        isVisible &&
        !editing.value &&
        sameDocumentPath(renderedPath, record.absolutePath)
      ) {
        leaveView(handoff, record.absolutePath, {
          topLine: readerRef.value?.getTopLine() ?? -1,
          scrollTop: readerRef.value?.getScroll() ?? 0,
        })
        touched()
      }
      const verdict = documents.applyExternal(record.absolutePath, {
        text: payload.text,
        mtime: payload.mtime,
        size: payload.size,
      })
      if (!isVisible) continue
      /*
       * 只有可见文档才提示：
       *  - 采用成功给一条轻提示（文件在眼前自己变了却不作声，用户会怀疑看错）；
       *  - 冲突在阅读态说一句，编辑态由 EditorView 监听 record.conflict 自己弹框。
       */
      if (verdict === 'adopted') showNotice(t('doc.externalAdopted', { name: ref.title }))
      else if (verdict === 'conflict' && !editing.value) {
        store.setError(t('doc.externalConflict', { name: ref.title }))
      }
    }
  }

  if (missing.length) {
    const list = [...new Set(missing)].slice(0, 3).join('、')
    store.setError(t('doc.filesGone', { list }))
  }
}

/**
 * 手动刷新：重读当前文档，并把目录树一起对齐磁盘。
 *
 * 与 watcher 的区别不只是「按一下」：外部工具可能新增/删除/改名了别的文件，
 * 而 watcher 只盯着当前这一篇。所以这里无条件重扫目录树——用户按刷新，
 * 期待的是「看到磁盘现在的样子」，不是「再确认一次这篇没变」。
 */ const reloading = ref(false)
async function reloadCurrentDoc(): Promise<void> {
  const ref = activeRef.value
  if (!ref || reloading.value) return
  const record = documents.get(ref.absolutePath)
  if (!record) return
  reloading.value = true
  try {
    if (ref.workspaceId) await store.loadTree(ref.workspaceId)
    const payload = await readLatest(record.absolutePath)
    if (!payload) {
      store.setError(t('doc.reloadFailed'))
      return
    }
    const latest = documents.applyExternal(record.absolutePath, {
      text: payload.text,
      mtime: payload.mtime,
      size: payload.size,
    })
    /*
     * 是否需要问用户，看的是「缓冲区脏不脏」，不是 applyExternal 的返回值。
     *
     * 两者会分叉：用户按过「稍后处理」之后，磁盘快照（diskText）已经是最新的，
     * 再刷新时 applyExternal 返回 ignored——但缓冲区仍是脏的，直接采用就是丢改动。
     * 刷新的语义是「我要看磁盘上的版本」，所以脏就必须让用户决定一次。
     */
    const dirtyBuffer = record.text !== record.savedText
    if (dirtyBuffer && payload.text !== record.text) {
      /*
       * 编辑态复用编辑器自己的三选框（重新载入 / 覆盖 / 稍后处理）。不能在这里
       * 另弹一个：`record.conflict` 一旦为 true 就不再变化，watch 不会触发，
       * 所以必须主动叫它弹。
       */
      if (editing.value) {
        editorRef.value?.showConflict()
        return
      }
      // 阅读态没有编辑器实例，用通用确认框
      const choice = await askConfirm(
        t('doc.reloadTitle'),
        t('doc.reloadMessage', { name: ref.title }),
        [
          { id: 'reload', label: t('doc.reloadConfirm'), tone: 'danger' },
          { id: 'keep', label: t('doc.reloadCancel'), tone: 'primary' },
        ],
      )
      if (choice === 'reload') {
        documents.reloadFromDisk(record.absolutePath)
        showNotice(t('doc.externalAdopted', { name: ref.title }))
      }
      return
    }
    if (latest === 'ignored') showNotice(t('doc.upToDate'))
    else showNotice(t('doc.externalAdopted', { name: ref.title }))
  } finally {
    reloading.value = false
  }
}

/**
 * 激活某个标签时要做的全部准备：树、文档（索引在后台跑）。
 *
 * **索引不在这里等**：整库读盘 + worker 建索引在大仓库上要几秒，等它完成
 * 会让「点开工作区」表现为卡住不动。这里只把索引排进队列，进度交给底栏
 * （`lib/tasks`）；搜索面板在索引未就绪时显示自己的进度文案。
 */
async function ensureTabReady(tab: TabRecord): Promise<boolean> {
  if (tab.kind === 'workspace' && tab.workspaceId) {
    const workspace = store.workspaces.find(item => item.id === tab.workspaceId)
    if (!workspace) return false
    /*
     * 树与正文并行：ensureDocLoaded 只按 workspaceId + relPath 读盘，不依赖树。
     * 串行时跨库切标签要白等一次整库目录扫描，正文期间是「打开文件…」空态。
     * 树扫描的必要性判据是 treeWorkspaceId（不是 activeWorkspaceId）。
     */
    const treeTask =
      store.treeWorkspaceId === tab.workspaceId
        ? Promise.resolve()
        : store.openWorkspace(tab.workspaceId)
    /*
     * 只索引**当前**工作区。
     *
     * 其余工作区不再在后台补建：那等于为「可能永远不会搜到的库」在启动时就读一遍
     * 整库正文（2500 篇要 10 秒单核）。用户真的切到「全部工作区」时才建，
     * 见 onPaletteIndexAll。这次 `void` 不 await，打开文档不被索引拖慢。
     */
    void searchIndex.index(tab.workspaceId)
    const ref = tabs.currentDocOf(tab.id)
    const docTask = ref ? ensureDocLoaded(ref) : Promise.resolve(true)
    const [, loaded] = await Promise.all([treeTask, docTask])
    return loaded
  }
  const ref = tabs.currentDocOf(tab.id)
  if (!ref) {
    // 标签刚建、还没选文档：先落到落地页（目录树首项有 landing 时用它）
    return true
  }
  return ensureDocLoaded(ref)
}

/** 按当前标签记录的阅读位置恢复（渲染完成后再调用） */
/**
 * 当前排版签名：决定「上次记的像素值还算不算数」。
 *
 * 只含**稳定**的排版设置：字体族、英数等宽、正文宽度。这三样一变，整篇
 * 高度就重排，像素值必然失效。
 *
 * ⚠️ 不要放 `scrollHeight`。它随图片解码、mermaid 渲染、字体加载而变，
 * 在「刚挂载 vs 已稳定」两个时刻本来就不同——放进来会让签名永远对不上，
 * 于是每次都走源行分支，而源行只能定位到块起点，落点就偏了。
 */
function layoutSignature(): string {
  return [theme.fontFamily, theme.monoLatin ? 'mono' : 'sans', theme.contentWidth].join('|')
}

/**
 * 按一条记录恢复阅读位置。三处调用（切标签 / 重渲染 / 历史导航）共用。
 *
 * 判据顺序不能反：
 *  1. 排版签名一致 → 像素精确（块级源行定位在高块内部会差几十像素）；
 *  2. 签名变了或缺失 → 排版重排过，像素失效，退回源行；
 *  3. 源行也不可用 → 像素兜底。
 */
function applyRecordedPosition(ref: DocRef, early = false): void {
  const reader = readerRef.value
  if (!reader) return
  const strategy = chooseRestoreStrategy({
    topLine: ref.topLine,
    scrollY: ref.scrollY,
    layoutKey: ref.layoutKey,
    currentLayoutKey: layoutSignature(),
    early,
  })
  if (strategy === 'source' && reader.scrollToSourceLine(ref.topLine)) {
    logPosition({
      via: early ? 'source-early' : 'source',
      topLine: ref.topLine,
      path: ref.relPath,
      after: Math.round(reader.getScroll()),
    })
    return
  }
  reader.restoreScroll(ref.scrollY)
  logPosition({
    via: early ? 'pixel-early' : 'pixel',
    scrollY: Math.round(ref.scrollY),
    topLine: ref.topLine,
    path: ref.relPath,
    after: Math.round(reader.getScroll()),
  })
}

/**
 * 位置恢复的取证日志。
 *
 * 这个 bug 只能靠时序取证：一次切标签会触发多次 `rendered`，每次都会恢复
 * 位置；只凭最终读数分不清「哪一次恢复了什么、之后又被谁覆盖」。
 * 写进 `window.__posLog` 而不是 console——CDP 连上之前发生的记录会丢。
 *
 * 零成本：数组不存在时直接返回，生产环境不会创建它。探针在页面脚本执行前
 * 用 `Page.addScriptToEvaluateOnNewDocument` 注入空数组即可开启。
 */
function logPosition(entry: Record<string, unknown>): void {
  const bucket = (window as unknown as { __posLog?: unknown[] }).__posLog
  if (!bucket) return
  bucket.push({ t: Math.round(performance.now()), ...entry })
}

async function restoreScroll(): Promise<void> {
  const ref = activeRef.value
  if (!ref) return
  await nextTick()
  applyRecordedPosition(ref)
}

/**
 * 离开当前文档前保存阅读位置。
 *
 * ⚠️ 所有「换掉当前画布内容」的入口都必须调它。少一处就是一条会把文档打回
 * 顶部的路径——设置页走的是 `tabs.openPage`，它直接 activate 而不经过
 * `activateTab`，曾经因此漏掉保存：只切一下设置标签，回来文档就回顶了。
 */
function rememberReadingPosition(): void {
  const reader = readerRef.value
  if (!reader || !activeRef.value) return
  /*
   * 先 flush：ReaderView 的滚动上报有 200ms 节流，切走前的最后一段滚动
   * 可能还在待发队列里。不冲出去的话，那次滚动就永远丢了。
   */
  reader.flushScroll()
  tabs.setScroll(tabs.activeId ?? '', reader.getScroll(), reader.getTopLine(), layoutSignature())
}

/**
 * 阅读位置持续回写（ReaderView 节流后上报）。
 *
 * 与 `rememberReadingPosition` 的分工：那个是「切走前补一刀」，这个是「边滚
 * 边记」。只有前者的话，用户滚完但还没切走的这段时间位置从未落盘，任何一次
 * 重新应用位置（切标签回来、重渲染）都会拿到陈旧值——表现为回顶。
 */
function onReaderScrolled(payload: { path: string; topLine: number; scrollY: number }): void {
  const tabId = tabs.activeId
  const active = activeRef.value
  if (!tabId || !active || !sameDocumentPath(payload.path, active.absolutePath)) return
  logPosition({ via: 'report', scrollY: Math.round(payload.scrollY), topLine: payload.topLine })
  tabs.setScroll(tabId, payload.scrollY, payload.topLine, layoutSignature())
}

/* ---------- 标签操作 ---------- */

/** 激活目标标签后的统一收尾：退出编辑态 → 滚动标签可见 → 装载内容 → 恢复滚动 */
async function afterTabActivated(): Promise<void> {
  docMode.value = 'read'
  const tab = activeTab.value
  if (!tab) return
  void tabBarRef.value?.revealTab(tab.id)

  const ok = await ensureTabReady(tab)
  if (!ok) {
    store.setError(t('error.tabUnavailable'))
    tabs.close(tab.id)
    return
  }
  /*
   * 这一次兜底**不能省**。
   *
   * 前两次校正（`contentReady` / `rendered`）各自都有前提：前者是 `early`，只能
   * 按源行定位到**块的起点**（块内偏移丢失）；后者一旦拿到视图切换锚点就直接
   * `return`，根本走不到像素分支。实测一份长文档滚到 900px，只靠这两次会停在 95px。
   *
   * 只有这里是在渲染与高亮全部结束、高度稳定之后跑的，`chooseRestoreStrategy`
   * 此时能拿到「排版签名一致」→ 走像素精确恢复。代价是长文档多一次位置落定，
   * 但少了它就是「切回来位置不对」——位置正确优先于「只变一次」。
   */
  await restoreScroll()
}

/** 激活标签：写回滚动 → 切上下文 → 装载内容 */
async function activateTab(id: string): Promise<void> {
  if (id === tabs.activeId) return
  rememberReadingPosition()
  tabs.activate(id)
  await afterTabActivated()
}

/**
 * 从工作区切换器 / 命令面板进入一个工作区：开一个新标签落到它的落地页。
 *
 * 与「切换左栏工作区」是两件事：那个只换树（ADR-0008），这个是真的开一个工作现场。
 */
async function openWorkspaceTab(workspaceId: string): Promise<void> {
  const workspace = store.workspaces.find(item => item.id === workspaceId)
  if (!workspace) return
  rememberReadingPosition()
  const result = tabs.openWorkspace({ id: workspace.id, name: workspace.name })
  if (!result.tab) {
    store.setError(result.rejected ?? t('error.tabLimit'))
    return
  }
  docMode.value = 'read'
  await ensureTabReady(result.tab)
  // 默认落到落地页，让用户第一眼看到内容
  const landing = findLanding(store.tree)
  if (landing) await navigateInTab(result.tab.id, landing, false)
}

/* ---------- 左栏：单工作区导航（ADR-0008） ---------- */

/**
 * 切换左栏显示的工作区。
 *
 * **只换树，不碰标签**：标签是工作现场，树是导航。此前「切工作区 = 切标签」
 * 让多个工作区的标签无法共存，正是这次要修的那件事。
 *
 * 已存在的标签原封不动——用户切回来时那些标签还在，包括各自的阅读位置。
 */
async function switchWorkspace(workspaceId: string): Promise<void> {
  if (!workspaceId || workspaceId === store.activeWorkspaceId) return
  await store.openWorkspace(workspaceId)
}

/** 工作区弹窗是否打开（左栏顶部切换器与 Ctrl+1 共用同一个入口） */
const workspaceDialogOpen = ref(false)

/**
 * 打开工作区弹窗。
 *
 * 切换器按钮与命令面板的 `workspace.switch` 走同一条路径——两处各写一遍
 * `workspaceDialogOpen.value = true` 迟早会漂移。
 */
function openWorkspaceDialog(): void {
  workspaceDialogOpen.value = true
}

/** 弹窗里选中某个工作区：切树 + 关窗 */
async function chooseWorkspace(workspaceId: string): Promise<void> {
  workspaceDialogOpen.value = false
  await switchWorkspace(workspaceId)
}

/** 当前工作区的显示名（注册表是真相源，快照可能是空串或 id） */
const currentWorkspaceName = computed(() => {
  const active = store.workspaces.find(item => item.id === store.activeWorkspaceId)
  return active?.name ?? ''
})

/** 左栏顶部「最近打开」区块的展开态（默认收起：它是辅助入口，不是主战场） */
const recentOpen = ref(false)

/** DocTree 每次展开状态变化：写进「当前工作区」的展开集合（ADR-0008） */
function onTreeExpandedChange(expanded: string[]): void {
  store.setTreeExpanded(expanded)
}

/*
 * 弹窗里的管理动作：先关窗再执行。
 *
 * 关窗是必须的：它们都会弹系统目录框或确认框，两层浮层叠在一起时
 * 「刚点的是哪个窗口」会立刻变得难以判断。
 */
function onWorkspaceDialogAddFolder(): void {
  workspaceDialogOpen.value = false
  void addWorkspace()
}

function onWorkspaceDialogOpenFile(): void {
  workspaceDialogOpen.value = false
  void openFileDialog()
}

/** 分享指定工作区的目录（不必先切过去——那会顺带换掉整棵树） */
function onWorkspaceDialogShare(id: string): void {
  workspaceDialogOpen.value = false
  shareWorkspace(id)
}

/** 移除指定工作区；`removeWorkspace` 自带确认框，这里只管关掉自己 */
function onWorkspaceDialogRemove(id: string): void {
  workspaceDialogOpen.value = false
  void removeWorkspace(id)
}

/**
 * 正文里的站内链接（渲染管线已归一成**根相对路径**）。
 *
 * 根相对路径的语义：`/<内容根内路径>`——没有仓库段，就是当前工作区里的相对路径。
 * 早先版本根本没接管点击，窗口会直接导航到那个地址、整个界面变白——
 *    「工作区不存在」；而更早版本根本没接管点击，窗口会直接导航到那个地址，
 *    整个界面变白——用户报的「点带跳转的文本，界面直接空掉」就是它。
 *
 * 锚点单独处理：只滚到小节，不重新打开文档——同一篇里点目录跳转是最高频的
 * 链接形态，走一遍装载会把渲染、高亮、图表全重跑一次。
 */
async function onContentNavigate(href: string): Promise<void> {
  const [rawPath, hash = ''] = href.split('#')
  const segments = (rawPath ?? '').split('/').filter(Boolean).map(safeDecode)
  const current = activeTab.value

  if (current?.kind !== 'workspace' || !current.workspaceId) return
  const raw = segments.join('/') || findLanding(store.tree)
  if (!raw) return
  // 链接是不带扩展名的：换成树里的真实文件名（落地页可能是 索引.md / README.md）
  const target = resolveDocPath(raw)
  if (!target) {
    store.setError(t('error.linkMissing', { path: raw }))
    return
  }
  if (target === activeRef.value?.relPath) {
    if (hash) readerRef.value?.scrollTo(`#${CSS.escape(hash)}`)
    return
  }
  await navigateInTab(current.id, target, false)
  if (hash) {
    // 渲染是异步的：等这一轮 DOM 稳定后再滚到锚点
    await nextTick()
    window.setTimeout(() => readerRef.value?.scrollTo(`#${CSS.escape(hash)}`), 120)
  }
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** 目录树里找第一篇可显示的文档（优先目录落地页） */
function findLanding(nodes: ReturnType<typeof useAppStore>['tree']): string | null {
  const walk = (list: typeof nodes): string | null => {
    for (const node of list ?? []) {
      if (node.type === 'dir' && node.landing) return node.landing
      if (node.type === 'doc') return node.path
      if (node.children) {
        const hit = walk(node.children)
        if (hit) return hit
      }
    }
    return null
  }
  return walk(nodes)
}

/**
 * 把正文链接里的**无扩展名路径**换回磁盘上的真实相对路径。
 *
 * 渲染管线按平台约定把 `.md` 剥掉了（站内链接从来不需要扩展名），但桌面端
 * 读文件要的是真实文件名。做法是从目录树里比对，而不是盲目拼 `.md`——
 * 目录落地页可能是 `索引.md` / `README.md`，拼错就是「文档不存在」。
 *
 * 树里 `doc.path` 带扩展名、`dir.landing` 也带，因此两边都按「剥掉扩展名后
 * 比较」处理。
 */
function resolveDocPath(relPath: string): string | null {
  if (!relPath) return null
  if (/\.md$/i.test(relPath)) return relPath
  const stripExt = (value: string): string => value.replace(/\.md$/i, '')

  const walk = (nodes: ReturnType<typeof useAppStore>['tree']): string | null => {
    for (const node of nodes ?? []) {
      if (node.type === 'doc') {
        if (stripExt(node.path) === relPath) return node.path
        continue
      }
      // 目录：先看落地页（它就是点目录名打开的那一篇）
      if (node.landing && stripExt(node.landing) === relPath) return node.landing
      if (node.children) {
        const hit = walk(node.children)
        if (hit) return hit
      }
    }
    return null
  }
  return walk(store.tree)
}

/**
 * 展开目标文档的所有祖先目录（目录树定位）。
 *
 * 从搜索、最近打开、外部链接进到一篇深层文档时，若祖先目录是折叠的，
 * 树里根本看不到这一行——用户只知道「打开了」，不知道「我在哪」。
 * 这里只做**展开**，不动用户已展开的其他分支（折叠会打乱浏览现场）。
 *
 * 相对路径逐段前缀就是祖先目录的相对路径（与树节点 path 同口径）。
 *
 * 展开态属于工作区（ADR-0008）：跨工作区打开文档时要先把左栏切过去，
 * 否则这段话会展开另一个工作区的目录。
 */
function revealInTree(relPath: string): void {
  const parts = relPath.split('/').filter(Boolean)
  if (parts.length < 2) return
  const ancestors: string[] = []
  for (let i = 1; i < parts.length; i += 1) ancestors.push(parts.slice(0, i).join('/'))
  store.expandTreePaths(ancestors)
}

/** 左栏跟随某个工作区：标签激活后，树必须与正在看的文档同源 */
async function syncSidebarTo(workspaceId: string | null): Promise<void> {
  if (!workspaceId || workspaceId === store.activeWorkspaceId) return
  await store.openWorkspace(workspaceId)
}

/**
 * 在标签内打开一篇文档。
 *
 * `newTab = true` 时新建标签（右键菜单 / 跨工作区跳转）；
 * 否则替换当前标签的内容并压历史（正文链接、落地页、历史前进）。
 *
 * ⚠️ 目录树点击不走这里：那是「打开一篇文档」，要按预览/固定语义去重，
 * 见 `openDoc`。混淆两者会让单击树把当前标签的历史整条冲掉。
 */
async function navigateInTab(tabId: string, relPath: string, newTab: boolean): Promise<void> {
  const tab = tabs.tabs.find(item => item.id === tabId)
  if (!tab || tab.kind !== 'workspace' || !tab.workspaceId) return
  const workspaceId = tab.workspaceId
  const payload = await store.readDoc(workspaceId, relPath)
  if (!payload) return
  if (newTab) {
    rememberReadingPosition()
    // 名字只从工作区注册表取：`scopeLabel || workspaceId` 会把哈希写到标签上
    const name = store.workspaces.find(item => item.id === workspaceId)?.name ?? ''
    const result = tabs.openWorkspace({ id: workspaceId, name })
    if (!result.tab) {
      store.setError(result.rejected ?? t('error.tabLimit'))
      return
    }
    const record = documents.load(payload)
    record.workspaceId = workspaceId
    freshlyLoadedPath = payload.absolutePath
    tabs.navigate(result.tab.id, {
      key: `workspace:${workspaceId}:${relPath}`,
      workspaceId,
      relPath,
      absolutePath: payload.absolutePath,
      title: payload.title,
      scrollY: 0,
      topLine: -1,
      layoutKey: '',
    })
    docMode.value = 'read'
    await syncSidebarTo(workspaceId)
    revealInTree(relPath)
    await ensureDocLoaded(tabs.currentDocOf(result.tab.id) as DocRef)
    return
  }

  // 替换当前标签：先把当前屏阅读位置写回
  rememberReadingPosition()
  const record = documents.load(payload)
  record.workspaceId = workspaceId
  freshlyLoadedPath = payload.absolutePath
  // 深层文档：先同步左栏并展开祖先，再落标签——否则树里看不到刚打开的这一行
  await syncSidebarTo(workspaceId)
  revealInTree(relPath)
  tabs.navigate(tabId, {
    key: `workspace:${workspaceId}:${relPath}`,
    workspaceId,
    relPath,
    absolutePath: payload.absolutePath,
    title: payload.title,
    scrollY: 0,
    topLine: -1,
    layoutKey: '',
  })
  docMode.value = 'read'
  await store.touchRecent({
    path: payload.absolutePath,
    workspaceId,
    relPath,
    title: payload.title,
  })
  await nextTick()
  readerRef.value?.restoreScroll(0)
}

/**
 * 目录树单击 / 双击 / 搜索结果：打开一篇文档（VSCode 的预览 / 固定语义）。
 *
 * - `pin = false`（单击）→ **预览标签**：标签条标题斜体，再点别的文档就替换它，
 *   标签条不会越点越长；这篇已经在某个标签里则只激活那个标签，不重复开。
 * - `pin = true`（双击、回车、新建文件后）→ 固定成正式标签。
 *
 * 与 `navigateInTab` 的分工：那个是「在同一标签内换内容并压历史」（正文链接、
 * 历史前进）；这里是「打开文档」，去重与预览复用全部交给 `tabs.openDoc`。
 *
 * 打开的是**左栏正在显示的工作区**里的文档，不是当前标签所属工作区的：用户可以
 * 把左栏切到 B 而继续看着 A 的文档，此时点 B 的树就该开 B 的文件。混用会让
 * 这个动作变成「在 A 里找 B 的同名路径」——路径存在就打开错文件，不存在就静默失败。
 *
 * 阅读位置：只有内容真的换了才回顶。同一篇再点一次是幂等激活，若在这里
 * 无条件 `restoreScroll(0)`，每次点树都会把人从读到的地方甩回开头。
 */
async function openDoc(path: string, pin = false): Promise<void> {
  const workspaceId = store.activeWorkspaceId
  const workspace = store.activeWorkspace
  if (!workspaceId || !workspace) return
  const payload = await store.readDoc(workspaceId, path)
  if (!payload) return

  rememberReadingPosition()
  const record = documents.load(payload)
  record.workspaceId = workspaceId
  freshlyLoadedPath = payload.absolutePath

  const result = tabs.openDoc(
    { id: workspace.id, name: workspace.name },
    {
      key: `workspace:${workspaceId}:${path}`,
      workspaceId,
      relPath: path,
      absolutePath: payload.absolutePath,
      title: payload.title,
      scrollY: 0,
      topLine: -1,
      layoutKey: '',
    },
    { pin },
  )
  if (!result.tab) {
    store.setError(result.rejected ?? t('error.tabLimit'))
    return
  }
  revealInTree(path)
  docMode.value = 'read'
  await store.touchRecent({
    path: payload.absolutePath,
    workspaceId,
    relPath: path,
    title: payload.title,
  })
  await restoreScroll()
}

/**
 * 全局搜索命中「其他工作区」的文档：新开该工作区的标签并落到这篇。
 *
 * 为什么不复用当前标签：当前标签属于另一个工作区，换掉内容等于把用户的浏览
 * 现场丢了；而两个工作区的上下文本来就不该混在同一个标签里。
 *
 * **左栏会自动跟过去**：`navigateInTab` 里调了 `syncSidebarTo`。这是刻意的——
 * 搜索是「去某处」的动作，到了那里却还看着原来那个库的树，就找不到自己在哪。
 */
async function openDocInWorkspace(payload: { workspaceId: string; path: string }): Promise<void> {
  const workspace = store.workspaces.find(item => item.id === payload.workspaceId)
  if (!workspace) {
    store.setError(t('error.workspaceMissing'))
    return
  }
  rememberReadingPosition()
  const result = tabs.openWorkspace({ id: workspace.id, name: workspace.name })
  if (!result.tab) {
    store.setError(result.rejected ?? t('error.tabLimit'))
    return
  }
  docMode.value = 'read'
  await ensureTabReady(result.tab)
  await navigateInTab(result.tab.id, payload.path, false)
}

/**
 * 搜索面板切到「全部工作区」时才补建其余工作区的索引。
 *
 * 不在启动时补：给每个工作区建索引要读一遍整库正文，大库上单核十秒。
 * 用户没表达「我要跨库搜」的意愿之前，这笔钱不该花。
 * `indexRest` 自己会跳过已建的那些，所以反复切换不会重复读盘。
 */
function onPaletteIndexAll(): void {
  searchIndex.indexRest(
    store.workspaces.map(item => item.id),
    store.activeWorkspaceId,
  )
}

/** 目录树右键：在新标签页打开（取左栏当前工作区，而非活动标签所属工作区） */
async function openDocNewTab(path: string): Promise<void> {
  const workspaceId = store.activeWorkspaceId
  const workspace = store.activeWorkspace
  if (!workspaceId || !workspace) return
  const payload = await store.readDoc(workspaceId, path)
  if (!payload) return
  rememberReadingPosition()
  const result = tabs.openWorkspace({ id: workspace.id, name: workspace.name })
  if (!result.tab) {
    store.setError(result.rejected ?? t('error.tabLimit'))
    return
  }
  const record = documents.load(payload)
  record.workspaceId = workspaceId
  freshlyLoadedPath = payload.absolutePath
  tabs.navigate(result.tab.id, {
    key: `workspace:${workspaceId}:${path}`,
    workspaceId,
    relPath: path,
    absolutePath: payload.absolutePath,
    title: payload.title,
    scrollY: 0,
    topLine: -1,
    layoutKey: '',
  })
  docMode.value = 'read'
  revealInTree(path)
  await store.touchRecent({
    path: payload.absolutePath,
    workspaceId,
    relPath: path,
    title: payload.title,
  })
  await nextTick()
  readerRef.value?.restoreScroll(0)
}

/**
 * 单文件（选择框 / 拖放 / 命令行 / 关联 / 最近打开）。
 *
 * 落在已登记工作区内就按工作区文档打开（新标签）：目录树能高亮、相对链接
 * 按库内路径解析，也不会出现「同一文件两种身份」。
 */
async function openStandalone(absolutePath: string): Promise<void> {
  const inside = resolveToWorkspace(absolutePath)
  if (inside) {
    const workspace = store.workspaces.find(item => item.id === inside.workspaceId)
    if (!workspace) return
    const payload = await store.readDoc(inside.workspaceId, inside.relPath)
    if (!payload) return
    rememberReadingPosition()
    const result = tabs.openWorkspace({ id: workspace.id, name: workspace.name })
    if (!result.tab) {
      store.setError(result.rejected ?? t('error.tabLimit'))
      return
    }
    const record = documents.load(payload)
    record.workspaceId = workspace.id
    freshlyLoadedPath = payload.absolutePath
    tabs.navigate(result.tab.id, {
      key: `workspace:${workspace.id}:${inside.relPath}`,
      workspaceId: workspace.id,
      relPath: inside.relPath,
      absolutePath: payload.absolutePath,
      title: payload.title,
      scrollY: 0,
      topLine: -1,
      layoutKey: '',
    })
    docMode.value = 'read'
    await ensureTabReady(result.tab)
    await store.touchRecent({
      path: payload.absolutePath,
      workspaceId: workspace.id,
      relPath: inside.relPath,
      title: payload.title,
    })
    return
  }

  const payload = await store.readFile(absolutePath)
  if (!payload) return
  rememberReadingPosition()
  documents.load(payload)
  freshlyLoadedPath = payload.absolutePath
  const result = tabs.openFile({ absolutePath: payload.absolutePath, title: payload.title })
  if (!result.tab) {
    store.setError(result.rejected ?? t('error.tabLimit'))
    return
  }
  docMode.value = 'read'
  await store.touchRecent({
    path: payload.absolutePath,
    workspaceId: null,
    relPath: '',
    title: payload.title,
  })
}

/** 文件是否落在某个已登记工作区内 */
function resolveToWorkspace(absolutePath: string): { workspaceId: string; relPath: string } | null {
  const target = absolutePath.replaceAll('\\', '/').toLowerCase()
  for (const workspace of store.workspaces) {
    const root = workspace.root.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
    if (!root || !target.startsWith(`${root}/`)) continue
    const relPath = absolutePath.replaceAll('\\', '/').slice(root.length + 1)
    if (!relPath) continue
    return { workspaceId: workspace.id, relPath }
  }
  return null
}

async function openFileDialog(): Promise<void> {
  const result = await window.docvi.filePick()
  if (!result.ok) {
    store.setError(result.error.message)
    return
  }
  if (result.data) await openStandalone(result.data)
}

/** 最近打开：工作区条目按工作区文档打开（新标签），单文件直接读 */
async function openRecent(entry: {
  workspaceId: string | null
  relPath: string
  path: string
}): Promise<void> {
  if (entry.workspaceId) {
    const exists = store.workspaces.some(item => item.id === entry.workspaceId)
    if (!exists) {
      store.setError(t('error.workspaceGone'))
      return
    }
    await openStandalone(entry.path)
    return
  }
  await openStandalone(entry.path)
}

/**
 * 添加工作区：选目录 → 探测内容根 → 命中候选时让用户挑一个。
 *
 * 为什么不在 IPC 里一把做完：用户选的常常是仓库根或文档总目录，真正的文档根
 * 在里面一层。探测出候选后必须**问一句**才符合预期——直接按父目录加进去，
 * 得到的是一棵把无关目录全摊开的树。没有候选就直接按所选目录添加（自动扫描
 * 模式同样成立），不拿「没有 docs.config.yaml」当拒绝理由。
 */
async function addWorkspace(): Promise<void> {
  const root = await store.pickWorkspace()
  if (!root) return
  const probe = await store.probeWorkspace(root)
  if (!probe) return

  if (probe.candidates.length && !probe.hasConfig) {
    candidateState.value = { open: true, root, candidates: probe.candidates }
    return
  }
  await adoptWorkspace(root)
}

async function adoptWorkspace(root: string): Promise<void> {
  const entry = await store.addWorkspaceAt(root)
  if (entry) await openWorkspaceTab(entry.id)
}

async function removeWorkspace(id: string): Promise<void> {
  const ok = await store.removeWorkspace(id)
  if (!ok) return
  const prevActiveId = tabs.activeId
  const removed = tabs.closeByWorkspace(id)
  searchIndex.invalidate(id)
  if (prevActiveId && removed.includes(prevActiveId)) {
    await afterTabActivated()
  }
  if (store.activeWorkspaceId) void searchIndex.index(store.activeWorkspaceId)
}

/* ---------- 临时分享（工作区目录 / 当前文档） ---------- */

/** 分享结果提示条：带链接与复制按钮，不跳走页面 */
const shareToast = ref<{
  url: string
  path: string
  copied: boolean
  /** 生成时局域网是否为关：链接只能本机打开，提示条要说明这点 */
  localOnly: boolean
} | null>(null)
let shareToastTimer: ReturnType<typeof setTimeout> | null = null

function showShareToast(url: string, path: string, localOnly: boolean): void {
  shareToast.value = { url, path, copied: false, localOnly }
  if (shareToastTimer) clearTimeout(shareToastTimer)
  shareToastTimer = setTimeout(() => {
    shareToast.value = null
    shareToastTimer = null
  }, 12000)
}

async function copyShareUrl(): Promise<void> {
  if (!shareToast.value) return
  const ok = await service.copy(shareToast.value.url)
  if (ok && shareToast.value) shareToast.value.copied = true
}

/**
 * 分享一个绝对路径。
 *
 * 服务没在跑时先起服务再重试一次：分享依赖本地服务，让用户自己先去设置页
 * 点「启动」是多余的一步——他要的是链接，不是配置。
 *
 * 局域网没开时先问一句再开：分享的本意是把链接发给别人，只监听回环的话
 * 链接发出去对方也打不开，等于白分享。所以这里不是「提示一下就算了」，
 * 而是把「开启局域网」做成一次确认——用户点确认就顺手开好，不用自己
 * 摸到设置页去翻开关。
 */
async function sharePath(target: string): Promise<void> {
  if (!service.running) {
    await service.restart()
  }
  if (!service.lan) {
    const choice = await askConfirm(t('share.lanTitle'), t('share.lanMessage'), [
      { id: 'enable', label: t('share.lanEnable'), tone: 'primary' },
      { id: 'localOnly', label: t('share.lanLocalOnly') },
    ])
    if (choice !== 'enable' && choice !== 'localOnly') return
    // setLan 自己会重绑并等到服务重新监听（主进程里有 5s 上限），
    // 这里不要再加一次 restart——那会把刚绑好的端口又拆一遍。
    if (choice === 'enable') await service.setLan(true)
  }
  const created = await service.createSharePath(target)
  if (!created) return
  showShareToast(created.url, created.path, !service.lan)
  void copyShareUrl()
}

function shareCurrentDoc(): void {
  const ref = activeRef.value
  if (!ref) {
    store.setError(t('error.noDocToShare'))
    return
  }
  void sharePath(ref.absolutePath)
}

/**
 * 当前文档所属的分享（未分享时为 null）。
 *
 * 判定规则在 `lib/share-match.ts`：文件分享命中本身、目录分享覆盖祖先目录
 * 都算「已分享」——后者意味着这篇文档确实能通过那个链接被访问到。
 */
const currentDocShare = computed(() => {
  const ref = activeRef.value
  if (!ref) return null
  const hit = findShareForDoc(service.shares, ref.absolutePath)
  if (!hit) return null
  return { id: hit.share.id, url: hit.share.url, kind: hit.share.kind }
})

/**
 * 取消当前文档的分享。
 *
 * 目录分享要单独确认：撤销它会让**整片内容**都不再可访问，而用户点的位置是
 * 「这一篇文档」，措辞必须说清楚影响面，否则撤销完才发现同事全都打不开了。
 */
async function unshareCurrentDoc(id: string): Promise<void> {
  const share = service.shares.find(item => item.id === id)
  if (!share) return
  if (share.kind === 'dir') {
    const choice = await askConfirm(t('share.stopDirTitle'), t('share.stopDirMessage'), [
      { id: 'stop', label: t('share.stopDirConfirm'), tone: 'danger' },
    ])
    if (choice !== 'stop') return
  }
  await service.removeShare(id)
  // toast 里的链接属于刚取消的那条，留着只会让人以为还能打开
  if (shareToast.value?.url === share.url) shareToast.value = null
}

function copySharedLink(url: string): void {
  void service.copy(url)
}

function shareWorkspace(id: string): void {
  const workspace = store.workspaces.find(item => item.id === id)
  if (!workspace) return
  void sharePath(workspace.root)
}

/* ---------- 标签历史（Alt+←/→） ---------- */

async function stepHistory(delta: number): Promise<void> {
  const tabId = tabs.activeId
  if (!tabId || !activeTab.value) return
  rememberReadingPosition()
  const next = tabs.step(tabId, delta)
  if (!next) return
  docMode.value = 'read'
  await ensureDocLoaded(next)
  await nextTick()
  applyRecordedPosition(next)
}

/* ---------- 关闭标签 ---------- */

/** 关闭标签：脏标签先问；取消返回 false */
async function closeTab(id: string): Promise<boolean> {
  const tab = tabs.tabs.find(item => item.id === id)
  if (!tab) return false
  const ref = tabs.currentDocOf(id)
  const isDirty = ref ? documents.isDirty(ref.absolutePath) : false
  if (isDirty && ref) {
    const choice = await askConfirm(
      t('confirm.closeDirtyTitle'),
      t('confirm.closeDirtyMessage', { name: ref.title }),
      [
        { id: 'save', label: t('confirm.save'), tone: 'primary' },
        { id: 'discard', label: t('confirm.discard'), tone: 'danger' },
      ],
    )
    if (!choice || choice === 'cancel') return false
    if (choice === 'save') {
      // 只有在编辑态才有编辑器实例；不在编辑态也允许保存缓冲区（直接写盘）
      if (id === tabs.activeId && editorRef.value) {
        await editorRef.value.save()
        if (documents.isDirty(ref.absolutePath)) return false
      } else {
        const record = documents.get(ref.absolutePath)
        if (record) {
          const result = await window.docvi.docWrite({
            absolutePath: record.absolutePath,
            text: record.text,
            baseMtime: record.mtime,
          })
          if (!result.ok || result.data.status === 'conflict') {
            store.setError(t('error.saveBeforeClose'))
            return false
          }
          documents.markSaved(record.absolutePath, {
            mtime: result.data.mtime,
            size: result.data.size,
            text: record.text,
          })
          await window.docvi.draftClear(record.absolutePath)
        }
      }
    }
  }
  const closingActive = tabs.activeId === id
  tabs.close(id)
  /*
   * 标签关掉就释放它的编辑器状态（撤销栈）与锚点（若还有其它标签引用同一文件则保留）。
   * 不释放的话，同一篇文档在本次会话里反复开关会持续堆 EditorState——每个都
   * 含完整 history，长会话下是实打实的内存泄漏；而且重新打开时旧撤销栈还会
   * 复活，用户按 Ctrl+Z 会撤到「上次关闭前」的内容，看起来像文件被改了。
   */
  if (ref) {
    const stillReferenced = tabs.tabs.some(item =>
      item.history.some(entry => sameDocumentPath(entry.absolutePath, ref.absolutePath)),
    )
    if (!stillReferenced) {
      forgetDocument(handoff, ref.absolutePath)
      touched()
    }
  }
  if (closingActive) {
    await afterTabActivated()
  }
  return true
}

async function closeOthers(tabId: string): Promise<void> {
  const victims = tabs.tabs.filter(tab => tab.id !== tabId)
  for (const tab of victims) {
    if (!tabs.tabs.some(item => item.id === tab.id)) continue
    const ok = await closeTab(tab.id)
    if (!ok) return
  }
}

async function closeRight(tabId: string): Promise<void> {
  const index = tabs.tabs.findIndex(tab => tab.id === tabId)
  if (index < 0) return
  const victims = tabs.tabs.filter((_tab, at) => at > index)
  for (const tab of victims) {
    if (!tabs.tabs.some(item => item.id === tab.id)) continue
    const ok = await closeTab(tab.id)
    if (!ok) return
  }
}

/**
 * 关闭全部标签页。
 *
 * 逐个走 closeTab：脏标签会弹「保存 / 丢弃 / 取消」，用户取消时立刻停手——
 * 批量关闭最怕「问了第一个说不，后面还是被关掉」。
 */
async function closeAllTabs(): Promise<void> {
  const victims = [...tabs.tabs]
  for (const tab of victims) {
    // 每关一个都要重新取一次：closeTab 会改数组，闭包里的旧引用会失效
    if (!tabs.tabs.some(item => item.id === tab.id)) continue
    const ok = await closeTab(tab.id)
    if (!ok) return
  }
}

/**
 * 复制标签页（当前文档）。
 *
 * 不是「复制标签这个壳」，而是「再开一个指向同一篇文档的标签」：同一篇文档
 * 可以开两个标签、各自停在不同位置——比价两处上下文时这是最直接的用法。
 * 文档缓冲区按绝对路径共享（见 documents store），所以不会有两份内容。
 */
async function copyTab(tabId: string): Promise<void> {
  const tab = tabs.tabs.find(item => item.id === tabId)
  if (!tab) return
  const ref = tabs.currentDocOf(tabId)

  if (!ref) {
    // 页面型标签（设置 / 插件）与空工作区标签：单例语义不允许复制，直接激活
    docMode.value = 'read'
    tabs.activate(tabId)
    return
  }
  if (!tab.workspaceId) {
    // 单文件标签：按绝对路径重开一个（不用 workspace 路径，它可能已不在库内）
    rememberReadingPosition()
    const result = tabs.openFile({ absolutePath: ref.absolutePath, title: ref.title })
    if (!result.tab) {
      store.setError(result.rejected ?? t('error.tabLimit'))
      return
    }
    docMode.value = 'read'
    await ensureDocLoaded(tabs.currentDocOf(result.tab.id) as DocRef)
    return
  }
  // 工作区文档：复用 navigateInTab 的新标签分支，历史与展开状态一并带上
  await navigateInTab(tabId, ref.relPath, true)
}

/** 标签被拖动排序后落地 */
function onTabReorder(fromId: string, toId: string | null): void {
  tabs.reorder(fromId, toId)
}

/* ---------- Ctrl+Tab 浮层（WebStorm 手感） ---------- */

const switcher = ref<{ open: boolean; cursor: number }>({ open: false, cursor: 0 })
const switcherItems = computed(() => tabs.mruTabs)

/** 打开浮层：初始选中「上一次用的标签」= MRU 第二项（因为当前标签在 MRU 首位） */
function openSwitcher(): void {
  const items = switcherItems.value
  if (items.length < 2) {
    // 只有一个候选标签时没有"切换"可言：仍在两个标签之间来回
    switcher.value = { open: items.length === 1, cursor: 0 }
    return
  }
  switcher.value = { open: true, cursor: 1 }
}

function cycleSwitcher(delta: number): void {
  const items = switcherItems.value
  if (!switcher.value.open) {
    openSwitcher()
    return
  }
  if (!items.length) return
  switcher.value = {
    open: true,
    cursor: (switcher.value.cursor + delta + items.length) % items.length,
  }
}

async function commitSwitcher(): Promise<void> {
  if (!switcher.value.open) return
  const target = switcherItems.value[switcher.value.cursor]
  switcher.value = { open: false, cursor: 0 }
  if (target) await activateTab(target.id)
}

function cancelSwitcher(): void {
  switcher.value = { open: false, cursor: 0 }
}

/* ---------- 保存回调 ---------- */

/**
 * 正文壳已插入 DOM：抢在异步渲染（高亮 / 图表）之前把阅读位置放好。
 *
 * 为什么需要这个早于 onRendered 的落位：ReaderView 插入 DOM 之后还要
 * await 两次动态导入，那一刻已经让出事件循环、浏览器把「顶部」画到屏幕上了。
 * 等 rendered 再恢复，用户看到的就是「先回顶、再闪回原处」。
 *
 * 这里只按**已测量的 DOM** 定位，高亮 / 图表跑完还会由 onRendered 校正一次
 * （图表展开会改变高度）。两次都要保留，不是重复。
 */
function onContentReady(payload: { path: string }): void {
  const tab = activeTab.value
  const ref = activeRef.value
  if (!tab || !ref) return
  if (payload.path !== currentDoc.value?.path) return
  const reader = readerRef.value
  if (!reader) return

  // 视图切换带过来的锚点最准（用户正在看的那一段必须还在视野里）
  const anchor = peekAnchor(handoff, ref.absolutePath)
  if (anchor !== null && reader.scrollToSourceLine(anchor)) {
    logPosition({
      via: 'content-ready-anchor',
      topLine: anchor,
      path: payload.path,
      refPath: ref.absolutePath,
    })
    return
  }
  applyRecordedPosition(ref, true)
  logPosition({ via: 'content-ready', path: payload.path, after: Math.round(reader.getScroll()) })
}

function onRendered(payload: { path: string; title: string }): void {
  const tab = activeTab.value
  const ref = activeRef.value
  /*
   * 视图切换的埋点收尾。放在这里而不是 setDocMode 里：正文什么时候真的
   * 出现在屏幕上，只有渲染完成回调知道。取完即清——onRendered 会因高亮 /
   * Mermaid / 组件挂载被多次触发，不清会把同一个计时结束好几次。
   */
  const finishSwitch = pendingSwitchTimer
  pendingSwitchTimer = null
  finishSwitch?.()
  logPosition({
    via: 'rendered',
    hasReader: Boolean(readerRef.value),
    path: payload.path,
  })
  if (!tab || !ref) return
  if (payload.title) tabs.setDocTitle(tab.id, payload.title)
  /*
   * 三种恢复来源，优先级分明：
   *  1. 刚切过视图 → 按源行落位（用户「正在看的内容」必须还在视野里）；
   *  2. 否则按标签记忆的源行（切标签回来，排版可能已变）；
   *  3. 最后才退到像素值（文档没有 data-source-line 时的兜底）。
   * 锚点在 takeAnchor 里取完即清：渲染完毕会触发多次（高亮 / Mermaid / 组件
   * 挂载各一次），留着会被重放成「页面老是弹回原处」。
   */
  const anchor = takeAnchor(handoff, ref.absolutePath)
  if (anchor !== null && readerRef.value?.scrollToSourceLine(anchor)) return
  applyRecordedPosition(ref)
  logPosition({ via: 'rendered-done', scrollY: Math.round(readerRef.value?.getScroll() ?? -1) })
}

/** 保存成功：标签标题按新正文的首个 H1 更新（其它状态在文档模型里已同步） */
function onEditorSaved(payload: { text: string }): void {
  const tab = activeTab.value
  if (!tab) return
  /*
   * 保存后作废该文档的编辑器快照（含撤销栈）。
   *
   * 快照里的撤销栈记着「保存前」的步骤：留着它，用户切走再回来按 Ctrl+Z 会撤回
   * 已落盘的内容，脏标记又从「已保存」跳回「未保存」——正是用户报的
   * 「切视图后有时变回未保存」。
   */
  const path = activeRef.value?.absolutePath
  if (path) {
    invalidateState(handoff, path)
    touched()
  }
  // ⚠️ 必须是 `\s`：写成 `s` 会匹配「#sss…」这种字面量，永远取不到真标题
  const h1 = /^#\s+(.+)$/m.exec(payload.text)?.[1]?.trim()
  if (h1) tabs.setDocTitle(tab.id, h1)
}

/** 记住编辑器状态（含撤销栈）：切视图后再进来，Ctrl+Z 仍然生效 */
function rememberEditorState(payload: { absolutePath: string; state: unknown }): void {
  rememberState(handoff, payload?.absolutePath ?? '', payload?.state ?? null)
  touched()
}

/** 编辑器已按锚点落位：清掉锚点，避免下一次普通渲染再被拽回原处 */
function consumeAnchor(): void {
  takeAnchor(handoff, activeRef.value?.absolutePath ?? '')
  touched()
}

/**
 * 切换阅读 / 实时预览 / 源码 / 分屏。
 *
 * 编辑器实例只存在于编辑态；回到阅读时缓冲区由文档模型持有，所以
 * 「编辑 → 阅读」看到的是未保存的最新内容，而不是磁盘版本。
 *
 * 两件必须一起做的事（都关于「切视图不该丢东西」）：
 *  1. **保住阅读位置**：切换前记下视口顶部的源行，切换后在新视图里落到同一行。
 *     用源行不用像素——两个视图的排版高度完全不同，像素搬过去必然偏。
 *  2. **保住撤销栈**：编辑态销毁前把 `EditorState` 存起来，下次进编辑态带回去。
 *     丢了它，用户切一下视图就再也撤不回未保存的改动。
 */
function setDocMode(mode: DocMode): void {
  if (docMode.value === mode) return
  const from = docMode.value
  // 动手改就固定：预览标签是「只是看一眼」的临时态，一编辑就该留在标签条上
  if (mode !== 'read' && tabs.activeId) tabs.pin(tabs.activeId)
  /*
   * 埋点：只在开关打开时计时（startPerfTimer 在关闭时返回空函数，零开销）。
   * 这条记录的判据是「切完到正文/编辑器落地」——比 longtask 更贴近
   * 用户感知的「点了没反应」。
   */
  const doneSwitch = startPerfTimer('switch', `switch:${from}->${mode}`)

  /*
   * 记锚点：从阅读态切走时读阅读视图的顶部源行；从编辑态切走时读编辑器。
   * 分屏的左栏是源码编辑器、右侧是阅读视图——从分屏切出时以左侧（源码）为准，
   * 因为用户的重心通常在正在编辑的那一侧。
   */
  const position =
    from === 'read'
      ? {
          topLine: readerRef.value?.getTopLine() ?? -1,
          scrollTop: readerRef.value?.getScroll() ?? 0,
        }
      : {
          topLine: editorRef.value?.getTopLine() ?? 0,
          scrollTop: editorRef.value?.getScroll() ?? 0,
        }
  leaveView(handoff, activeRef.value?.absolutePath ?? '', position)
  touched()

  // 编辑态 → 任何视图：先把状态快照留下（含撤销栈），供下次进编辑态复用
  if (from !== 'read' && activeRef.value) {
    rememberState(handoff, activeRef.value.absolutePath, editorRef.value?.getState() ?? null)
    touched()
  }

  docMode.value = mode

  if (mode === 'read') {
    /*
     * 阅读视图要等正文渲染完成（高度稳定）才落位，由 onRendered 消费锚点。
     * 埋点的收尾也交给它——在那里结束计时才能覆盖「正文真的出来了」的时长，
     * 而不是只量到「Vue 把组件换掉了」。
     */
    pendingSwitchTimer = doneSwitch
    return
  }
  void nextTick(() => {
    editorRef.value?.focus()
    /*
     * 编辑器在挂载时已经按 anchor 落过一次位（prop 读的是同一个值）。
     * 这里不再消费锚点——`takeAnchor` 只留给阅读侧；编辑器侧重复消费会把
     * 阅读视图下一次正常渲染的锚点也清掉。
     */
    doneSwitch()
  })
}

/* ---------- 文件操作（目录树右键 / 工具条） ---------- */

/**
 * 剪贴板：只存「哪个工作区的哪一条」，不存内容。
 *
 * 为什么不用系统剪贴板：剪切 / 粘贴的语义是**移动**同一个文件，用系统剪贴板
 * 粘贴文本会把整篇文档塞进去；而跨工作区粘贴不该被允许（两边路径根不同，
 * 复制过去等于往别人的仓库里写）。所以这是应用内的一个引用，只在同工作区内有效。
 */
const clipboard = ref<{ workspaceId: string; paths: string[]; mode: 'cut' | 'copy' } | null>(null)

const promptState = ref<{
  open: boolean
  title: string
  label: string
  initial: string
  confirmLabel: string
  suffix?: string
  onConfirm: ((value: string) => void) | null
}>({ open: false, title: '', label: '', initial: '', confirmLabel: '', onConfirm: null })

function askName(options: {
  title: string
  label: string
  initial: string
  confirmLabel: string
  suffix?: string
  onConfirm: (value: string) => void
}): void {
  promptState.value = { open: true, ...options }
}

function closePrompt(): void {
  promptState.value = { ...promptState.value, open: false, onConfirm: null }
}

function confirmPrompt(value: string): void {
  const run = promptState.value.onConfirm
  closePrompt()
  run?.(value)
}

/**
 * 当前工作区 id：树操作只在这个工作区内生效。
 *
 * 取左栏正在显示的那个工作区，**不是**当前标签所属的：用户可以把左栏切到 B
 * 而继续看着 A 的文档，此时树上的新建 / 重命名 / 删除 / 拖拽都必须落在 B 上。
 */
function treeWorkspaceId(): string | null {
  return store.activeWorkspaceId
}

/** 把一组目录并进当前工作表区的展开集合（已展开的不动） */
function expandDirs(dirs: string[]): void {
  store.expandTreePaths(dirs)
}

/**
 * 新建：文件或目录。
 *
 * 新建完直接打开文件——用户建一个空文档的目的就是写它，让他再去树里点一次
 * 是多余的步骤。目录建完展开它自己：空目录现在会进树（此前被扫描器剔除，
 * 「创建成功但看不见」），铺开让用户立刻确认它就在那里。
 */
function newEntry(kind: 'file' | 'dir', dirRelPath = ''): void {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId) return
  askName({
    title: kind === 'file' ? t('tree.newFile') : t('tree.newDir'),
    label: t('dialog.name'),
    initial: '',
    confirmLabel: t('dialog.create'),
    suffix: kind === 'file' ? '.md' : undefined,
    onConfirm: async value => {
      const relPath = await store.createEntry(workspaceId, dirRelPath, value, kind)
      if (!relPath) return
      if (kind === 'dir') {
        expandDirs([...ancestorDirs(relPath), relPath])
        return
      }
      // 展开到新文件所在目录，否则它会出现折叠着的父目录里、看不见
      expandDirs(ancestorDirs(relPath))
      // 新建是显式动作，直接固定成正式标签（预览标签会被下一次单击替换掉）
      await openDoc(relPath, true)
    },
  })
}

/** 文件或目录重命名 / 移动后，同步更新所有标签历史、已打开缓冲区与视图切换状态 */
function syncPathMoved(workspaceId: string, fromRel: string, toRel: string): void {
  tabs.replacePath(workspaceId, fromRel, toRel)
  const entry = store.workspaces.find(item => item.id === workspaceId)
  if (!entry) return
  const root = entry.root.replaceAll('\\', '/').replace(/\/+$/, '')
  const oldAbs = `${root}/${fromRel.replaceAll('\\', '/')}`
  const newAbs = `${root}/${toRel.replaceAll('\\', '/')}`
  documents.move(oldAbs, newAbs, toRel, baseNameOf(toRel).replace(/\.md$/i, ''))
  renameDocument(handoff, oldAbs, newAbs)
  touched()
}

/** 重命名：改名后如果这个文件正开着，把标签、缓冲区与视图交接里的路径也一起换掉 */
async function renameEntry(relPath: string): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId) return
  askName({
    title: t('tree.rename'),
    label: t('dialog.renameLabel'),
    initial: baseNameOf(relPath),
    confirmLabel: t('dialog.rename'),
    onConfirm: async value => {
      const nextPath = await store.renameEntry(workspaceId, relPath, value)
      if (!nextPath) return
      syncPathMoved(workspaceId, relPath, nextPath)
      await reloadAfterMove(workspaceId, nextPath)
    },
  })
}

/** 移动/复制/粘贴后，若目标正被打开则重新载入 */
async function reloadAfterMove(workspaceId: string, relPath: string): Promise<void> {
  const entry = store.workspaces.find(item => item.id === workspaceId)
  if (!entry) return
  const root = entry.root.replaceAll('\\', '/').replace(/\/+$/, '')
  const absolute = `${root}/${relPath.replaceAll('\\', '/')}`
  if (!documents.get(absolute)) return
  const payload = await store.readDoc(workspaceId, relPath)
  if (payload) documents.load(payload)
}

/**
 * 剪切 / 复制到应用内剪贴板。
 *
 * 不立即动文件：剪切只记录意图，真正移动发生在粘贴时——「剪切后反悔」
 * 只要粘贴到原处即可，不会留下「已经删了但没粘」的危险窗口。
 * 批量选中后这里一次记录多项，粘贴时逐条执行。
 */
function clipEntry(mode: 'cut' | 'copy', paths: string[]): void {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId || !paths.length) return
  clipboard.value = { workspaceId, paths: [...paths], mode }
  showNotice(mode === 'cut' ? t('tree.cutHint') : t('tree.copyHint'), null, 2200)
}

/** 粘贴到某目录：剪切走 move，复制走 copy；逐条执行，失败的跳过并计数 */
async function pasteInto(dirRelPath: string): Promise<void> {
  const clip = clipboard.value
  if (!clip) return
  const workspaceId = treeWorkspaceId()
  if (!workspaceId || workspaceId !== clip.workspaceId) {
    store.setError(t('tree.crossWorkspace'))
    return
  }
  let pasted = 0
  let failed = 0
  let lastName = ''
  for (const path of clip.paths) {
    const result =
      clip.mode === 'cut'
        ? await store.moveEntry(workspaceId, path, dirRelPath)
        : await store.copyEntry(workspaceId, path, dirRelPath)
    if (!result) {
      failed += 1
      continue
    }
    pasted += 1
    lastName = baseNameOf(result)
    if (clip.mode === 'cut') syncPathMoved(workspaceId, path, result)
    await reloadAfterMove(workspaceId, result)
  }
  if (clip.mode === 'cut') clipboard.value = null
  expandDirs(ancestorDirs(dirRelPath))
  if (!pasted) return
  showNotice(
    failed
      ? t('tree.pastedPartial', { done: pasted, failed })
      : pasted === 1
        ? t('tree.pasted', { name: lastName })
        : t('tree.pastedMany', { count: pasted }),
    null,
    2200,
  )
}

/** 删除：进回收站，先问一句（文档是用户手写的内容）；批量选中一次删多项 */
async function trashEntries(paths: string[]): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId || !paths.length) return
  const message =
    paths.length === 1
      ? t('tree.trashMessage', { name: baseNameOf(paths[0] ?? '') })
      : t('tree.trashManyMessage', { count: paths.length })
  const choice = await askConfirm(t('tree.trashTitle'), message, [
    { id: 'trash', label: t('tree.trash'), tone: 'danger' },
  ])
  if (choice !== 'trash') return
  let removed = 0
  let lastName = ''
  for (const path of paths) {
    const ok = await store.trashEntry(workspaceId, path)
    if (!ok) continue
    tabs.dropPath(workspaceId, path)
    removed += 1
    lastName = baseNameOf(path)
  }
  if (!removed) return
  showNotice(
    removed === 1
      ? t('tree.trashed', { name: lastName })
      : t('tree.trashedMany', { count: removed }),
    null,
    2200,
  )
}

/** 目录树右键菜单的总入口（paths = 选区内整组或右键的单行） */
function onTreeFsAction(action: TreeFsAction, paths: string[], dir: string): void {
  if (action === 'newFile') newEntry('file', dir)
  else if (action === 'newDir') newEntry('dir', dir)
  else if (action === 'rename') {
    if (paths[0]) void renameEntry(paths[0])
  } else if (action === 'cut') clipEntry('cut', paths)
  else if (action === 'copy') clipEntry('copy', paths)
  else if (action === 'paste') void pasteInto(dir)
  else if (action === 'trash') void trashEntries(paths)
  else if (action === 'copyAbsolutePath') void copyAbsolutePaths(paths)
  else if (action === 'revealInFolder') void revealInFolder(paths[0] ?? '')
  else if (action === 'copyFile') void copyFilesToSystemClipboard('copy', paths)
  else if (action === 'cutFile') void copyFilesToSystemClipboard('cut', paths)
}

/**
 * 复制绝对路径。
 *
 * 与菜单里「复制相对路径」的分工：相对路径用来写进 md（站内链接），绝对路径
 * 用来贴给别的程序 / 同事（能直接在资源管理器或终端里用）。多条时按行拼接，
 * 与「复制相对路径」保持同一形态。
 */
async function copyAbsolutePaths(paths: string[]): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId || !paths.length) return
  const root = store.workspaces.find(item => item.id === workspaceId)?.root
  if (!root) return
  /*
   * 拼绝对路径时只做字符串归一（去掉 root 末尾分隔符 + 统一分隔符），
   * 不引入 node 的 path 模块——渲染层不允许依赖 `node:*`，边界脚本会拦。
   * root 由主进程保证是平台原生形态，relPath 统一正斜杠。
   */
  const base = root.replace(/[\\/]+$/, '')
  const absolute = paths.map(path => `${base}/${path.replaceAll('\\', '/')}`)
  try {
    await navigator.clipboard.writeText(absolute.join('\n'))
    showNotice(t('tree.copyHint'), null, 2200)
  } catch {
    store.setError(t('error.clipboard'))
  }
}

/** 在系统文件管理器里定位一项（目录打开它，文件选中它） */
async function revealInFolderFor(workspaceId: string, relPath: string): Promise<void> {
  if (!workspaceId || !relPath) return
  const result = await window.docvi.fsRevealInFolder(workspaceId, relPath)
  if (!result.ok) store.setError(result.error.message)
}

/** 树菜单入口：目标工作区取当前树所属 */
function revealInFolder(relPath: string): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId) return Promise.resolve()
  return revealInFolderFor(workspaceId, relPath)
}

/**
 * 把条目写进**系统剪贴板**，供粘贴到微信 / 资源管理器等外部应用。
 *
 * 同时写一份到应用内剪贴板：用户复制后在树里按 Ctrl+V 也应能粘贴——两条路径
 * 都成立才符合直觉。
 *
 * 系统剪贴板那一侧不区分 copy / cut（`text/uri-list` 不带该语义），所以外部应用
 * 粘贴永远是「复制一份」；应用内的剪切状态只影响树内粘贴。这是实现约束下的
 * 诚实行为——菜单上「剪切文件」给的是同样的文件引用，粘贴到外部不会移动源文件。
 */
async function copyFilesToSystemClipboardFor(
  workspaceId: string,
  paths: string[],
  mode: 'copy' | 'cut',
): Promise<void> {
  if (!workspaceId || !paths.length) return
  const result = await window.docvi.fsCopyToClipboard(workspaceId, paths)
  if (!result.ok) {
    store.setError(result.error.message)
    return
  }
  // 应用内也记上，Ctrl+V 在树里仍然可用（这里保留 cut 语义）
  clipboard.value = { workspaceId, paths: [...paths], mode }
  showNotice(mode === 'cut' ? t('tree.cutHint') : t('tree.copyHint'), null, 2200)
}

/** 树菜单入口：目标工作区取当前树所属 */
function copyFilesToSystemClipboard(mode: 'copy' | 'cut', paths: string[]): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId) return Promise.resolve()
  return copyFilesToSystemClipboardFor(workspaceId, paths, mode)
}

/* ---------- 树：批量选中与拖拽移动 ---------- */

/** 批量选中的路径集合（树的操作现场；DocTree 负责算 Shift 范围） */
const treeSelection = ref<string[]>([])
/** 「定位当前文档」的滚动信号：路径没变时 DocTree 的 watch 不触发，用递增数驱动 */
const revealTick = ref(0)

// 左栏切了工作区：树换了，选区必然失效
watch(
  () => store.activeWorkspaceId,
  () => {
    treeSelection.value = []
  },
)

// 树刷新（含磁盘 watcher 推送）：挑出已经不存在的路径，别让选区挂着幽灵条目
watch(
  () => store.tree,
  tree => {
    if (!treeSelection.value.length) return
    const alive = new Set<string>()
    const walk = (nodes: TreeNode[]): void => {
      for (const node of nodes) {
        alive.add(node.path)
        walk(node.children ?? [])
      }
    }
    walk(tree)
    const next = treeSelection.value.filter(path => alive.has(path))
    if (next.length !== treeSelection.value.length) treeSelection.value = next
  },
)

/** 定位当前文档：展开祖先 + 滚动到行（全部收起后找回自己在哪） */
function revealActive(): void {
  const relPath = activeRef.value?.relPath
  if (!relPath) return
  revealInTree(relPath)
  revealTick.value += 1
}

/** 展开所选：把选中节点的祖先与整棵子树铺开 */
function expandChecked(): void {
  if (!treeSelection.value.length) return
  expandDirs(collectExpandPaths(store.tree, treeSelection.value))
}

/** 全部收起：顶层行保留，其余折叠（配合「定位当前文档」随时找回） */
function collapseAll(): void {
  store.collapseTree()
}

/** 当前工作区的目录树排序方式（缺省 manual，与主进程口径一致） */
const treeSortMode = computed<TreeSortMode>(() => store.activeWorkspace?.treeSort ?? 'manual')

/**
 * 标题栏「文件」菜单（仅 Windows/Linux）。
 *
 * 为什么需要它：这两个平台没有原生应用菜单条（主进程的 `installApplicationMenu`
 * 只对 macOS 生效），左上角原本只有品牌标记。「添加文档目录」于是只剩命令面板
 * 一条路——而用户的肌肉记忆是去左上角找「文件 / 打开文件夹」，找不到就以为
 * 这个应用不能打开别的目录。
 *
 * 菜单项与 macOS 原生「文件」菜单保持一致，不另起一套命名。
 */
const fileMenu = ref({ open: false, x: 0, y: 0 })
/** TitleBar 暴露出来的按钮元素：既用来量位置，也告诉菜单「点它不算点外部」 */
const fileMenuAnchor = ref<{ fileButton: HTMLElement | null } | null>(null)
const fileMenuButton = computed(() => fileMenuAnchor.value?.fileButton ?? null)

function toggleFileMenu(): void {
  if (fileMenu.value.open) {
    fileMenu.value = { ...fileMenu.value, open: false }
    return
  }
  const rect = fileMenuButton.value?.getBoundingClientRect()
  if (!rect) return
  fileMenu.value = { open: true, x: rect.left, y: rect.bottom + 4 }
}

const fileMenuItems = computed<MenuItem[]>(() => [
  { id: 'addFolder', label: t('cmd.openFolder') },
  { id: 'openFile', label: t('cmd.openFile'), hint: `${MOD_LABEL}+O` },
  {
    id: 'switchWorkspace',
    label: t('cmd.switchWorkspace'),
    hint: `${MOD_LABEL}+1`,
    separatorBefore: true,
  },
])

function onFileMenuSelect(id: string): void {
  fileMenu.value = { ...fileMenu.value, open: false }
  if (id === 'addFolder') void addWorkspace()
  else if (id === 'openFile') void openFileDialog()
  else if (id === 'switchWorkspace') openWorkspaceDialog()
}

/**
 * 排序下拉面板的位置。
 *
 * 为什么不做「点一下直接翻转」：只有两个选项时翻转勉强够用，但用户看不出
 * 「当前到底是哪种」——按钮图标只是个模糊提示。面板把两个选项和勾选态一起
 * 摆出来，当前状态是**读出来的**而不是**推断出来的**。
 *
 * 面板挂在按钮正下方（贴底边时 ContextMenu 会自动翻到上方）。
 */
const treeSortMenu = ref({ open: false, x: 0, y: 0 })
/** 触发按钮：既用来量位置，也告诉菜单「点它不算点外部」 */
const treeSortButton = ref<HTMLElement | null>(null)

function toggleTreeSortMenu(): void {
  if (treeSortMenu.value.open) {
    treeSortMenu.value = { ...treeSortMenu.value, open: false }
    return
  }
  const rect = treeSortButton.value?.getBoundingClientRect()
  if (!rect) return
  treeSortMenu.value = { open: true, x: rect.left, y: rect.bottom + 4 }
}

const treeSortMenuItems = computed<MenuItem[]>(() =>
  (
    [
      { id: 'manual', label: t('tree.sortManual'), hint: t('tree.sortManualHint') },
      { id: 'mtime', label: t('tree.sortMtime'), hint: t('tree.sortMtimeHint') },
    ] as const
  ).map(item => ({ ...item, checked: treeSortMode.value === item.id })),
)

/**
 * 应用排序方式：写回工作区偏好后重扫。
 *
 * 树是主进程扫出来的（顺序也在那边定），所以不能只在前端重排——重扫一次
 * 让「磁盘上看到什么」与「界面呈现什么」始终是同一条链路。
 * 选中的就是当前方式时不写盘也不重扫：菜单点一下不该产生无意义的 IO。
 */
async function applyTreeSort(mode: TreeSortMode): Promise<void> {
  const workspace = store.activeWorkspace
  if (!workspace || workspace.treeSort === mode) return
  const result = await window.docvi.workspaceSetTreeSort(workspace.id, mode)
  if (!result.ok) {
    store.error = result.error.message
    return
  }
  store.applyWorkspace(result.data)
  await store.loadTree(workspace.id, { quiet: true })
}

/** 菜单回传的是字符串 id；只有两种取值，收敛在这里做一次类型判定 */
function onTreeSortSelect(id: string): void {
  if (id === 'manual' || id === 'mtime') void applyTreeSort(id)
}

/**
 * 拖拽落定：先确认再动——拖拽易误触，松手即移动会把「手滑」变成既成事实。
 * 落到自身子孙 / 原地的项已被过滤（静默跳过，不是失败）；主进程 moveEntry
 * 还有环防御与重名兜底，失败项计入汇总提示。
 */
async function onTreeMove(paths: string[], targetDir: string): Promise<void> {
  const workspaceId = treeWorkspaceId()
  if (!workspaceId) return
  const { move } = filterMoveTargets(paths, targetDir)
  if (!move.length) return
  const targetName = targetDir ? baseNameOf(targetDir) : (activeScopeLabel.value ?? '')
  const message =
    move.length === 1
      ? t('tree.moveMessageOne', { name: baseNameOf(move[0] ?? ''), target: targetName })
      : t('tree.moveMessageMany', { count: move.length, target: targetName })
  const choice = await askConfirm(t('tree.moveTitle'), message, [
    { id: 'move', label: t('tree.moveConfirm'), tone: 'primary' },
  ])
  if (choice !== 'move') return
  let done = 0
  let failed = 0
  let lastName = ''
  for (const path of move) {
    const result = await store.moveEntry(workspaceId, path, targetDir)
    if (!result) {
      failed += 1
      continue
    }
    done += 1
    lastName = baseNameOf(result)
    syncPathMoved(workspaceId, path, result)
    await reloadAfterMove(workspaceId, result)
  }
  // 目标目录若是折叠的，移进去的东西看不见
  expandDirs([...ancestorDirs(targetDir), ...(targetDir ? [targetDir] : [])])
  if (!done) return
  showNotice(
    failed
      ? t('tree.movePartial', { done, failed })
      : done === 1
        ? t('tree.movedOne', { name: lastName })
        : t('tree.movedMany', { count: done }),
    null,
    2200,
  )
}

/* ---------- 分屏：分隔条拖动 ---------- */

/**
 * 拖动分隔条改左右比例。
 *
 * 用指针捕获（setPointerCapture）而不是窗口级 mousemove：指针移出窗口、
 * 或者中途经过 iframe 时事件不会丢，松手也一定能收到 pointerup。
 */
function startSplitDrag(event: PointerEvent): void {
  const handle = event.currentTarget as HTMLElement
  const container = handle.parentElement
  if (!container) return
  handle.setPointerCapture(event.pointerId)
  const rect = container.getBoundingClientRect()
  const onMove = (move: PointerEvent): void => {
    const ratio = (move.clientX - rect.left) / rect.width
    // 两侧各留三成：再窄就既读不了源码也看不全渲染结果
    splitRatio.value = Math.min(0.7, Math.max(0.3, ratio))
  }
  const onUp = (): void => {
    handle.removeEventListener('pointermove', onMove)
    handle.removeEventListener('pointerup', onUp)
    handle.removeEventListener('pointercancel', onUp)
  }
  handle.addEventListener('pointermove', onMove)
  handle.addEventListener('pointerup', onUp)
  handle.addEventListener('pointercancel', onUp)
}

/**
 * 分屏滚动同步：左侧源码是基准，右侧预览跟随。
 *
 * 方向只有一个（源码 → 预览）。反向会让打字时打架：用户在左侧输入、光标
 * 下移，若右侧滚动也回写左侧，光标会跟着跳。右侧仍可手动滚（看后面长什么样），
 * 下一次左侧滚动就重新对齐。
 *
 * 用比例而不是像素：两侧内容高度差很大（源码里一个块可能只有一行，渲染后
 * 是几十行表格），像素对齐会越滚越偏。
 */
const viewerRef = ref<InstanceType<typeof ReaderView> | null>(null)

function onEditorScrolled(payload: { topLine: number; ratio: number }): void {
  if (docMode.value !== 'split') return
  // 源行优先：两侧内容高度比例不同，百分比同步会随文档变长越滚越偏
  if (viewerRef.value?.scrollToSourceLine(payload.topLine)) return
  viewerRef.value?.scrollToRatio(payload.ratio)
}

/**
 * 分屏右侧渲染完成后：把右侧滚回左侧当前的相对位置。
 *
 * 必须有这一步：右侧重新渲染会把 scrollTop 归零，不补的话每次输入过后
 * 右窗格都会跳回顶部。
 */
function onSplitRendered(): void {
  if (docMode.value !== 'split') return
  const topLine = editorRef.value?.getTopLine() ?? 0
  if (viewerRef.value?.scrollToSourceLine(topLine)) return
  viewerRef.value?.scrollToRatio(editorRef.value?.getScrollRatio() ?? 0)
}

/* ---------- 拖放 ---------- */

async function onDrop(event: DragEvent): Promise<void> {
  // 树内拖拽中途松手在树之外（编辑器等区域）会落到这里：那是移动，不是打开文件
  if (event.dataTransfer?.types.includes(TREE_DND_TYPE)) return
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  const paths = window.docvi.pathsForFiles(files)
  if (!paths.length) {
    store.setError(t('error.dropPath'))
    return
  }
  const markdown = paths.find(path => /\.md$/i.test(path))
  if (markdown) {
    await openStandalone(markdown)
    return
  }
  store.setError(t('error.dropNotMarkdown'))
}

/* ---------- 命令 ---------- */

function registerCommands(): void {
  const list = [
    {
      /*
       * 「切换工作区」而不是「回到工作区首页」：
       *
       * 没有文档库首屏之后，「首页」只剩「当前工作区的落地页」这一种解释，
       * 而那篇文档在树里点一下就到了——为它占一个带 `Ctrl+1` 的顶层命令很浪费。
       * 反过来，「切换工作区」是这里唯一没有键盘通道的高频动作（以前要点左栏
       * 顶部的按钮），把它挂上来才对得起这个位置。
       */
      id: 'workspace.switch',
      title: t('cmd.switchWorkspace'),
      keywords: 'workspace switch 工作区 切换 打开',
      group: t('group.general'),
      hint: `${MOD_LABEL}+1`,
      run: () => openWorkspaceDialog(),
    },
    {
      id: 'file.open',
      title: t('cmd.openFile'),
      keywords: 'open file markdown 文件',
      group: t('group.general'),
      hint: `${MOD_LABEL}+O`,
      run: () => openFileDialog(),
    },
    {
      id: 'workspace.add',
      title: t('cmd.openFolder'),
      keywords: 'workspace folder 工作区 目录 文件夹',
      group: t('group.general'),
      run: () => addWorkspace(),
    },
    {
      id: 'tab.close',
      title: t('tabmenu.close'),
      keywords: 'close tab 关闭 标签',
      group: t('group.tabs'),
      hint: `${MOD_LABEL}+W`,
      run: () => {
        if (tabs.activeId) void closeTab(tabs.activeId)
      },
    },
    {
      id: 'tab.closeOthers',
      title: t('tabmenu.closeOthers'),
      keywords: 'close others 关闭其他',
      group: t('group.tabs'),
      run: () => {
        if (tabs.activeId) void closeOthers(tabs.activeId)
      },
    },
    {
      id: 'tab.closeRight',
      title: t('tabmenu.closeRight'),
      keywords: 'close right 关闭右侧',
      group: t('group.tabs'),
      run: () => {
        if (tabs.activeId) void closeRight(tabs.activeId)
      },
    },
    {
      id: 'tab.copyPath',
      title: t('tabmenu.copyPath'),
      keywords: 'copy path 复制 路径',
      group: t('group.tabs'),
      run: async () => {
        const ref = activeRef.value
        if (!ref) return
        try {
          await navigator.clipboard.writeText(ref.absolutePath)
        } catch {
          store.setError(t('error.clipboard'))
        }
      },
    },
    {
      id: 'tab.next',
      title: t('cmd.nextTab'),
      keywords: 'next tab 下一个标签',
      group: t('group.tabs'),
      hint: `${TAB_MOD_LABEL}+Tab`,
      run: () => openSwitcher(),
    },
    {
      id: 'tab.settings',
      title: t('tabmenu.settings'),
      keywords: 'tab settings 标签页设置',
      group: t('group.tabs'),
      run: () => openSettings('tabs'),
    },
    {
      id: 'nav.back',
      title: t('cmd.back'),
      keywords: 'back history 后退 返回',
      group: t('group.document'),
      hint: 'Alt+←',
      run: () => stepHistory(-1),
    },
    {
      id: 'nav.forward',
      title: t('cmd.forward'),
      keywords: 'forward history 前进',
      group: t('group.document'),
      hint: 'Alt+→',
      run: () => stepHistory(1),
    },
    {
      id: 'view.contentWidth',
      title: t('cmd.toggleContentWidth'),
      keywords: 'width measure full 宽度 收窄 限宽 铺满 版心',
      group: t('group.appearance'),
      hint: `${MOD_LABEL}+Alt+W`,
      run: () => toggleContentWidth(),
    },
    {
      id: 'outline.toggle',
      title: t('cmd.toggleOutline'),
      keywords: 'outline toc 大纲 目录',
      group: t('group.appearance'),
      hint: `${MOD_LABEL}+Alt+B`,
      run: () => {
        if (outlineAvailable.value) showOutline.value = !showOutline.value
      },
    },
    {
      id: 'tree.toggle',
      title: t('cmd.toggleTree'),
      keywords: 'tree sidebar explorer 目录树 侧栏 折叠',
      group: t('group.appearance'),
      hint: `${MOD_LABEL}+B`,
      run: () => {
        if (treeAvailable.value) showTree.value = !showTree.value
      },
    },
    {
      id: 'doc.editLive',
      title: t('cmd.editLive'),
      keywords: 'edit live preview 编辑 实时预览',
      group: t('group.document'),
      hint: `${MOD_LABEL}+E`,
      run: () => setDocMode(docMode.value === 'read' ? 'live' : 'read'),
    },
    {
      id: 'doc.editSource',
      title: t('cmd.editSource'),
      keywords: 'edit source 源码 编辑',
      group: t('group.document'),
      run: () => setDocMode('source'),
    },
    {
      id: 'doc.split',
      title: t('cmd.split'),
      keywords: 'split preview 分屏 预览 并排 side',
      group: t('group.document'),
      hint: `${MOD_LABEL}+\\`,
      run: () => setDocMode(docMode.value === 'split' ? 'read' : 'split'),
    },
    {
      id: 'doc.save',
      title: t('cmd.save'),
      keywords: 'save write 保存',
      group: t('group.document'),
      hint: `${MOD_LABEL}+S`,
      run: () => (editing.value ? editorRef.value?.save() : undefined),
    },
    {
      id: 'doc.reload',
      title: t('cmd.reload'),
      keywords: 'reload refresh disk 刷新 载入 重新加载',
      group: t('group.document'),
      hint: 'F5',
      run: () => void reloadCurrentDoc(),
    },
    {
      id: 'doc.share',
      title: t('cmd.share'),
      keywords: 'share link 分享 链接',
      group: t('group.document'),
      run: () => void shareCurrentDoc(),
    },
    {
      id: 'doc.exportMarkdown',
      title: t('cmd.exportMarkdown'),
      keywords: 'export markdown download 导出 下载 源文件',
      group: t('group.document'),
      run: () => exportDoc('markdown'),
    },
    {
      id: 'doc.exportHtml',
      title: t('cmd.exportHtml'),
      keywords: 'export html webpage 导出 网页',
      group: t('group.document'),
      run: () => exportDoc('html'),
    },
    {
      id: 'doc.exportPdf',
      title: t('cmd.exportPdf'),
      keywords: 'export pdf print 导出 打印',
      group: t('group.document'),
      run: () => exportDoc('pdf'),
    },
    {
      id: 'app.shortcuts',
      title: t('cmd.shortcuts'),
      keywords: 'keys shortcut help 快捷键 帮助',
      group: t('group.help'),
      hint: `${MOD_LABEL}+/`,
      run: () => {
        shortcutsOpen.value = true
      },
    },
    {
      id: 'app.settings',
      title: t('cmd.settings'),
      keywords: 'settings preferences 设置 偏好',
      group: t('group.general'),
      run: () => openSettings('general'),
    },
    {
      id: 'app.about',
      title: t('cmd.about'),
      keywords: 'about version update 关于 版本 更新',
      group: t('group.general'),
      run: () => openSettings('about'),
    },
    {
      id: 'app.plugins',
      title: t('cmd.plugins'),
      keywords: 'plugins extensions 插件 扩展',
      group: t('group.general'),
      run: () => openPlugins(),
    },
    {
      id: 'app.service',
      title: t('cmd.service'),
      keywords: 'mcp service share server 本地服务 分享 状态',
      group: t('group.general'),
      run: () => openSettings('service'),
    },
    {
      id: 'app.mcpCopy',
      title: t('portal.mcpTitle'),
      keywords: 'mcp ai client 接入 复制 地址',
      group: t('group.general'),
      // 端点由本地服务给出（含端口与 /mcp 路径）；服务没起来时提示去设置页，不复制半截地址
      run: async () => {
        if (!service.endpoint) {
          openSettings('service')
          return
        }
        try {
          await navigator.clipboard.writeText(service.endpoint)
          showNotice(t('portal.mcpCopied'))
        } catch {
          store.setError(t('error.clipboard'))
        }
      },
    },
    {
      // 单文件打开（不进工作区）：与 Ctrl+O 同一条路径
      id: 'app.localPreview',
      title: t('portal.localTitle'),
      keywords: 'local preview markdown 本地 预览 拖入',
      group: t('group.general'),
      run: () => openFileDialog(),
    },
    {
      id: 'doc.find',
      title: t('cmd.find'),
      keywords: 'find search 查找 搜索',
      group: t('group.document'),
      hint: `${MOD_LABEL}+F`,
      run: () => {
        readerRef.value?.openFind()
      },
    },
    {
      id: 'recent.clear',
      title: t('cmd.clearRecent'),
      keywords: 'recent clear 最近 清空',
      group: t('group.document'),
      run: () => store.clearRecent(),
    },
  ]
  for (const command of list) {
    unregisters.push(register(command))
  }
  syncThemeCommands()
}

/**
 * 把「切到某套主题」注册成命令，一套主题一条。
 *
 * 为什么不是一条「切换主题」命令：主题超过两套之后，「切换」没有确定的下一站。
 * 拆成每套一条，命令面板里能直接搜名字跳过去（「纸张」「海岬」），
 * 也顺带让主题选择不依赖鼠标找下拉。
 *
 * 主题清单随插件启停变化，所以每次变化都要整体重建这批命令。
 */
const themeOptions = useThemeOptions()

function syncThemeCommands(): void {
  for (const off of themeCommandUnregisters) off()
  themeCommandUnregisters = themeOptions.value.map(option =>
    register({
      id: `theme.use.${option.id}`,
      title: t('cmd.useTheme', { name: option.title }),
      keywords: 'theme 主题 外观',
      group: t('group.appearance'),
      run: () => theme.setTheme(option.id),
    }),
  )
}

watch(themeOptions, syncThemeCommands)

// 命令标题里带主题名，切语言要重建成新语言
watch(locale, syncThemeCommands)

/* ---------- 导出 ---------- */

/**
 * 导出当前文档。
 *
 * 读的是**缓冲区**（`documents.get(...).text`）而不是 `currentDoc.text`，
 * 后者可能是磁盘快照——用户刚改了没保存就导出，导出的必须是他看到的版本。
 */
async function exportDoc(format: ExportFormat): Promise<void> {
  const ref = activeRef.value
  if (!ref) {
    store.setError(t('error.noDocToExport'))
    return
  }
  const record = documents.get(ref.absolutePath)
  const text = record?.text ?? currentDoc.value?.text ?? ''
  if (!text) {
    store.setError(t('error.noDocToExport'))
    return
  }

  const title = record?.name || currentDoc.value?.title || ref.title || 'docvi'
  const rich = countRichComponents(text)

  let payload = text
  if (format === 'html' || format === 'pdf') {
    payload = await buildExportHtml({
      text,
      // 文档路径决定相对资源（图片）怎么解析：优先用 DocPayload 的 path，
      // 单文件时它是绝对路径，工作区内是库内相对路径，与阅读态渲染口径一致
      docPath: currentDoc.value?.path ?? ref.relPath,
      // 资产前缀让图片真的能加载到：没有它，离屏容器里的 /assets/x.png 是 404，
      // inlineImages 拿到未解码的破图只能原样留下（导出不报错，产物图全裂）
      assetPrefix: docAssetPrefix.value,
      // 离屏渲染的主题作用域：HTML 跟随当前主题；PDF 固定 paper。
      // 必须在这里就定好——mermaid 在 render() 时就把颜色烘焙进 SVG 了
      renderTheme: format === 'pdf' ? 'paper' : theme.theme,
      renderAppearance: format === 'pdf' ? 'light' : theme.appearance,
      // 英数等宽是排版偏好，与主题无关：两个产物都跟随设置
      renderMonoLatin: theme.monoLatin,
      // PDF 抹掉整页底色，纸张颜色交给阅读器（深色阅读器看到深色）；
      // HTML 必须有底色，独立文件没有可继承的背景
      transparentPage: format === 'pdf',
      title,
      locale: locale.value,
    })
  }

  const result = await window.docvi.docExport({
    format,
    suggestedName: suggestedName(title),
    text: payload,
    richComponents: rich,
  })
  if (!result.ok) {
    store.setError(result.error.message)
    return
  }
  if (result.data.canceled) return
  /*
   * 导出成功走成功提示而不是错误通道：它原来用 store.setError，于是「已导出」
   * 顶着一个红色感叹号，且必须手动关掉。
   *
   * 附上「打开所在文件夹」：用户拿到路径后的下一个动作几乎总是去看文件，
   * 没有这个按钮就得自己开资源管理器翻。目标路径由主进程记录，渲染层只说
   * 「打开那个」，不传路径（见 IPC.docExportReveal 的说明）。
   * 提示条因此延长到 8 秒——3.5 秒不够读完路径再决定点不点。
   */
  showNotice(
    exportNotice(format, result.data.path, rich, t),
    {
      label: t('export.revealInFolder'),
      run: () => {
        void window.docvi.docExportReveal().then(revealed => {
          if (!revealed.ok) store.setError(revealed.error.message)
        })
      },
    },
    8000,
  )
}

/* ---------- 导航 ---------- */

/** 设置页分区深链（右键标签 → 标签页设置） */
type SettingsSection = 'general' | 'tabs' | 'service' | 'about'
const settingsSection = ref<SettingsSection>('general')

/**
 * 打开设置页标签（单例）。
 *
 * 设置不是「全局视图切换」而是**可关闭的应用页面标签**：这样标签条永远如实反映
 * 当前内容，不会出现「标签高亮文档库、画布却是设置页」的两处矛盾。
 */
function openSettings(section: SettingsSection = 'general'): void {
  settingsSection.value = section
  // openPage 内部直接 activate，不经过 activateTab——位置必须在这里自己存
  rememberReadingPosition()
  const result = tabs.openPage('settings', t('app.settings'))
  if (!result.tab) store.setError(result.rejected ?? t('error.tabLimit'))
}

/** 打开插件页标签（单例） */
function openPlugins(): void {
  rememberReadingPosition()
  const result = tabs.openPage('plugins', t('app.plugins'))
  if (!result.tab) store.setError(result.rejected ?? t('error.tabLimit'))
}

/**
 * 正文宽度切换（铺满 / 收窄）。
 *
 * 宽度是全局偏好而不是每标签状态：同一篇文档在阅读态和源码态必须一样宽，
 * 长期使用习惯也不该随标签变。写回 settings.json，重启后保留。
 */
function toggleContentWidth(): void {
  theme.contentWidth = theme.contentWidth === 'full' ? 'measure' : 'full'
}

/** 源码折行开关：改的是设置（settings.json），编辑器按 watch 重配隔间 */
function toggleEditorWrap(): void {
  theme.editorWrap = theme.editorWrap === 'wrap' ? 'nowrap' : 'wrap'
}

/** 插件启停代数：变化时强制重建 ReaderView（主题等插件贡献要重新装配） */
const pluginEpoch = ref(0)
let pluginsBooted = false
let appliedPluginThemeSig: string | null = null

function pluginThemeSignature(records: typeof plugins.records): string {
  return records
    .filter(r => r.enabled && !r.error && (r.contributes?.themes?.length ?? 0) > 0)
    .map(r => {
      const items = (r.contributes?.themes ?? [])
        .map(item => `${item.id}:${item.appearance}:${item.tokens}:${item.title.zh}`)
        .join(',')
      return `${r.name}@${r.version}[${items}]`
    })
    .join('|')
}

async function syncPluginThemes(
  records: typeof plugins.records,
  bumpEpoch: boolean,
): Promise<void> {
  const sig = pluginThemeSignature(records)
  if (sig === appliedPluginThemeSig) return
  appliedPluginThemeSig = sig
  await pluginThemes.load(records)
  theme.dropPluginThemes(key => !pluginThemes.themes.value.some(item => item.id === key))
  if (bumpEpoch) pluginEpoch.value += 1
}

watch(
  () => plugins.records,
  async records => {
    if (!pluginsBooted) return
    await syncPluginThemes(records, true)
  },
  { deep: true },
)

/* ---------- 标签条菜单 ---------- */

function onTabCommand(id: string, tabId: string): void {
  if (id === 'tab.close') void closeTab(tabId)
  else if (id === 'tab.closeOthers') void closeOthers(tabId)
  else if (id === 'tab.closeRight') void closeRight(tabId)
  else if (id === 'tab.closeAll') void closeAllTabs()
  else if (id === 'tab.copy') void copyTab(tabId)
  else if (id === 'tab.settings') {
    openSettings('tabs')
  } else if (id === 'tab.copyPath') {
    /*
     * 标签页菜单的两种路径口径：
     *  - 相对路径（本项）：写进 md 做站内链接时用；
     *  - 绝对路径（下一项）：贴给别的程序 / 同事时用。
     * 原先这里只剩一个「复制路径」且实际给的是绝对路径，语义含糊。
     */
    const ref = tabs.currentDocOf(tabId)
    if (!ref) return
    void navigator.clipboard.writeText(ref.relPath).catch(() => {
      store.setError(t('error.clipboard'))
    })
  } else if (id === 'tab.copyAbsolutePath') {
    const ref = tabs.currentDocOf(tabId)
    if (!ref) return
    void navigator.clipboard.writeText(ref.absolutePath).catch(() => {
      store.setError(t('error.clipboard'))
    })
  } else if (id === 'tab.revealInFolder') {
    const ref = tabs.currentDocOf(tabId)
    if (ref?.workspaceId && ref.relPath) void revealInFolderFor(ref.workspaceId, ref.relPath)
  } else if (id === 'tab.copyFile' || id === 'tab.cutFile') {
    const ref = tabs.currentDocOf(tabId)
    if (ref?.workspaceId && ref.relPath) {
      void copyFilesToSystemClipboardFor(
        ref.workspaceId,
        [ref.relPath],
        id === 'tab.cutFile' ? 'cut' : 'copy',
      )
    }
  }
}

/* ---------- 全局快捷键 ---------- */

function isMod(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey
}

/**
 * 事件是否发生在 CodeMirror 编辑器内部。
 *
 * ⚠️ 不能写成 `(event.target as HTMLElement)?.closest(...)`：`KeyboardEvent.target`
 * 的类型是 `EventTarget | null`，不保证是 Element——事件若在 `document` /
 * `window` 上派发（程序化触发、测试探针、某些 IME 路径），target 就是 Document，
 * 没有 `.closest`，整个全局快捷键处理器会抛 TypeError 并吞掉这一次按键。
 */
function isInEditor(event: KeyboardEvent): boolean {
  const target = event.target
  return target instanceof Element && target.closest('.cm-editor') !== null
}

function onKeydown(event: KeyboardEvent): void {
  // Ctrl+Tab / Ctrl+Shift+Tab：浮层切换（按住期间循环，松手落地）
  if (event.ctrlKey && event.key === 'Tab') {
    event.preventDefault()
    if (switcher.value.open) cycleSwitcher(event.shiftKey ? -1 : 1)
    else if (event.shiftKey) {
      // 反向按下时初始也选 MRU 第二项，然后再后退一格
      openSwitcher()
      const items = switcherItems.value
      if (items.length) {
        switcher.value = {
          open: true,
          cursor: (switcher.value.cursor - 1 + items.length) % items.length,
        }
      }
    } else openSwitcher()
    return
  }
  // 浮层打开时 Esc 取消；其余键不拦（否则会吃掉方向键）
  if (switcher.value.open && event.key === 'Escape') {
    event.preventDefault()
    cancelSwitcher()
    return
  }
  if (
    paletteOpen.value ||
    shortcutsOpen.value ||
    confirmState.value.open ||
    workspaceDialogOpen.value ||
    promptState.value.open ||
    candidateState.value.open ||
    Boolean(updatePrompt.value)
  ) {
    return
  }

  if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b') {
    // 编辑器内的 Ctrl+B 是加粗，不能被面板开关抢走
    if (isInEditor(event)) return
    event.preventDefault()
    if (treeAvailable.value) showTree.value = !showTree.value
    return
  }
  if (isMod(event) && event.altKey && event.key.toLowerCase() === 'w') {
    event.preventDefault()
    toggleContentWidth()
    return
  }
  if (isMod(event) && event.altKey && event.key.toLowerCase() === 'b') {
    event.preventDefault()
    if (outlineAvailable.value) showOutline.value = !showOutline.value
    return
  }
  if (isMod(event) && !event.shiftKey && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    paletteOpen.value = !paletteOpen.value
    return
  }
  if (isMod(event) && !event.shiftKey && event.key === '1') {
    // 与命令面板的 workspace.switch 同一条路径：这里只负责把键接上
    if (editing.value) return
    event.preventDefault()
    openWorkspaceDialog()
    return
  }
  if (isMod(event) && event.key === '/') {
    event.preventDefault()
    shortcutsOpen.value = true
    return
  }
  if (isMod(event) && !event.shiftKey && event.key.toLowerCase() === 'f') {
    if (editing.value) return
    event.preventDefault()
    readerRef.value?.openFind()
    return
  }
  if (isMod(event) && event.key.toLowerCase() === 'o') {
    event.preventDefault()
    void openFileDialog()
    return
  }
  /*
   * F5：按磁盘重读当前文档。
   *
   * 不放 Ctrl+R：那是「刷新整个界面」的习惯键位，而这个动作只影响当前文档。
   * 也不拦 F5 的默认行为以外的东西——Electron 里 F5 默认会 reload 整个渲染进程，
   * 那会丢掉所有未保存的缓冲区，必须 preventDefault 改成文档级刷新。
   */
  if (event.key === 'F5' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault()
    void reloadCurrentDoc()
    return
  }
  if (isMod(event) && event.shiftKey && event.key.toLowerCase() === 'l') {
    event.preventDefault()
    // 主题超过两套，「翻到下一套」没有明确语义；这个键改为直接展开选择器
    statusBarRef.value?.openThemeMenu()
    return
  }
  if (isMod(event) && !event.shiftKey && event.key.toLowerCase() === 'e') {
    event.preventDefault()
    if (!currentDoc.value) return
    setDocMode(docMode.value === 'read' ? 'live' : 'read')
    return
  }
  // Ctrl+\ ：分屏预览。与「源码模式」分开——它要同时看得见源码与结果
  if (isMod(event) && event.key === '\\') {
    event.preventDefault()
    if (!currentDoc.value) return
    setDocMode(docMode.value === 'split' ? 'read' : 'split')
    return
  }
  // Alt+←/→：标签内文档历史
  if (event.altKey && event.key === 'ArrowLeft') {
    event.preventDefault()
    void stepHistory(-1)
    return
  }
  if (event.altKey && event.key === 'ArrowRight') {
    event.preventDefault()
    void stepHistory(1)
    return
  }
  if (isMod(event) && event.key.toLowerCase() === 's') {
    if (!editing.value) return
    // 编辑器内由 CM 自己的 keymap 处理（见 packages/editor 的 Mod-s 绑定）
    if (isInEditor(event)) return
    event.preventDefault()
    void editorRef.value?.save()
    return
  }
  if (isMod(event) && event.key.toLowerCase() === 'w') {
    if (!tabs.activeId) return
    event.preventDefault()
    void closeTab(tabs.activeId)
  }
}

/** 松开 Ctrl 才落地：这是 WebStorm 手感的核心（按住预览、松手切换） */
function onKeyup(event: KeyboardEvent): void {
  if (event.key === 'Control' && switcher.value.open) {
    void commitSwitcher()
  }
}
/** 窗口失焦时兜底落地：切到别的应用再回来，浮层不应该挂在屏幕上 */
function onWindowBlur(): void {
  if (switcher.value.open) void commitSwitcher()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('keyup', onKeyup)
  window.addEventListener('blur', onWindowBlur)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('keyup', onKeyup)
  window.removeEventListener('blur', onWindowBlur)
})

/*
 * 更新提示弹窗。
 *
 * 只在**后台检查**命中时出现：用户没问，所以值得打断一次。手动检查（关于页）
 * 不会走到这里——那条路的错误与结果都就地显示在设置页，刚点过按钮的人不需要
 * 再被弹一次。
 *
 * 点「以后再说」记住的是**版本号**：用户拒绝的是这一版，不是所有未来的更新。
 */
const updatePrompt = ref<UpdateCheckResult | null>(null)
let disposeUpdateAvailable: (() => void) | null = null

function dismissUpdate(version: string): void {
  if (version) void window.docvi.settingsWrite({ dismissedUpdateVersion: version })
  updatePrompt.value = null
}

onMounted(() => {
  disposeUpdateAvailable = window.docvi.onUpdateAvailable(result => {
    // 后台检查已经滤过「已忽略的版本」，这里只做形状兜底
    if (result?.latest) updatePrompt.value = result
  })
})
onBeforeUnmount(() => disposeUpdateAvailable?.())
</script>

<template>
  <div class="shell" @dragover.prevent @drop.prevent="onDrop">
    <TitleBar
      ref="fileMenuAnchor"
      :tree-available="treeAvailable"
      :tree-visible="showTree"
      :outline-available="outlineAvailable"
      :outline-visible="showOutline"
      :file-menu-open="fileMenu.open"
      @open-palette="paletteOpen = true"
      @open-settings="openSettings('general')"
      @open-plugins="openPlugins"
      @toggle-tree="showTree = !showTree"
      @toggle-outline="showOutline = !showOutline"
      @file-menu="toggleFileMenu"
    />

    <div class="shell__body">
      <!--
        侧栏占满标题栏以下的**全部高度**，标签条在它右边（见下面 .shell__main）。
        VSCode 就是这个形状：目录树那一列从顶到底，标签与正文都在右侧区域里，
        标签条不会从树上横穿过去。反过来（标签条横贯全宽）会让「树是一整列」
        这件事失效——视觉上树被切成两段，关掉标签后顶部那块还会空着。
      -->
      <aside v-if="showSidebar" class="sidebar">
        <!--
          工作区切换器 + 树工具条（ADR-0008）：左栏固定只显示**一个**工作区，
          这里换的是树，不是标签。多工作区的标签共存，标签属于哪个工作区与左栏
          显示谁无关。

          两者放同一行：工具条原先在树上方另起一行、靠右对齐，左侧整片留白，
          看起来像「少了一半东西」。工作区名本身是一个定宽可伸缩的控件，
          把工具接在它右边正好填满这一行，也不再多吃 30px 纵向空间。
        -->
        <div class="sidebar__ws">
          <button
            class="sidebar__ws-btn"
            type="button"
            :aria-expanded="workspaceDialogOpen"
            aria-haspopup="dialog"
            :title="currentWorkspaceName || t('ws.empty')"
            @click="openWorkspaceDialog"
          >
            <FolderOpen :size="13" :stroke-width="1.8" aria-hidden="true" />
            <span class="sidebar__ws-name">{{ currentWorkspaceName || t('ws.empty') }}</span>
            <ChevronDown :size="13" :stroke-width="1.8" aria-hidden="true" />
          </button>
          <!--
            排序切换放在定位按钮之前：它改的是「整棵树的呈现顺序」，
            优先级高于下面三个「在树里找位置」的动作。

            排序用带勾选态的面板而不是「点一下翻转」：只有两个选项时翻转勉强
            够用，但用户看不出当前是哪一种。图标反映当前方式，作为面板之外的
            辅助提示。
          -->
          <div v-if="store.activeWorkspaceId" class="sidebar__ws-tools">
            <button
              ref="treeSortButton"
              v-tooltip="t('tree.sort')"
              class="tree-tools__btn"
              :class="{ 'is-on': treeSortMode === 'mtime' }"
              type="button"
              :disabled="!treeReady"
              :aria-label="t('tree.sort')"
              :aria-haspopup="true"
              :aria-expanded="treeSortMenu.open"
              @click="toggleTreeSortMenu"
            >
              <ClockArrowDown v-if="treeSortMode === 'mtime'" :size="13" :stroke-width="1.8" />
              <ListOrdered v-else :size="13" :stroke-width="1.8" />
            </button>
            <button
              v-tooltip="t('tree.reveal')"
              class="tree-tools__btn"
              type="button"
              :disabled="!treeReady || !activeRef?.relPath"
              :aria-label="t('tree.reveal')"
              @click="revealActive"
            >
              <LocateFixed :size="13" :stroke-width="1.8" />
            </button>
            <button
              v-tooltip="t('tree.expandChecked')"
              class="tree-tools__btn"
              type="button"
              :disabled="!treeReady || !treeSelection.length"
              :aria-label="t('tree.expandChecked')"
              @click="expandChecked"
            >
              <ChevronsDown :size="13" :stroke-width="1.8" />
            </button>
            <button
              v-tooltip="t('tree.collapseAll')"
              class="tree-tools__btn"
              type="button"
              :disabled="!treeReady || !store.currentExpanded.length"
              :aria-label="t('tree.collapseAll')"
              @click="collapseAll"
            >
              <ChevronsDownUp :size="13" :stroke-width="1.8" />
            </button>
          </div>
        </div>
        <!--
          当前工作区的文档层。新建入口只有右键菜单（目标跟随右键节点）；空工作区
          没有节点可右键，由树内空状态里的按钮兜底。
        -->
        <div v-if="store.activeWorkspaceId" class="sidebar__tree">
          <!-- 换库进行中：旧树不该被渲染（它会被套上另一套展开集合而整体折叠） -->
          <div v-if="!treeReady" class="tree__skeleton" aria-hidden="true">
            <span v-for="n in 6" :key="n" class="tree__skeleton-row" />
          </div>
          <DocTree
            v-else
            :nodes="store.tree"
            :selected-path="activeRef?.relPath ?? null"
            :expanded="store.currentExpanded"
            :checked-paths="treeSelection"
            :reveal-signal="revealTick"
            :can-paste="clipboard !== null"
            @open="openDoc"
            @open-new-tab="openDocNewTab"
            @update-expanded="onTreeExpandedChange"
            @select="treeSelection = $event"
            @move-requests="onTreeMove"
            @fs-action="onTreeFsAction"
          >
            <template #empty>
              {{ t('empty.tree') }}
              <button
                v-if="store.activeWorkspaceId"
                class="sidebar__empty-btn"
                type="button"
                @click="newEntry('file')"
              >
                <FilePlus2 :size="13" :stroke-width="1.8" />
                {{ t('tree.newFile') }}
              </button>
            </template>
          </DocTree>
        </div>

        <!--
          最近打开：**跨工作区的文件集合**，所以放在底部独立区块，不与工作区并列
          （并列会让人以为它也是个根）。默认收起——它是辅助入口，主战场是上面的树。
        -->
        <div v-if="store.recent.length" class="sidebar__recent">
          <button
            class="sidebar__recent-head"
            type="button"
            :aria-expanded="recentOpen"
            @click="recentOpen = !recentOpen"
          >
            <ChevronRight
              :size="12"
              :stroke-width="2"
              class="sidebar__recent-caret"
              :class="{ 'is-open': recentOpen }"
              aria-hidden="true"
            />
            <span>{{ t('ws.recent') }}</span>
          </button>
          <ul v-if="recentOpen" class="sidebar__recent-list">
            <li v-for="entry in store.recent.slice(0, 12)" :key="entry.path">
              <button
                class="sidebar__recent-item"
                type="button"
                :title="entry.path"
                @click="openRecent(entry)"
              >
                {{ entry.title || entry.path.split(/[/\\]/).pop() }}
              </button>
            </li>
          </ul>
        </div>
      </aside>

      <!--
        右侧区域：标签条在上，下面一行是「画布 + 本页目录」。
        两层容器是必须的：外层纵向（标签条定高、内容行吃满剩余），
        内层横向（画布伸缩、大纲定宽在右侧）。合成一层会让大纲掉到画布下方。
      -->
      <div class="shell__main">
        <TabBar
          ref="tabBarRef"
          :tabs="tabs.tabs"
          :active-id="tabs.activeId"
          :max-width="tabs.preferences.maxWidth"
          :wrap="tabs.preferences.layout === 'wrap'"
          :overflow-x="tabs.preferences.overflowX"
          :dirty="dirty"
          @activate="activateTab"
          @pin="tabs.pin"
          @close="closeTab"
          @command="onTabCommand"
          @switcher="openSwitcher"
          @reorder="onTabReorder"
        />

        <div class="shell__content">
          <main class="canvas">
            <!--
          没有工作区：唯一入口是「打开文件夹」。这里不列任何示例路径——
          第一次打开应用时该看到的是明确的下一步，不是一张空卡片。
        -->
            <div
              v-if="!store.workspaces.length && !store.loading"
              class="canvas__empty canvas__empty--welcome"
            >
              <p class="canvas__empty-title">{{ t('empty.welcome.title') }}</p>
              <p class="canvas__empty-hint">{{ t('empty.welcome.hint') }}</p>
              <button class="canvas__empty-action" type="button" @click="addWorkspace">
                <FolderOpen :size="14" :stroke-width="1.8" aria-hidden="true" />
                {{ t('cmd.openFolder') }}
              </button>
              <button class="canvas__empty-link" type="button" @click="openFileDialog">
                {{ t('cmd.openFile') }}
              </button>
            </div>
            <!-- 有工作区但没有打开的标签：提示从左侧选一篇 -->
            <div v-else-if="!activeTab" class="canvas__empty">
              {{ t('empty.noTab') }}
            </div>
            <PluginsView v-else-if="view === 'plugins'" />
            <SettingsView
              v-else-if="view === 'settings'"
              :section="settingsSection"
              @open-section="settingsSection = $event"
            />
            <div v-else-if="activeTab?.kind === 'file' && !currentDoc" class="canvas__empty">
              {{ t('file.outsideHint') }}
            </div>
            <!--
          分屏：左源码 + 右渲染。
          两块共用同一个文档缓冲区（documents store），所以左侧打字右侧立刻能看到
          语义结果；右侧只挂阅读视图，不挂 CM6——同一份文档开两个编辑器实例会让
          撤销栈与光标互相打架。
        -->
            <div v-else-if="docMode === 'split' && currentDoc" class="split">
              <div class="split__pane" :style="{ flexBasis: `${splitRatio * 100}%` }">
                <EditorView
                  :key="currentDoc.absolutePath"
                  ref="editorRef"
                  :absolute-path="currentDoc?.absolutePath ?? ''"
                  mode="source"
                  :doc-theme="theme.theme"
                  :wrap="theme.editorWrap === 'wrap'"
                  :workspace-id="activeTab?.workspaceId ?? null"
                  :doc-path="docBasePath"
                  :asset-prefix="docAssetPrefix"
                  :initial-state="currentEditorState"
                  :restore-to-line="restoreAnchor"
                  @error="store.setError($event)"
                  @saved="onEditorSaved"
                  @scrolled="onEditorScrolled"
                  @state-snapshot="rememberEditorState"
                  @restored="consumeAnchor"
                />
              </div>
              <div
                class="split__divider"
                role="separator"
                aria-orientation="vertical"
                :aria-valuenow="Math.round(splitRatio * 100)"
                tabindex="0"
                @pointerdown="startSplitDrag"
                @keydown.left.prevent="splitRatio = Math.max(0.3, splitRatio - 0.05)"
                @keydown.right.prevent="splitRatio = Math.min(0.7, splitRatio + 0.05)"
              />
              <div class="split__pane split__pane--preview">
                <ReaderView
                  ref="viewerRef"
                  :key="`split-${pluginEpoch}-${activeTab?.id ?? ''}`"
                  :doc="splitDoc"
                  :doc-theme="theme.theme"
                  :link-prefix="docLinkPrefix"
                  :asset-prefix="docAssetPrefix"
                  source-lines
                  @outline="outline = $event"
                  @error="store.setError($event)"
                  @export="exportDoc"
                  @rendered="onSplitRendered"
                />
              </div>
            </div>
            <ReaderView
              v-else-if="!editing"
              :key="pluginEpoch"
              ref="readerRef"
              :doc="currentDoc"
              :doc-theme="theme.theme"
              :show-tree-hint="activeTab?.kind === 'file'"
              :link-prefix="docLinkPrefix"
              :asset-prefix="docAssetPrefix"
              :share="currentDocShare"
              @outline="outline = $event"
              @error="store.setError($event)"
              @pick-file="openFileDialog"
              @share="shareCurrentDoc"
              @unshare="unshareCurrentDoc"
              @copy-share-link="copySharedLink"
              @export="exportDoc"
              @navigate="onContentNavigate"
              @content-ready="onContentReady"
              @rendered="onRendered"
              @scrolled="onReaderScrolled"
            />
            <EditorView
              v-else-if="currentDoc"
              :key="currentDoc.absolutePath"
              ref="editorRef"
              :absolute-path="currentDoc?.absolutePath ?? ''"
              :mode="docMode === 'source' ? 'source' : 'live'"
              :doc-theme="theme.theme"
              :wrap="theme.editorWrap === 'wrap'"
              :doc-path="docBasePath"
              :asset-prefix="docAssetPrefix"
              :workspace-id="activeTab?.workspaceId ?? null"
              :initial-state="currentEditorState"
              :restore-to-line="restoreAnchor"
              @error="store.setError($event)"
              @saved="onEditorSaved"
              @state-snapshot="rememberEditorState"
              @restored="consumeAnchor"
            />
          </main>

          <OutlinePanel v-if="showOutlinePanel" :entries="outline" scroll-selector=".reader" />
        </div>
      </div>
    </div>

    <StatusBar
      ref="statusBarRef"
      :doc="currentDoc"
      :workspace-root="store.activeWorkspace?.root ?? null"
      :doc-theme="theme.theme"
      :mode="docMode"
      :dirty="dirty"
      :service-running="service.running"
      :service-port="service.state?.port ?? null"
      :content-width="theme.contentWidth"
      :editor-wrap="theme.editorWrap"
      :reloading="reloading"
      @select-theme="theme.setTheme($event)"
      @set-mode="setDocMode"
      @reload="reloadCurrentDoc"
      @open-service="openSettings('service')"
      @toggle-content-width="toggleContentWidth()"
      @toggle-editor-wrap="toggleEditorWrap()"
    />

    <CommandPalette
      :open="paletteOpen"
      :active-workspace-id="store.activeWorkspaceId"
      :workspace-names="workspaceNames"
      @close="paletteOpen = false"
      @open-doc="openDoc"
      @open-doc-in-workspace="openDocInWorkspace"
      @index-all="onPaletteIndexAll"
    />
    <ShortcutsPanel :open="shortcutsOpen" @close="shortcutsOpen = false" />
    <TabSwitcher
      :open="switcher.open"
      :items="switcherItems"
      :cursor="switcher.cursor"
      @select="
        (id: string) => {
          if (id) void activateTab(id)
          cancelSwitcher()
        }
      "
      @hover="switcher.cursor = $event"
    />
    <ConfirmDialog
      :open="confirmState.open"
      :title="confirmState.title"
      :message="confirmState.message"
      :actions="confirmState.actions"
      @close="resolveConfirm('cancel')"
      @choose="resolveConfirm"
    />

    <!-- 工作区弹窗：左栏顶部切换器的唯一去向（选、加、分享、移除都在这里） -->
    <WorkspaceDialog
      :open="workspaceDialogOpen"
      :workspaces="store.workspaces"
      :active-id="store.activeWorkspaceId"
      @switch="chooseWorkspace"
      @add-folder="onWorkspaceDialogAddFolder"
      @open-file="onWorkspaceDialogOpenFile"
      @share="onWorkspaceDialogShare"
      @remove="onWorkspaceDialogRemove"
      @close="workspaceDialogOpen = false"
    />

    <UpdateDialog
      v-if="updatePrompt"
      :result="updatePrompt"
      @dismissed="dismissUpdate"
      @close="updatePrompt = null"
    />

    <PromptDialog
      :open="promptState.open"
      :title="promptState.title"
      :label="promptState.label"
      :initial="promptState.initial"
      :confirm-label="promptState.confirmLabel"
      :suffix="promptState.suffix"
      @confirm="confirmPrompt"
      @close="closePrompt"
    />

    <ContentRootDialog
      :open="candidateState.open"
      :root="candidateState.root"
      :candidates="candidateState.candidates"
      @choose="pickCandidate"
      @keep="keepPickedRoot"
      @close="candidateState = { open: false, root: '', candidates: [] }"
    />

    <!--
      标题栏「文件」菜单（仅 Windows/Linux）：菜单项与 macOS 原生菜单对齐。
      TitleBar 在 macOS 上不渲染那个按钮，所以这里开着也点不到。
    -->
    <ContextMenu
      :open="fileMenu.open"
      :x="fileMenu.x"
      :y="fileMenu.y"
      :items="fileMenuItems"
      :anchor="fileMenuButton"
      @select="onFileMenuSelect"
      @close="fileMenu.open = false"
    />

    <!--
      目录树排序面板：与 ThemeMenu 同一套「按钮 → 下拉 → 勾选」形态。
      只给两个选项，但勾选态让「现在用的是哪种」一眼可见——切换式按钮做不到这点。
    -->
    <ContextMenu
      :open="treeSortMenu.open"
      :x="treeSortMenu.x"
      :y="treeSortMenu.y"
      :items="treeSortMenuItems"
      :anchor="treeSortButton"
      @select="onTreeSortSelect"
      @close="treeSortMenu.open = false"
    />

    <div v-if="notice" class="notice" role="status" aria-live="polite">
      <CheckCircle2 :size="15" :stroke-width="1.8" aria-hidden="true" />
      <span class="notice__text">{{ notice }}</span>
      <button v-if="noticeAction" class="notice__action" type="button" @click="noticeAction.run()">
        {{ noticeAction.label }}
      </button>
    </div>

    <!--
      分享结果提示条：链接必须当场可见可复制。
      跳去设置页看列表是反的——用户点「分享」要的是这条链接，不是分享管理页。
    -->
    <div v-if="shareToast" class="share-toast" role="status" aria-live="polite">
      <Link2 :size="14" :stroke-width="1.8" aria-hidden="true" class="share-toast__icon" />
      <div class="share-toast__main">
        <span class="share-toast__title">
          {{ shareToast.localOnly ? t('share.lanOnlyHint') : t('share.toastTitle') }}
        </span>
        <input
          class="share-toast__url"
          type="text"
          readonly
          :value="shareToast.url"
          @focus="($event.target as HTMLInputElement).select()"
        />
      </div>
      <button class="share-toast__btn" type="button" @click="copyShareUrl">
        {{ shareToast.copied ? t('settings.copied') : t('settings.copy') }}
      </button>
      <button
        class="share-toast__close"
        type="button"
        :aria-label="t('shortcuts.close')"
        @click="shareToast = null"
      >
        <X :size="13" :stroke-width="2" />
      </button>
    </div>

    <div v-if="store.error" class="toast" role="alert" aria-live="assertive">
      <AlertCircle :size="15" :stroke-width="1.8" aria-hidden="true" />
      <span class="toast__text">{{ store.error }}</span>
      <button
        class="toast__close"
        type="button"
        :aria-label="t('shortcuts.close')"
        @click="store.setError(null)"
      >
        <X :size="13" :stroke-width="2" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--dv-ui-bg);
}

.shell__body {
  flex: 1;
  min-height: 0;
  display: flex;
}

/*
 * 侧栏占满标题栏以下的全部高度，标签条在它右边（VSCode 的形状）。
 *
 * 标签条横贯全宽时，目录树那一列会被切成「标签条上方的空条 + 下方的树」两段，
 * 关掉全部标签后顶部还会留一块空白。改成两列之后，树始终是一整列、
 * 「关掉标签树还在」也不再只是逻辑成立而是画面上也成立。
 */
.shell__main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/*
 * 标签条下面那一行：画布 + 本页目录。
 *
 * 必须与 `.shell__main` 分开成两层：外层定标签条高度、内层横排画布与大纲。
 * 合成一层时 `flex-direction: column` 会把大纲排到画布下方——它会跑到窗口底部。
 */
.shell__content {
  flex: 1;
  min-height: 0;
  display: flex;
}

.sidebar {
  width: var(--dv-ui-sidebar-w);
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--dv-ui-surface-1);
  border-right: 1px solid var(--dv-ui-line-soft);
}

/*
 * 工作区切换器 + 树工具条（ADR-0008）：左栏固定只显示一个工作区，这里是它唯一的「身份」。
 *
 * 一条细线与下方树分隔：上面是「当前在哪个库」，下面是「库里有什么」。
 * 没有这条线，切换器会被读成树的第一行。
 *
 * 工具条接在工作区名右边、同一行：早期它另起一行靠右对齐，左侧整片留白，
 * 看着像排版漏了一块；同一行既填满宽度，也省下 30px 纵向空间。
 */
.sidebar__ws {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 6px 6px 6px 6px;
  border-bottom: 1px solid var(--dv-ui-line-soft);
}

/*
 * 工作区按钮必须**看起来像控件**，不能像小节标题。
 *
 * 早先它是 11px / 无边框 / 全透明背景——这套视觉语言在左栏里恰好等于
 * 「分区标题」，用户根本不会想到去点它。而它承载的是「换库 / 加目录」这个
 * 入口（另一个入口在标题栏的「文件」菜单里）。加边框与常驻底色之后，
 * 它与下方的树行有了明确的层级差。
 */
.sidebar__ws-btn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text-2);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-align: left;
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    border-color var(--dv-ui-dur-1) var(--dv-ui-ease),
    color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.sidebar__ws-btn:hover {
  border-color: var(--dv-ui-line);
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

/* 菜单/弹窗开着时保持点亮，和标题栏图标按钮的行为一致 */
.sidebar__ws-btn[aria-expanded='true'] {
  border-color: var(--dv-ui-line);
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.sidebar__ws-btn svg {
  flex: none;
  color: var(--dv-ui-text-dim);
}

.sidebar__ws-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 工具条不收缩：窗口再窄也不该把四个图标挤成两条 */
.sidebar__ws-tools {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
}

/* 树单独一层滚动：底部「最近打开」要是常驻的，不能跟着树一起被滚走 */
.sidebar__tree {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
}

/* 换库时的树骨架：替代「旧树被新展开集合折叠」的中间画面 */
.tree__skeleton {
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tree__skeleton-row {
  height: 12px;
  border-radius: 3px;
  background: var(--dv-ui-surface-3);
  animation: tree-skeleton-pulse 1.2s ease-in-out infinite;
}

/* 逐行错开宽度，看起来像真实目录层级而不是一排等长条 */
.tree__skeleton-row:nth-child(1) {
  width: 58%;
}
.tree__skeleton-row:nth-child(2) {
  width: 74%;
  margin-left: 12px;
}
.tree__skeleton-row:nth-child(3) {
  width: 66%;
  margin-left: 12px;
}
.tree__skeleton-row:nth-child(4) {
  width: 50%;
  margin-left: 24px;
}
.tree__skeleton-row:nth-child(5) {
  width: 70%;
  margin-left: 12px;
}
.tree__skeleton-row:nth-child(6) {
  width: 62%;
}

@keyframes tree-skeleton-pulse {
  0%,
  100% {
    opacity: 0.45;
  }
  50% {
    opacity: 0.85;
  }
}

@media (prefers-reduced-motion: reduce) {
  .tree__skeleton-row {
    animation: none;
    opacity: 0.6;
  }
}

/* 树为空时的新建入口：空状态由 DocTree 的 #empty 插槽渲染，这里只给按钮样式 */
.sidebar__empty-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 10px;
  padding: 4px 10px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-2);
  font-size: 12px;
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.sidebar__empty-btn:hover {
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text);
}

/*
 * 最近打开：**跨工作区的文件集合**，所以钉在侧栏底部，不与树并列
 * （并列会让人以为它也是个根）。收起时只占一行标题。
 */
.sidebar__recent {
  flex: none;
  max-height: 40%;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--dv-ui-line-soft);
}

.sidebar__recent-head {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 7px 12px 7px 8px;
  border: none;
  background: transparent;
  color: var(--dv-ui-text-dim);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  text-align: left;
  cursor: pointer;
}

.sidebar__recent-head:hover {
  color: var(--dv-ui-text);
}

.sidebar__recent-caret {
  flex: none;
  transition: transform var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.sidebar__recent-caret.is-open {
  transform: rotate(90deg);
}

.sidebar__recent-list {
  margin: 0 0 6px;
  padding: 0 6px;
  list-style: none;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.sidebar__recent-item {
  width: 100%;
  min-width: 0;
  padding: 4px 10px;
  border: none;
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-2);
  font: inherit;
  font-size: 12px;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.sidebar__recent-item:hover {
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text);
}

/*
 * 目录树工具条按钮：排序 / 定位当前文档 / 展开所选 / 全部收起。
 * 与「工作区名」同行，紧接在它右边（见 .sidebar__ws）；新建已下沉到
 * 右键菜单（目标跟随节点），不再占工具条。
 */
.tree-tools__btn {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: var(--dv-ui-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-dim);
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.tree-tools__btn:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.tree-tools__btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.tree-tools__btn:disabled:hover {
  background: transparent;
  color: var(--dv-ui-text-dim);
}

/* 排序切到 mtime 时常亮：这是「当前状态」而不是「一次性动作」 */
.tree-tools__btn.is-on {
  color: var(--dv-ui-accent);
}

.canvas {
  /* 纵向布局里要能收缩：标签条定高，画布吃掉剩下的并允许内部滚动 */
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.canvas > * {
  height: 100%;
}

/*
 * 分屏：左右两块各自滚动，分隔条可拖动。
 * 用 flex-basis 表达比例而不是 width，右侧才能自动吃掉剩余宽度。
 */
.split {
  display: flex;
  height: 100%;
  min-height: 0;
}

.split__pane {
  flex: 0 0 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.split__pane--preview {
  flex: 1 1 auto;
  border-left: 1px solid var(--dv-ui-line-soft);
}

/*
 * 分屏里的阅读页要收内边距。
 *
 * 单栏时 40px/32px 是给整窗留的呼吸；但分屏后这块只剩半屏宽，
 * 同样的内边距会吃掉近一成可用宽度，正文被压得比左侧源码还窄。
 */
.split__pane--preview :deep(.reader__page) {
  padding: 28px 22px 64px;
}

.split__divider {
  flex: none;
  width: 5px;
  cursor: col-resize;
  background: transparent;
  position: relative;
}

.split__divider:hover,
.split__divider:focus-visible {
  background: color-mix(in srgb, var(--dv-ui-accent) 30%, transparent);
  outline: none;
}

.canvas__empty {
  display: grid;
  place-items: center;
  font-size: 12.5px;
  color: var(--dv-ui-text-dim);
}

/* 一个工作区都没有时的首屏：给下一步，不给一堆说明 */
.canvas__empty--welcome {
  align-content: center;
  gap: 12px;
  text-align: center;
  padding: 32px;
}

.canvas__empty-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--dv-ui-text);
}

.canvas__empty-hint {
  margin: 0;
  max-width: 34ch;
  font-size: 12.5px;
  line-height: 1.65;
  color: var(--dv-ui-text-dim);
}

.canvas__empty-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  padding: 6px 14px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  transition:
    background var(--dv-ui-dur-1) var(--dv-ui-ease),
    border-color var(--dv-ui-dur-1) var(--dv-ui-ease);
}

.canvas__empty-action:hover {
  background: var(--dv-ui-surface-3);
  border-color: var(--dv-ui-text-dim);
}

/* 次要入口：单文件不构成「库」，视觉上不能和打开文件夹抢同一档权重 */
.canvas__empty-link {
  border: none;
  background: transparent;
  color: var(--dv-ui-text-dim);
  font: inherit;
  font-size: 12px;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}

.canvas__empty-link:hover {
  color: var(--dv-ui-text-2);
}

.toast {
  position: fixed;
  right: 16px;
  bottom: calc(var(--dv-ui-statusbar-h) + 14px);
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 460px;
  padding: 9px 12px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-radius-md);
  background: var(--dv-ui-surface-2);
  box-shadow: var(--dv-ui-shadow-2);
  font-size: 12.5px;
  color: var(--dv-ui-text);
}

.toast__close {
  margin-left: 4px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--dv-ui-text-dim);
  cursor: pointer;
}

/*
 * 成功提示与错误提示同位置但不抢焦点：错误用红色图标、成功用绿色，形状一致。
   高度上抬一格，两者同时出现时不叠在一起。 */
.notice {
  position: fixed;
  right: 16px;
  bottom: calc(var(--dv-ui-statusbar-h) + 62px);
  display: flex;
  /* 图标贴首行：路径换行时图标居中会飘到两行之间的空档里 */
  align-items: flex-start;
  gap: 8px;
  /* 导出提示要放下一条完整路径，460px 会折成两行且末尾被截，放宽一档 */
  max-width: 620px;
  padding: 9px 12px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-radius-md);
  background: var(--dv-ui-surface-2);
  box-shadow: var(--dv-ui-shadow-2);
  font-size: 12.5px;
  color: var(--dv-ui-text);
}

.notice > svg {
  flex: none;
  /* 与首行文字基线对齐（行高 1.5 × 12.5px ≈ 19px，图标 15px 取 2px 偏移） */
  margin-top: 2px;
  /*
   * 成功用绿不要用 accent：石墨主题的 accent 是橙色，橙圈在提示条上读起来
   * 更像「警告」而不是「已完成」，与它的语义相反。
   */
  color: var(--dv-ui-ok);
}

.notice__text {
  /* 允许折行：路径是单条长词，nowrap + ellipsis 会把文件名切掉 */
  overflow-wrap: anywhere;
  line-height: 1.5;
}

/*
 * 提示条上的操作（目前只有导出后的「打开所在文件夹」）。
 *
 * 做成文字按钮而不是图标：动作有具体名字，图标表达不清「打开文件夹」还是
 * 「打开文件」。左侧贴一条细分隔线，与消息文本分开，避免被读成句子的一部分。
 */
.notice__action {
  flex: none;
  margin-left: 2px;
  padding: 3px 8px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-radius-sm);
  background: transparent;
  /* 用正文色不用 accent：石墨主题的 accent 是橙色，按钮看起来像警告 */
  color: var(--dv-ui-text);
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background var(--dv-dur-1) var(--dv-ease),
    border-color var(--dv-dur-1) var(--dv-ease);
}

.notice__action:hover {
  border-color: var(--dv-ui-line-strong, var(--dv-ui-line));
  background: color-mix(in srgb, var(--dv-ui-text) 8%, transparent);
  color: var(--dv-ui-text);
}

/*
 * 分享提示条：堆叠顺序 = 错误提示 > 分享条 > 成功提示。
 * 分享条要长期停留（用户可能要复制好几次），所以给足宽度、链接可选中，
 * 并单独占位而不是与 toast 抢同一个角落。
 */
.share-toast {
  position: fixed;
  right: 16px;
  bottom: calc(var(--dv-ui-statusbar-h) + 110px);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 10px;
  width: min(520px, calc(100vw - 32px));
  padding: 10px 12px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-radius-md);
  background: var(--dv-ui-surface-2);
  box-shadow: var(--dv-ui-shadow-2);
}

.share-toast__icon {
  flex: none;
  color: var(--dv-ui-accent);
}

.share-toast__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.share-toast__title {
  font-size: 11.5px;
  color: var(--dv-ui-text-muted);
}

.share-toast__url {
  width: 100%;
  height: 24px;
  padding: 0 7px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-radius-sm);
  background: var(--dv-ui-surface-1);
  color: var(--dv-ui-text-2);
  font-family: var(--dv-font-mono, ui-monospace, monospace);
  font-size: 11px;
}

.share-toast__url:focus {
  outline: none;
  border-color: var(--dv-ui-accent);
}

.share-toast__btn {
  flex: none;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-2);
  font-size: 11.5px;
  cursor: pointer;
}

.share-toast__btn:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.share-toast__close {
  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--dv-radius-sm);
  background: transparent;
  color: var(--dv-ui-text-dim);
  cursor: pointer;
}

.share-toast__close:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}
</style>
