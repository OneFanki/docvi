import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parse as parseYaml } from 'yaml'

/**
 * 内容根配置（docs.config.yaml）。
 *
 * 语义与旧平台一致：配置存在时按 `sidebar` 声明映射树根（text 作显示名、
 * order 作排序键）；不存在时回退为自动扫描目录。
 *
 * 只读取树形相关字段——正文渲染、主题等配置由渲染层消费，主进程不需要知道。
 */
export interface SidebarEntry {
  text: string
  path: string
  order?: number
}

export interface ContentConfig {
  title?: string
  description?: string
  sidebar?: SidebarEntry[]
  /**
   * 不进树的路径，相对内容根：目录写 `repo/`，单个文件写 `AGENTS.md`。
   *
   * **扫描器必须遵守**。它是「内容根里藏着构建产物或子仓」时唯一的逃生阀：
   * 一个把子仓放在内容根里的库，忽略 exclude 时要扫三千个目录、近一秒；
   * 遵守后只剩几十个目录、十几毫秒。而扫描要遍历整棵磁盘树，
   * 期间每一次切换工作区都会让整个窗口冻住。
   */
  exclude?: string[]
}

export const CONFIG_FILENAME = 'docs.config.yaml'

/** 把配置里的路径写法归一成扫描器认的相对路径：去 `./` 前缀与尾部斜杠 */
export function normalizeExcludePath(raw: string): string {
  return raw
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
}

export function readConfig(root: string): ContentConfig | null {
  try {
    const text = readFileSync(join(root, CONFIG_FILENAME), 'utf8')
    const parsed = parseYaml(text) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const raw = parsed as Record<string, unknown>

    const sidebar = Array.isArray(raw.sidebar)
      ? raw.sidebar.flatMap(item => {
          if (!item || typeof item !== 'object') return []
          const entry = item as Record<string, unknown>
          if (typeof entry.text !== 'string' || typeof entry.path !== 'string') return []
          return [
            {
              text: entry.text,
              path: entry.path,
              ...(typeof entry.order === 'number' ? { order: entry.order } : {}),
            },
          ]
        })
      : undefined

    const exclude = Array.isArray(raw.exclude)
      ? raw.exclude
          .filter((item): item is string => typeof item === 'string')
          .map(normalizeExcludePath)
          .filter(item => item.length > 0)
      : undefined

    return {
      ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(sidebar?.length ? { sidebar } : {}),
      ...(exclude?.length ? { exclude } : {}),
    }
  } catch {
    return null
  }
}
