import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view'
import { renderMarkdown, readFrontmatter } from '@docvi/renderer-core'

/**
 * Live Preview 装饰层（飞书手感）。
 *
 * 三条硬规则（design 7.3）：
 *  1. **行内语法永远隐形**：`#`、`**`、反引号、`-`、`>`、链接的 `[..](url)` 等标记
 *     任何时刻都不显示（含光标所在行），只保留渲染后的样式。这是「所见即成品」的前提。
 *  2. **IME 冻结**：组合输入期间不重建装饰，否则中文输入法会被中途改写打断。
 *  3. **块级块不参与选区**：块 Widget（代码块 / 表格 / 图片 / mermaid）覆盖的
 *     区间一旦与选区相交就退回源码文本，否则用户无法把光标放进块里编辑。
 *     这是能力边界，与规则 1 不是一回事：行内标记藏掉后照样能编辑，块级结构
 *     藏掉后却没有可编辑的落点，所以只有块级保留光标守卫。
 *
 * 为什么装饰只重建、不改文档：Markdown 原文是唯一事实源。所有渲染都是
 * 「在原文上覆盖一层替换装饰」，任何时刻关掉装饰就能回到完整源码。
 */

export interface LivePreviewOptions {
  /**
   * 当前文档在内容根内的相对路径。
   *
   * 块内渲染要按它解析相对图片（`![](img/a.png)` 相对**文档所在目录**）；
   * 不传时退化成根目录，写在子目录里的文档会取错图片。
   */
  docPath?: string
  /**
   * 图片前缀（桌面端为 `docvi://asset/<工作区>`，容器为 `/<仓库>`）。
   *
   * 与阅读视图同一份：编辑态与阅读态看到同一张图，不能一边能显示一边破图。
   */
  assetPrefix?: string
  /** 点击块内的「编辑表格」按钮：把源码区间交给宿主打开网格编辑器 */
  onEditTable?: (payload: { from: number; to: number; source: string }) => void
  /** 点击图片块：把源码区间交给宿主打开图片编辑弹窗 */
  onEditImage?: (payload: { from: number; to: number; source: string }) => void
  /**
   * 双击 mermaid 块：把源码区间交给宿主打开源码弹窗。
   *
   * mermaid 块在实时预览里**不随光标展开**（见 `staysRendered`），因为它的源码
   * 与渲染结果高度差极大，展开会让整页跳一下。代价是块内无法直接编辑，
   * 所以必须给出这条显式入口，否则就成了「只能看不能改」。
   */
  onEditFence?: (payload: { from: number; to: number; source: string }) => void
}

/* ---------- 块级 Widget：复用同一条渲染管线 ---------- */

interface BlockEditState {
  from: number
  to: number
  source: string
  onEdit: (payload: { from: number; to: number; source: string }) => void
}

interface BlockWidgetDom extends HTMLElement {
  __cleanup?: () => void
  __tableEdit?: BlockEditState | null
  __imageEdit?: BlockEditState | null
}

/**
 * 在块 DOM 被复用（上方输入导致偏移平移、eq 返回 true 跳过重建）时，
 * 优先按 `posAtDOM` 结合不变的块长度解析当前最新区间，避免点击编辑时拿到旧偏移。
 */
function resolveBlockRange(
  view: EditorView,
  dom: HTMLElement,
  fallbackFrom: number,
  fallbackTo: number,
  source: string,
): { from: number; to: number } {
  const len = Math.max(0, fallbackTo - fallbackFrom)
  try {
    const pos = view.posAtDOM(dom, 0)
    if (pos >= 0 && pos + len <= view.state.doc.length) {
      const candidate = view.state.doc.sliceString(pos, pos + len)
      if (!source || candidate.includes(source)) {
        return { from: pos, to: pos + len }
      }
    }
  } catch {
    // 离屏或刚卸载节点上 posAtDOM 可能抛错，回退到已记录区间
  }
  return { from: fallbackFrom, to: fallbackTo }
}

/**
 * 通用「把一段源码渲染成 HTML」的块 Widget。
 *
 * 关键复用点：块内容（代码块 / 表格 / 图片 / mermaid）不另写渲染器，而是把源码
 * 交给 renderer-core 的同一条管线，保证编辑态与阅读态**长得一模一样**——
 * 两套渲染器迟早会漂移，这是最贵的一类不一致。
 */
class RenderedBlockWidget extends WidgetType {
  readonly source: string
  readonly kind: string
  readonly fingerprint: string
  readonly tableEdit: {
    from: number
    to: number
    onEdit: (payload: { from: number; to: number; source: string }) => void
  } | null
  readonly imageEdit: RenderedBlockWidget['tableEdit']
  readonly docPath: string
  readonly assetPrefix: string | undefined

  constructor(
    source: string,
    kind: string,
    fingerprint: string,
    tableEdit: RenderedBlockWidget['tableEdit'] = null,
    docPath = 'live-preview.md',
    assetPrefix?: string,
    imageEdit: RenderedBlockWidget['tableEdit'] = null,
  ) {
    super()
    this.source = source
    this.kind = kind
    this.fingerprint = fingerprint
    this.tableEdit = tableEdit
    this.imageEdit = imageEdit
    this.docPath = docPath
    this.assetPrefix = assetPrefix
  }

  /**
   * kind + 内容指纹 + 可编辑性：绝不比较 `from/to` 偏移——在表格/图片上方敲字时
   * 偏移会平移，比较偏移会让每次按键都销毁并重建整块 DOM（闪烁 + 重复高亮/渲染）。
   */
  override eq(other: RenderedBlockWidget): boolean {
    return (
      other.fingerprint === this.fingerprint &&
      other.kind === this.kind &&
      Boolean(other.tableEdit) === Boolean(this.tableEdit) &&
      Boolean(other.imageEdit) === Boolean(this.imageEdit)
    )
  }

  /** 就地更新表格/图片坐标，无需销毁重建块 DOM */
  override updateDOM(dom: HTMLElement): boolean {
    const blockDom = dom as BlockWidgetDom
    if (
      dom.dataset.kind !== this.kind ||
      dom.dataset.fingerprint !== this.fingerprint ||
      Boolean(blockDom.__tableEdit) !== Boolean(this.tableEdit) ||
      Boolean(blockDom.__imageEdit) !== Boolean(this.imageEdit)
    ) {
      return false
    }
    if (this.tableEdit && blockDom.__tableEdit) {
      blockDom.__tableEdit.from = this.tableEdit.from
      blockDom.__tableEdit.to = this.tableEdit.to
      blockDom.__tableEdit.source = this.source
      blockDom.__tableEdit.onEdit = this.tableEdit.onEdit
      dom.dataset.tableFrom = String(this.tableEdit.from)
      dom.dataset.tableTo = String(this.tableEdit.to)
      dom.dataset.tableSource = this.source
    }
    if (this.imageEdit && blockDom.__imageEdit) {
      blockDom.__imageEdit.from = this.imageEdit.from
      blockDom.__imageEdit.to = this.imageEdit.to
      blockDom.__imageEdit.source = this.source
      blockDom.__imageEdit.onEdit = this.imageEdit.onEdit
    }
    return true
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('div') as BlockWidgetDom
    wrapper.className = `cm-lp-block cm-lp-block--${this.kind || 'md'}`
    wrapper.dataset.kind = this.kind
    wrapper.dataset.fingerprint = this.fingerprint

    const body = document.createElement('div')
    // 必须同时带 doc-surface：doc.css 的正文排版（表格边框、代码块、引用线）
    // 全部挂在 .doc-surface 后代选择器上，只加 at-doc 会让块内退化成裸文本
    body.className = 'doc-surface at-doc cm-lp-block__body'
    wrapper.appendChild(body)

    /*
     * 表格块右上角的「编辑表格」：点它打开网格编辑器，产物写回**同一段
     * Markdown 原文**（不转成私有语法）。
     * 按钮放在块外沿（absolute），不挤压表格本身。
     */
    if (this.tableEdit) {
      const edit = this.tableEdit
      // 区间与原文一起写进 DOM：整块点击（见 tableBlockClickHandler）要读它，
      // 靠 posAtDOM 反推在缩进/相邻块的情况下会算错
      wrapper.dataset.tableFrom = String(edit.from)
      wrapper.dataset.tableTo = String(edit.to)
      wrapper.dataset.tableSource = this.source
      wrapper.__tableEdit = {
        from: edit.from,
        to: edit.to,
        source: this.source,
        onEdit: edit.onEdit,
      }
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'cm-lp-table-edit'
      button.textContent = '编辑表格'
      button.contentEditable = 'false'
      button.addEventListener('mousedown', event => {
        // 抢在 CM6 之前拦下：否则按下瞬间光标会进入块区间、块装饰被撤掉，按钮当场消失
        event.preventDefault()
        event.stopPropagation()
        const current = wrapper.__tableEdit
        if (!current) return
        const range = resolveBlockRange(view, wrapper, current.from, current.to, current.source)
        current.onEdit({ from: range.from, to: range.to, source: current.source })
      })
      wrapper.appendChild(button)
    }

    /*
     * 图片块：整块可点。
     *
     * 图片的「可编辑」入口不能只靠悬停按钮——图片本身占满整块，用户的
     * 第一反应就是点图。按钮只为可发现性存在（悬停时出现在右上角），
     * 点图片本体同样打开弹窗。
     */
    if (this.imageEdit) {
      const edit = this.imageEdit
      wrapper.__imageEdit = {
        from: edit.from,
        to: edit.to,
        source: this.source,
        onEdit: edit.onEdit,
      }
      const open = (event: Event): void => {
        event.preventDefault()
        event.stopPropagation()
        const current = wrapper.__imageEdit
        if (!current) return
        const range = resolveBlockRange(view, wrapper, current.from, current.to, current.source)
        current.onEdit({ from: range.from, to: range.to, source: current.source })
      }
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'cm-lp-image-edit'
      button.textContent = '编辑图片'
      button.contentEditable = 'false'
      button.addEventListener('mousedown', open)
      wrapper.appendChild(button)
      wrapper.addEventListener('mousedown', event => {
        const target = event.target as HTMLElement | null
        if (!target?.closest('img')) return
        open(event)
      })
    }

    /*
     * 异步渲染在 widget 被销毁后可能还在 await 里：用「已销毁」标记挡掉迟到的
     * DOM 写入，否则会把内容写进一个已从文档摘除的容器（白渲染一遍）。
     * destroy() 拿不到这个闭包变量，挂到元素上让它读取。
     */
    let disposed = false
    wrapper.__cleanup = () => {
      disposed = true
    }

    void import('@docvi/renderer-core').then(async core => {
      if (disposed) return
      try {
        // 块内图片要按**真实文档路径**解析相对引用：写死 live-preview.md 会让
        // 子目录文档里的 `![](img/a.png)` 全部取错；前缀与阅读视图同一份
        const result = renderMarkdown(this.source, this.docPath, {
          ...(this.assetPrefix ? { assetPrefix: this.assetPrefix } : {}),
        })
        body.innerHTML = result.html
        await core.highlightPass(body)
        if (disposed) return
        await core.mermaidPass(body)
      } catch {
        // 渲染失败保留源码文本，不打断编辑
        if (!disposed) body.textContent = this.source
      }
    })

    return wrapper
  }

  override destroy(dom: HTMLElement): void {
    const cleanup = (dom as BlockWidgetDom).__cleanup
    cleanup?.()
  }

  /*
   * 高度估计必须给，且必须**明显大于一行**。
   *
   * ⚠️ 不实现这个 getter 时 CM6 用默认值（约一行高 20px）估算块 widget 的高度。
   * 而表格块实际可能是 200~400px，估算与真实的差值会一直
   * 累积进高度预言机——表现为「表格之后的所有行，鼠标点到行中间偏下就跳到下一行」。
   * 实测：表格块实际 219.9px、按 20px 估，其后的行只有上部 35% 能命中本行。
   *
   * 这个值不要求精确（真实高度渲染后 CM6 会自己量），但量级必须对：宁可高估也不
   * 低估，低估会让点击坐标持续偏上。400px 覆盖绝大多数卡片，表格再多也只是让它
   * 更早被修正。
   */
  override get estimatedHeight(): number {
    return 400
  }

  /** 让事件冒泡给 CM6：点击卡片 = 把光标放进对应源码行 */
  override ignoreEvent(): boolean {
    return false
  }
}

/**
 * 折叠的 frontmatter：只显示条目数。
 *
 * 为什么默认折叠、且必须点一下才展开：这块是页面元信息，写一次就不再动；
 * 实时预览里把它整段摊开，占满首屏又没人看得懂。点击后才把光标放进 frontmatter，
 * 由「光标在属性区内」的既有规则展开原文——想改的人点一下就能改。
 */
class FrontmatterWidget extends WidgetType {
  readonly keys: string[]

  constructor(keys: string[]) {
    super()
    this.keys = keys
  }

  override eq(other: FrontmatterWidget): boolean {
    return other.keys.join(',') === this.keys.join(',')
  }

  override toDOM(): HTMLElement {
    /*
     * ⚠️ 这个 widget 是 `block: true` 的替换装饰，DOM **必须是块级**。
     *
     * 原来是 `<span>` 加 `display: inline-flex`——块级替换装饰里放行内元素时，
     * CM6 的高度预言机按「一个块」记账，而真实 DOM 参与行内布局，两者口径不一致。
     * 后果不是显示错位（看起来完全正常），而是**点击命中错行**：整篇文档里
     * frontmatter 之后的所有行，鼠标点在行中间偏下就掉到下一行。
     * 实测同一篇文档：带 frontmatter 时命中率 68%~89%，去掉 frontmatter 后 100%。
     *
     * 用 div + flex：块级元素参与块布局，与装饰的语义一致。外观由 CSS 保证。
     */
    const chip = document.createElement('div')
    chip.className = 'cm-lp-frontmatter'
    chip.textContent = this.keys.length
      ? `属性 · ${this.keys.length} 项（${this.keys.slice(0, 3).join('、')}${this.keys.length > 3 ? '…' : ''}）`
      : '属性'
    chip.title = '点击展开编辑'
    return chip
  }

  /** 点击由 ViewPlugin 处理（要派发选区事务）；widget 自身不吞事件 */
  override ignoreEvent(): boolean {
    return false
  }
}

/** 无序列表的项目符号：替换 `-` / `*` / `+`，只改显示不改文档 */
class BulletWidget extends WidgetType {
  override toDOM(): HTMLElement {
    const dot = document.createElement('span')
    dot.className = 'cm-lp-bullet'
    dot.textContent = '•'
    dot.setAttribute('aria-hidden', 'true')
    return dot
  }

  override ignoreEvent(): boolean {
    return true
  }
}

/** 任务列表的勾选框：点击即切换文档里的 `[ ]` / `[x]`（勾选状态由原文决定） */
class TaskBoxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super()
  }

  override eq(other: TaskBoxWidget): boolean {
    return other.checked === this.checked
  }

  override toDOM(): HTMLElement {
    const box = document.createElement('span')
    box.className = this.checked ? 'cm-lp-taskbox is-checked' : 'cm-lp-taskbox'
    box.textContent = this.checked ? '☑' : '☐'
    box.setAttribute('role', 'checkbox')
    box.setAttribute('aria-checked', String(this.checked))
    box.title = this.checked ? '标记为未完成' : '标记为完成'
    return box
  }

  /**
   * 必须让事件冒泡给 CM6。
   *
   * 返回 true（多数装饰部件的默认写法）时 CM6 会把部件内的事件当成「不是编辑器
   * 的事件」忽略掉，点击处理器永远收不到 mousedown——表现为「勾选框点不动」。
   */
  override ignoreEvent(): boolean {
    return false
  }
}

/** ListItem 的嵌套深度：外层每多一个 ListItem 就 +1 */
/**
 * 列表嵌套层级，**1 基**（最外层 = 1）。
 *
 * 必须返回 1 而不是 0：行装饰产出的类名是 `cm-lp-li-<depth>`，而 editor.css 里
 * 只定义了 `cm-lp-li-1` … `cm-lp-li-6`。此前最外层返回 0，落到 `cm-lp-li-0`——
 * 没有任何规则匹配，于是**第一级列表完全没有缩进**（实测 padding-left 停在
 * 基础值 14px，与阅读态的 1.5em 缩进对不上）。嵌套一层的项同样整体差一级。
 */
function listDepth(node: { parent: { name: string; parent: unknown } | null }): number {
  let depth = 0
  let current = node.parent as { name: string; parent: unknown } | null
  while (current) {
    if (current.name === 'ListItem') depth += 1
    current = current.parent as typeof current
  }
  return depth + 1
}

/* ---------- frontmatter 解析（编辑态只需折叠它并列出键名） ---------- */

interface FrontmatterInfo {
  /** 结束位置（停在闭合 `---` 末尾，不含其后的换行符） */
  end: number
  keys: string[]
}

/**
 * 解析 frontmatter。
 *
 * ⚠️ 必须复用 renderer-core 的正式解析（`readFrontmatter`），不能在这里手写一份
 * 「两层 key: 标量」的简化版：属性区普遍含数组与嵌套对象，简化版会把它们啃成
 * 空串，属性卡的条目数与真实不符。
 */
function parseFrontmatter(text: string): FrontmatterInfo | null {
  const snapshot = readFrontmatter(text)
  // 坏 YAML 与无 frontmatter 时 snapshot.end 均为 0：绝不能返回 0 长度区间，否则会在 offset 0 挂死一块属性卡
  if (snapshot.end === 0) return null
  let end = snapshot.end
  if (end > 0 && text[end - 1] === '\n') end -= 1
  if (end > 0 && text[end - 1] === '\r') end -= 1
  return {
    end,
    keys: Object.keys(snapshot.data),
  }
}

/** 仅按需切出文档头部的 frontmatter 片段，避免大文档编辑时反复 `doc.toString()` */
function parseFrontmatterDoc(doc: EditorState['doc']): FrontmatterInfo | null {
  if (doc.length < 7) return null
  const head = doc.sliceString(0, Math.min(doc.length, 5))
  if (head !== '---\n' && head !== '---\r\n') return null
  for (let n = 2; n <= doc.lines; n += 1) {
    const line = doc.line(n)
    if (line.text === '---') {
      return parseFrontmatter(doc.sliceString(0, line.to))
    }
  }
  return null
}

/**
 * 判断选区是否进入 frontmatter。
 *
 * 唯一豁免：空光标停在 offset 0（刚打开文档时的默认位置），此时保持属性卡折叠；
 * 只要选区与 frontmatter 相交且不是「offset 0 处的空光标」（例如 Ctrl+A 全选或拖选），
 * 立即展开原文。
 */
function isCursorInsideFrontmatter(state: EditorState, info: FrontmatterInfo | null): boolean {
  if (info === null) return false
  return state.selection.ranges.some(
    range => range.from <= info.end && !(range.empty && range.from === 0),
  )
}

function sameLineSet(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false
  for (const line of a) if (!b.has(line)) return false
  return true
}

/* ---------- 构建装饰 ---------- */

/** 选区覆盖的行号集合：这些行保持源码态 */
function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>()
  for (const range of state.selection.ranges) {
    const start = state.doc.lineAt(range.from).number
    const end = state.doc.lineAt(range.to).number
    for (let line = start; line <= end; line += 1) lines.add(line)
  }
  return lines
}

function fingerprint(kind: string, source: string, extra = ''): string {
  let hash = 5381
  const text = `${kind}\u0000${extra}\u0000${source}`
  for (let i = 0; i < text.length; i += 1) hash = (hash * 33) ^ text.charCodeAt(i)
  return `${text.length}:${hash >>> 0}`
}

/**
 * 构建结果：装饰本身 + 需要作为原子区间处理的隐藏标记。
 *
 * 分成两份而不是一份：`Decoration.replace` 只管显示，光标仍然可以落进被替换的
 * 区间；只有同时登记到 `atoms`（`atomicRanges`）才能让光标跳过它。
 */
interface BuildResult {
  decorations: DecorationSet
  atoms: DecorationSet
}

/**
 * 装饰字段的值：在构建结果之上多一枚**粘性**输入法冻结标记。
 *
 * 冻结必须粘住整个组合期，而不是只作用于第一个事务：组合输入跨多个事务
 * （每次按键一个新 transaction），只在首个事务带 effect 的话，后续按键仍会
 * 重建装饰、销毁块级 Widget，文档高度继续塌陷。所以状态要存进字段值里。
 */
interface DecorationValue extends BuildResult {
  frozen: boolean
  refreshSeq: number
  activeLines: Set<number>
  cursorInsideFrontmatter: boolean
}

/**
 * 构建装饰。
 *
 * ⚠️ 必须由 StateField 调用，不能由 ViewPlugin 提供——CM6 明确禁止插件提供
 * **块级**装饰（`Block decorations may not be specified via plugins`）：
 * 块装饰会改变行高与布局，必须由状态层持有才能在各视口重绘时保持一致。
 *
 * 构建区间恒为**全文**：不做视口窗口化（原因见 `decorationField` 的 update）。
 */
function buildDecorations(
  state: EditorState,
  options: LivePreviewOptions,
  frontmatterInfo: FrontmatterInfo | null,
  refreshSeq: number,
  active: Set<number>,
  cursorInsideFrontmatter: boolean,
): BuildResult {
  const builder: Array<{ from: number; to: number; decoration: Decoration }> = []
  /*
   * 被藏掉的行内标记区间，单独收一份给 `EditorView.atomicRanges`。
   *
   * 标记看不见以后，光标若停在区间**内部**，用户完全不知道自己站在 `**` 中间，
   * 敲字就会把字符插进标记里（`*X*`），原文被静默改坏。把它声明成原子区间后，
   * 光标移动、点击、方向键都会跳过整段，Backspace 一次删掉整对标记。
   */
  const atoms: Array<{ from: number; to: number; decoration: Decoration }> = []
  const doc = state.doc
  const text = doc.toString()

  /*
   * 拿到**整篇文档**的语法树。
   *
   * ⚠️ 两个陷阱叠在一起，这里都踩过：
   *
   * 1. **Lezer 是惰性增量解析**。它只保证当前视口附近的节点可用，文档其余
   *    部分可能还没解析。`syntaxTree(state)` 返回的就是这棵「局部树」——实测
   *    45KB 文档只拿到 3134 字符的树。用 `iterate` 遍历它，正文里的
   *    ATXHeading / Emphasis / ListItem 根本不存在，装饰自然建不出来。
   *
   * 2. **`ensureSyntaxTree` 的返回值才是完整树，`syntaxTree()` 不会因此变成
   *    完整树**。前者不会写回 state 缓存的视口树，只是额外解析并返回一份。
   *    所以必须先调它、再用它的返回值遍历，不能「调完 continue 用 syntaxTree」。
   *
   * 症状：带大 frontmatter 的长文档切到实时预览后，正文仍是 `## 标题`、
   * `**加粗**` 原样，点一下 / 滚动一下才逐渐渲染（交互挪了视口，解析器跟上）。
   * 小文档或没有 frontmatter 时视口树恰好覆盖全文，所以看起来「时好时坏」。
   */
  const tree = ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state)

  const lineHasCursor = (lineNumber: number): boolean => active.has(lineNumber)
  const rangeHasCursor = (from: number, to: number): boolean => {
    const first = doc.lineAt(from).number
    const last = doc.lineAt(Math.max(from, to - 1)).number
    for (let line = first; line <= last; line += 1) if (active.has(line)) return true
    return false
  }

  /*
   * 块级替换：**保留光标守卫**，但对少数块豁免。
   *
   * 代码块 / 表格 / 图片 / mermaid 一旦被块 Widget 覆盖，选区就没有可落脚的
   * 源码位置——光标进不来也就改不了。所以光标（或选区）与块区间相交时必须退回
   * 源码文本，这是能力边界。
   *
   * ⚠️ 例外：**表格与 mermaid 图不退回源码**（`staysRendered`）。
   *
   * 这两种块的源码形态与渲染形态**高度差极大**——一张 6 列表格的源码是几十行
   * 对齐的竖线，渲染后是几行高；mermaid 围栏的源码是代码，渲染后是 SVG。光标
   * 一旦落进去（上下方向键划过、点块边缘），整页会突然长出一大截再缩回去，
   * 阅读位置被打断——而这类块本来也不适合逐字符改。
   *
   * 它们的编辑入口是另一条独立通道：
   *  - 表格：点表格本体 → 打开表格编辑弹窗（`tableBlockClickHandler`）；
   *  - mermaid：双击块 → 打开源码弹窗（`fenceBlockClickHandler`）。
   * 所以撤掉「光标进入即展开」不会让它们变成不可编辑。
   *
   * 代价：光标进不去块内，用键盘在该块**内部**定位到某一行做不到——但这两类块
   * 的「改某一行」本来就要走各自的弹窗，键盘停在块前面是合理语义。
   */
  const staysRendered = (kind: string): boolean =>
    kind === 'table' || kind === 'mermaid' || kind.toLowerCase() === 'mermaid'

  const block = (from: number, to: number, kind: string, source: string, extra?: string): void => {
    const sticky = staysRendered(kind)
    if (!sticky && rangeHasCursor(from, to)) return
    const startLine = doc.lineAt(from)
    const endLine = doc.lineAt(Math.max(from, to - 1))
    // 文档主题、明暗外观与显式刷新序号一起进指纹：主题/明暗切换或 editor.refresh() 都会触发块 DOM 更新
    const rootDataset =
      typeof document !== 'undefined' ? document.documentElement.dataset : undefined
    const theme = rootDataset?.theme ?? 'slate'
    const appearance = rootDataset?.appearance ?? ''
    const decoration = Decoration.replace({
      block: true,
      widget: new RenderedBlockWidget(
        source,
        kind,
        fingerprint(
          kind,
          source,
          `${extra ?? ''}\u0001${theme}\u0001${appearance}\u0001${refreshSeq}`,
        ),
        // 表格块的「编辑表格」按钮要能定位原文区间，位置在建立装饰时才知道
        kind === 'table' && options.onEditTable
          ? { from: startLine.from, to: endLine.to, onEdit: options.onEditTable }
          : null,
        options.docPath ?? 'live-preview.md',
        options.assetPrefix,
        kind === 'image' && options.onEditImage
          ? { from: startLine.from, to: endLine.to, onEdit: options.onEditImage }
          : null,
      ),
    })
    const range = { from: startLine.from, to: endLine.to, decoration }
    builder.push(range)
    /*
     * 不随光标展开的块必须同时登记为原子区间。
     *
     * `Decoration.replace` 只换显示，**光标仍然能落进被替换的区间**——那样虽然
     * 块看起来还是渲染结果，但光标进去了、上下键会在块内部的源码行之间走，
     * 用户无法通过视觉判断自己在哪。登记成 atomicRange 后光标从块两端跳过整块，
     * 语义与「它是一张图/一张表」一致。
     */
    if (sticky) atoms.push(range)
  }

  /**
   * 隐藏行内语法标记：**不看光标行，无条件隐藏**。
   *
   * 旧写法在光标所在行保留标记，用户看到的是「标题行还露着 `#`」，与飞书不一致。
   * 现在标记永远不可见，编辑能力靠「标记仍在文档里」保证：光标可以落在标记前后，
   * Backspace 改写原文后语法树重新解析，标记节点消失，样式自然回落。
   */
  const hide = (from: number, to: number): void => {
    if (to <= from) return
    const decoration = Decoration.replace({})
    builder.push({ from, to, decoration })
    atoms.push({ from, to, decoration })
  }

  /**
   * 行内样式：**不区分光标行**，始终生效。
   *
   * 旧写法在光标所在行整行跳过样式，于是「刚敲下 `# ` 的那一行」还是普通正文，
   * 要等光标移开才变成标题——用户报的正是这个：「要求我鼠标离开这一行才渲染」。
   * 现在样式与标记隐藏都始终生效，敲完立刻看到成品。
   */
  const style = (from: number, to: number, className: string): void => {
    if (to <= from) return
    builder.push({ from, to, decoration: Decoration.mark({ class: className }) })
  }

  /** 行级样式（标题字号、引用线、列表缩进）：同样始终生效 */
  const lineStyle = (lineNumber: number, className: string): void => {
    const line = doc.line(lineNumber)
    builder.push({
      from: line.from,
      to: line.from,
      decoration: Decoration.line({ class: className }),
    })
  }

  /*
   * frontmatter 折叠：光标在属性区内部才展开，否则折叠成属性卡。
   * 判定逻辑见 `isCursorInsideFrontmatter`。
   */
  if (frontmatterInfo && !cursorInsideFrontmatter) {
    builder.push({
      from: 0,
      to: frontmatterInfo.end,
      decoration: Decoration.replace({
        block: true,
        widget: new FrontmatterWidget(frontmatterInfo.keys),
      }),
    })
  }

  /*
   * 遍历范围 = **全文**（frontmatter 之后）。
   *
   * 这里曾按 `viewport ± 2000px` 裁一段来遍历语法树，想把长文档的重建成本压
   * 下来。但视口在编辑器刚挂载 / 刚切换模式时还没测量，读到的是 0 或极小值，
   * 于是只遍历了文档开头——正文里的 `##`、`**`、列表全都保持源码形态。用户看到
   * 的就是「切到实时预览还是源码，点一下才渲染」：点击产生选区变化触发重建，
   * 而那次……同样被裁，只是起点变了，看起来「点一下就好了」。
   *
   * 实测 45KB 文档（1100+ 行）全文遍历后重建耗时仍在毫秒级，窗口化没有收益，
   * 只有这类静默缺失。删除。
   */
  tree.iterate({
    from: frontmatterInfo ? Math.min(doc.length, frontmatterInfo.end + 1) : 0,
    to: doc.length,
    enter: ref => {
      if (frontmatterInfo && ref.to <= frontmatterInfo.end) return false
      const node = ref.node
      const name = node.name

      /* ---- 块级 ---- */

      if (name === 'FencedCode') {
        const raw = text.slice(ref.from, ref.to)
        const info = /^(?:`{3,}|~{3,})\s*([\w+-]*)/.exec(raw)?.[1] ?? ''
        block(ref.from, ref.to, info.toLowerCase(), raw)
        return false
      }

      if (name === 'Table') {
        block(ref.from, ref.to, 'table', text.slice(ref.from, ref.to))
        return false
      }

      if (name === 'HorizontalRule') {
        const line = doc.lineAt(ref.from)
        if (!lineHasCursor(line.number)) {
          builder.push({
            from: line.from,
            to: line.to,
            decoration: Decoration.replace({}),
          })
          builder.push({
            from: line.from,
            to: line.from,
            decoration: Decoration.line({ class: 'cm-lp-hr' }),
          })
        }
        return false
      }

      /* ---- 标题 ---- */

      if (/^ATXHeading[1-6]$/.test(name)) {
        const level = Number(name.slice(-1))
        // 标题样式**始终生效**（含光标行）：敲完 `# ` 立刻变大，不用等光标离开
        lineStyle(doc.lineAt(ref.from).number, `cm-lp-heading cm-lp-h${level}`)
        return
      }

      if (name === 'HeaderMark') {
        /*
         * 连同标记后的分隔空格一起藏。
         *
         * `#` 只是语法，`# ` 里的那个空格也是语法的一部分——只藏 `#` 的话，
         * 标题文字会比行首多出半个字的缩进，看起来像「标题没对齐」。
         * 行尾的闭合 `#`（`## 标题 ##`）后面没有空格，扩展自然为 0。
         */
        const line = doc.lineAt(ref.from)
        let end = ref.to
        while (end < line.to && (text[end] === ' ' || text[end] === '\t')) end += 1
        hide(ref.from, end)
        return
      }

      /* ---- 行内 ---- */

      if (name === 'StrongEmphasis') {
        const inner = innerRange(node)
        if (inner) style(inner.from, inner.to, 'cm-lp-strong')
        return
      }
      if (name === 'Emphasis') {
        const inner = innerRange(node)
        if (inner) style(inner.from, inner.to, 'cm-lp-em')
        return
      }
      if (name === 'InlineCode') {
        const inner = innerRange(node)
        if (inner) style(inner.from, inner.to, 'cm-lp-code')
        return
      }
      if (name === 'Strikethrough') {
        const inner = innerRange(node)
        if (inner) style(inner.from, inner.to, 'cm-lp-strike')
        return
      }
      if (name === 'EmphasisMark' || name === 'CodeMark' || name === 'StrikethroughMark') {
        hide(ref.from, ref.to)
        return
      }

      /*
       * ---- 列表 ----
       *
       * 实时预览此前完全没有列表分支：`- 项` 只剩 `- 项` 这行纯文本，项目符号
       * 不改色、不缩进，任务列表的 `[ ]` 原样露出来。看起来像「列表语法没渲染」。
       *
       * 做法是**只改显示不改文档**：
       *  - 项目符号 `-`/`*`/`+` 藏掉，换成居中圆点；
       *  - 按嵌套深度加左缩进（行装饰 + 深度 class），层级一眼可见；
       *  - 任务列表 `[ ]`/`[x]` 换成方框字形。
       * 不用块 Widget：列表项要能放光标进去编辑，块级替换会让整项不可编辑。
       */
      if (name === 'ListItem') {
        // 缩进与层级始终生效：光标行也保持排版，不然打完 `- ` 要移开光标才缩进
        const depth = Math.min(listDepth(node), 6)
        lineStyle(doc.lineAt(ref.from).number, `cm-lp-li cm-lp-li-${depth}`)
        return
      }

      if (name === 'ListMark') {
        /*
         * 有序列表的数字保持原样：`1.` 本身就是读者要看的形态，换成符号反而丢信息。
         * 直接读 ListMark 自身切片与同级 Task 节点，而不是对整行做行首正则——
         * 否则引用块里的 `> 1. 项`、`> - [ ] 任务` 会因行首是 `>` 而误判。
         */
        const mark = text.slice(ref.from, ref.to)
        if (/^\d+[.)]$/.test(mark)) return
        // 任务列表项由 TaskMarker 画勾选框，圆点会让一行出现两个符号
        if (
          node.nextSibling?.name === 'Task' ||
          Boolean(node.parent?.getChild('Task')?.getChild('TaskMarker'))
        ) {
          hide(ref.from, ref.to)
          return
        }
        hide(ref.from, ref.to)
        builder.push({
          from: ref.from,
          to: ref.from,
          decoration: Decoration.widget({ widget: new BulletWidget(), side: 1 }),
        })
        return
      }

      if (name === 'TaskMarker') {
        const checked = /\[[xX]\]/.test(text.slice(ref.from, ref.to))
        hide(ref.from, ref.to)
        builder.push({
          from: ref.from,
          to: ref.from,
          decoration: Decoration.widget({ widget: new TaskBoxWidget(checked), side: 1 }),
        })
        return
      }

      if (name === 'Link') {
        // 只留链接文字：`[` 与 `](url)` 都藏起来
        const marks = node.getChildren('LinkMark')
        const first = marks[0]
        const second = marks[1]
        if (!first || !second) return false
        hide(node.from, first.to)
        style(first.to, second.from, 'cm-lp-link')
        hide(second.from, node.to)
        return false
      }

      if (name === 'URL') {
        // 裸 URL（autolink）与行内图片（Image 走保留源码策略）都保留原样；仅隐藏 Link 里的 URL
        if (node.parent?.name === 'Link') hide(ref.from, ref.to)
        return
      }

      if (name === 'Image') {
        // 独占一行的图片渲染成块；行内图片保留源码（v1 明确取舍）
        const line = doc.lineAt(ref.from)
        if (line.from === ref.from && line.to === ref.to) {
          block(ref.from, ref.to, 'image', text.slice(ref.from, ref.to))
          return false
        }
        return
      }

      /* ---- 引用 ---- */

      if (name === 'Blockquote') {
        const first = doc.lineAt(ref.from).number
        const last = doc.lineAt(Math.max(ref.from, ref.to - 1)).number
        // 引用线始终画（光标行也画）；`>` 由 QuoteMark 分支无条件藏掉
        for (let lineNumber = first; lineNumber <= last; lineNumber += 1) {
          lineStyle(lineNumber, 'cm-lp-quote')
        }
        return
      }
      if (name === 'QuoteMark') {
        hide(ref.from, ref.to)
        return
      }

      return
    },
  })

  /*
   * 组装 RangeSet。
   *
   * 三个约束：
   *  1. **块装饰不能互相重叠**（CM6 硬约束）：嵌套块（列表里的代码块、引用里的表格）
   *     只保留外层先出现的那个，内层退回源码——否则运行期直接抛错。
   *  2. **行装饰与同位置的替换装饰必须共存**：行装饰长度为零，`Decoration.set(.., true)`
   *     会按 startSide 排好序，不能像旧写法那样把「同位置」当重叠丢掉。
   *  3. 交给库排序而不是自己拼 RangeSetBuilder：手写排序规则一旦漏一种 side 组合
   *     就会抛 "Ranges must be added sorted"，而这类错误只在特定文档上才出现。
   */
  const blocks = builder.filter(item => item.decoration.spec.block)
  const others = builder.filter(item => !item.decoration.spec.block)

  blocks.sort((a, b) => a.from - b.from || a.to - b.to)
  const keptBlocks: Array<{ from: number; to: number; decoration: Decoration }> = []
  let blockEnd = -1
  for (const block of blocks) {
    if (block.from < blockEnd) continue
    keptBlocks.push(block)
    blockEnd = block.to
  }

  const ranges = [...keptBlocks, ...others].map(item => item.decoration.range(item.from, item.to))
  return {
    decorations: Decoration.set(ranges, true),
    atoms: Decoration.set(
      atoms.map(item => item.decoration.range(item.from, item.to)),
      true,
    ),
  }
}

/** 取「标记内部」的区间：第一个子节点结束 → 最后一个子节点开始 */
function innerRange(node: {
  firstChild: { to: number } | null
  lastChild: { from: number } | null
}): { from: number; to: number } | null {
  const first = node.firstChild
  const last = node.lastChild
  if (!first || !last) return null
  if (first.to >= last.from) return null
  return { from: first.to, to: last.from }
}

/**
 * frontmatter 信息用 StateField 缓存：只在文本变化时重算一次，
 * 装饰重建（滚动、选区变化）直接复用，避免每次重排都跑一遍解析。
 */
function frontmatterField(): StateField<FrontmatterInfo | null> {
  return StateField.define<FrontmatterInfo | null>({
    create: state => parseFrontmatterDoc(state.doc),
    update(value, tr) {
      if (!tr.docChanged) return value
      const guardEnd = value ? value.end + 1 : 4
      let touchesHead = false
      tr.changes.iterChangedRanges(fromA => {
        if (fromA <= guardEnd) touchesHead = true
      })
      if (!touchesHead) {
        if (value !== null) return value
        // 若文档以 `---` 开头但此前未闭合/坏 YAML，下游改动可能闭合或修复它
        const head = tr.state.doc.sliceString(0, Math.min(tr.state.doc.length, 5))
        if (head !== '---\n' && head !== '---\r\n') return null
      }
      return parseFrontmatterDoc(tr.state.doc)
    },
  })
}

/**
 * 装饰重建请求。
 *
 * 曾经携带 `{from, to}` 视口区间用于窗口化构建，那条路径已删除（视口在挂载/
 * 切模式时尚未测量，会裁掉整篇装饰）。现在它只是一个「请重算」的信号。
 */
const refreshEffect = StateEffect.define<true>()

/** 强制重算装饰（文档主题切换、外部重载等场景） */
export function refreshDecorations(view: EditorView): void {
  view.dispatch({ effects: refreshEffect.of(true) })
}

/**
 * IME 冻结开关：true = 冻结（保留当前装饰、只跟随位置映射）。
 *
 * ⚠️ 早期实现是「清空装饰回到纯源码」，代价是**布局高度瞬间塌陷**：
 * 表格、图片这些块级 Widget 一消失，整篇文档高度骤降，`scrollTop`
 * 超出新高度被浏览器夹到 0——用户看到的就是「输入法一打字，页面直接跳到顶部」。
 * 触发条件很日常：想打 `/` 但没切英文，输入了顿号「、」，组合期一到位置就跳。
 *
 * 现在改成**只映射不清空**：装饰与 Widget 原地保留，位置随事务前移。
 * 组合期间本来也不该重建（候选框才稳定），映射正好满足——既不重建，也不塌高。
 */
const freezeEffect = StateEffect.define<boolean>()

/**
 * decorator StateField：持有所有装饰（含块级）。
 *
 * 为什么是 StateField 而不是 ViewPlugin：CM6 的块级替换装饰必须由状态层提供，
 * 插件层提供会直接抛 `Block decorations may not be specified via plugins`。
 */
function decorationField(
  options: LivePreviewOptions,
  frontmatter: StateField<FrontmatterInfo | null>,
) {
  return StateField.define<DecorationValue>({
    create(state) {
      // 初始没有 viewport 信息：先按全文构建（文档第一次挂载时视口覆盖全文）
      const info = state.field(frontmatter, false) ?? null
      const active = activeLines(state)
      const inFm = isCursorInsideFrontmatter(state, info)
      return {
        ...buildDecorations(state, options, info, 0, active, inFm),
        frozen: false,
        refreshSeq: 0,
        activeLines: active,
        cursorInsideFrontmatter: inFm,
      }
    },
    update(value, tr) {
      const freezeSignal = tr.effects.find(effect => effect.is(freezeEffect))?.value

      /*
       * 冻结 = **保留现有装饰，只做位置映射**。
       *
       * 不能返回 `Decoration.none`：块级 Widget 消失会让文档高度瞬间塌陷，
       * `scrollTop` 被夹到 0，用户看到「打字时页面跳到顶部」（实测由输入法
       * 组合触发：想打 `/` 却没切英文，输入了「、」）。
       *
       * 冻结必须是**粘性**的：组合输入跨多个事务，只在第一个事务带 signal
       * 的话，后续按键仍会重建装饰、继续销毁 Widget。信号只在解冻时重建一次。
       */
      if (freezeSignal === true) {
        return {
          ...value,
          decorations: value.decorations.map(tr.changes),
          atoms: value.atoms.map(tr.changes),
          frozen: true,
        }
      }
      if (value.frozen && freezeSignal !== false) {
        return {
          ...value,
          decorations: value.decorations.map(tr.changes),
          atoms: value.atoms.map(tr.changes),
          frozen: true,
        }
      }

      const refreshed = tr.effects.some(effect => effect.is(refreshEffect))
      const info = tr.state.field(frontmatter, false) ?? null

      // 文档/选区变了就重建；否则只有显式刷新（主题切换、解冻）时才重建
      if (!tr.docChanged && !tr.selection && !refreshed && freezeSignal !== false) return value

      const active = activeLines(tr.state)
      const inFm = isCursorInsideFrontmatter(tr.state, info)
      // 仅选区变化且活跃行集合与 frontmatter 展开态均未改变（例如同行内左右移动光标）：跳过整篇重建
      if (
        !tr.docChanged &&
        !refreshed &&
        freezeSignal !== false &&
        inFm === value.cursorInsideFrontmatter &&
        sameLineSet(active, value.activeLines)
      ) {
        return value
      }

      const refreshSeq = refreshed ? value.refreshSeq + 1 : value.refreshSeq
      /*
       * **永远按全文构建，不做视口窗口化。**
       *
       * 早先按 `view.viewport` 只构建可见区间，想省长文档的重建成本。但视口在
       * 编辑器刚挂载 / 刚切换模式时**还没测量**，读到的是 `{0, 0}` 或一段极小的
       * 区间；拿它当构建区间就把装饰裁成只剩 frontmatter，整篇文档退回纯源码——
       * 用户看到的是「切到实时预览还是 `**加粗**` 原文，点一下才渲染」（点击产生
       * 选区变化，走的是全文重建，于是突然好了）。
       *
       * 而且窗口化本来就没有收益：选区变化（每次点击、每次移动光标）都走全文
       * 重建，滚动并不重建。省下的只有「滚动到未构建区域」这一种情况，代价却是
       * 一类很难复现的渲染缺失。删除。
       */
      return {
        ...buildDecorations(tr.state, options, info, refreshSeq, active, inFm),
        frozen: false,
        refreshSeq,
        activeLines: active,
        cursorInsideFrontmatter: inFm,
      }
    },
    provide: field => [
      EditorView.decorations.from(field, value => value.decorations),
      /*
       * 原子区间：读字段当前值而不是视图当前位置，避免光标在「字段已重建、
       * 视图还没同步」的空档里落进隐藏标记。声明成原子后 CM6 的方向键、点击
       * 与删除都会跳过整段（`skipAtomicRanges`）。
       */
      EditorView.atomicRanges.of(view => view.state.field(field, false)?.atoms ?? Decoration.none),
    ],
  })
}

/**
 * IME 冻结：直接在 compositionstart / compositionend 事件里同步派发 freezeEffect，
 * 消除旧 ViewPlugin + requestAnimationFrame 方案导致的 1 帧滞后（首帧组合输入仍会触发装饰重建）。
 */
function compositionGuard(): Extension {
  return EditorView.domEventHandlers({
    compositionstart(_event, view) {
      view.dispatch({ effects: freezeEffect.of(true) })
      return false
    },
    compositionend(_event, view) {
      view.dispatch({ effects: freezeEffect.of(false) })
      return false
    },
  })
}

/**
 * 创建 Live Preview 扩展。
 *
 * 每个编辑器各自调用一次，options 与各 field 都由闭包持有——
 * 不用全局可变状态，因此同屏多编辑器（将来分栏）不会互相串配置。
 */
export function createLivePreview(options: LivePreviewOptions): Extension {
  const frontmatter = frontmatterField()
  const decorations = decorationField(options, frontmatter)
  return [
    frontmatter,
    decorations,
    compositionGuard(),
    frontmatterClickHandler(),
    taskBoxClickHandler(),
    tableBlockClickHandler(options),
    fenceBlockClickHandler(options),
  ]
}

/**
 * 双击 mermaid 块 = 打开源码弹窗。
 *
 * 为什么需要：mermaid 块在实时预览里不随光标展开源码（`staysRendered`），
 * 否则源码与 SVG 的高度差会把整页顶一下。撤掉那条展开路径之后，块内就再也
 * 落不到光标——没有显式入口的话它就成了只读的。
 *
 * 为什么是双击：单击是「把光标放到这一块附近继续写」，双击才是「我要改这张图」。
 * 单击就让弹窗跳出来会打断正常写作（用户点空白想接着写，结果弹出编辑器）。
 *
 * 位置判定用 `posAtDOM` 反查块区间：mermaid 的 DOM 里没有可写 dataset 的位置
 * （它由 renderer-core 生成，改不了模板），而围栏块本身是连续区间，反查足够准。
 */
function fenceBlockClickHandler(options: LivePreviewOptions): Extension {
  return EditorView.domEventHandlers({
    dblclick(event, view) {
      const onEdit = options.onEditFence
      if (!onEdit) return false
      const target = event.target as HTMLElement | null
      const wrapper = target?.closest<HTMLElement>('.cm-lp-block--mermaid')
      if (!wrapper) return false
      const pos = view.posAtDOM(wrapper, 0)
      if (pos < 0) return false
      const first = view.state.doc.lineAt(pos)
      /*
       * 从块起始行往下扫到配对的收尾围栏：支持反引号与波浪线围栏（``` / ~~~）及更长围栏。
       */
      const openFence = /^\s*(`{3,}|~{3,})/.exec(first.text)?.[1]
      const fenceChar = openFence?.[0] ?? '`'
      const fenceLen = openFence?.length ?? 3
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
      let last = first.number
      for (let n = first.number + 1; n <= view.state.doc.lines; n += 1) {
        const text = view.state.doc.line(n).text
        if (closeRe.test(text)) {
          last = n
          break
        }
        last = n
      }
      const from = first.from
      const to = view.state.doc.line(last).to
      const source = view.state.doc.sliceString(from, to)
      if (!source.toLowerCase().includes('mermaid')) return false
      event.preventDefault()
      onEdit({ from, to, source })
      return true
    },
  })
}

/**
 * 点击表格块 = 直接开网格编辑器。
 *
 * 之前只有右上角一枚小按钮是入口，用户的第一反应是点表格本身，结果只是把光标
 * 放进块里、表格退回源码——看起来像「点了没反应」。表格是结构化内容，点它想
 * 做的事就是改它，所以表格本体整块都作为入口。
 *
 * ⚠️ 但**只认表格本体**（`.cm-lp-block--table table` 之内）：块的外框有上下
 * 各 0.6em 的留白，那是块与块之间的间距。用户点在表格下方那圈空白里，意图
 * 通常是「在表格后面继续写」，弹窗会打断他——那里必须留给 CM6 落光标。
 *
 * 区间从 widget 写进 DOM 的 dataset 取，不用 `posAtDOM` + 向下扫行：
 * 后者遇到「表格后面紧跟另一个 `|` 开头的段落」或缩进差异就会算错区间，
 * 而 widget 建立时本来就知道准确区间。
 *
 * `mousedown` 而不是 `click`：点击会让 CM6 把光标放进块区间，块装饰随即撤除，
 * 到 click 阶段表格 DOM 已经不存在了。
 */
function tableBlockClickHandler(options: LivePreviewOptions): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      const onEdit = options.onEditTable
      if (!onEdit) return false
      const target = event.target as HTMLElement | null
      // 按钮自己处理过（且 stopPropagation），这里只兜底「点在表格本体上」
      if (target?.closest('.cm-lp-table-edit')) return false
      // 必须是表格本体（table 之内）：块外框的留白要留给「插入正文」
      if (!target?.closest('.cm-lp-block--table table')) return false
      const wrapper = target.closest<HTMLElement>('.cm-lp-block--table')
      const savedFrom = Number(wrapper?.dataset.tableFrom)
      const savedTo = Number(wrapper?.dataset.tableTo)
      if (!wrapper || !Number.isFinite(savedFrom) || !Number.isFinite(savedTo)) return false
      event.preventDefault()
      const source = wrapper.dataset.tableSource ?? ''
      const { from, to } = resolveBlockRange(view, wrapper, savedFrom, savedTo, source)
      onEdit({ from, to, source })
      return true
    },
  })
}

/**
 * 勾选框点击 = 改文档里的 `[ ]` / `[x]`。
 *
 * 实时预览里勾选框是**替换装饰**画出来的假控件，它自己没有状态——勾选状态的
 * 唯一真相是原文。所以点击必须回来改文本：把该行 TaskMarker 区间换成另一种写法，
 * 装饰随文档重建，方框才会真的变。
 *
 * 为什么用 mousedown 而不是 click：CM6 的鼠标按下会先设选区并可能触发块装饰
 * 撤除（光标进入块区间），click 阶段部件已经被销毁，事件就丢了。
 */
function taskBoxClickHandler(): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      const target = (event.target as HTMLElement | null)?.closest('.cm-lp-taskbox')
      if (!target) return false
      event.preventDefault()

      const coords = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (coords === null) return true
      const line = view.state.doc.lineAt(coords)
      // 优先取语法树里的 TaskMarker 节点，其次按行首列表前缀（含引用 `>` 嵌套）锚定，
      // 避免误匹配正文里出现的 `[ ]` 字面量
      let marker: { from: number; to: number } | null = null
      syntaxTree(view.state).iterate({
        from: line.from,
        to: line.to,
        enter: ref => {
          if (ref.name === 'TaskMarker') {
            marker = { from: ref.from, to: ref.to }
            return false
          }
          return
        },
      })
      if (!marker) {
        const match = /^((?:[ \t]*>[ \t]*)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)(\[[ xX]\])/.exec(
          line.text,
        )
        if (!match?.[2]) return true
        const from = line.from + (match[1]?.length ?? 0)
        marker = { from, to: from + match[2].length }
      }
      const checked = /\[[xX]\]/.test(view.state.doc.sliceString(marker.from, marker.to))
      view.dispatch({
        changes: { from: marker.from, to: marker.to, insert: checked ? '[ ]' : '[x]' },
      })
      return true
    },
  })
}

/**
 * 折叠卡点击 = 把光标放进 frontmatter，随后「光标在属性区内」的规则自然展开原文。
 *
 * 为什么必须显式处理：折叠卡是覆盖整个 frontmatter 区间的替换装饰，CM6 把点击
 * 映射到该区间起点（offset 0），而 offset 0 被特意排除在「属性区内」之外
 * （否则带 frontmatter 的文档一进编辑态就永远展开）。结果点它毫无反应，
 * 想改 frontmatter 只能切源码模式——与「默认折叠、点开可改」的预期相反。
 */
function frontmatterClickHandler(): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      const target = event.target as HTMLElement | null
      if (!target?.closest('.cm-lp-frontmatter')) return false
      const info = parseFrontmatterDoc(view.state.doc)
      if (!info) return false
      event.preventDefault()
      // 落在开头 `---` 之后：既在属性区内（会展开），又不至于挤在分隔符上
      const pos = Math.min(info.end, 4)
      view.dispatch({ selection: { anchor: pos } })
      view.focus()
      return true
    },
  })
}
