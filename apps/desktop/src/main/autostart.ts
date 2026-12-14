import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { app } from 'electron'
import { promisify } from 'node:util'

/**
 * 开机自启动（Windows / macOS）。
 *
 * Windows 走 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 而不是把快捷
 * 方式塞进启动文件夹：注册表是用户级（不需要管理员权限）、可读可删、失败时能
 * 立刻拿到退出码；启动文件夹还要处理 .lnk 生成，多一层依赖。
 *
 * 为什么 Windows 不用 `app.setLoginItemSettings`：它在 Windows 上写的是
 * `HKCU\...\Run` 里带 updater 语义的键值（应用名为键），与「用户自己看得懂、
 * 能手动删掉」的目标不完全一致。
 *
 * macOS 反过来：系统只认 `SMAppService`（Electron 封装为
 * `app.setLoginItemSettings`），自己写 LaunchAgents 既拿不到「登录项」授权
 * 状态，也会在系统设置里显示成一个无法解释的后台项。因此 macOS 走 Electron API。
 */

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const VALUE_NAME = 'docvi'

const exec = promisify(execFile)

function regExePath(): string {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
}

async function reg(args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await exec(regExePath(), args, { windowsHide: true })
    return { ok: true, out: stdout }
  } catch (error) {
    return { ok: false, out: error instanceof Error ? error.message : String(error) }
  }
}

/** 自启动时该执行的命令行：打包后是 exe 路径，开发态退回 electron + 应用目录 */
function launchCommand(): string {
  if (app.isPackaged) return `"${process.execPath}"`
  // 开发态：electron.exe + 应用目录。引号必须保留，路径里常有空格
  return `"${process.execPath}" "${app.getAppPath()}"`
}

export interface AutostartState {
  enabled: boolean
  /** 实际写入的命令行（便于用户核对） */
  command: string
  error: string | null
}

export async function readAutostart(): Promise<AutostartState> {
  if (process.platform === 'darwin') {
    if (!app.isPackaged) {
      return { enabled: false, command: '', error: '开发版不支持开机自启' }
    }
    // 系统设置里的「登录项」才是事实；设置文件只是愿望
    return {
      enabled: app.getLoginItemSettings().openAtLogin,
      command: '',
      error: null,
    }
  }
  if (process.platform !== 'win32') {
    return { enabled: false, command: '', error: '仅支持 Windows / macOS' }
  }
  const result = await reg(['query', RUN_KEY, '/v', VALUE_NAME])
  if (!result.ok) {
    // 值不存在时 reg 返回非零，这是「未开启」而不是错误
    return { enabled: false, command: '', error: null }
  }
  const match = /REG_SZ\s+(.+)$/m.exec(result.out)
  return { enabled: true, command: match?.[1]?.trim() ?? '', error: null }
}

export async function writeAutostart(enabled: boolean): Promise<AutostartState> {
  if (process.platform === 'darwin') {
    if (!app.isPackaged) {
      return { enabled: false, command: '', error: '开发版不支持开机自启' }
    }
    app.setLoginItemSettings({ openAtLogin: enabled })
    // 回读系统状态：被 MDM / 用户拒绝时 set 可能没有真正生效
    return {
      enabled: app.getLoginItemSettings().openAtLogin,
      command: '',
      error: null,
    }
  }
  if (process.platform !== 'win32') {
    return { enabled: false, command: '', error: '仅支持 Windows / macOS' }
  }
  if (enabled) {
    const command = launchCommand()
    const result = await reg([
      'add',
      RUN_KEY,
      '/v',
      VALUE_NAME,
      '/t',
      'REG_SZ',
      '/d',
      command,
      '/f',
    ])
    return {
      enabled: result.ok,
      command: result.ok ? command : '',
      error: result.ok ? null : result.out,
    }
  }
  // 删除不存在的值同样返回非零：一律视为「已经是关闭状态」，不回传错误
  await reg(['delete', RUN_KEY, '/v', VALUE_NAME, '/f'])
  return { enabled: false, command: '', error: null }
}
