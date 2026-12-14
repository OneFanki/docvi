/**
 * 大图查看的尺寸规则（纯函数，可单测）。
 *
 * 背景：用户报「mermaid 图的大图查看其实看不清」。根因是 mermaid 产物把根
 * `<svg>` 写成 `width="100%"` —— 在正文里这是对的（跟随阅读列），但放进灯箱的
 * `width: max-content` 容器后，百分比宽度没有可参照的包含块，浏览器按 SVG 的
 * 初始值兜底成 300px：800×949 的图被排成 300×356，再放大也是糊的。
 *
 * 真实尺寸只能从 `viewBox` 取：它是原作者坐标系，与任何布局无关。
 */

export interface PinnedSize {
  width: number
  height: number
}

export interface FitTransformInput {
  contentW: number
  contentH: number
  viewportW: number
  viewportH: number
  padding?: number
  min?: number
  max?: number
  /** 适应视口时的缩放下限（默认 0 = 不设限，优先完整展示全图） */
  fitFloor?: number
}

export interface TransformState {
  scale: number
  tx: number
  ty: number
}

/**
 * 计算「适应视口并居中」的缩放与平移（纯函数，可单测）。
 *
 * 规则：
 *  - 内容超出视口时缩小到刚好装下（受 `min` / `fitFloor` 约束），不放大超过 100%；
 *  - 装得下的轴严格居中，装不下的轴贴齐留白起点（允许 0.5px 浮点误差，防止临界抖动）。
 */
export function computeFitTransform(input: FitTransformInput): TransformState | null {
  const { contentW, contentH, viewportW, viewportH } = input
  const padding = input.padding ?? 24
  const min = input.min ?? 0.05
  const max = input.max ?? 8
  const fitFloor = input.fitFloor ?? 0

  if (
    !Number.isFinite(contentW) ||
    !Number.isFinite(contentH) ||
    !Number.isFinite(viewportW) ||
    !Number.isFinite(viewportH) ||
    contentW < 1 ||
    contentH < 1 ||
    viewportW < 80 ||
    viewportH < 80
  ) {
    return null
  }

  const vw = Math.max(1, viewportW - padding * 2)
  const vh = Math.max(1, viewportH - padding * 2)
  const raw = Math.min(vw / contentW, vh / contentH)
  const clamped = Math.min(max, Math.max(min, raw))
  const computed = Math.min(1, clamped)
  const scale = fitFloor > 0 ? Math.max(computed, Math.min(1, fitFloor)) : computed
  const scaledW = contentW * scale
  const scaledH = contentH * scale

  return {
    scale,
    tx: scaledW <= vw + 0.5 ? (viewportW - scaledW) / 2 : padding,
    ty: scaledH <= vh + 0.5 ? (viewportH - scaledH) / 2 : padding,
  }
}

/**
 * 计算「100% 原始尺寸」时的对齐平移（纯函数，可单测）。
 *
 * 水平方向始终居中（宽流程图/树图根节点通常在中轴，顶在左上角会看到大片空白）；
 * 垂直方向装得下就居中，装不下从顶部留白开始。
 */
export function computeResetTransform(input: {
  contentW: number
  contentH: number
  viewportW: number
  viewportH: number
  padding?: number
}): TransformState {
  const padding = input.padding ?? 24
  const { contentW, contentH, viewportW, viewportH } = input
  return {
    scale: 1,
    tx: (viewportW - contentW) / 2,
    ty: contentH <= viewportH ? (viewportH - contentH) / 2 : padding,
  }
}

/**
 * 按 viewBox 算出应当钉死的像素尺寸。
 *
 * 返回 `null` 表示无法确定（没有 viewBox / 宽高非正），此时**不要**改属性的
 * 宽度——交给浏览器按 CSS 处理，比为 0 或猜测值好。
 */
export function pinSize(
  declaredWidth: string | null | undefined,
  viewBox: string | null | undefined,
): PinnedSize | null {
  const box = parseViewBox(viewBox)
  if (!box) return null
  /*
   * 只有相对宽度（百分比 / auto / 空）才需要钉：已经是绝对像素时保持原值，
   * 避免把 640 改写成 639.9999 这类无意义的抖动。
   */
  if (isAbsoluteWidth(declaredWidth)) {
    const value = Number.parseFloat(String(declaredWidth))
    if (Number.isFinite(value) && value > 0)
      return { width: value, height: (value * box.h) / box.w }
  }
  return { width: box.w, height: box.h }
}

interface ViewBox {
  w: number
  h: number
}

function parseViewBox(value: string | null | undefined): ViewBox | null {
  if (!value) return null
  const parts = value
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (parts.length !== 4) return null
  const w = parts[2]
  const h = parts[3]
  if (w === undefined || h === undefined) return null
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return { w, h }
}

function isAbsoluteWidth(value: string | null | undefined): boolean {
  if (!value) return false
  const trimmed = value.trim()
  // `100%` / `auto` / `5em` 都不是像素：只有纯数字才是
  return /^\d*\.?\d+$/.test(trimmed)
}
