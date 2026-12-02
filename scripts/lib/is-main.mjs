/**
 * 判断当前模块是否被**直接执行**（而不是被 import / 被单测加载）。
 *
 * 脚本里 `if (isMain) main()` 这种写法要求判断绝对可靠：判错成「被 import」时
 * CLI 分支静默不执行，**退出码 0、零输出**——调用方（CI、pnpm script）看到一个
 * 成功的空结果，这是最难查的一类故障。
 *
 * ⚠️ 不能直接比 `import.meta.url === pathToFileURL(process.argv[1]).href`：
 * 同一份代码可能通过**两条不同路径**被访问——仓库实际在 `D:\Code\...`，某处用
 * junction / 软链接挂到 `C:\...`，于是 argv[1] 是 C: 盘、import.meta.url 是 D: 盘，
 * 字符串永远不等。Windows 上 junction 很常见，CI 的 Linux 上则完全不会复现，
 * 所以这个 bug 只在本机开发时出现、CI 一切正常，很容易被误判成「本地环境问题」。
 *
 * 用 realpath 归一后再比：junction / 软链接解析到真实路径，盘符差异随之消失。
 * realpath 失败（文件被删等）时退回字符串比较——宁可少一次归一，也不能抛。
 */
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * @param {string} metaUrl 调用方的 `import.meta.url`
 * @returns {boolean} 是否应执行 CLI 分支
 */
export function isInvokedDirectly(metaUrl) {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(metaUrl)
  }
}
