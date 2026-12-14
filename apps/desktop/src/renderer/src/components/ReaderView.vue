<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  FileText,
  Search,
  Share2,
  X,
} from 'lucide-vue-next'
import {
  enhanceMermaidSvg,
  highlightPass,
  mermaidPass,
  renderMarkdown,
  type OutlineEntry,
  type RenderResult,
} from '@docvi/renderer-core'

import type { DocPayload } from '@docvi/shared'
import { isStandaloneDoc } from '@docvi/shared'
import ContextMenu, { type MenuItem } from './ContextMenu.vue'
import ImageLightbox from './viewer/ImageLightbox.vue'
import { linkToAssetUrl, openHtmlInSandbox } from '../lib/html-sandbox'
import { useI18n } from '../lib/i18n'
import { MOD_LABEL } from '../lib/shortcuts'
import { clearMatches, collectMatches, paintMatches, scrollToRange } from '../lib/find-in-doc'
import { startPerfTimer } from '../lib/perf'

/**
 * 阅读视图：Markdown → HTML → 组件挂载 → 异步高亮/图表。
 *
 * 三条时序约束（都来自旧实现踩过的坑）：
 *  1. 组件挂载必须在 DOM 插入后的 nextTick，且切文档前先 dispose——
 *     否则 Vue 实例叠在同一个容器上，表现为「换文档后旧组件还活着」。
 *  2. 高亮与 mermaid 是异步的，必须用渲染代际令牌防止过期任务覆盖新文档。
 *  3. 滚动位置只在渲染完全结束后恢复：提前设置会被内容撑高时的浏览器
 *     滚动锚定改写（clamp 到顶部）。
 */
const props = defineProps<{
  doc: DocPayload | null
  docTheme: string
  /** 单文件标签：提示该文件不在工作区内（不显示目录树） */
  showTreeHint?: boolean
  /**
   * 站内链接的前缀（容器版为 `/<仓库>`，桌面版为空）。
   *
   * 链接与图片的地址空间可以不同，所以不能跟 `assetPrefix` 合并成一个。
   */
  linkPrefix?: string
  /**
   * 正文内相对资源（图片）的前缀。
   *
   * 容器版文档挂在 `/<仓库>/<路径>` 下，图片的相对路径要补上仓库段才能落到
   * 部署器的内容根；桌面版没有这样的 URL 空间，改用 `docvi://asset/<工作区>/`
   * 由主进程按登记的工作区根伺服——不能留空，留空会拼成 `docvi://app/…`，
   * 落到渲染产物目录里变成破图。
   */
  assetPrefix?: string
  /**
   * 给块级元素标注源行（`data-source-line`）。
   *
   * 阅读视图**始终标注**：切视图时要按源行恢复阅读位置（`getTopLine`），没有
   * 这些属性就无从知道「用户正在看第几行」。导出走的是另一条渲染路径
   * （`lib/export-doc.ts`），不会把内部标记带进产物，所以这里开着没有副作用。
   *
   * 这个 prop 保留只是为了兼容既有调用点（分屏）；行为上与「始终开启」等价。
   */
  sourceLines?: boolean
  /**
   * 当前文档所属的分享；`null` = 未分享。
   *
   * 判定（文件分享命中本身、目录分享覆盖祖先目录）在 App 侧用
   * `lib/share-match.ts` 算好再传下来——阅读视图只负责「显示与操作」，
   * 不该自己去比较绝对路径。
   */
  share?: { id: string; url: string; kind: 'file' | 'dir' } | null
}>()

const emit = defineEmits<{
  outline: [entries: OutlineEntry[]]
  error: [message: string]
  /** 空状态里的「打开文件…」：由 App 决定走文件选择框 */
  pickFile: []
  /**
   * 正文刚刚插入 DOM（骨架已可测量，高亮与图表都还没跑）。
   *
   * 存在的唯一理由：**这是浏览器绘制之前最后一个能落位的时机**。
   * `rendered` 要等 shiki 与 mermaid 两个异步 pass 结束，中间已经让出过
   * 事件循环、画过一帧——切标签时用户看到的就是「先到顶部、再闪回原处」。
   */
  contentReady: [payload: { path: string }]
  /** 正文异步渲染全部完成（此时高度已稳定，可以恢复滚动位置） */
  rendered: [payload: { path: string; title: string }]
  /** 分享当前文档：链接生成、复制都在宿主做（这里只管按钮位置） */
  share: []
  /**
   * 取消分享（参数是分享 id）。
   *
   * 真正的删除与「目录分享影响整片内容」的确认都在 App 做：这里是阅读视图，
   * 它不该知道 `shares.json`，也不该自己弹确认框。
   */
  unshare: [id: string]
  /** 复制已分享文档的链接（剪贴板在宿主侧，与其他复制行为同一处） */
  copyShareLink: [url: string]
  /**
   * 导出当前文档的某种格式。
   *
   * 只发一个「用户点了哪种格式」，真正读缓冲区、离屏渲染、落盘都在 App 做——
   * 阅读视图拿不到编辑器缓冲（用户可能改了没保存），也不该知道导出文件存在哪。
   */
  export: [format: 'markdown' | 'html' | 'pdf']
  /** 正文里的站内链接（绝对路径）：容器版交给 App 走 SPA 路由，避免整页刷新 */
  navigate: [path: string]
  /**
   * 阅读位置变化（节流）。
   *
   * 必须上报而不是只在切走时读一次：滚动本身不写任何 store，只在切标签 /
   * 切视图时才保存的话，用户滚完到下次动作之间的位置从未落盘——任何一次
   * 重新应用位置（切标签回来、重渲染）拿到的都是陈旧值。
   */
  scrolled: [payload: { path: string; topLine: number; scrollY: number }]
}>()

const scroller = ref<HTMLElement | null>(null)
const host = ref<HTMLElement | null>(null)
const rendered = ref<RenderResult | null>(null)
const copiedLang = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

function clearCopiedLang(): void {
  if (copiedTimer !== null) {
    clearTimeout(copiedTimer)
    copiedTimer = null
  }
  copiedLang.value = null
}

/** 导出下拉：三种格式各有各的用途，单图标表达不了选择，所以做成菜单 */
const exportOpen = ref(false)
const exportButton = ref<HTMLElement | null>(null)
const exportMenu = ref({ x: 0, y: 0 })

function toggleExportMenu(): void {
  if (exportOpen.value) {
    exportOpen.value = false
    return
  }
  const rect = exportButton.value?.getBoundingClientRect()
  if (!rect) return
  exportMenu.value = { x: rect.left, y: rect.bottom + 4 }
  exportOpen.value = true
}

function pickExport(format: 'markdown' | 'html' | 'pdf'): void {
  exportOpen.value = false
  emit('export', format)
}

/*
 * 分享按钮：未分享时一键生成链接；**已分享时变成下拉**（复制链接 / 取消分享）。
 *
 * 为什么已分享要改成菜单而不是再点一次就复制：两种状态下的操作完全不同，
 * 同一个点击手势承担两种语义最容易误操作（想复制却取消了分享）。做成菜单后
 * 「当前是什么状态」与「能对它做什么」都写在按钮上。
 */
const shareOpen = ref(false)
const shareButton = ref<HTMLElement | null>(null)
const shareMenu = ref({ x: 0, y: 0 })

function toggleShare(): void {
  if (!props.share) {
    shareOpen.value = false
    emit('share')
    return
  }
  if (shareOpen.value) {
    shareOpen.value = false
    return
  }
  const rect = shareButton.value?.getBoundingClientRect()
  if (!rect) return
  shareMenu.value = { x: rect.left, y: rect.bottom + 4 }
  shareOpen.value = true
}

const shareItems = computed<MenuItem[]>(() => {
  if (!props.share) return []
  return [
    { id: 'share.copy', label: t('reader.shareCopy') },
    // 目录分享撤销后整片内容都不可访问：措辞要说清楚影响面，别让人以为是「取消这一篇」
    ...(props.share.kind === 'dir'
      ? [
          {
            id: 'share.unshare',
            label: t('reader.shareStopDir'),
            danger: true,
            separatorBefore: true,
          },
        ]
      : [
          {
            id: 'share.unshare',
            label: t('reader.shareStop'),
            danger: true,
            separatorBefore: true,
          },
        ]),
  ]
})

function pickShareAction(id: string): void {
  shareOpen.value = false
  if (!props.share) return
  if (id === 'share.copy') emit('copyShareLink', props.share.url)
  else if (id === 'share.unshare') emit('unshare', props.share.id)
}

/*
 * 文档切走时收起菜单：菜单的位置是相对那个按钮算的，换了文档还开着会指向
 * 一篇已经不存在的分享。
 */
watch(
  () => props.share?.id,
  () => {
    shareOpen.value = false
  },
)

const exportItems = computed<MenuItem[]>(() => [
  { id: 'markdown', label: t('reader.exportMarkdown'), hint: '.md' },
  { id: 'html', label: t('reader.exportHtml'), hint: '.html' },
  { id: 'pdf', label: t('reader.exportPdf'), hint: '.pdf' },
])

const { t } = useI18n()

let generation = 0

const wordCount = computed(() => {
  if (!props.doc) return 0
  return props.doc.text.replace(/\s+/g, '').length
})

const readingMinutes = computed(() => Math.max(1, Math.round(wordCount.value / 400)))

/**
 * 渲染用的文档路径（相对链接与图片的解析基准）。
 *
 * 工作区文档用库内相对路径；**单文件必须只给文件名**：它的 `path` 是绝对路径，
 * 拿它当基准会让 `toRootRelative` 把盘符一起带进结果，最终拼出
 * `docvi://local/<id>/C:/Users/…/images/a.png`——图片能显示，但绝对磁盘路径
 * 进了 DOM 属性与截图（URL 里不该出现本机路径）。只给文件名时基准目录为空，
 * 结果就是干净的 `/images/a.png`。
 */
const renderPath = computed(() => {
  const doc = props.doc
  if (!doc) return ''
  if (!isStandaloneDoc(doc)) return doc.path
  return doc.path.split(/[/\\]/).pop() ?? doc.path
})

/**
 * 面包屑：工作区文档按库内路径逐段拆开；单文件把目录合并成一段。
 *
 * 单文件的 path 是绝对路径，逐段拆开会得到 `C: / Users / <用户名> / AppData / …`，
 * 一屏面包屑比正文还长——这不是导航信息，是噪音。
 */
const breadcrumb = computed(() => {
  if (!props.doc) return []
  const path = props.doc.path.replaceAll('\\', '/')
  const segments = path.split('/').filter(Boolean)
  if (!isStandaloneDoc(props.doc)) return segments
  const file = segments.pop() ?? path
  const dir = segments.join('/')
  return dir ? [dir.replace(/^\//, '') || '/', file] : [file]
})

/* ---------- 文档内查找 ---------- */

const findOpen = ref(false)
const findQuery = ref('')
const findRanges = ref<Range[]>([])
const findIndex = ref(0)
const findInput = ref<HTMLInputElement | null>(null)
let findTimer: ReturnType<typeof setTimeout> | null = null

function cancelFindTimer(): void {
  if (findTimer !== null) {
    clearTimeout(findTimer)
    findTimer = null
  }
}

const findCount = computed(() => findRanges.value.length)

function repaint(): void {
  paintMatches(findRanges.value, findIndex.value)
}

function runFind(reset = true): void {
  const surface = host.value?.querySelector<HTMLElement>('.at-doc')
  if (!surface) {
    findRanges.value = []
    clearMatches()
    return
  }
  if (reset) findIndex.value = 0
  findRanges.value = collectMatches(surface, findQuery.value)
  if (findIndex.value >= findRanges.value.length) findIndex.value = 0
  repaint()
  const current = findRanges.value[findIndex.value]
  if (current) scrollToRange(current)
}

function step(delta: number): void {
  if (!findRanges.value.length) return
  const size = findRanges.value.length
  findIndex.value = (findIndex.value + delta + size) % size
  repaint()
  const current = findRanges.value[findIndex.value]
  if (current) scrollToRange(current)
}

function closeFind(): void {
  cancelFindTimer()
  findOpen.value = false
  findQuery.value = ''
  findRanges.value = []
  clearMatches()
}

/** 对外：Ctrl+F 打开查找条 */
function openFind(): void {
  findOpen.value = true
  void nextTick(() => {
    findInput.value?.focus()
    findInput.value?.select()
    if (findQuery.value) runFind()
  })
}

watch(findQuery, value => {
  cancelFindTimer()
  if (!value.trim()) {
    runFind()
    return
  }
  findTimer = setTimeout(() => {
    findTimer = null
    runFind()
  }, 100)
})

/* ---------- 大图查看（图片 / mermaid） ---------- */

/**
 * 看图状态。`svg` 存 mermaid 渲染产物的 outerHTML，`image` 存 URL。
 *
 * 触发方式统一为事件委托：mermaid 的 `<svg>` 是渲染 pass 注入的 DOM、图片是
 * markdown 渲染出的 `<img>`，两者都没有 Vue 组件边界，各写一套监听必然会漏。
 */
const lightbox = ref<{
  open: boolean
  src: string
  kind: 'image' | 'svg'
  title: string
}>({ open: false, src: '', kind: 'image', title: '' })

/**
 * 点击图片 → 打开大图。
 *
 * mermaid 图不再走点击全屏（点图是 hover 探图的常见误触），放大入口收敛为
 * 图容器右上角的「全屏查看」按钮，经 `docvi-mermaid-expand` 事件上报。
 */
function openViewer(target: HTMLElement): boolean {
  const img = target.closest<HTMLImageElement>('img')
  if (img?.src) {
    lightbox.value = { open: true, src: img.currentSrc || img.src, kind: 'image', title: img.alt }
    return true
  }
  return false
}

/** mermaid 图右上角的全屏按钮（renderer-core 注入，bubbles 冒泡到文章容器） */
function onMermaidExpand(event: Event): void {
  const detail = (event as CustomEvent<{ svg?: string; label?: string }>).detail
  if (!detail?.svg) return
  lightbox.value = {
    open: true,
    src: detail.svg,
    kind: 'svg',
    // label 已由 renderer-core 把 mermaid 的内部标识（flowchart-v2 等）翻成中文名
    title: detail.label ?? '图表',
  }
}

/*
 * 灯箱里的 mermaid SVG 是 outerHTML 快照：is-focus / is-hot 的**样式状态**随
 * 快照带进来，但 hover 监听不会——打开后对新注入的 DOM 重挂一次联动，
 * 放大看图（边重叠看不清的主场景）时 hover 同样可用。
 */
watch(
  () => lightbox.value.open && lightbox.value.kind === 'svg',
  async active => {
    if (!active) return
    await nextTick()
    const svg = document.querySelector<SVGSVGElement>('.lightbox__svg svg')
    if (svg) enhanceMermaidSvg(svg)
  },
)

/* ---------- 渲染 ---------- */

/** 主题变了要重渲染：mermaid 的深浅配色在渲染期决定 */
const themeTick = ref(0)

watch(
  () => props.docTheme,
  () => {
    themeTick.value += 1
  },
)

/*
 * 正文的「揭开」门控。
 *
 * 换文档后正文会先以「块起点」进入 DOM，高亮 / 图表 pass 期间还要让出几帧；
 * 若此时内容可见，用户会先看到偏上的位置、再看到它跳到位。所以：定位没完成
 * 之前把正文藏起来（opacity 0，仍参与布局与滚动），骨架盖在上面；等
 * `emit('rendered')`（宿主此刻已做像素精确恢复）之后再揭开。
 *
 * 只在**文档路径变化**时门控：主题切换、同文档重读也会走同一个 watch，
 * 那种情况正文本来就在原处，闪一下骨架反而是噪音。
 */
const revealing = ref(false)
const showSkeleton = ref(false)
let skeletonTimer: ReturnType<typeof setTimeout> | null = null
/**
 * 上一次渲染的文档（用绝对路径而不是 `doc.path`）。
 *
 * 两个工作区可以有同名相对路径（各有一份 `index.md`），只比 `path` 会把
 * 「换库打开同名文档」误判成同文档重渲染，那种情况正需要门控。
 */
let lastRenderedPath: string | null = null
/** 当前 DOM（.at-doc）实际已挂载并渲染出来的文档绝对路径（换文档期间为 null） */
let mountedDocPath: string | null = null
/** 骨架淡出时长，与 CSS 里的 transition 保持一致 */
const SKELETON_FADE_MS = 120

/*
 * 滚动位置上报与恢复守卫声明在渲染 watch（immediate: true）之前，
 * 避免首帧同步回调里触发 TDZ（Cannot access before initialization）。
 */
let scrollReportTimer: ReturnType<typeof setTimeout> | null = null
let pendingScroll: { path: string; topLine: number; scrollY: number } | null = null
/**
 * 正在按记录恢复位置。
 *
 * 恢复本身会触发 scroll 事件：把 scrollTop 设成 1733 后，浏览器还会因布局
 * 重排、图片解码再发出几次 scroll。若这些也上报，最后一条会把刚才恢复的
 * 正确值覆盖成中间态（实测 1733 → 95），于是「恢复成功但界面仍然回顶」。
 *
 * 抑制窗口取 300ms：大于 200ms 的节流间隔，覆盖完整一次恢复。
 */
let restoring = false
let restoringTimer: ReturnType<typeof setTimeout> | null = null

function clearPendingScroll(): void {
  if (scrollReportTimer) {
    clearTimeout(scrollReportTimer)
    scrollReportTimer = null
  }
  pendingScroll = null
}

function beginRestore(): void {
  restoring = true
  if (restoringTimer) clearTimeout(restoringTimer)
  restoringTimer = setTimeout(() => {
    restoring = false
    restoringTimer = null
  }, 300)
}

function beginDocSwitch(): void {
  if (skeletonTimer !== null) {
    clearTimeout(skeletonTimer)
    skeletonTimer = null
  }
  revealing.value = false
  showSkeleton.value = true
}

function finishDocSwitch(): void {
  revealing.value = true
  if (skeletonTimer !== null) clearTimeout(skeletonTimer)
  // 交叉淡入：正文 opacity 0→1、骨架 1→0 同时进行，结束后再摘掉骨架节点
  skeletonTimer = setTimeout(() => {
    showSkeleton.value = false
    skeletonTimer = null
  }, SKELETON_FADE_MS)
}

watch(
  () => [props.doc, props.assetPrefix, props.sourceLines, themeTick.value] as const,
  async ([doc]) => {
    clearMatches()
    findRanges.value = []
    findIndex.value = 0

    if (!doc) {
      rendered.value = null
      mountedDocPath = null
      lastRenderedPath = null
      clearCopiedLang()
      clearPendingScroll()
      showSkeleton.value = false
      emit('outline', [])
      return
    }

    const pathChanged = doc.absolutePath !== lastRenderedPath
    lastRenderedPath = doc.absolutePath
    if (pathChanged) {
      /*
       * 换文档时立刻清空旧文档尚未上报的滚动计时器，并把当前 DOM 标记为未就绪：
       *  - 避免旧文档的 200ms 节流回调落到新激活的标签上；
       *  - 避免宿主在切换瞬间把旧 DOM 的 getTopLine() 当成新文档的锚点。
       */
      mountedDocPath = null
      clearCopiedLang()
      clearPendingScroll()
      beginDocSwitch()
    }

    /*
     * 换文档（含切标签复用本实例）时先把滚动归零。
     *
     * 不归零的话，新正文会先按旧文档的 scrollTop 渲染出来——短文档会卡在
     * 一个错误的中途位置，长文档则会短暂显示「另一篇文档的同一高度」。
     * 必须先开启 restoring 守卫再归零，否则浏览器派发的 scroll 事件会落进上报链路。
     */
    if (scroller.value) {
      beginRestore()
      scroller.value.scrollTop = 0
    }

    const current = ++generation
    /*
     * 渲染耗时埋点（开关关闭时是空函数，零开销）。
     *
     * detail 只放**规模**不放路径：文档路径会泄露本机目录结构，而块数与
     * DOM 规模才是判断「这次 100ms 值不值得优化」的依据。detail 是延迟求值的，
     * 取的是收尾那一刻已挂载的正文规模。
     */
    const finishRender = startPerfTimer('render', 'reader:render', () => {
      const surface = host.value?.querySelector<HTMLElement>('.at-doc')
      return {
        blocks: surface?.querySelectorAll('[data-source-line]').length ?? 0,
        nodes: surface?.querySelectorAll('*').length ?? 0,
      }
    })
    const result = renderMarkdown(doc.text, renderPath.value, {
      // 容器版：站内链接要补仓库段（SPA 路由按 /<仓库>/<路径> 解析）
      ...(props.linkPrefix ? { urlPrefix: props.linkPrefix } : {}),
      // 图片前缀与链接前缀**分开**：桌面端的链接不带前缀，图片必须带资产协议前缀
      assetPrefix: props.assetPrefix,
      // 始终标注源行：切视图要按源行恢复位置（见 props.sourceLines 的说明）
      sourceLines: true,
    })
    rendered.value = result
    emit('outline', result.outline)
    if (result.error) emit('error', result.error)

    await nextTick()
    if (current !== generation) return
    mountedDocPath = doc.absolutePath

    try {
      const surface = host.value?.querySelector<HTMLElement>('.at-doc')
      if (!surface) return

      /*
       * 立刻通知宿主落位：此刻 DOM 已经可测量，而下面的高亮 / 图表还要
       * await 动态导入，会让出事件循环——一旦让出，浏览器就把「顶部」画出来了。
       * 所以恢复滚动必须抢在这两个 pass 之前，不能等 `rendered`。
       */
      emit('contentReady', { path: doc.path })

      // 异步 pass：代际令牌失效则直接丢弃结果
      try {
        await highlightPass(surface)
        if (current !== generation) return
        await mermaidPass(surface, { expandable: true })
      } catch (error) {
        console.warn('[reader] 异步渲染失败', error)
      }
      if (current !== generation) return

      // 查找条开着时，新文档要重新算命中
      if (findQuery.value) runFind()
      /*
       * 在这里收尾而不是更早：用户感知的「渲染完成」包含高亮与图表都画出来。
       * 块数取的是已挂载的正文规模，用来区分「小文档也慢」与「大文档才慢」。
       */
      finishRender()
      emit('rendered', {
        path: doc.path,
        title: result.h1 ?? doc.path.split('/').pop() ?? doc.path,
      })
    } finally {
      /*
       * 只有「本次渲染仍然是最新的一次」才揭开。代际失效时说明用户已经切到
       * 下一篇，那一篇自己会管理门控；这里若抢先揭开，会露出半成品。
       * 放在 finally 而不是末尾：中途 `return`（surface 取不到、代际失效）时
       * 也不能把骨架永久留在屏幕上。
       */
      if (current === generation) finishDocSwitch()
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  generation += 1
  cancelFindTimer()
  clearCopiedLang()
  /* 骨架淡出的定时器必须清掉：卸载后再触发会写已销毁的 ref */
  if (skeletonTimer !== null) {
    clearTimeout(skeletonTimer)
    skeletonTimer = null
  }
  if (restoringTimer !== null) {
    clearTimeout(restoringTimer)
    restoringTimer = null
  }
  clearMatches()
  /* 卸载前把最后一段未上报的滚动位置发出去，否则关闭/切换会丢最后几十像素 */
  flushScroll()
  scroller.value?.removeEventListener('scroll', reportScroll)
})

/** 代码块复制：事件委托，避免给每个块单独绑监听 */
async function onContentClick(event: MouseEvent): Promise<void> {
  const target = event.target as HTMLElement | null
  const button = target?.closest<HTMLElement>('.at-copy')
  if (!button) {
    /*
     * 正文里的每个 `<a>` 都必须在这里接管，两种宿主都一样。
     *
     * 桌面端不接管的表现是「点一下正文里的链接，整个界面空掉」：窗口真的
     * 导航到了目标地址——SPA 的 DOM 与内存状态全没了，地址栏还不存在，
     * 用户只能重启应用。站内链接交给 App 走标签内导航，站外交给系统浏览器。
     *
     * 带修饰键的点击（Ctrl/⌘/Shift/中键）保持浏览器/平台默认语义，不拦。
     */
    const anchor = target?.closest<HTMLAnchorElement>('a[href]')
    if (!anchor) {
      // 图片 / mermaid 图：打开大图查看（缩放 + 拖拽）
      if (target && openViewer(target)) event.preventDefault()
      return
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href || href.startsWith('#')) {
      // 纯锚点：交给浏览器原生滚动（标题锚点属于这一类，不该走宿主路由）
      return
    }
    event.preventDefault()
    if (/^(https?:|mailto:)/i.test(href)) {
      await window.docvi.appOpenExternal(href)
      return
    }
    /*
     * 自包含 HTML：用图解沙箱页开新窗口。
     *
     * 不能让宿主按站内路由去"打开文档"——它不是 Markdown，路由层拿不到内容；
     * 也不能 `window.open` 资产地址——桌面端那是 `docvi://asset/…`，系统浏览器
     * 打不开自定义协议。走沙箱页才能既渲染出来、又不丢「读不到应用存储」的边界。
     * 必须在 preventDefault 之后**同步**发起：内部先开窗再拉内容，保住用户激活。
     */
    if (/\.html?$/i.test(href)) {
      const result = await openHtmlInSandbox({
        title: href.split('/').pop() ?? 'HTML',
        load: async () => {
          const url = linkToAssetUrl(href, {
            linkPrefix: props.linkPrefix ?? '',
            assetPrefix: props.assetPrefix ?? '',
          })
          try {
            const response = await fetch(encodeURI(url))
            if (!response.ok) {
              emit('error', `图解加载失败：HTTP ${response.status}`)
              return null
            }
            return await response.text()
          } catch (error) {
            emit('error', `图解加载失败：${error instanceof Error ? error.message : String(error)}`)
            return null
          }
        },
      })
      if (!result.ok && result.reason) emit('error', result.reason)
      return
    }
    // 站内绝对路径（容器版的分享链接形态）：交给 App 按 SPA 路由打开
    if (href.startsWith('/') && !href.startsWith('//')) {
      emit('navigate', href)
      return
    }
    /*
     * 其余形态（相对路径、`.md`、以及 `file:` 之类）：
     * 渲染管线已把站内链接归一成根相对路径，走到这里说明是作者写了非常规链接。
     * 明示而不是静默失败——静默会让人以为「链接没写对」，实际是宿主没支持。
     */
    emit('error', `无法在应用内打开该链接：${href}`)
    return
  }
  const wrapper = button.closest<HTMLElement>('[class*="language-"]')
  const code = wrapper?.querySelector('pre code')?.textContent ?? ''
  try {
    await navigator.clipboard.writeText(code)
    button.dataset.copied = '1'
    copiedLang.value = wrapper?.className.match(/language-([\w-]+)/)?.[1] ?? null
    if (copiedTimer !== null) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedLang.value = null
      copiedTimer = null
    }, 1400)
    window.setTimeout(() => delete button.dataset.copied, 1400)
  } catch {
    emit('error', '复制失败：剪贴板不可用')
  }
}

/*
 * 滚动位置上报（节流）。
 *
 * 为什么要持续上报：滚动本身不写任何 store。只在切走时读一次的话，用户滚完
 * 但还没做任何动作的那段时间，位置从未落盘——任何一次重新应用位置（切标签
 * 回来、重渲染、主题/字体变化）拿到的都是陈旧值，表现就是「回顶」。
 *
 * 节流 200ms：滚动事件每秒几十次，每次都写 store 会让 session.json 的 600ms
 * 防抖永远不触发（每次都被重置），反而永远写不进去。200ms 既保证「几乎实时」，
 * 又让防抖有机会落盘。
 */
function reportScroll(): void {
  /* 恢复过程或换文档渲染间隙引发的 scroll 不是用户操作，不能写回存储 */
  if (restoring || !mountedDocPath) return
  const el = scroller.value
  if (!el) return
  const surface = host.value?.querySelector<HTMLElement>('.at-doc')
  if (!surface) return
  const blocks = surface.querySelectorAll<HTMLElement>('[data-source-line]')
  const viewportTop = el.getBoundingClientRect().top
  let line = 0
  let found = false
  for (const block of blocks) {
    const value = Number(block.dataset.sourceLine)
    if (!Number.isFinite(value)) continue
    if (block.getBoundingClientRect().bottom <= viewportTop + 1) {
      line = value
      found = true
    } else break
  }
  const firstLine = Number(blocks[0]?.dataset.sourceLine)
  const topLine = found ? line : Number.isFinite(firstLine) ? 0 : -1
  pendingScroll = {
    path: mountedDocPath,
    topLine,
    scrollY: Math.round(el.scrollTop),
  }
  if (scrollReportTimer) return
  scrollReportTimer = setTimeout(() => {
    scrollReportTimer = null
    const payload = pendingScroll
    pendingScroll = null
    if (payload) emit('scrolled', payload)
  }, 200)
}

/** 立刻把待上报的位置发出去（卸载前必须调，否则最后一段滚动丢失） */
function flushScroll(): void {
  if (scrollReportTimer) {
    clearTimeout(scrollReportTimer)
    scrollReportTimer = null
  }
  if (pendingScroll) {
    const payload = pendingScroll
    pendingScroll = null
    emit('scrolled', payload)
  }
}

watch(scroller, el => {
  el?.addEventListener('scroll', reportScroll, { passive: true })
})

/* 供父组件控制（标签切换保位 / 大纲跳转 / 全局快捷键） */
defineExpose({
  host,
  /** 当前 DOM 实际挂载的文档绝对路径（换文档渲染前为 null，防止跨文档误读滚动锚点） */
  getRenderedPath: () => mountedDocPath,
  /** 把待上报的滚动位置立刻发出去（父组件在切走前调，避免丢最后一段） */
  flushScroll,
  openFind,
  getScroll: () => scroller.value?.scrollTop ?? 0,
  /**
   * 视口顶部所在的 0-based 源行（来自最近一个已滚过视口顶部的块）。
   *
   * 与 `getScroll()` 的区别：像素只在同一个视图里有意义，源行可以跨视图搬运。
   * 切到编辑态时用它作为落位锚点——这就是「切视图不该把我正在看的内容甩走」
   * 的实现口径：不看 scrollTop 的绝对值，看的是**正在看哪一段文字**。
   */
  getTopLine: (): number => {
    const el = scroller.value
    const surface = host.value?.querySelector<HTMLElement>('.at-doc')
    if (!el || !surface) return 0
    const blocks = Array.from(surface.querySelectorAll<HTMLElement>('[data-source-line]'))
    if (!blocks.length) return 0
    const viewportTop = el.getBoundingClientRect().top
    let line = 0
    let found = false
    for (const block of blocks) {
      const value = Number(block.dataset.sourceLine)
      if (!Number.isFinite(value)) continue
      // 块的下沿还在视口上方 → 它已经完全滚过去了，取它的起始行
      if (block.getBoundingClientRect().bottom <= viewportTop + 1) {
        line = value
        found = true
      } else break
    }
    /*
     * 返回 -1 表示「这一篇的块都没有可用行号」，与 legit 的 0（用户正看着
     * 开头）区分开。混用同一个 0 会让调用方以为拿到了有效坐标，于是跳过
     * 像素兜底，落点变成顶部。
     */
    if (found) return line
    const firstLine = Number(blocks[0]?.dataset.sourceLine)
    return Number.isFinite(firstLine) ? 0 : -1
  },
  restoreScroll: (y: number) => {
    if (!scroller.value) return
    /* 恢复引发的 scroll 是副作用，不能当作「用户滚到了这里」上报回去 */
    beginRestore()
    scroller.value.scrollTop = y
  },
  /** 内容总高度：排版签名的一部分，用来判断「像素值还算不算数」 */
  getContentHeight: (): number => scroller.value?.scrollHeight ?? 0,
  /**
   * 按比例滚动（0–1）：分屏时左侧源码滚到哪，右侧就滚到对应的相对位置。
   *
   * 用比例而不是像素：两侧内容高度差很大（源码里一个块可能只有一行，
   * 渲染后是几十行表格），像素对齐会让两边越滚越偏。
   */
  scrollToRatio: (ratio: number) => {
    const el = scroller.value
    if (!el) return
    const range = el.scrollHeight - el.clientHeight
    if (range <= 0) return
    beginRestore()
    el.scrollTop = Math.max(0, Math.min(1, ratio)) * range
  },
  /**
   * 按源行滚动：找「起始行 ≤ 目标行」的最后一个块，把它对到视口顶部。
   *
   * 这是分屏同步的主通道（比 scrollToRatio 精确）：两侧内容高度比例不同，
   * 百分比同步会随文档变长越滚越偏；源行是结构上唯一稳定的坐标系。
   * 目标行落在第一个块之前时回到顶部；返回 false 表示没有源行信息可用。
   */
  scrollToSourceLine: (line: number): boolean => {
    const el = scroller.value
    const surface = host.value?.querySelector<HTMLElement>('.at-doc')
    if (!el || !surface) return false
    const blocks = Array.from(surface.querySelectorAll<HTMLElement>('[data-source-line]'))
    if (!blocks.length) return false
    let target: HTMLElement | null = null
    let targetLine = -1
    for (const block of blocks) {
      const value = Number(block.dataset.sourceLine)
      if (!Number.isFinite(value) || value > line) continue
      // 同一行可能有嵌套块（列表容器与列表项）：取最内层，位置更贴近那行文字
      if (value >= targetLine) {
        target = block
        targetLine = value
      }
    }
    if (!target) {
      /*
       * 找不到「起始行 ≤ 目标行」的块，说明目标行落在首个块之前（用户本来
       * 就在最顶上），或者这一篇的块根本没有可用行号。
       *
       * 不能一律 scrollTop = 0 并声称成功：后者会让调用方跳过像素兜底，
       * 于是「记了位置却回顶」。区分方式看目标行：目标行 > 首个块的起始行
       * 却没匹配到，就是行号不可用，返回 false 让调用方走兜底。
       */
      const firstLine = Number(blocks[0]?.dataset.sourceLine)
      if (Number.isFinite(firstLine) && line >= firstLine) return false
      beginRestore()
      el.scrollTop = 0
      return true
    }
    const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    beginRestore()
    el.scrollTop = Math.max(0, top)
    return true
  },
  scrollTo: (selector: string) => {
    const el = scroller.value
    const target = host.value?.querySelector<HTMLElement>(selector)
    if (!el || !target) return
    /*
     * 同 OutlinePanel.jump 的理由：scrollIntoView 会连带滚动 html/body，
     * 一旦 body 被撑高（mermaid 失败残留等）就会把顶栏推出视口。
     * 只动容器自己的 scrollTop。
     */
    const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top
    el.scrollTo({ top: el.scrollTop + delta, behavior: 'smooth' })
  },
})
</script>

<template>
  <!--
    查找条必须放在滚动容器**外面**。
    放在里面（原先写在 article 之后）时，sticky 的自然位置在文档末尾，
    表现是浮层贴到右下角、聚焦输入框还会把整篇文档滚到底。
  -->
  <div class="reader-host">
    <div ref="scroller" class="reader doc-surface">
      <div v-if="!doc" class="reader__empty">
        <FileText :size="28" :stroke-width="1.4" aria-hidden="true" />
        <p class="reader__empty-title">{{ t('empty.reader.title') }}</p>
        <p class="reader__empty-hint">{{ t('empty.reader.hint', { key: `${MOD_LABEL}+O` }) }}</p>
        <p v-if="showTreeHint" class="reader__empty-hint">{{ t('file.outsideHint') }}</p>
        <button v-if="true" class="reader__empty-action" type="button" @click="emit('pickFile')">
          {{ t('empty.reader.open') }}
        </button>
      </div>

      <article
        v-else
        ref="host"
        class="reader__page"
        :class="{ 'is-revealed': revealing }"
        @click="onContentClick"
        @docvi-mermaid-expand="onMermaidExpand"
      >
        <!--
          元信息（路径 / 字数 / 阅读时长 / 体积）放在正文**之前**：
          读者打开一篇长文档前就该知道要花多久，而不是滚到最底部才看到。
          文末不再重复一遍。
        -->
        <div class="reader__meta">
          <nav class="reader__crumb" aria-label="文档路径">
            <span v-for="(seg, i) in breadcrumb" :key="i" class="reader__crumb-item">
              {{ seg }}
            </span>
          </nav>
          <span class="reader__meta-right">
            <span class="reader__stats">
              {{ wordCount }} 字 · 约 {{ readingMinutes }} 分钟 ·
              {{ (doc.size / 1024).toFixed(1) }} KB
            </span>
            <button
              v-if="true"
              ref="exportButton"
              v-tooltip="t('reader.export')"
              class="reader__iconbtn reader__export"
              type="button"
              :aria-label="t('reader.export')"
              :aria-expanded="exportOpen"
              aria-haspopup="menu"
              @click="toggleExportMenu"
            >
              <Download :size="13" :stroke-width="1.8" />
            </button>
            <button
              v-if="true"
              ref="shareButton"
              v-tooltip="share ? t('reader.shareActive') : t('reader.share')"
              class="reader__iconbtn reader__share"
              :class="{ 'is-shared': share }"
              type="button"
              :aria-label="share ? t('reader.shareActive') : t('reader.share')"
              :aria-expanded="share ? shareOpen : undefined"
              :aria-haspopup="share ? 'menu' : undefined"
              @click="toggleShare"
            >
              <Share2 :size="13" :stroke-width="1.8" />
            </button>
          </span>
        </div>

        <div v-if="rendered?.error" class="reader__warn">
          <AlertTriangle :size="14" :stroke-width="1.8" />
          <span>{{ rendered.error }}</span>
        </div>

        <!-- eslint-disable-next-line vue/no-v-html -- 内容来自本地 Markdown 管线，非用户输入 -->
        <div class="at-doc" v-html="rendered?.html" />

        <footer v-if="copiedLang" class="reader__meta reader__meta--foot">
          <span class="reader__copied">已复制 {{ copiedLang }}</span>
        </footer>
      </article>
    </div>

    <!--
      正文还没落到目标位置时的占位。盖在滚动容器之上（绝对定位），
      所以滚到哪个位置看到的都是同一块骨架，不会随文档滚动跑掉。
    -->
    <div
      v-if="doc && showSkeleton"
      class="reader__skeleton"
      :class="{ 'is-leaving': revealing }"
      aria-hidden="true"
    >
      <div class="reader__skeleton-inner">
        <span class="reader__skeleton-bar reader__skeleton-bar--title" />
        <span v-for="n in 12" :key="n" class="reader__skeleton-bar" />
      </div>
    </div>

    <!--
      导出菜单挂在滚动容器外面，与查找条同理：放在 reader 里会随内容滚动，
      长文档滚到一半时菜单就飘到视口外了。
    -->
    <ContextMenu
      :open="exportOpen"
      :x="exportMenu.x"
      :y="exportMenu.y"
      :items="exportItems"
      :anchor="exportButton"
      @close="exportOpen = false"
      @select="pickExport($event as 'markdown' | 'html' | 'pdf')"
    />

    <!-- 已分享时的操作菜单：与导出菜单同一个组件与同样的定位规则 -->
    <ContextMenu
      :open="shareOpen"
      :x="shareMenu.x"
      :y="shareMenu.y"
      :items="shareItems"
      :anchor="shareButton"
      @close="shareOpen = false"
      @select="pickShareAction"
    />

    <!-- 画布右上角浮层：不参与滚动、不占文档高度 -->
    <div v-if="findOpen" class="findbar">
      <Search :size="13" :stroke-width="1.8" class="findbar__icon" />
      <input
        ref="findInput"
        v-model="findQuery"
        class="findbar__input"
        type="text"
        placeholder="在文档中查找"
        autocomplete="off"
        spellcheck="false"
        @keydown.enter.exact.prevent="step(1)"
        @keydown.shift.enter.prevent="step(-1)"
        @keydown.esc.prevent="closeFind"
      />
      <span class="findbar__count">
        {{ findCount ? `${findIndex + 1} / ${findCount}` : findQuery ? '无结果' : '' }}
      </span>
      <button
        class="findbar__btn"
        type="button"
        aria-label="上一个"
        :disabled="!findCount"
        @click="step(-1)"
      >
        <ChevronUp :size="14" :stroke-width="2" />
      </button>
      <button
        class="findbar__btn"
        type="button"
        aria-label="下一个"
        :disabled="!findCount"
        @click="step(1)"
      >
        <ChevronDown :size="14" :stroke-width="2" />
      </button>
      <button class="findbar__btn" type="button" aria-label="关闭查找" @click="closeFind">
        <X :size="14" :stroke-width="2" />
      </button>
    </div>

    <!-- 大图查看：图片与 mermaid 图共用（缩放 + 拖拽 + Esc 关闭） -->
    <ImageLightbox
      :open="lightbox.open"
      :src="lightbox.src"
      :kind="lightbox.kind"
      :title="lightbox.title"
      :downloadable="lightbox.kind === 'svg'"
      @close="lightbox.open = false"
    />
  </div>
</template>

<style scoped>
/* 画布容器：只负责给查找条提供定位基准，本身不滚动 */
.reader-host {
  position: relative;
  height: 100%;
  min-height: 0;
}

.reader {
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: var(--dv-doc-bg, var(--dv-ui-bg));
}

.reader__empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0 24px;
  text-align: center;
  color: var(--dv-ui-text-dim);
  font-size: 12.5px;
}

.reader__empty p {
  margin: 0;
}

.reader__empty-title {
  font-size: 13.5px;
  color: var(--dv-ui-text-2);
}

.reader__empty-hint {
  max-width: 340px;
  line-height: 1.65;
}

.reader__empty-hint kbd {
  padding: 1px 4px;
  border: 1px solid var(--dv-ui-line);
  border-bottom-width: 2px;
  border-radius: 3px;
  background: var(--dv-ui-surface-2);
  font-family: var(--dv-ed-font, ui-monospace, monospace);
  font-size: 10.5px;
  color: var(--dv-ui-text-muted);
}

.reader__empty-action {
  margin-top: 6px;
  height: 30px;
  padding: 0 14px;
  border: 1px solid var(--dv-ui-line-soft);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-2);
  color: var(--dv-ui-text-2);
  font-size: 12px;
  cursor: pointer;
}

.reader__empty-action:hover {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

/*
 * 内容宽度跟随全局开关：`--dv-content-max` 在 tokens.css 里按
 * html[data-content-width] 切换（full = none，measure = 可读行宽）。
 *
 * ⚠️ 不要在这里写 `:global(html[...]) .reader__page`：Vue scoped CSS 要求
 * `:global()` 包裹**整条**选择器，写成「全局祖先 + 局部后代」会被编译成
 * 只对 html 生效——实测给 <html> 加了 40px padding，整个窗口缩成 604px。
 */
/*
 * 揭开门控：正文默认不可见（仍参与布局，滚动位置照常设置），
 * 定位完成后淡入。硬切会让「骨架 → 正文」看起来像一次白闪。
 */
.reader__page {
  max-width: var(--dv-content-max, none);
  margin: 0 auto;
  padding: 40px 32px 96px;
  opacity: 0;
  transition: opacity 120ms var(--dv-ui-ease);
}

.reader__page.is-revealed {
  opacity: 1;
}

/*
 * 骨架：绝对定位盖在滚动容器上，不随正文滚动。
 * 底色必须与阅读区一致，否则交叉淡入时会看到两种背景在叠。
 */
.reader__skeleton {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background: var(--dv-doc-bg, var(--dv-ui-bg));
  pointer-events: none;
  opacity: 1;
  transition: opacity 120ms var(--dv-ui-ease);
}

.reader__skeleton.is-leaving {
  opacity: 0;
}

.reader__skeleton-inner {
  max-width: var(--dv-content-max, none);
  margin: 0 auto;
  padding: 40px 32px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.reader__skeleton-bar {
  height: 12px;
  border-radius: 3px;
  background: var(--dv-ui-surface-3);
  opacity: 0.45;
  animation: reader-skeleton-pulse 1.4s ease-in-out infinite;
}

.reader__skeleton-bar--title {
  height: 24px;
  width: 46%;
  margin-bottom: 8px;
}

/* 逐行错开宽度：等长条看起来像表格，错落的更像正文段落 */
.reader__skeleton-bar:nth-child(3n) {
  width: 94%;
}
.reader__skeleton-bar:nth-child(3n + 1) {
  width: 78%;
}
.reader__skeleton-bar:nth-child(3n + 2) {
  width: 88%;
}
.reader__skeleton-bar:nth-child(5n) {
  width: 56%;
}

@keyframes reader-skeleton-pulse {
  0%,
  100% {
    opacity: 0.3;
  }
  50% {
    opacity: 0.55;
  }
}

@media (prefers-reduced-motion: reduce) {
  .reader__page,
  .reader__skeleton {
    transition: none;
  }
  .reader__skeleton-bar {
    animation: none;
    opacity: 0.4;
  }
}

/*
 * 元信息条：路径在左、字数/时长/体积在右，同一条基线。
 * 窄屏放不下时换行，路径仍在上、统计在下。
 */
.reader__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px 16px;
  margin-bottom: 22px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--dv-doc-border);
  font-size: 11.5px;
  color: var(--dv-doc-text-muted);
}

.reader__meta--foot {
  justify-content: flex-start;
  margin-top: 32px;
  margin-bottom: 0;
  padding-bottom: 0;
  border-bottom: none;
  border-top: 1px solid var(--dv-doc-border);
  padding-top: 14px;
}

.reader__crumb {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.reader__crumb-item + .reader__crumb-item::before {
  content: '/';
  margin-right: 6px;
  opacity: 0.5;
}

.reader__stats {
  flex: none;
  font-variant-numeric: tabular-nums;
}

/* 元信息右端：字数统计 + 分享按钮。分享是可选动作，默认低对比，不抢正文注意力 */
.reader__meta-right {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

/*
 * ⚠️ 必须用 flex 居中，并让图标 display:block。
 *
 * 原先是 `display: grid; place-items: center`：lucide 图标是**行内**元素，
 * 放进网格轨道会被行盒撑高（实测行高 18.67px，而图标自身 13px），于是图标
 * 被挤得偏右 2px 多，视觉上就是「歪了」。去掉行盒、改用 flex 居中，
 * 水平与垂直留白才会严格相等。
 */
.reader__iconbtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  width: 22px;
  height: 22px;
  border: 1px solid transparent;
  border-radius: var(--dv-radius-sm);
  background: transparent;
  color: var(--dv-doc-text-muted);
  cursor: pointer;
  transition:
    background var(--dv-dur-1) var(--dv-ease),
    color var(--dv-dur-1) var(--dv-ease),
    border-color var(--dv-dur-1) var(--dv-ease);
}

.reader__iconbtn > svg {
  display: block;
}

.reader__iconbtn:hover {
  border-color: var(--dv-doc-border);
  background: color-mix(in srgb, var(--dv-doc-text-muted) 10%, transparent);
  color: var(--dv-doc-text);
}

/*
 * 已分享态：图标转强调色 + 淡强调底色 + 强调描边。
 *
 * 不用「图标角上叠一个小圆点」：Share2 本身就有三个小圆点，右上角再压一个
 * 大小相近的实心点，视觉上直接糊进图标里，读不出「这是一个状态标记」。
 * 改成整个按钮换底色+描边：状态是**结构性**的（按钮整体被点亮），
 * 不依赖用户分辨某个像素是图标的一部分还是额外标记。
 */
.reader__iconbtn.is-shared {
  color: var(--dv-doc-accent);
  border-color: color-mix(in srgb, var(--dv-doc-accent) 35%, transparent);
  background: color-mix(in srgb, var(--dv-doc-accent) 12%, transparent);
}

.reader__warn {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 16px;
  padding: 9px 12px;
  border: 1px solid color-mix(in srgb, var(--dv-doc-danger) 30%, transparent);
  border-radius: var(--dv-radius-sm);
  background: color-mix(in srgb, var(--dv-doc-danger) 8%, transparent);
  color: var(--dv-doc-danger);
  font-size: 12.5px;
}

.reader__copied {
  color: var(--dv-doc-ok);
}

.findbar {
  position: absolute;
  top: 10px;
  right: 18px;
  z-index: 5;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px 5px 10px;
  border: 1px solid var(--dv-ui-line);
  border-radius: var(--dv-ui-radius-sm);
  background: var(--dv-ui-surface-2);
  box-shadow: var(--dv-ui-shadow-2);
}

.findbar__icon {
  color: var(--dv-ui-text-dim);
}

.findbar__input {
  width: 190px;
  border: none;
  background: transparent;
  color: var(--dv-ui-text);
  font-size: 12.5px;
  outline: none;
}

.findbar__count {
  min-width: 54px;
  text-align: right;
  font-size: 11px;
  color: var(--dv-ui-text-dim);
  font-variant-numeric: tabular-nums;
}

.findbar__btn {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--dv-ui-text-muted);
  cursor: pointer;
}

.findbar__btn:hover:not(:disabled) {
  background: var(--dv-ui-surface-3);
  color: var(--dv-ui-text);
}

.findbar__btn:disabled {
  opacity: 0.35;
  cursor: default;
}
</style>
