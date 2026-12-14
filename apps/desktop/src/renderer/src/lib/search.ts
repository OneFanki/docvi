import { reactive } from 'vue'

import { startTask, type TaskHandle } from './tasks'

import type { SearchResponse, SearchHit } from '../workers/search.worker'

/**
 * 搜索索引客户端：管理 worker 生命周期、请求配对，并对**所有工作区**建同一份索引。
 *
 * 主进程按工作区给整库原文，这里在 worker 里建 minisearch 索引。
 *
 * 请求带自增 id，只接受最新一次查询的结果——输入框逐字触发查询时，
 * 旧查询可能后到并覆盖新结果（乱序返回），这是搜索框最常见的竞态。
 *
 * 为什么是一份索引而不是每工作区一份：搜索面板是唯一入口，同一个输入框要同时
 * 搜「当前」和「其他」工作区。分成多份再合并只是多一层排序逻辑，收益为零；
 * 命中里带 workspaceId 就足以让面板分组。
 */
export interface SearchState {
  ready: boolean
  indexing: boolean
  /** 已索引文档数 */
  count: number
  /** 已建索引的工作区数 / 工作区总数（面板据此显示索引进度） */
  indexedWorkspaces: number
  totalWorkspaces: number
  query: string
  hits: SearchHit[]
  error: string | null
  /** 超过全文预算、只索引了文件名与路径的工作区 id */
  filenameOnly: string[]
  /**
   * 当前检索范围：`null` = 全部工作区，否则只搜这一个。
   *
   * 记在 state 里而不是只存在面板的局部变量：查询结果与范围必须一起变，
   * 否则「切了范围但结果还是上一次的」会持续到用户再敲一个字。
   */
  scope: string | null
}

interface CorpusDoc {
  workspaceId: string
  path: string
  text: string
}

export function useSearchIndex() {
  const state = reactive<SearchState>({
    ready: false,
    indexing: false,
    count: 0,
    indexedWorkspaces: 0,
    totalWorkspaces: 0,
    query: '',
    hits: [],
    error: null,
    filenameOnly: [],
    scope: null,
  })

  let worker: Worker | null = null
  let seq = 0
  /** 当前只接受这个 id 的结果 */
  let awaited = 0
  /** 已进索引的工作区 */
  const indexed = new Set<string>()
  /** 建索引串行执行：并发读多个大目录只会互相抢 IO，进度也会乱跳 */
  let queue: string[] = []
  let running: Promise<void> | null = null

  /**
   * 外部改动后的延迟重建定时器（按工作区）。
   *
   * AI 写一篇文档常常连着触发好几种事件；每批都全库重读 + 重建，会让索引队列
   * 一直跑、底栏任务反复闪。合并成「安静一段时间后重建一次」。
   */
  const reindexTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 每个工作区外部重读的世代号（并发重读时只接受最新一次的结果） */
  const refreshSeq = new Map<string, number>()

  function ensureWorker(): Worker {
    if (worker) return worker
    worker = new Worker(new URL('../workers/search.worker.ts', import.meta.url), {
      type: 'module',
      name: 'docvi-search',
    })
    worker.onmessage = (event: MessageEvent<SearchResponse>) => {
      const message = event.data
      if (message.type === 'indexed') {
        state.count = message.count
        state.indexing = false
        state.ready = true
        /*
         * 重建完成后补一次查询。
         *
         * 索引重建期间用户可能已经敲了几个字：那次查询跑在旧索引上（甚至是空索引），
         * 结果为空且**不会自己再变**——表现为「搜索框明明有关键词，结果区一直空着」，
         * 直到用户再多按一个键才发现内容其实在。这里是唯一的补救点。
         */
        if (state.query.trim()) search(state.query)
        return
      }
      // 丢弃过期查询的结果
      if (message.id !== awaited) return
      state.hits = message.hits
    }
    worker.onerror = (event: ErrorEvent) => {
      state.indexing = false
      state.error = event.message || 'Search worker failed'
      worker?.terminate()
      worker = null
      indexed.clear()
      state.indexedWorkspaces = 0
      state.ready = false
    }
    return worker
  }

  /**
   * 用某工作区的最新语料替换它的索引分片。
   *
   * 只换这一片，其余工作区的索引原样保留。以前是「读到新语料就把所有工作区
   * 拼起来整体重建」：启动三个仓库累计 30 秒单核，之后每次外部改动还要再烧
   * 一次全量。实测 2500 篇 / 14M 字符的全量重建要 10 秒，而单仓替换是增量的。
   */
  function replaceCorpus(workspaceId: string, docs: CorpusDoc[]): void {
    ensureWorker().postMessage({ type: 'replace', workspaceId, docs })
  }

  async function indexOne(workspaceId: string, task: TaskHandle | null): Promise<void> {
    if (indexed.has(workspaceId)) return
    if (task?.isCancelled()) return
    const seqAtStart = refreshSeq.get(workspaceId) ?? 0
    state.indexing = true
    const result = await window.docvi.searchCorpus(workspaceId)
    if ((refreshSeq.get(workspaceId) ?? 0) !== seqAtStart) {
      state.indexing = false
      return
    }
    if (!result.ok) {
      state.error = result.error.message
      state.indexing = false
      return
    }
    if (task?.isCancelled()) {
      state.indexing = false
      return
    }
    indexed.add(workspaceId)
    state.indexedWorkspaces = indexed.size
    setFilenameOnly(workspaceId, !result.data.fullText)
    replaceCorpus(
      workspaceId,
      result.data.docs.map(doc => ({ workspaceId, path: doc.path, text: doc.text })),
    )
  }

  /** 记录 / 清除「该仓库仅索引文件名」，供面板说明搜索范围变窄了 */
  function setFilenameOnly(workspaceId: string, only: boolean): void {
    const rest = state.filenameOnly.filter(id => id !== workspaceId)
    state.filenameOnly = only ? [...rest, workspaceId] : rest
  }

  /**
   * 索引队列（带底栏进度）。
   *
   * 关键行为：**调用方 await 它只为「搜得到」**——打开工作区/文档绝不 await。
   * 之前的实现里 ensureTabReady 会等整库读完才继续，大库上表现为「点开工作区
   * 后界面卡住没有任何反应」；现在打开是即时的，索引进度在底栏显示。
   */
  function runQueue(): Promise<void> {
    if (running) return running
    running = (async () => {
      let done = 0
      const totalNow = (): number => done + queue.length
      const initialTotal = totalNow()
      const task = startTask(
        {
          key: 'search-index',
          label: labelOf('indexing'),
          ratio: initialTotal ? 0 : null,
          detail: initialTotal ? `0/${initialTotal}` : undefined,
        },
        { cancellable: true },
      )
      try {
        while (queue.length) {
          if (task.isCancelled()) break
          const next = queue.shift()
          if (!next) break
          await indexOne(next, task)
          done += 1
          const total = totalNow()
          task.update({
            ratio: total ? done / total : null,
            detail: `${done}/${total}`,
          })
        }
      } finally {
        // 取消时也收尾：底栏不该留着一条永远不动的任务
        task.update({ done: true })
        running = null
      }
    })()
    return running
  }

  /** 进度文案（此处不引 i18n 依赖：检索层不认识界面语言，由调用方注入） */
  let labelOf: (key: 'indexing') => string = () => '正在建立搜索索引'

  /** 由 App 注入当前语言的文案 */
  function setLabels(next: { indexing: string }): void {
    labelOf = () => next.indexing
  }

  /** 确保某个工作区已索引（幂等，可重复调用） */
  function index(workspaceId: string): Promise<void> {
    if (indexed.has(workspaceId)) return Promise.resolve()
    if (!queue.includes(workspaceId)) queue.push(workspaceId)
    return runQueue()
  }

  /**
   * 其余工作区在空闲时补建索引。
   *
   * 当前工作区由调用方先行 `index`（要能搜出结果就得先有数据）；
   * 其余工作区不该抢当前交互的 IO，推到空闲回调里逐个补。
   */
  function indexRest(workspaceIds: string[], activeId: string | null): void {
    state.totalWorkspaces = workspaceIds.length
    const rest = workspaceIds.filter(id => id !== activeId && !indexed.has(id))
    if (!rest.length) return
    const run = (): void => {
      for (const id of rest) void index(id)
    }
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 2000 })
      return
    }
    setTimeout(run, 300)
  }

  /**
   * 查询。
   *
   * `scope` 是工作区 id（只搜它）或 null（全部）。范围作为参数而不是模块状态：
   * 一次查询用哪个范围必须由调用方当次决定——存成全局状态后，切换范围的那一刻
   * 与「结果回来」的那一刻可能落在不同的范围上，那就是一份对不上号的命中列表。
   */
  function search(text: string, scope: string | null = state.scope): void {
    state.query = text
    state.scope = scope
    if (!text.trim()) {
      state.hits = []
      return
    }
    seq += 1
    awaited = seq
    ensureWorker().postMessage({
      type: 'query',
      id: seq,
      text,
      ...(scope ? { scope: { workspaceId: scope } } : {}),
    })
  }

  /** 切换检索范围：立刻用新范围重跑当前查询（不重跑会让结果停在旧范围上） */
  function setScope(scope: string | null): void {
    if (state.scope === scope) return
    search(state.query, scope)
  }

  function clear(): void {
    for (const timer of reindexTimers.values()) clearTimeout(timer)
    reindexTimers.clear()
    indexed.clear()
    queue = []
    state.ready = false
    state.count = 0
    state.indexedWorkspaces = 0
    state.totalWorkspaces = 0
    state.hits = []
    state.filenameOnly = []
    state.scope = null
    worker?.postMessage({ type: 'clear' })
  }

  /**
   * 作废某个工作区的索引（拉取更新 / 切分支之后）。
   *
   * 索引是按工作区缓存的，工作区内容在磁盘上变了而 id 没变时，`index()` 会因为
   * 「已索引」直接返回——搜索面板就会一直拿旧语料回答。作废后下次 `index()` 重读。
   *
   * 同时把这一片从 worker 里摘掉：不摘的话旧内容会一直能搜到，而 `index()`
   * 只会用新语料**再替换一次**（replace 本身是幂等的），倒也不出错——
   * 但摘掉才是「作废」的语义，也顺手释放正文。
   */
  function invalidate(workspaceId: string): void {
    const pendingTimer = reindexTimers.get(workspaceId)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      reindexTimers.delete(workspaceId)
    }
    queue = queue.filter(id => id !== workspaceId)
    refreshSeq.set(workspaceId, (refreshSeq.get(workspaceId) ?? 0) + 1)
    indexed.delete(workspaceId)
    state.indexedWorkspaces = indexed.size
    setFilenameOnly(workspaceId, false)
    if (state.scope === workspaceId) state.scope = null
    worker?.postMessage({ type: 'drop', workspaceId })
  }

  /**
   * 外部改动后的延迟重建。
   *
   * 与 `invalidate` 的区别有两点：
   *  1. **等安静下来再重建**。AI 一次批量写十几个文件会连着推好几批事件，
   *     每批都整库重读会让索引任务一直在跑、底栏与面板反复闪。1.2s 内没有
   *     新事件才动手，一批写盘只读一遍。
   *  2. **旧索引不提前丢弃**。搜索在重建完成前仍能命中旧内容——短暂搜到旧结果，
   *     远好过「输入关键词、结果区空了 1.2 秒再出现」。
   *
   * 重建期间可能又来一批事件（用户连续保存）：按世代号丢弃过期的读取结果，
   * 否则先发起、后返回的那次会用更旧的语料覆盖新语料。
   */
  function invalidateSoon(workspaceId: string, delay = 1200): void {
    const existing = reindexTimers.get(workspaceId)
    if (existing) clearTimeout(existing)
    reindexTimers.set(
      workspaceId,
      setTimeout(() => {
        reindexTimers.delete(workspaceId)
        void refresh(workspaceId)
      }, delay),
    )
  }

  /**
   * 重读某个工作区的语料并替换它的分片。
   *
   * 只发这一个工作区的语料（不是全库），且只替换它原来那一片——外部改动
   * 因此从「全库重建」降到「单仓重建」。旧内容在替换完成前仍留在索引里，
   * 所以不会出现「结果区空一下再回来」。
   */
  async function refresh(workspaceId: string): Promise<void> {
    refreshSeq.set(workspaceId, (refreshSeq.get(workspaceId) ?? 0) + 1)
    const seq = refreshSeq.get(workspaceId) ?? 0
    state.indexing = true
    const result = await window.docvi.searchCorpus(workspaceId)
    // 期间又发起了更新的一次：这次结果已过时
    if (seq !== refreshSeq.get(workspaceId)) return
    if (!result.ok) {
      state.error = result.error.message
      state.indexing = false
      return
    }
    indexed.add(workspaceId)
    state.indexedWorkspaces = indexed.size
    setFilenameOnly(workspaceId, !result.data.fullText)
    replaceCorpus(
      workspaceId,
      result.data.docs.map(doc => ({ workspaceId, path: doc.path, text: doc.text })),
    )
  }

  function dispose(): void {
    for (const timer of reindexTimers.values()) clearTimeout(timer)
    reindexTimers.clear()
    worker?.terminate()
    worker = null
  }

  return {
    state,
    index,
    indexRest,
    search,
    setScope,
    clear,
    invalidate,
    invalidateSoon,
    dispose,
    setLabels,
  }
}

/** 全应用共享一份索引：切换面板不重建 */
export const searchIndex = useSearchIndex()
