/**
 * `isInvokedDirectly` 的契约测试。
 *
 * 这个判断错了不会报错，只会让 CLI 分支**静默不执行**：退出码 0、零输出，
 * 调用方（CI、pnpm script）看到一个成功的空结果。所以三条不变量都要用子进程验，
 * 不能在同一个进程里「假设 argv[1] 指向自己」。
 *
 * 三条不变量：
 *  1. 作为入口脚本运行 → true（CLI 要跑）；
 *  2. 被别的模块 import → false（不能跑 CLI）；
 *  3. **经由 junction / 软链接调用 → 仍为 true**。第 3 条是真实事故：
 *     仓库实际在 D: 盘、用 junction 挂到 C: 盘，argv[1] 是 C: 而 import.meta.url
 *     被 ESM loader 解析成 D:，朴素字符串比较永远不等。CI 在 Linux 上跑不出来。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const helperHref = pathToFileURL(join(here, 'lib', 'is-main.mjs')).href

/**
 * 探针脚本：同时报告「自己是不是入口」与「公共库是不是入口」。
 * 用绝对 file URL import，避免临时目录里的相对解析把问题藏起来。
 */
const PROBE = `import { isInvokedDirectly } from ${JSON.stringify(helperHref)}
console.log(JSON.stringify({
  self: isInvokedDirectly(import.meta.url),
  other: isInvokedDirectly(${JSON.stringify(helperHref)}),
}))
`

function runProbe(scriptPath) {
  const stdout = execFileSync(process.execPath, [scriptPath], { encoding: 'utf8' })
  return JSON.parse(stdout.trim())
}

test('入口脚本判定：自己 true、被 import 的公共库 false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docvi-is-main-'))
  try {
    const script = join(dir, 'probe.mjs')
    writeFileSync(script, PROBE)
    const result = runProbe(script)
    assert.equal(result.self, true, '自己被直接执行时必须判成入口')
    assert.equal(result.other, false, '被 import 的模块不能判成入口')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('经由 junction / 软链接调用仍判成入口（盘符/路径拼写不同不得影响）', t => {
  const dir = mkdtempSync(join(tmpdir(), 'docvi-is-main-link-'))
  try {
    const real = join(dir, 'real')
    mkdirSync(real)
    writeFileSync(join(real, 'probe.mjs'), PROBE)
    const link = join(dir, 'link')
    try {
      // Windows 上目录 junction 不需要管理员权限；其他平台按普通符号链接处理
      symlinkSync(real, link, 'junction')
    } catch (error) {
      t.skip(`当前环境不允许创建链接，跳过：${error.message}`)
      return
    }
    const result = runProbe(join(link, 'probe.mjs'))
    assert.equal(
      result.self,
      true,
      '经由链接调用时 argv[1] 与 import.meta.url 拼写不同，必须 realpath 归一后再比',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
