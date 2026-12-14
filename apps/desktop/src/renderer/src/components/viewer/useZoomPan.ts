import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Ref } from 'vue'

import { computeFitTransform, computeResetTransform } from './svg-size'

/**
 * useZoomPan —— 画布类组件的滚轮缩放 + 拖拽平移（流程图 / 状态机 / 表关系图共用）。
 *
 * 为什么不是滚动条（2026-10-19 用户反馈）：宽图在窄容器里用滚动条只能左右挪一屏，
 * 想「先看全貌再决定看哪块」做不到；滚轮缩放 + 拖拽是图形阅读的惯用手势。
 *
 * 约定：
 * - 视口 = `overflow: hidden` 的容器（viewportRef）；测量对象 = contentRef；
 * - 变换原点固定左上角（`transform-origin: 0 0`），平移/缩放都换算到视口坐标；
 * - 滚轮缩放以光标位置为锚点（光标下的那一点保持不动）；
 * - **已到缩放下限/上限时不再拦截滚轮**——否则鼠标停在图上就滚不动页面。
 *
 * ⚠️ 变换必须落在 **SVG 元素自身**，不能落在包裹它的 div 上：
 * Chromium 对「HTML 包裹层带 CSS transform + 内含 SVG」的组合有绘制缺陷——
 * `<text>` 的字形不跟随 transform 缩放，而 `<rect>` 会。实测 300% 下节点框放大 3 倍、
 * 文字仍按 100% 绘制（用户截图里「框小字大、完全错位」就是它）。
 * 把 transform 挂到 `<svg>` 上，文字与图形同层重新栅格化，任意倍率都清晰且对齐。
 * 纯 HTML 内容（表关系图）没有这个问题，直接把 style 绑在包裹层即可。
 */
export interface ZoomPanOptions {
  /** 最小缩放（缺省 0.35） */
  min?: number
  /** 最大缩放（缺省 3） */
  max?: number
  /**
   * 「适应」的可读下限（缺省 0 = 不设限，优先完整展示全图并居中）。
   *
   * 传函数表示下限随内容类型变化。
   */
  fitFloor?: number | (() => number)
  /** 每次测量内容尺寸（fit / reset）前执行，供宿主先把 SVG 钉成真实 viewBox 尺寸 */
  beforeFit?: () => void
}

export function useZoomPan(
  viewportRef: Ref<HTMLElement | null>,
  contentRef: Ref<HTMLElement | null>,
  options: ZoomPanOptions = {},
) {
  const min = options.min ?? 0.35
  const max = options.max ?? 3
  const floorOf = (): number =>
    typeof options.fitFloor === 'function' ? options.fitFloor() : (options.fitFloor ?? 0)
  const scale = ref(1)
  const tx = ref(0)
  const ty = ref(0)
  const dragging = ref(false)
  const percent = computed(() => Math.round(scale.value * 100))

  let pointerId = -1
  let startX = 0
  let startY = 0
  let originTx = 0
  let originTy = 0
  let moved = false
  let suppressClick = false
  /**
   * 本次手势是否**起于空白处**（不是图表内容上）。
   *
   * 必须在这里记，不能在 click 里看 `event.target`：`onPointerDown` 会
   * `setPointerCapture(viewport)`，一旦捕获，后续 click 的 target 恒为 viewport
   * ——哪怕手指按在 SVG 正中央。只看 target 会把「双击图表」误判成「点空白」，
   * 于是双击就把灯箱关掉了。
   */
  let startedOnBackground = false
  /** 用户是否手动调整过（手动调整后窗口 resize 不再自动回中） */
  let touched = false

  const style = computed(() => ({
    transform: `translate(${tx.value}px, ${ty.value}px) scale(${scale.value})`,
    transformOrigin: '0 0',
  }))

  const clamp = (value: number) => Math.min(max, Math.max(min, value))

  /**
   * 视口的**内容区**尺寸（扣掉 padding）。
   *
   * 内容元素排在 padding 内侧，而 `clientWidth/clientHeight` 含 padding。
   * 拿含 padding 的尺寸去算居中，左右留白会差出「两倍 padding」——实测
   * 13px 的偏差就来自画布的 `padding: 0.4rem`。居中必须按内容区算。
   */
  function contentBox(viewport: HTMLElement): { w: number; h: number } {
    const style = getComputedStyle(viewport)
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
    return { w: viewport.clientWidth - padX, h: viewport.clientHeight - padY }
  }

  function zoomAt(next: number, anchorX: number, anchorY: number) {
    const target = clamp(next)
    if (target === scale.value) return
    const ratio = target / scale.value
    tx.value = anchorX - (anchorX - tx.value) * ratio
    ty.value = anchorY - (anchorY - ty.value) * ratio
    scale.value = target
    touched = true
  }

  /** 按视口尺寸把内容居中（缩放保持 1） */
  function reset(padding = 24) {
    const viewport = viewportRef.value
    const content = contentRef.value
    if (!viewport || !content) {
      scale.value = 1
      tx.value = 0
      ty.value = 0
      return
    }
    options.beforeFit?.()
    const box = contentBox(viewport)
    const next = computeResetTransform({
      contentW: content.offsetWidth,
      contentH: content.offsetHeight,
      viewportW: box.w,
      viewportH: box.h,
      padding,
    })
    scale.value = next.scale
    tx.value = next.tx
    ty.value = next.ty
    // 「回到默认」= 恢复自动跟随容器，不算手动调整
    touched = false
  }

  /**
   * 缩放到刚好装下并居中（超大图会缩到 min 为止）。
   *
   * `honorFloor = false` 用于「适应」按钮：用户点它就是要看全貌，此时可读下限让位。
   */
  function fit(padding = 24, honorFloor = true) {
    const viewport = viewportRef.value
    const content = contentRef.value
    if (!viewport || !content) return
    options.beforeFit?.()
    const box = contentBox(viewport)
    const next = computeFitTransform({
      contentW: content.offsetWidth,
      contentH: content.offsetHeight,
      viewportW: box.w,
      viewportH: box.h,
      padding,
      min,
      max,
      fitFloor: honorFloor ? floorOf() : 0,
    })
    if (!next) return
    scale.value = next.scale
    tx.value = next.tx
    ty.value = next.ty
    // 「适应」恢复自动跟随窗口尺寸
    touched = false
  }

  function zoomBy(factor: number) {
    const viewport = viewportRef.value
    if (!viewport) return
    zoomAt(scale.value * factor, viewport.clientWidth / 2, viewport.clientHeight / 2)
  }

  /** 直接设平移量（focusTable 这类「把某块拖到视口中心」的场景用） */
  function panTo(x: number, y: number) {
    tx.value = x
    ty.value = y
    touched = true
  }

  function onWheel(event: WheelEvent) {
    const viewport = viewportRef.value
    if (!viewport) return
    // Ctrl/⌘ + 滚轮是浏览器缩放，交给浏览器
    if (event.ctrlKey || event.metaKey) return
    const next = scale.value * Math.exp(-event.deltaY * 0.0015)
    const clamped = clamp(next)
    // 已到边界：不拦截，让页面正常滚动
    if (clamped === scale.value) return
    event.preventDefault()
    const rect = viewport.getBoundingClientRect()
    zoomAt(next, event.clientX - rect.left, event.clientY - rect.top)
  }

  /**
   * 拖拽期间禁止文本选中。
   *
   * 直接改 `document.body.style.userSelect`，不走「加一个 body class」：
   * 旧实现加的是 `.at-drag-lock`，而全仓**没有任何一条规则**定义它——
   * 类名加上去了、样式不存在，拖动照样选中一片文字，日志与报错一概没有。
   * 内联样式自己生效，不依赖某个样式表被谁引入。
   */
  let previousUserSelect = ''

  function lockSelection(lock: boolean): void {
    const body = document.body
    if (lock) {
      previousUserSelect = body.style.userSelect
      body.style.userSelect = 'none'
      return
    }
    body.style.userSelect = previousUserSelect
  }

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0) return
    const target = event.target as Element | null
    // 按钮、链接、页签等交互元素上不启动拖拽（否则点不动）
    if (target?.closest('button, a, input, select, textarea, [role="tab"]')) return
    const viewport = viewportRef.value
    if (!viewport) return
    /*
     * 记下起手位置是否落在图表内容上——必须在 setPointerCapture 之前取，
     * 抓到 viewport 之后 target 就永远是 viewport 了（见 startedOnBackground 注释）。
     */
    startedOnBackground = !target?.closest('.lightbox__content')
    lockSelection(true)
    pointerId = event.pointerId
    startX = event.clientX
    startY = event.clientY
    originTx = tx.value
    originTy = ty.value
    moved = false
    dragging.value = true
    // preventDefault 让浏览器不再把它当成选区的起点（触屏同理）
    event.preventDefault()
    viewport.setPointerCapture(event.pointerId)
  }

  function onPointerMove(event: PointerEvent) {
    if (!dragging.value || event.pointerId !== pointerId) return
    const dx = event.clientX - startX
    const dy = event.clientY - startY
    if (!moved && Math.hypot(dx, dy) < 4) return
    moved = true
    touched = true
    event.preventDefault()
    tx.value = originTx + dx
    ty.value = originTy + dy
  }

  function endDrag(event: PointerEvent) {
    if (!dragging.value || event.pointerId !== pointerId) return
    dragging.value = false
    pointerId = -1
    lockSelection(false)
    const viewport = viewportRef.value
    if (viewport?.hasPointerCapture(event.pointerId)) {
      viewport.releasePointerCapture(event.pointerId)
    }
    if (moved) suppressClick = true
  }

  /** 拖拽结束后的那次 click 不应落到节点/卡片上 */
  function onClickCapture(event: MouseEvent) {
    if (!suppressClick) return
    suppressClick = false
    event.stopPropagation()
    event.preventDefault()
  }

  /**
   * 这次 click 是否算「点了背景空白」——灯箱据此决定要不要关闭。
   *
   * 为什么不能直接用 `@click.self`：指针捕获把 click 的 target 变成了 viewport，
   * 双击图表时的第二次 click 会命中 `.self`，表现为「双击看图就关了」。
   * 真正的判据是**手势起点**落在哪（startedOnBackground），以及有没有拖动过。
   *
   * 消费即清除：一次手势只回答一次。
   */
  function takeBackgroundClick(): boolean {
    const isBackground = startedOnBackground && !moved
    startedOnBackground = false
    moved = false
    return isBackground
  }

  let resizeObserver: ResizeObserver | null = null
  let retryTimers: number[] = []

  /** 当前挂过监听的那个元素：条件渲染下 viewport 会换，必须记住挂给了谁 */
  let boundViewport: HTMLElement | null = null

  function onWindowResize() {
    if (!touched) fit()
  }

  /**
   * 把监听挂到当前 viewport 上。
   *
   * 单独抽出来是因为**不能只在 onMounted 里挂**：灯箱这类组件的根节点带
   * `v-if="open"`，组件本身却常驻挂载——挂载那一刻 viewport 还不存在，
   * onMounted 里 `if (!viewport) return` 会把滚轮与拖拽监听全部跳过，
   * 结果是覆盖层能打开、但缩放和拖拽完全没反应（实测就是这个症状）。
   */
  function bind(): void {
    const viewport = viewportRef.value
    if (!viewport || viewport === boundViewport) return
    unbind()
    // 每次打开新视口重置手势标记，避免沿用上一次关闭前的缩放/平移锁
    touched = false
    boundViewport = viewport
    viewport.addEventListener('wheel', onWheel, { passive: false })
    viewport.addEventListener('pointerdown', onPointerDown)
    viewport.addEventListener('pointermove', onPointerMove)
    viewport.addEventListener('pointerup', endDrag)
    viewport.addEventListener('pointercancel', endDrag)
    viewport.addEventListener('click', onClickCapture, true)
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        // 用户没动过缩放/平移时跟随容器重新适配；动过就保留意图
        if (!touched) fit()
      })
      resizeObserver.observe(viewport)
    }
    // ⚠️ ResizeObserver 在部分内嵌宿主里**完全不回调**（实测 IAB 面板内 0 次触发），
    // window resize 是唯一可靠的容器尺寸变化信号，两条都挂上。
    window.addEventListener('resize', onWindowResize)
    // 初始状态「先看全貌」：内容超出视口时缩到装下（不放大超过 100%）。
    // 旧行为是 100% 居中裁切——长流程图一进来就只看得到中间一段（2026-10-19 实测）。
    //
    // ⚠️ 必须重复几次：挂载时内层 SVG 的 width/height 尚未应用，offsetHeight 读到
    // 的是中间态（实测 1148 而终值 799）。viewport 尺寸不变，ResizeObserver 兜不住。
    // ⚠️ 且**不能用 rAF 做延时**：内嵌浏览器面板不可见时 rAF 可能完全不推进
    // （本库 TableGraph 也踩过），要用真正会跑的 setTimeout。
    fit()
    for (const delay of [0, 60, 200, 600]) {
      const timer = window.setTimeout(() => {
        if (!touched) fit()
      }, delay)
      retryTimers.push(timer)
    }
  }

  function unbind(): void {
    if (dragging.value) {
      dragging.value = false
      pointerId = -1
      lockSelection(false)
    }
    const viewport = boundViewport
    if (!viewport) return
    viewport.removeEventListener('wheel', onWheel)
    viewport.removeEventListener('pointerdown', onPointerDown)
    viewport.removeEventListener('pointermove', onPointerMove)
    viewport.removeEventListener('pointerup', endDrag)
    viewport.removeEventListener('pointercancel', endDrag)
    viewport.removeEventListener('click', onClickCapture, true)
    window.removeEventListener('resize', onWindowResize)
    resizeObserver?.disconnect()
    resizeObserver = null
    for (const timer of retryTimers) window.clearTimeout(timer)
    retryTimers = []
    boundViewport = null
  }

  // viewport 挂载时绑定，关闭卸载（v-if 切假）时立即释放监听与定时器
  watch(viewportRef, viewport => {
    if (viewport) bind()
    else unbind()
  })

  onMounted(bind)

  onBeforeUnmount(unbind)

  return {
    scale,
    percent,
    dragging,
    style,
    reset,
    fit,
    zoomBy,
    zoomAt,
    panTo,
    /** 灯箱用：这次 click 是否该被当成「点了背景」而关闭 */
    takeBackgroundClick,
  }
}
