#!/usr/bin/env node
// Runs the built-in Method Pack checks against this repository (sa-method.json).
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  validateMethodConfig,
  checkSpec,
  checkTrace,
  checkArchitecture,
  checkDocs,
} from '../lib/method/index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const configRel = 'sa-method.json'

let parsed
try {
  parsed = JSON.parse(await readFile(resolve(root, configRel), 'utf8'))
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`${configRel}:0: 读取或解析方法配置失败：${message}`)
  process.exit(1)
}

const validated = validateMethodConfig(parsed)
if ('errors' in validated) {
  for (const error of validated.errors) {
    console.error(`方法配置非法：${error.field ? `${error.field}：` : ''}${error.message}`)
  }
  process.exit(1)
}

const method = validated.method
const checks = [
  ['builtin:spec', checkSpec],
  ['builtin:trace', checkTrace],
  ['builtin:architecture', checkArchitecture],
  ['builtin:docs', checkDocs],
]

let failed = false
for (const [name, check] of checks) {
  const result = await check({ root, method })
  if (!result.ok) {
    failed = true
    console.error(`FAIL ${name}`)
    for (const diagnostic of result.diagnostics) console.error(`  ${diagnostic.text}`)
  } else if (result.skipped) {
    console.log(`ok   ${name} (skipped: ${result.skipReason})`)
  } else {
    console.log(`ok   ${name}`)
  }
}
if (failed) process.exit(1)
