import { describe, it, expect } from 'vitest'
import { hasReadOnlyUnsafeSyntax, isCommandAllowed } from '../../src/tools/shell/parse.js'

describe('Bash 只读判定', () => {
  it('纯只读命令仍可自动执行', () => {
    expect(isCommandAllowed('git status')).toBe(true)
    expect(isCommandAllowed('git status && git diff')).toBe(true)
    expect(isCommandAllowed('ls | grep src')).toBe(true)
  })

  it('重定向不被视为只读', () => {
    expect(isCommandAllowed('echo hi > /tmp/out')).toBe(false)
    expect(isCommandAllowed('cat file 2> /tmp/err')).toBe(false)
    expect(isCommandAllowed('cat file >> /tmp/out')).toBe(false)
  })

  it('后台执行与命令替换不被视为只读', () => {
    expect(isCommandAllowed('echo hi & rm -rf /tmp/x')).toBe(false)
    expect(isCommandAllowed('echo $(rm -rf /tmp/x)')).toBe(false)
    expect(isCommandAllowed('echo `rm -rf /tmp/x`')).toBe(false)
  })

  it('语法检测为保守判定', () => {
    expect(hasReadOnlyUnsafeSyntax('git status')).toBe(false)
    expect(hasReadOnlyUnsafeSyntax('git status && git diff')).toBe(false)
    expect(hasReadOnlyUnsafeSyntax('echo "a > b"')).toBe(true)
  })
})
