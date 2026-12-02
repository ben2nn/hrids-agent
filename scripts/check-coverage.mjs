#!/usr/bin/env node
// 分目录覆盖率门禁：防止覆盖率回退。
// 输入：coverage/coverage-final.json（Vitest v8 provider）
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'

const COVERAGE_FILE = 'coverage/coverage-final.json'

// 分目录 statements 阈值（渐进式棘轮，只升不降）
const THRESHOLDS = {
  'src/core/': 55,
  'src/core/providers/': 40,
  'src/gateway/': 15,
  'src/memory/': 50,
  'src/tools/': 35,
  'src/runtime/': 60,
  'src/skills/': 40,
  // CLI 入口当前覆盖命令实现层，阈值作为“不得回退”的棘轮
  'src/cli/': 4,
}

let coverage
try {
  coverage = JSON.parse(readFileSync(COVERAGE_FILE, 'utf-8'))
} catch (err) {
  console.error(`[coverage-gate] 无法读取 ${COVERAGE_FILE}: ${String(err)}`)
  console.error('[coverage-gate] 请先运行: npm run test:coverage')
  process.exit(1)
}

const groups = new Map()
for (const [file, data] of Object.entries(coverage)) {
  const rel = relative(process.cwd(), file).split('\\').join('/')
  for (const prefix of Object.keys(THRESHOLDS)) {
    if (!rel.startsWith(prefix)) continue
    const statements = Object.values(data.s ?? {})
    const group = groups.get(prefix) ?? { covered: 0, total: 0 }
    group.total += statements.length
    group.covered += statements.filter(count => count > 0).length
    groups.set(prefix, group)
  }
}

let failed = false
console.log('[coverage-gate] 分目录 statements 覆盖率：')
for (const [prefix, threshold] of Object.entries(THRESHOLDS)) {
  const group = groups.get(prefix)
  if (!group || group.total === 0) {
    failed = true
    console.log(`  ✗ ${prefix.padEnd(24)} 无数据（门禁失败）`)
    continue
  }
  const pct = (group.covered / group.total) * 100
  const ok = pct >= threshold
  if (!ok) failed = true
  console.log(
    `  ${ok ? '✓' : '✗'} ${prefix.padEnd(24)} ${pct.toFixed(1).padStart(5)}%  (阈值 ${threshold}%)`,
  )
}

if (failed) {
  console.error('[coverage-gate] 覆盖率低于阈值，构建失败。')
  process.exit(1)
}
console.log('[coverage-gate] 通过。')
