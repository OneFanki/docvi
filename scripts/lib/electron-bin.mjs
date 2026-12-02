/**
 * 定位 Electron 可执行文件，并判断「当前环境能不能跑真实 Electron 的端到端验证」。
 *
 * 五个 `verify:*` 端到端脚本（app / share / math / ui / iframe）都要拉起真实
 * Electron，它们曾经各自写死 `dist/electron.exe`——这在两处直接坏事：
 *
 *  1. **平台写死**：macOS 是 `Electron.app/Contents/MacOS/Electron`，Linux 是
 *     `dist/electron`，只有 Windows 才有 `.exe`；
 *  2. **CI 没有二进制**：`verify.yml` 与 `release.yml` 都设
 *     `ELECTRON_SKIP_BINARY_DOWNLOAD=1`（门禁不需要 250MB 运行时），此时路径
 *     根本不存在，脚本会在 spawn 时抛 ENOENT。
 *
 * 所以路径解析与「能不能跑」的判断收口到这里，调用方只问结论。
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = join(ROOT, 'apps', 'desktop', 'node_modules', 'electron', 'dist')

/**
 * 各平台的相对路径（electron 包内的布局由上游固定，不是我们可选的设计）。
 * `distDir` 可注入，测试据此覆盖「装了 / 没装」两条分支而不用碰真实目录。
 */
function binaryPath(distDir = DIST) {
  if (process.platform === 'win32') return join(distDir, 'electron.exe')
  if (process.platform === 'darwin') {
    return join(distDir, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  }
  return join(distDir, 'electron')
}

/**
 * 返回可执行文件路径；不存在时返回 null。
 *
 * 用 null 而不是抛错：调用方（门禁）要区分「环境不支持」与「验证失败」，
 * 前者是跳过并说明原因，后者是非零退出。
 *
 * @param {string} [distDir] 注入用；生产调用不传
 */
export function resolveElectronBinary(distDir) {
  const path = binaryPath(distDir)
  return existsSync(path) ? path : null
}

/**
 * 端到端验证跑不了的原因；能跑时返回 null。
 *
 * 两种不可用：
 *  - **没有二进制**：CI 用 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 装依赖，本机也可能
 *    是全新克隆还没装；
 *  - **没有图形会话**：Linux 上没有 `DISPLAY` / `WAYLAND_DISPLAY` 时 Electron
 *    起不来（CI 的 runner 正是这种环境）。
 *
 * @param {string} [distDir] 注入用；生产调用不传
 */
export function electronE2EUnavailableReason(distDir) {
  if (!resolveElectronBinary(distDir)) return '未安装 Electron 二进制'
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return '无图形会话（Linux 缺 DISPLAY）'
  }
  return null
}

/**
 * 取二进制路径；拿不到就抛一条**可读**的错误。
 *
 * 脚本被 `verify.mjs` 挡在前面时不会走到这里，但单独执行 `pnpm verify:app`
 * 时仍可能缺二进制——那时 `spawn(null)` 会抛 `The "file" argument must be of
 * type string`，看起来像脚本写错了，而不是「环境没装」。
 */
export function requireElectronBinary(scriptName) {
  const path = resolveElectronBinary()
  if (path) return path
  const reason = electronE2EUnavailableReason()
  throw new Error(`${scriptName} 需要真实 Electron：${reason}。先跑 pnpm install。`)
}
