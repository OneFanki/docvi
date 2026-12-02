#!/usr/bin/env node
/**
 * 全链校验入口（`pnpm verify`）。
 *
 * 设计取舍：
 * - **串行执行**：串行日志按序可读、定位最直接。
 * - **非 fail-fast**：每步独立收集 exit code 与输出尾部，全部跑完统一出报告——
 *   一次 verify 就能看到全部欠账，而不是修一项、跑一轮、再暴露下一项。
 * - **只读为主**：所有步骤只扫描、只构建产物，不修改源码或数据。
 * - **能力缺失要明确说出来**：需要真实 Electron 的端到端步骤在 CI（无二进制、
 *   Linux 无图形会话）里跑不了，这类跳过必须写进最终报告，不能被当成「通过」。
 *   本机缺二进制则直接失败——那说明环境没装好，不该悄悄降级成 12 项。
 */
import { spawn } from 'node:child_process'

import { electronE2EUnavailableReason } from './lib/electron-bin.mjs'

const needsElectron = true
const electronUnavailable = electronE2EUnavailableReason()

const checks = [
  { name: '格式检查', args: ['run', 'format:check'] },
  { name: '代码检查', args: ['run', 'lint'] },
  { name: 'docvi 类型检查', args: ['run', 'docvi:typecheck'] },
  { name: 'docvi 构建', args: ['run', 'docvi:build'] },
  { name: '单元测试', args: ['run', 'test'] },
  { name: '服务层测试', args: ['--filter', '@docvi/server', 'run', 'test'] },
  { name: 'docvi 服务测试', args: ['--filter', '@docvi/desktop', 'run', 'test'] },
  // 必须在构建之后：它拉起的是 out/ 里的产物，测的就是用户真正会跑的代码
  { name: '应用端到端回归', args: ['run', 'verify:app'], needsElectron },
  { name: '分享页读者侧验证', args: ['run', 'verify:share'], needsElectron },
  // 公式排版只有在真实浏览器里才成立（MathML 尺寸为 0 是「有标签看不见」的唯一信号）
  { name: '数学公式渲染验证', args: ['run', 'verify:math'], needsElectron },
  // 布局几何：大纲掉到下方、工具条挤到左边这类问题只有坐标能发现
  { name: 'UI 几何回归', args: ['run', 'verify:ui'], needsElectron },
  { name: 'docvi 文案校验', args: ['run', 'docvi:i18n:check'] },
  { name: '文档校验', args: ['run', 'docs:check'] },
  { name: '技能治理校验', args: ['run', 'skills:check'] },
  { name: '依赖方向校验', args: ['run', 'check:boundaries'] },
  { name: '开源敏感内容扫描', args: ['run', 'scan:open-source'] },
]

/**
 * 端到端步骤在什么情况下允许跳过。
 *
 * 只有 CI 允许：那边是刻意的「不装 Electron」配置（省 250MB），跳过是环境前提
 * 决定的。本机缺二进制说明 `pnpm install` 没装好，直接失败比悄悄少跑四项诚实。
 */
const allowElectronSkip = process.env.CI === 'true' || process.env.CI === '1'

const TAIL_LINES_PASS = 8
const TAIL_LINES_FAIL = 120

function runOne(check) {
  return new Promise(resolve => {
    const startedAt = Date.now()
    // win32 下 .cmd 必须走 shell；参数全部来自本文件静态字面量，无注入面
    const isWin32 = process.platform === 'win32'
    const command = `pnpm${isWin32 ? '.cmd' : ''} ${check.args.join(' ')}`
    const child = spawn(command, {
      cwd: process.cwd(),
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    })

    let output = ''
    let settled = false
    const finish = (exitCode, extra = '') => {
      if (settled) return
      settled = true
      resolve({ exitCode, output: output + extra, durationMs: Date.now() - startedAt })
    }

    child.stdout?.on('data', chunk => {
      output += chunk
    })
    child.stderr?.on('data', chunk => {
      output += chunk
    })
    child.on('error', error => finish(1, `\n[verify] 启动失败：${error.message}\n`))
    child.on('close', code => finish(code ?? 1))
  })
}

/**
 * 失败的检查要能在日志里**定位到具体用例**，不能只留尾巴。
 *
 * 曾经踩过：`node --test` 的失败详情在输出前部，按尾部截 120 行后整段丢失，
 * CI 上只看到「服务层测试 失败」，不知道是哪一条挂的（2026-11-03）。
 * 所以失败时先原样保留所有「失败标识行」，再补上尾部上下文。
 */
const FAIL_MARKERS =
  /^(not ok|✖|✗|# (fail|tests|pass)\b)|^\s*(AssertionError|Error:|TypeError:)|^\s*expected:|^\s*actual:|^\s*code:/

function excerpt(text, maxLines) {
  const lines = text.split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return ''
  const kept = lines.slice(-maxLines)
  if (lines.length <= maxLines) return kept.map(line => `  │ ${line}`).join('\n') + '\n'

  const keptSet = new Set(kept)
  const markers = lines
    .filter(line => FAIL_MARKERS.test(line.trim()) && !keptSet.has(line))
    .slice(0, 40)
  if (markers.length === 0) {
    return [
      `…（前 ${lines.length - maxLines} 行省略）`,
      ...kept.map(line => `  │ ${line}`),
      '',
    ].join('\n')
  }
  return [
    `…（共 ${lines.length} 行：先列失败标识行，再补尾部 ${maxLines} 行）`,
    ...markers.map(line => `  │ ${line}`),
    '  │ …',
    ...kept.map(line => `  │ ${line}`),
    '',
  ].join('\n')
}

const tail = (text, maxLines) => {
  const lines = text.split('\n').filter(line => line.trim() !== '')
  if (lines.length === 0) return ''
  const kept = lines.slice(-maxLines)
  const prefix = lines.length > maxLines ? `…（前 ${lines.length - maxLines} 行省略）\n` : ''
  return prefix + kept.map(line => `  │ ${line}`).join('\n') + '\n'
}

const seconds = ms => `${(ms / 1000).toFixed(1)}s`

const startedAtAll = Date.now()
const results = []
const skipped = []
for (const [index, check] of checks.entries()) {
  const prefix = `[verify] [${index + 1}/${checks.length}]`
  // 环境不具备时跳过，但必须留痕：最终报告单列，不混进「通过」
  if (check.needsElectron && electronUnavailable) {
    if (!allowElectronSkip) {
      results.push({ check, exitCode: 1, output: '', durationMs: 0 })
      process.stderr.write(`${prefix} ✗ ${check.name}（${electronUnavailable}）\n`)
      continue
    }
    skipped.push({ name: check.name, reason: electronUnavailable })
    process.stderr.write(`${prefix} ⊘ ${check.name}（跳过：${electronUnavailable}）\n`)
    continue
  }
  try {
    const result = await runOne(check)
    results.push({ check, ...result })
    const mark = result.exitCode === 0 ? '✓' : '✗'
    // 进度写 stderr：stdout 留给最终分项报告，便于整体重定向到日志
    process.stderr.write(`${prefix} ${mark} ${check.name} (${seconds(result.durationMs)})\n`)
  } catch (error) {
    results.push({ check, exitCode: 1, output: '', durationMs: 0, crash: error.message })
    process.stderr.write(`${prefix} ✗ ${check.name}（执行器异常）\n`)
  }
}

const failures = []
process.stdout.write('\n========== [verify] 分项报告 ==========\n')
for (const { check, exitCode, output, durationMs, crash } of results) {
  const failed = exitCode !== 0
  process.stdout.write(
    `\n[verify] ${check.name} — ${failed ? `失败(exit ${exitCode})` : '通过'} ${seconds(durationMs)}\n`,
  )
  if (crash) process.stdout.write(`  │ 执行器异常：${crash}\n`)
  if (output.trim() !== '') {
    // 失败时保留失败标识行（否则详情在前部时会被尾部截断整段吞掉）
    process.stdout.write(failed ? excerpt(output, TAIL_LINES_FAIL) : tail(output, TAIL_LINES_PASS))
  }
  if (failed) failures.push({ name: check.name, exitCode })
}

process.stdout.write(`\n[verify] 墙钟总耗时 ${seconds(Date.now() - startedAtAll)}\n`)

if (skipped.length > 0) {
  // 跳过项单独列出：CI 日志里必须一眼看到「哪些没跑、为什么」，否则一份
  // 「全部通过」的报告会让人以为端到端也验过了
  process.stdout.write(`\n[verify] 跳过 ${skipped.length} 项（环境不具备，非失败）：\n`)
  for (const item of skipped) process.stdout.write(`  ⊘ ${item.name} — ${item.reason}\n`)
}

if (failures.length > 0) {
  const summary = failures.map(failure => `${failure.name}(exit ${failure.exitCode})`).join('、')
  process.stderr.write(`\n[verify] ${failures.length} 项失败：${summary}\n`)
  if (skipped.length > 0) {
    process.stderr.write(`[verify] 另有 ${skipped.length} 项因环境不具备跳过\n`)
  }
  process.exitCode = 1
} else {
  const note = skipped.length > 0 ? `（${skipped.length} 项环境不具备已跳过）` : ''
  process.stdout.write(`\n[verify] 全部校验通过${note}\n`)
}
