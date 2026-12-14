import { ref } from 'vue'

import { pluginThemeId, sanitizeThemeTokens } from '@docvi/shared'
import type { PluginRecordView, Result } from '@docvi/shared'

/**
 * 插件主题加载。
 *
 * 主题的本质是「一整套 CSS 变量」。插件交一份 token 表即可覆盖任意层级：
 * 界面（--dv-ui-*）、正文（--dv-doc-*）、编辑器（--dv-ed-*）全部挂在同一个
 * `:root[data-theme='<id>']` 上，没写的变量从内置主题继承。
 *
 * 为什么不再按维度拆分：拆分意味着插件作者要为「界面 / 文档 / 编辑器」各交
 * 一套（3×3×3 种组合都要能看），而用户心智里「换主题」就是整窗一起换。
 * 一个主题插件可以包含多套主题（themes 数组），这才是"多套"的正确粒度。
 *
 * 安全边界：token 只接受 `--dv-*` 变量名与单一颜色值，绝不注入到 DOM 之外的
 * 任意 CSS（防 `position:fixed; inset:0` 之类整页覆盖）。净化规则本身住在
 * `@docvi/shared`：分享页由服务进程渲染，也要用同一份规则——两处各写一条必然漂移。
 */

export interface LoadedTheme {
  /** 选择器里用的 id，加 `plugin-` 前缀避免与内置主题撞名 */
  id: string
  title: string
  appearance: 'light' | 'dark'
  plugin: string
}

const themes = ref<LoadedTheme[]>([])
/** 已注入的样式表（按插件 id），停用时要能撤掉 */
const injected = new Map<string, HTMLStyleElement>()

/** 加载世代号：并发调用时只让最后一次结果落地，避免旧请求覆盖新插件状态 */
let loadSeq = 0

export function usePluginThemes() {
  /**
   * 读取插件声明的全部主题并注入样式。
   *
   * 每插件一个 `<style>`：停用插件时整块移除，不会残留半套变量。
   */
  async function load(records: PluginRecordView[]): Promise<void> {
    const seq = ++loadSeq
    const next: LoadedTheme[] = []
    const pendingStyles = new Map<string, string>()

    for (const record of records) {
      if (!record.enabled || record.error) continue
      const declared = record.contributes?.themes ?? []
      if (!declared.length) continue

      const blocks: string[] = []
      for (const theme of declared) {
        const tokens = await readTokens(record.name, theme.tokens)
        if (seq !== loadSeq) return
        if (!tokens) continue
        const id = pluginThemeId(record.name, theme.id)
        const body = Object.entries(tokens)
          .map(([name, value]) => `  ${name}: ${value};`)
          .join('\n')
        if (!body) continue

        /*
         * 整套变量挂同一个选择器：没声明的变量从内置主题继承，因此插件只写
         * 自己想改的部分（例如只改强调色）也能成立，不会出现「半套主题」。
         */
        blocks.push(`:root[data-theme='${id}'] {\n${body}\n}`)

        next.push({
          id,
          title: theme.title.zh,
          appearance: theme.appearance,
          plugin: record.name,
        })
      }

      if (blocks.length) pendingStyles.set(record.name, blocks.join('\n\n'))
    }

    if (seq !== loadSeq) return

    for (const [plugin, css] of pendingStyles) {
      let style = injected.get(plugin)
      if (!style) {
        style = document.createElement('style')
        style.dataset.pluginTheme = plugin
        document.head.appendChild(style)
        injected.set(plugin, style)
      }
      style.textContent = css
    }

    // 清理已不存在/已停用插件注入的样式
    for (const [plugin, style] of injected) {
      if (pendingStyles.has(plugin)) continue
      style.remove()
      injected.delete(plugin)
    }

    themes.value = next
  }

  return { themes, load }
}

async function readTokens(plugin: string, relPath: string): Promise<Record<string, string> | null> {
  try {
    // 插件资源走自定义协议（主进程按登记的插件目录伺服，含路径穿越防护）
    const url = `docvi://plugin/${encodeURIComponent(plugin)}/${relPath}`
    const response = await fetch(url)
    if (!response.ok) return null
    const raw = (await response.json()) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return sanitizeThemeTokens(raw)
  } catch {
    return null
  }
}

/** 全局共享：主题是应用级单例 */
export const pluginThemes = usePluginThemes()

/** 供测试与诊断：按插件 id 直接拉一次 token（不注入） */

export type { Result }
