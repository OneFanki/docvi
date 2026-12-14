/**
 * 图片块的模型：Markdown 图片语法 ↔ 可编辑字段。
 *
 * 与表格模型同一个思路——产物必须是标准 Markdown 原文，不引入私有语法。
 * 图片是「单行 `![alt](src "title")`」，可编辑的东西只有三样：描述、路径、
 * 标题（可选），正好是弹窗里的三个输入框。
 *
 * 为什么不支持 `<img>` 标签：项目里所有图片都走 Markdown 语法，多认一种写法
 * 只会让「点了编辑却打不开」的概率变高（HTML 形态带任意属性，映射不回来）。
 */

export interface ImageModel {
  /** 描述文字（alt） */
  alt: string
  /** 路径：相对路径、绝对 URL、docvi 资源路径都允许，原样写回 */
  src: string
  /** 可选标题（鼠标悬停显示）；空串表示不写 */
  title: string
}

function isSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/**
 * 解析图片块源码。
 *
 * 支持：
 *  - alt 中转义的 `\]` / `\\`
 *  - `<...>` 尖括号路径（可含空格）与无尖括号路径中的配对括号（如 `foo_(bar).png`）
 *  - 双引号 / 单引号 / 括号标题中的转义字符（如 `\"`）
 *
 * 返回 null 表示「这不是一条能识别的图片语法」——调用方要明确告诉用户不能可视化
 * 编辑，而不是打开一个字段全空的弹窗让用户以为原图信息丢了。
 */
export function parseImage(source: string): ImageModel | null {
  const text = source.trim()
  if (!text.startsWith('![') || !text.endsWith(')')) return null

  const end = text.length - 1
  // 1. 解析 alt（从 `![` 到未转义的 `]`）
  let i = 2
  let altEnd = -1
  while (i < end) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < end) {
      i += 2
      continue
    }
    if (ch === ']') {
      altEnd = i
      break
    }
    i += 1
  }
  if (altEnd < 0 || text[altEnd + 1] !== '(') return null

  const rawAlt = text.slice(2, altEnd)
  i = altEnd + 2
  while (i < end && isSpace(text[i])) i += 1

  // 2. 解析 src（尖括号路径或支持配对括号的无括号路径）
  let src = ''
  if (i < end && text[i] === '<') {
    i += 1
    const srcStart = i
    let closed = false
    while (i < end) {
      const ch = text[i]
      if (ch === '\n' || ch === '\r' || ch === '<') return null
      if (ch === '\\' && i + 1 < end) {
        i += 2
        continue
      }
      if (ch === '>') {
        src = text.slice(srcStart, i)
        i += 1
        closed = true
        break
      }
      i += 1
    }
    if (!closed) return null
  } else {
    const srcStart = i
    let parenDepth = 0
    while (i < end) {
      const ch = text[i]
      if (isSpace(ch)) break
      if (ch === '\\' && i + 1 < end) {
        i += 2
        continue
      }
      if (ch === '(') {
        parenDepth += 1
        i += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
        i += 1
        continue
      }
      i += 1
    }
    if (parenDepth !== 0) return null
    src = text.slice(srcStart, i)
  }

  const spaceBeforeTitle = i < end && isSpace(text[i])
  while (i < end && isSpace(text[i])) i += 1

  // 3. 可选标题（"..." / '...' / (...)，支持反斜杠转义）
  let title = ''
  if (i < end) {
    if (!spaceBeforeTitle) return null
    const open = text[i]
    if (open !== '"' && open !== "'" && open !== '(') return null
    const close = open === '(' ? ')' : open
    i += 1
    const titleStart = i
    let titleClosed = false
    while (i < end) {
      const ch = text[i]
      if (ch === '\\' && i + 1 < end) {
        i += 2
        continue
      }
      if (ch === close) {
        title = text.slice(titleStart, i).replace(/\\([\\"'()])/g, '$1')
        i += 1
        titleClosed = true
        break
      }
      i += 1
    }
    if (!titleClosed) return null
    while (i < end && isSpace(text[i])) i += 1
  }

  if (i !== end) return null

  return {
    alt: rawAlt.replace(/\\([\\[\]])/g, '$1'),
    src,
    title,
  }
}

/** 路径里出现空格或括号时必须用尖括号包住，否则语法在空格处断掉 */
function escapeSrc(src: string): string {
  return /[\s()<>]/.test(src) ? `<${src.replace(/[<>]/g, '')}>` : src
}

function escapeAlt(alt: string): string {
  return alt.replace(/\\/g, '\\\\').replace(/[[\]]/g, '\\$&')
}

/** 序列化回标准 Markdown 图片语法；src 为空时返回空串（调用方据此拒绝保存） */
export function serializeImage(model: ImageModel): string {
  const src = model.src.trim()
  if (!src) return ''
  const title = model.title.trim()
    ? ` "${model.title.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : ''
  return `![${escapeAlt(model.alt.trim())}](${escapeSrc(src)}${title})`
}
