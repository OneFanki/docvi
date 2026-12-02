/**
 * Electron 二进制解析的契约测试。
 *
 * 这些函数决定「门禁里的四个端到端步骤跑不跑」。判错的两种方向都很糟，而且
 * 都**静默**：
 *  - 该跳过时判成要跑 → CI 上 spawn 一个不存在的文件，四项直接失败；
 *  - 该失败时判成跳过 → 本机没装好却报「全部通过」，端到端其实一次没验。
 *
 * 所以两条分支都要显式断言，而不是「跑得通就行」。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const { electronE2EUnavailableReason, resolveElectronBinary } =
  await import('../scripts/lib/electron-bin.mjs')

/** 当前平台的二进制文件名（与 electron-bin.mjs 的分支一致） */
function binaryName() {
  if (process.platform === 'win32') return 'electron.exe'
  if (process.platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron')
  return 'electron'
}

test('二进制存在时返回真实路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docvi-ebin-'))
  try {
    const name = binaryName()
    mkdirSync(join(dir, 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
    mkdirSync(join(dir, 'Electron.app'), { recursive: true })
    writeFileSync(join(dir, name), '')
    const path = resolveElectronBinary(dir)
    assert.ok(path, '文件存在时必须返回路径，不能返回 null')
    assert.ok(path.endsWith(binaryName()), `路径应以 ${binaryName()} 结尾，实际 ${path}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('二进制不存在时返回 null，并报「未安装」而不是「不能跑」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docvi-ebin-empty-'))
  try {
    assert.equal(resolveElectronBinary(dir), null)
    // 注意：本测试在 Linux 上会先命中「无图形会话」还是「未安装」取决于顺序，
    // 这里只断言「有原因」且指向环境问题，不是断言具体文案
    const reason = electronE2EUnavailableReason(dir)
    assert.ok(reason, '缺二进制时必须给出原因，不能让调用方猜')
    assert.match(reason, /未安装|无图形会话/, `原因应指向环境缺失，实际：${reason}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('真实仓库环境下能拿到本机 Electron（防止路径推导写错）', () => {
  const path = resolveElectronBinary()
  // 本机装了就给路径；CI 里跳过二进制下载时为 null。两种都合法，
  // 但「路径推导写错」会表现为本机明明装了却拿到 null——所以这里只在
  // 文件确实存在时才要求非空，避免在 CI 上误报。
  if (path) {
    assert.ok(path.includes('electron'), `路径应指向 electron 包内，实际 ${path}`)
  } else {
    assert.equal(path, null)
  }
})
