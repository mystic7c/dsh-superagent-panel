#!/usr/bin/env node
// Contract load and replay/fault/access/backend suite entry. Writes structured JSON atomically and exits non-zero on
// any failed verdict (the result file is still written on failure).
import { mkdir, writeFile, rename, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { runLoad, runSuite, formatLoadText, formatSuiteText } from '../lib/live/load-replay.js'

const USAGE = `用法:
  node scripts/load-replay.mjs --load  [--out <json>] [--samples N] [--warmup N] [--threshold-ms N] [--exit-delay-ms N] [--exit-unconfirmed]
  node scripts/load-replay.mjs --suite [--out <json>] [--samples N] [--warmup N] [--threshold-ms N] [--exit-delay-ms N] [--exit-unconfirmed]

默认输出到系统临时目录；--out 会按需创建父目录并原子写入。退出码 0=通过，1=阈值/场景失败，2=参数错误。`

class UsageError extends Error {}

function numberArg(flag, raw, { integer = false, positive = false, nonNegative = false } = {}) {
  if (raw === undefined) throw new UsageError(`${flag} 缺少参数值`)
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new UsageError(`${flag} 需要有限数字：${raw}`)
  if (integer && !Number.isInteger(value)) throw new UsageError(`${flag} 需要整数：${raw}`)
  if (positive && !(value > 0)) throw new UsageError(`${flag} 需要正数：${raw}`)
  if (nonNegative && !(value >= 0)) throw new UsageError(`${flag} 需要非负数：${raw}`)
  return value
}

function parseArgs(argv) {
  const opts = { modes: [], out: null, samples: undefined, warmup: undefined, thresholdMs: undefined, exitDelayMs: undefined, exitConfirmed: true }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      i += 1
      return value
    }
    switch (arg) {
      case '--load': opts.modes.push('load'); break
      case '--suite': opts.modes.push('suite'); break
      case '--out':
        opts.out = next()
        if (!opts.out) throw new UsageError('--out 缺少文件路径')
        break
      case '--samples': opts.samples = numberArg('--samples', next(), { integer: true, positive: true }); break
      case '--warmup': opts.warmup = numberArg('--warmup', next(), { integer: true, nonNegative: true }); break
      case '--threshold-ms': opts.thresholdMs = numberArg('--threshold-ms', next(), { positive: true }); break
      case '--exit-delay-ms': opts.exitDelayMs = numberArg('--exit-delay-ms', next(), { nonNegative: true }); break
      case '--exit-unconfirmed': opts.exitConfirmed = false; break
      case '--help':
      case '-h': opts.help = true; break
      default: throw new UsageError(`未知参数：${arg}`)
    }
  }
  if (opts.help) return opts
  const uniqueModes = [...new Set(opts.modes)]
  if (!uniqueModes.length) throw new UsageError('必须指定 --load 或 --suite')
  if (uniqueModes.length > 1) throw new UsageError('--load 与 --suite 只能二选一')
  opts.mode = uniqueModes[0]
  return opts
}

async function atomicWriteJson(file, value) {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`参数错误：${error.message}`)
      console.error(USAGE)
      process.exitCode = 2
      return
    }
    throw error
  }
  if (opts.help) {
    console.log(USAGE)
    return
  }
  const shared = {
    ...(opts.samples !== undefined ? { samples: opts.samples } : {}),
    ...(opts.warmup !== undefined ? { warmup: opts.warmup } : {}),
    ...(opts.thresholdMs !== undefined ? { thresholdMs: opts.thresholdMs } : {}),
    ...(opts.exitDelayMs !== undefined ? { exitDelayMs: opts.exitDelayMs } : {}),
    exitConfirmed: opts.exitConfirmed,
  }
  const out = opts.out ?? join(tmpdir(), `load-replay-${opts.mode}-${Date.now()}.json`)
  const result = opts.mode === 'suite' ? await runSuite(shared) : await runLoad(shared)
  const text = opts.mode === 'suite' ? formatSuiteText(result) : formatLoadText(result)
  await atomicWriteJson(out, result)
  process.stdout.write(`${text}\n结果文件: ${out}\n`)
  process.exitCode = result.verdict === 'pass' ? 0 : 1
}

main().catch(error => {
  console.error(`load-replay 执行失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  process.exitCode = 1
})
