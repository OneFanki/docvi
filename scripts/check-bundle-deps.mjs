#!/usr/bin/env node
/**
 * 构建产物依赖门禁：main / service 产物里**不许留下任何裸包引用**。
 *
 * ## 为什么需要它
 *
 * 安装包不带 `node_modules`（pnpm 的 workspace 软链跟进 asar 既大又脆弱），
 * 因此主进程与服务进程运行期依赖必须全部打包进产物。`externalizeDepsPlugin`
 * 默认把 `dependencies` 里的包全部 external，靠 `exclude` 清单逐个捞回来——
 * **漏一个就是装机即崩**：
 *
 *   v1.0.0-pre.1 实测：`@docvi/plugin-runtime` 不在 exclude 里，产物留下
 *   `import { validateManifest } from "@docvi/plugin-runtime"`，安装包启动时
 *   报 `ERR_MODULE_NOT_FOUND`，一个窗都开不出来。
 *
 * ## 为什么是「构建后静态扫描」而不是别的
 *
 * - 单元测试跑在仓库里，`node_modules` 齐全，**永远发现不了**这类缺失；
 * - `verify:app` 拉起的是 `out/` 里的产物，但它从仓库根启动，Node 的模块
 *   解析会一路向上找到 `node_modules`，同样发现不了；
 * - 只有安装包（asar 内、无 node_modules）才会暴露——而那时已经发出去了。
 *
 * 所以最省事且最早的位置是：构建完立刻读产物，断言没有裸包 import/require。
 * 这是**产物契约**（输入=构建配置，输出=自包含脚本），不是「源码里有没有某个
 * 字符串」式的变更检测器。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isInvokedDirectly } from './lib/is-main.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'apps', 'desktop', 'out', 'main')

/** Node 内建模块：可以留在产物里，安装包的 Electron 运行时自带 */
const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(name => `node:${name}`),
  // electron 不是 Node 内建，但由 Electron 运行时提供，主进程产物里保留 import 是正常的
  'electron',
])

/** 字符串字面量的占位符定界符（用不可见控制字符，不会与源码正文撞车） */
const OPEN = '\u0001'
const CLOSE = '\u0002'

/**
 * 把源码切成「代码」与「字符串字面量」两类片段，供精确匹配说明符。
 *
 * 为什么不能直接对原文做正则：产物里到处是字符串与模板字符串，直接扫会把它们
 * 当成真实引用。实测踩到两次：
 *  - 注释里的示例：`// .tlds(require("tlds"))`；
 *  - 模板字符串里的文本：`const t = ` + '`' + `require('fake2')` + '`' + `。
 *
 * 做法：走状态机把注释替换成空格（保留换行，行号不错位）、把每个字符串字面量
 * 换成唯一占位符，同时记下原文。匹配时正则显式认占位符，因此「字符串里出现
 * require(...) 文本」不会命中，而「require('真的包名')」里的说明符能取回来。
 */
function tokenize(source) {
  const strings = []
  let out = ''
  let i = 0
  const length = source.length

  while (i < length) {
    const char = source[i]
    const next = source[i + 1]

    // 行注释：抹成空格，保留换行
    if (char === '/' && next === '/') {
      while (i < length && source[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }
    // 块注释：抹成空格，保留换行
    if (char === '/' && next === '*') {
      i += 2
      out += '  '
      while (i < length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < length) {
        out += '  '
        i += 2
      }
      continue
    }
    // 字符串 / 模板字符串：整段换成占位符，原文入表
    if (char === '"' || char === "'" || char === '`') {
      const quote = char
      let value = ''
      i += 1
      while (i < length) {
        const c = source[i]
        if (c === '\\') {
          value += c
          i += 1
          if (i < length) {
            value += source[i]
            i += 1
          }
          continue
        }
        if (c === quote) {
          i += 1
          break
        }
        value += c
        i += 1
      }
      const index = strings.push(value) - 1
      out += `${OPEN}${index}${CLOSE}`
      continue
    }
    out += char
    i += 1
  }
  return { code: out, strings }
}

/**
 * 从已 tokenize 的代码里抽模块说明符。
 *
 * 只认**字面量**说明符：运行时拼出来的名字打包器也处理不了，那种写法本身就该
 * 人工看（本门禁匹配不到它，所以另有约定：主进程 / 服务进程禁止动态拼模块名）。
 */
function specifiersOf(source) {
  const { code, strings } = tokenize(source)
  const at = index => strings[Number(index)]
  const found = []
  const slot = `${OPEN}(\\d+)${CLOSE}`

  // import x from <s> / import * as x from <s> / import x, { y } from <s>
  for (const m of code.matchAll(new RegExp(`^[ \\t]*import[^;\\n]*?\\bfrom\\s+${slot}`, 'gm'))) {
    found.push(at(m[1]))
  }
  // 副作用导入：import <s>
  for (const m of code.matchAll(new RegExp(`^[ \\t]*import\\s+${slot}`, 'gm'))) {
    found.push(at(m[1]))
  }
  // export { x } from <s> / export * from <s>
  for (const m of code.matchAll(new RegExp(`^[ \\t]*export[^;\\n]*?\\bfrom\\s+${slot}`, 'gm'))) {
    found.push(at(m[1]))
  }
  // 动态 import(<s>)
  for (const m of code.matchAll(new RegExp(`\\bimport\\s*\\(\\s*${slot}\\s*\\)`, 'g'))) {
    found.push(at(m[1]))
  }
  // require(<s>)
  for (const m of code.matchAll(new RegExp(`\\brequire\\s*\\(\\s*${slot}\\s*\\)`, 'g'))) {
    found.push(at(m[1]))
  }
  return found.filter(spec => typeof spec === 'string' && spec !== '')
}

/** 相对路径 / 绝对路径 / URL / node: 内建 —— 都不算「裸包」 */
function isBareSpecifier(spec) {
  if (!spec) return false
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('file:')) return false
  if (spec.includes('://')) return false
  if (BUILTINS.has(spec)) return false
  return true
}

/**
 * 扫描产物目录，返回违规清单。
 * 导出成函数便于测试，也便于在其他入口复用。
 */
export function findUnbundledDeps(outDir = OUT) {
  if (!existsSync(outDir)) return { error: `产物目录不存在：${outDir}` }

  const files = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) files.push(full)
    }
  }
  walk(outDir)

  const offenders = []
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    for (const spec of specifiersOf(source)) {
      if (isBareSpecifier(spec)) {
        offenders.push({ file: file.slice(ROOT.length + 1).replace(/\\/g, '/'), spec })
      }
    }
  }
  return { files: files.length, offenders }
}

function main() {
  const result = findUnbundledDeps()
  if (result.error) {
    console.error(`[check-bundle-deps] ${result.error}\n  先跑 pnpm docvi:build`)
    process.exit(1)
  }
  if (result.offenders.length === 0) {
    console.log(`[check-bundle-deps] 通过：${result.files} 个产物文件全部自包含`)
    return
  }

  console.error(
    `[check-bundle-deps] ${result.offenders.length} 处裸包引用（安装包里没有 node_modules，启动即崩）：`,
  )
  for (const item of result.offenders) {
    console.error(`  ✗ ${item.file} → ${item.spec}`)
  }
  console.error(
    '\n修法：把包名加进 apps/desktop/electron.vite.config.ts 里 externalizeDepsPlugin 的 exclude 清单。',
  )
  process.exit(1)
}

if (isInvokedDirectly(import.meta.url)) main()
