/**
 * MCP 的文档语料层：跨范围检索、全文读取与写入目标解析（单一实现，桌面与容器共用）。
 *
 * 范围（scope）由宿主注入，形状 `{workspace, root, prefix?, default?}`：
 *   - 桌面：每个已打开工作区一个范围，workspace = 工作区名，prefix 省略（path 即工作区相对路径）；
 *     `default: true` 标记「AI 未指定位置时的落笔处」（内建默认工作区）；
 *   - 容器：每个仓库的默认分支工作树一个范围，workspace = `<仓库名>@<分支>`，
 *     prefix = `<slug>/`（检索结果带仓库前缀，read_doc 据此定位到唯一仓库）。
 *
 * 刻意不复用主进程的 content.ts：那边服务「窗口正在读的文档」（含缓存、树、契约字段），
 * 这边只服务 MCP 的只读查询，扫描规则需要为 AI 检索独立演进。
 */

import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { isExcludedName, validateDocRelativePath } from './doc-paths.mjs'

const MAX_DEPTH = 16
/** 单篇索引上限：尾部内容不会成为检索目标，读满会把内存吃穿 */
const MAX_DOC_BYTES = 1024 * 1024
/** 文件列表缓存时长：AI 连续调用时不必反复 walk，但内容改动能在几秒内可见 */
const LIST_TTL_MS = 3000
/** 文档正文索引缓存条目上限（按 mtimeMs + size 校验命中，避免每次检索同步重读磁盘） */
const MAX_CONTENT_CACHE = 500

function isMarkdownName(name) {
  const lower = name.toLowerCase()
  return lower.endsWith('.md') || lower.endsWith('.markdown')
}

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** 校验工作区相对路径：拒绝排除目录/点开头段与非 Markdown 扩展名 */
function isAllowedDocRel(rel) {
  const segments = rel.split('/').filter(Boolean)
  if (!segments.length) return false
  if (segments.some(seg => isExcludedName(seg))) return false
  return isMarkdownName(segments[segments.length - 1])
}

function walk(scope, absDir, relDir, depth, out) {
  if (depth > MAX_DEPTH) return
  let entries
  try {
    entries = readdirSync(absDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (isExcludedName(entry.name)) continue
      walk(scope, join(absDir, entry.name), rel, depth + 1, out)
    } else if (entry.isFile() && !entry.name.startsWith('.') && isMarkdownName(entry.name)) {
      out.push({ scope, relPath: rel, absolutePath: join(absDir, entry.name) })
    }
  }
}

/** 仅读取最多 MAX_DOC_BYTES 字节（超大文件直接拒绝，不把 4MB 先读进内存再截断） */
function readTextFromStat(file, stat) {
  if (!stat.isFile() || stat.size > MAX_DOC_BYTES * 4) return null
  if (stat.size === 0) return ''
  const bytesToRead = Math.min(stat.size, MAX_DOC_BYTES)
  let fd = null
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.allocUnsafe(bytesToRead)
    let offset = 0
    while (offset < bytesToRead) {
      const read = readSync(fd, buffer, offset, bytesToRead - offset, null)
      if (read <= 0) break
      offset += read
    }
    return buffer.subarray(0, offset).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/** 读文本（超限返回 null，避免把超大文件读进内存） */
function readText(file) {
  try {
    return readTextFromStat(file, statSync(file))
  } catch {
    return null
  }
}

/** 零分配统计子串出现次数（达到上限即停，避免 split 构造大数组） */
function countOccurrences(haystack, needle, max = 50) {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while (count < max) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

/** 文件 mtime（写入冲突判定用）；取不到返回 null */
function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs
  } catch {
    return null
  }
}

function titleOf(text, relPath) {
  const h1 = /^#\s+(.+)$/m.exec(text)?.[1]?.trim()
  if (h1) return h1
  return (relPath.split('/').pop() ?? relPath).replace(/\.(?:md|markdown)$/i, '')
}

/** Markdown → 纯文本片段：去掉常见标记，折叠空白。只为「看一眼上下文」服务。 */
function plain(text) {
  return text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>#|-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function snippetAt(text, token) {
  const flat = plain(text)
  const index = flat.toLowerCase().indexOf(token.toLowerCase())
  if (index < 0) return flat.slice(0, 120)
  const start = Math.max(0, index - 45)
  const end = Math.min(flat.length, index + token.length + 65)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/** 路径必须在范围根内（realpath 后再判，防符号链接逃逸；Windows 大小写不敏感） */
function inside(root, candidate) {
  try {
    const rootReal = realpathSync(root)
    const targetReal = realpathSync(candidate)
    const rootKey = pathKey(rootReal)
    const targetKey = pathKey(targetReal)
    const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`
    if (targetKey === rootKey || targetKey.startsWith(prefix)) return targetReal
    return null
  } catch {
    return null
  }
}

/** 范围内的展示路径：prefix + 相对路径（统一 POSIX 分隔） */
function displayPath(scope, relPath) {
  return `${scope.prefix ?? ''}${relPath}`
}

/** 绝对路径 → 范围内的相对路径（realpath 后用 path.relative 计算，兼容盘符根） */
function relativeTo(scope, absolute) {
  const rootReal = realpathSync(scope.root)
  return relative(rootReal, absolute).replaceAll('\\', '/')
}

export function createCorpus(listScopes) {
  let cache = { key: null, at: 0, files: [] }
  const contentCache = new Map()

  const scopes = () => listScopes().filter(item => item && item.root)

  const files = () => {
    const active = scopes()
    const key = active.map(s => `${s.workspace}\0${s.root}\0${s.prefix ?? ''}`).join('\n')
    if (cache.key === key && Date.now() - cache.at < LIST_TTL_MS) return cache.files
    const out = []
    for (const scope of active) walk(scope, scope.root, '', 0, out)
    cache = { key, at: Date.now(), files: out }
    return out
  }

  /** 读取并缓存单篇索引（仅存 mtimeMs/size/title/lower；未变更时不重读磁盘） */
  const readIndexed = (absPath, relPath) => {
    let stat
    try {
      stat = statSync(absPath)
    } catch {
      contentCache.delete(absPath)
      return null
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DOC_BYTES * 4) {
      contentCache.delete(absPath)
      return null
    }
    const cached = contentCache.get(absPath)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      contentCache.delete(absPath)
      contentCache.set(absPath, cached)
      return { title: cached.title, lower: cached.lower, text: null }
    }
    const text = readTextFromStat(absPath, stat)
    if (!text) return null
    const entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      title: titleOf(text, relPath),
      lower: text.toLowerCase(),
    }
    if (contentCache.has(absPath)) contentCache.delete(absPath)
    else if (contentCache.size >= MAX_CONTENT_CACHE) {
      const oldest = contentCache.keys().next().value
      if (oldest !== undefined) contentCache.delete(oldest)
    }
    contentCache.set(absPath, entry)
    return { title: entry.title, lower: entry.lower, text }
  }

  return {
    search(query, limit) {
      // 多词 AND：每个词都出现才算命中——比 OR 更接近「查找相关资料」的意图
      const tokens = String(query).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
      if (!tokens.length) return []

      const scored = []
      for (const entry of files()) {
        const indexed = readIndexed(entry.absolutePath, entry.relPath)
        if (!indexed) continue
        if (!tokens.every(token => indexed.lower.includes(token))) continue
        const titleHit = tokens.some(token => indexed.title.toLowerCase().includes(token))
        // 标题命中优先；正文里首词出现次数作为次要排序，避免长文档霸榜
        const occurrences = countOccurrences(indexed.lower, tokens[0], 50)
        scored.push({
          entry,
          path: displayPath(entry.scope, entry.relPath),
          title: indexed.title,
          text: indexed.text,
          score: (titleHit ? 1000 : 0) + occurrences,
        })
      }
      return scored
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
        .slice(0, limit)
        .map(item => {
          const text = item.text ?? readText(item.entry.absolutePath) ?? ''
          return {
            workspace: item.entry.scope.workspace,
            path: item.path,
            title: item.title,
            snippet: snippetAt(text, tokens[0]),
          }
        })
    },

    readDoc(path) {
      const active = scopes()
      if (!active.length) return '当前没有可读取的文档范围（未打开工作区 / 尚无已发布分支）。'

      // 绝对路径：找到包含它的范围（桌面宿主排错与脚本调用会直接用绝对路径）
      if (isAbsolute(path)) {
        for (const scope of active) {
          const abs = inside(scope.root, path)
          if (!abs) continue
          const rel = relativeTo(scope, abs)
          if (!isAllowedDocRel(rel)) {
            return `路径不允许读取（仅允许非排除目录内的 Markdown 文档）：${path}`
          }
          const text = readText(abs)
          if (text === null) return `文档不可读（超过大小上限或权限不足）：${path}`
          return {
            workspace: scope.workspace,
            path: displayPath(scope, rel),
            title: titleOf(text, rel),
            text,
            mtime: mtimeOf(abs),
          }
        }
        return `路径不在任何可读范围内：${path}`
      }

      const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '')
      if (normalized.split('/').some(seg => seg === '..')) return `路径包含非法段：${path}`

      // 相对路径：先按范围前缀匹配（容器 `slug/…`），再按工作区顺序尝试裸相对路径
      const prefixed = active
        .filter(scope => scope.prefix && normalized.startsWith(scope.prefix))
        .sort((a, b) => (b.prefix?.length ?? 0) - (a.prefix?.length ?? 0))
      const candidates = prefixed.map(scope => ({
        scope,
        rel: normalized.slice(scope.prefix?.length ?? 0),
      }))
      for (const scope of active) {
        if (scope.prefix && normalized.startsWith(scope.prefix)) continue
        candidates.push({ scope, rel: normalized })
      }

      let rejected = false
      for (const { scope, rel } of candidates) {
        if (!rel) continue
        if (!isAllowedDocRel(rel)) {
          rejected = true
          continue
        }
        const abs = inside(scope.root, resolve(scope.root, ...rel.split('/')))
        if (!abs) continue
        const actualRel = relativeTo(scope, abs)
        if (!isAllowedDocRel(actualRel)) {
          rejected = true
          continue
        }
        const text = readText(abs)
        if (text === null) return `文档不可读（超过大小上限或权限不足）：${path}`
        return {
          workspace: scope.workspace,
          path: displayPath(scope, rel),
          title: titleOf(text, rel),
          text,
          mtime: mtimeOf(abs),
        }
      }
      if (rejected) return `路径不允许读取（仅允许非排除目录内的 Markdown 文档）：${path}`
      return `没有找到文档：${path}（先调用 search_docs 查找可用路径）`
    },

    /**
     * 把「AI 给的写入路径」解析到唯一一个范围，返回 `{ workspace, root, relPath }`。
     *
     * 解析顺序**确定、不猜**——写错地方比写失败更糟，所以每一级都有明确理由：
     *  1. 显式 `workspace` 参数：AI / 用户已指明，找不到就报错并列出可用项（不静默改投别处）；
     *  2. 容器前缀 `<slug>/…`：与 readDoc 同一口径，命中即定；
     *  3. 目标文件已存在且唯一命中：说明调用方拿到的是真实路径（overwrite / append 走这级）；
     *  4. 只有一个范围：无需选择；
     *  5. 有 `default` 标记的范围：内建默认工作区（「随手写篇文档」的落点）；
     *  6. 以上都不成立 → 报错，让 AI 先调 list_workspaces 指定位置。
     *
     * 新文件的父目录必须先存在或可创建：`..`、绝对路径、非 .md、点开头段与扫描排除目录
     * 一律在 `validateDocRelativePath` 里拒掉，与扫描口径共用一份规则。
     */
    resolveWrite(rawPath, workspace) {
      const active = scopes()
      if (!active.length) {
        return { error: '当前没有可写入的工作区（未打开工作区 / 尚无已发布分支）。' }
      }

      let rel
      try {
        rel = validateDocRelativePath(rawPath)
      } catch (error) {
        return { error: error.message }
      }

      // 1. 显式 workspace：别名按名字匹配（桌面 = 工作区名；容器 = `<仓库>@<分支>`）
      if (typeof workspace === 'string' && workspace.trim()) {
        const wanted = workspace.trim()
        const hit = active.find(scope => scope.workspace === wanted)
        if (!hit) {
          const names = active.map(scope => scope.workspace).join(' / ')
          return {
            error: `工作区不存在：${wanted}。可用工作区：${names}（不指定则落到默认工作区）`,
          }
        }
        return { workspace: hit.workspace, root: hit.root, relPath: stripPrefix(hit, rel) }
      }

      // 2. 容器前缀
      const prefixed = active
        .filter(scope => scope.prefix && rel.startsWith(scope.prefix))
        .sort((a, b) => (b.prefix?.length ?? 0) - (a.prefix?.length ?? 0))
      const byPrefix = prefixed[0]
      if (byPrefix) {
        return {
          workspace: byPrefix.workspace,
          root: byPrefix.root,
          relPath: rel.slice(byPrefix.prefix?.length ?? 0),
        }
      }

      // 3. 目标已存在且唯一命中（overwrite / append 的常见路径）
      const existing = []
      for (const scope of active) {
        const abs = resolve(scope.root, ...rel.split('/'))
        if (inside(scope.root, abs)) existing.push({ scope, abs })
      }
      if (existing.length === 1) {
        const only = existing[0]
        return { workspace: only.scope.workspace, root: only.scope.root, relPath: rel }
      }
      if (existing.length > 1) {
        const names = existing.map(item => item.scope.workspace).join(' / ')
        return {
          error: `同名文档存在于多个工作区：${names}——请用 workspace 参数指定写到哪一个。`,
        }
      }

      // 4. 唯一范围
      const sole = active.length === 1 ? active[0] : undefined
      if (sole)
        return { workspace: sole.workspace, root: sole.root, relPath: stripPrefix(sole, rel) }

      // 5. 内建默认工作区
      const fallback = active.find(scope => scope.default)
      if (fallback) {
        return {
          workspace: fallback.workspace,
          root: fallback.root,
          relPath: stripPrefix(fallback, rel),
        }
      }

      // 6. 无从判断
      return {
        error: `无法确定写入到哪个工作区（当前有 ${active.length} 个）——请用 list_workspaces 查看后，用 workspace 参数指定。`,
      }
    },
  }
}

/** 去掉范围前缀（容器 `slug/`）；桌面无前缀时原样返回 */
function stripPrefix(scope, relPath) {
  if (!scope.prefix) return relPath
  return relPath.startsWith(scope.prefix) ? relPath.slice(scope.prefix.length) : relPath
}
