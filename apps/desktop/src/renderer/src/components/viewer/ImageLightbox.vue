<script setup lang="ts">
/**
 * ImageLightbox —— 正文图片 / mermaid 图的大图查看（缩放 + 拖拽）。
 *
 * 文档正文的阅读列有宽度上限，宽图与密集图表在列内看不清细节；浏览器原生
 * 「在新标签打开图片」会丢掉阅读上下文（回来说不清看的是哪一篇）。这里给一个
 * 覆盖层：原图铺满视口、滚轮缩放、按住拖拽、一键适应与 100%。
 *
 * 为什么单独做成通用组件而不是各组件内部实现：mermaid 是渲染 pass 注入的 DOM、
 * 图片是 markdown 渲染出来的 `<img>`，两者都没有 Vue 组件边界。统一由阅读视图
 * 在**事件委托**里打开这一个覆盖层，行为只有一份。
 *
 * 无障碍：Esc 关闭；覆盖层 `role="dialog"` + `aria-modal`；打开时焦点移到关闭按钮。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

import { useZoomPan } from './useZoomPan'
import { pinSize } from './svg-size'
import ZoomBar from './ZoomBar.vue'

const props = defineProps<{
  open: boolean
  /** 图片来源：图片 URL，或 mermaid 渲染出的 SVG 字符串 */
  src: string | null
  /** `svg` 时 src 是 SVG 源码（mermaid 产物），不走 <img> */
  kind: 'image' | 'svg'
  /** 文件名 / 图题，用作标题与下载名 */
  title?: string
  /** 是否允许下载（mermaid 允许导出 SVG；跨域图片会被浏览器拦住，故默认关） */
  downloadable?: boolean
}>()

const emit = defineEmits<{ close: [] }>()

const viewportRef = ref<HTMLElement | null>(null)
const contentRef = ref<HTMLElement | null>(null)
const rootRef = ref<HTMLElement | null>(null)
const {
  percent,
  dragging,
  style,
  fit: fitZoom,
  zoomBy,
  reset,
  takeBackgroundClick,
} = useZoomPan(viewportRef, contentRef, {
  /*
   * 下限给到 5%（20000px 超大图在常见窗口内也能装下并居中），不设 fitFloor：
   * 旧实现曾把 svg 的 fitFloor 钉成 1（100%），导致大图一打开就固定 100% 卡在
   * 左上角——流程图/树图左上角常是空白，用户打开以为图没渲染出来。
   * 打开时先完整居中展示全貌，细节交给滚轮缩放、拖拽和「100%」按钮。
   */
  min: 0.05,
  max: 8,
  beforeFit: pinSvgSize,
})

/** 「适应」按钮：完整装下并居中 */
function fit(): void {
  fitZoom(24, false)
  applySvgTransform()
}

const svgMarkup = computed(() => (props.kind === 'svg' ? (props.src ?? '') : ''))

function applySvgTransform(): void {
  const svg = contentRef.value?.querySelector('svg')
  if (!svg) return
  svg.style.transform = style.value.transform
  svg.style.transformOrigin = style.value.transformOrigin
}

/**
 * mermaid 产物把根 `<svg>` 写成 `width="100%"`（配 `max-width: 原宽px`）。
 *
 * 这在正文里是对的——跟随阅读列自适应。但放进灯箱的 `width: max-content`
 * 容器后，百分比宽度失去可参照的包含块，浏览器回落到 SVG 的初始值 300px：
 * 800×949 的图被排成 300×356，再被「适应」放大，字糊成一团（实测就是这个）。
 *
 * 所以打开时把宽度**钉成 viewBox 的实际尺寸**，让「100%」变成确定值。
 */
function pinSvgSize(): void {
  const svg = contentRef.value?.querySelector('svg')
  if (!svg) return
  // 去掉正文 hover 快照可能带进来的聚焦态，避免灯箱打开时图本身被淡出
  if (svg.classList.contains('is-focus')) {
    svg.classList.remove('is-focus')
    for (const el of svg.querySelectorAll('.is-hot')) el.classList.remove('is-hot')
  }
  if (svg.dataset.docviPinned !== '1') {
    const box = svg.getAttribute('viewBox')
    const size = pinSize(svg.getAttribute('width'), box)
    if (size) {
      svg.setAttribute('width', String(size.width))
      svg.setAttribute('height', String(size.height))
      svg.style.width = `${size.width}px`
      svg.style.height = `${size.height}px`
      // 正文那条 max-width 会把钉好的宽度压回去，必须清掉
      svg.style.maxWidth = 'none'
      svg.style.maxHeight = 'none'
    }
    svg.dataset.docviPinned = '1'
  }
  /*
   * 变换必须落在 `<svg>` 自身，不能落在 HTML 包裹层：Chromium 对「HTML 包裹层
   * 带 transform + 内含 SVG」有绘制缺陷——`<rect>` 跟着缩放、`<text>` 不跟，
   * 放大后框和字完全错位（useZoomPan 顶部注释里有完整记录）。
   */
  applySvgTransform()
}

// 开着灯箱时换了图源（连点两张图）：重新钉尺寸并适配，否则沿用上一张的比例
watch(
  () => props.src,
  async () => {
    if (!props.open) return
    await nextTick()
    const img = contentRef.value?.querySelector('img')
    if (img && !img.complete) {
      await new Promise<void>(resolve => {
        img.addEventListener('load', () => resolve(), { once: true })
        img.addEventListener('error', () => resolve(), { once: true })
      })
    }
    pinSvgSize()
    fitZoom()
    applySvgTransform()
  },
)

// 缩放/平移变化时同步到 SVG 自身
watch(style, () => {
  applySvgTransform()
})

function close(): void {
  emit('close')
}

/**
 * 点背景关闭的判定。
 *
 * 为什么不能用 `@click.self="close"`：`useZoomPan` 在 pointerdown 时会
 * `setPointerCapture(viewport)`，捕获之后**所有** click 的 target 都变成 viewport
 * ——哪怕手指按在 SVG 正中央。于是「双击图表」的第二下会命中 `.self`，
 * 看图看一半图就关了（用户报的「拖拽两次比较快就被当成双击关掉」正是这条）。
 *
 * 真正的判据是手势起点：起点在内容上 = 不是点背景，一律不关。
 */
function onViewportClick(): void {
  if (takeBackgroundClick()) close()
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  }
}

/** 100%：把缩放复位到实际像素，而不是「适应视口」 */
function actualSize(): void {
  reset()
}

function download(): void {
  if (!props.downloadable || !props.src) return
  let href = props.src
  let revoke = false
  if (props.kind === 'svg') {
    href = URL.createObjectURL(new Blob([props.src], { type: 'image/svg+xml' }))
    revoke = true
  }
  const link = document.createElement('a')
  link.href = href
  link.download = `${props.title?.trim() || 'diagram'}.svg`
  link.click()
  if (revoke) URL.revokeObjectURL(href)
}

watch(
  () => props.open,
  async open => {
    if (open) {
      document.addEventListener('keydown', onKeydown)
      await nextTick()
      // 等图片拿到自然尺寸再适应：否则 fit 会按 0×0 算出 100%
      const img = contentRef.value?.querySelector('img')
      if (img && !img.complete) {
        await new Promise<void>(resolve => {
          img.addEventListener('load', () => resolve(), { once: true })
          img.addEventListener('error', () => resolve(), { once: true })
        })
      }
      // SVG 先钉死尺寸再算适应：百分比宽度在 max-content 容器里没有参照
      pinSvgSize()
      fitZoom()
      applySvgTransform()
      /*
       * ⚠️ 焦点必须落在**容器**（tabindex="-1"）上，不能落在关闭按钮上。
       *
       * 落在按钮上时，空格与回车都会触发浏览器默认的按钮激活——用户在图上
       * 按空格想拖动、或用键盘导航时，灯箱会「莫名其妙自己关掉」。这个现象
       * 曾被误报成「文件变更导致全屏被关」，实测（probe-mermaid-lightbox-survive）
       * 证明外部改盘 / 切主题 / resize / 点空白都不会关它，只有这一条会。
       *
       * 焦点仍在灯箱内：Esc 监听是 document 级的，Tab 也能走到各个按钮。
       */
      rootRef.value?.focus()
      return
    }
    document.removeEventListener('keydown', onKeydown)
  },
)

onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <!--
    `doc-surface` 是必需类名，不是装饰：组件配色用的 `--dv-c-*` token
    只在 `.doc-surface` 上定义（见 renderer-core 的 theme.css）。灯箱挂在
    阅读滚动容器的**兄弟节点**上，不声明的后果是所有颜色变量都是 undefined——
    背景变透明、正文从底下透出来，按钮边框与文字色也全部失效。
  -->
  <div
    v-if="open && src"
    ref="rootRef"
    class="lightbox doc-surface"
    role="dialog"
    aria-modal="true"
    :aria-label="title || '查看大图'"
    tabindex="-1"
  >
    <header class="lightbox__head">
      <span class="lightbox__title">{{ title || '查看大图' }}</span>
      <ZoomBar :percent="percent" @zoom-in="zoomBy(1.2)" @zoom-out="zoomBy(1 / 1.2)" @fit="fit" />
      <button type="button" class="lightbox__btn" @click="actualSize">100%</button>
      <button
        v-if="downloadable && kind === 'svg'"
        type="button"
        class="lightbox__btn"
        @click="download"
      >
        下载 SVG
      </button>
      <button
        type="button"
        class="lightbox__btn lightbox__btn--close"
        aria-label="关闭大图"
        @click="close"
      >
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </header>

    <div
      ref="viewportRef"
      class="lightbox__viewport"
      :class="{ 'is-dragging': dragging }"
      @click="onViewportClick"
    >
      <!--
        SVG 的变换挂在 svg 自身（见 pinSvgSize 与 useZoomPan 顶部注释），
        所以包裹层只对位图应用 transform；两层都挂会缩放两次。
      -->
      <div ref="contentRef" class="lightbox__content" :style="kind === 'svg' ? undefined : style">
        <!-- eslint-disable-next-line vue/no-v-html -- SVG 来自 mermaid 渲染产物，非用户输入 -->
        <div v-if="kind === 'svg'" class="lightbox__svg" v-html="svgMarkup" />
        <img v-else :src="src" :alt="title || ''" class="lightbox__img" draggable="false" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  /*
   * 顶部让出窗口按钮带，**铺满其余全部窗口**。
   *
   * 窗口按钮由系统画在标题栏那一条上：Windows 在右上（最小化/最大化/关闭），
   * macOS 在左上（红绿灯）。灯箱要是不让位，自己的功能按钮就落进同一条带里
   * ——最右那个关闭按钮会被窗口的 ✕ 盖住，点下去关的是窗口而不是大图。
   *
   * 让位方式是把**头栏**下移一个标题栏高度，而不是把整个覆盖层往下缩：
   * 后者会让应用标题栏（搜索框、面板开关）浮在大图上方，全屏看图时非常割裂。
   * 现在覆盖层仍铺满全窗，顶部那条带只有系统按钮，没有我们的控件。
   */
  padding-top: var(--dv-ui-titlebar-h, 0px);
  /*
   * 必须完全不透明。
   *
   * 旧实现是「96% 底色 + backdrop-filter: blur(2px)」——那层模糊只在 4% 的
   * 空隙里起作用，结果正文与侧栏在图表背后糊成一片灰影，读图时始终有一层
   * 干扰纹理（mermaid 图尤其明显：图形本身就是细线稿）。大图查看的前提是
   * 眼睛只看这一张图，所以这里用实底。
   */
  background: var(--dv-doc-bg);
}

.lightbox__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.9rem;
  border-bottom: 1px solid var(--dv-c-border);
  background: var(--dv-c-surface);
}

.lightbox__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dv-c-text-2);
  font-size: 0.82rem;
}

.lightbox__btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 1.6rem;
  padding: 0 0.5rem;
  border: 1px solid var(--dv-c-border);
  border-radius: var(--dv-radius-sm);
  background: var(--dv-doc-bg);
  color: var(--dv-c-text-2);
  font-size: 0.76rem;
  cursor: pointer;
}

.lightbox__btn:hover {
  border-color: var(--dv-c-accent);
  color: var(--dv-c-accent);
}

.lightbox__btn--close {
  width: 1.6rem;
  padding: 0;
}

.lightbox__viewport {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}

.lightbox__viewport.is-dragging {
  cursor: grabbing;
}

/*
 * 内容盒必须「按原尺寸排版、由 transform 缩放」：
 * 给 img 设 max-width 会让用户在放大后看到的仍是缩过的位图，白放大一场。
 */
.lightbox__content {
  transform-origin: 0 0;
  width: max-content;
  /*
   * SVG 的 transform 挂在 <svg> 自身而非此容器：缩小居中时容器未变换的盒模型
   * 仍盖在左上角大片空白处。关掉包裹层指针命中，只让实际图片 / SVG 接事件，
   * 这样点到缩放后图表以外的任何空白处都能正确关闭灯箱。
   */
  pointer-events: none;
  /* 拖拽是这里的主动作，任何位置都不该出选区（拖完满屏蓝底） */
  user-select: none;
}

.lightbox__img {
  display: block;
  pointer-events: auto;
  /* 防止超大图在 100% 下把内存打爆：只做上限约束，不参与缩放计算 */
  max-width: none;
  user-select: none;
  -webkit-user-drag: none;
}

.lightbox__svg {
  display: block;
  pointer-events: none;
}

.lightbox__svg :deep(svg) {
  display: block;
  pointer-events: auto;
  max-width: none !important;
  max-height: none !important;
  /*
   * 变换由脚本写在 svg 自身（Chromium 下 svg 文字不跟随 HTML 包裹层缩放）。
   * 这里只声明变换原点，与脚本的 transform 配合。
   */
  transform-origin: 0 0;
  user-select: none;
}
</style>
