// ToolStep —— 一个模型步骤的工具定义快照
//
// 模型响应期间注册/替换的工具，从下一步生效；本批只执行快照中的定义。

import type { ToolRegistry } from '../../core/ToolRegistry.js'
import type { ToolStep } from '../contracts.js'

export function captureToolStep(registry: ToolRegistry): ToolStep {
  const definitions = new Map(registry.getAll().map(tool => [tool.name, tool]))
  return {
    names: [...definitions.keys()],
    definitions,
  }
}

export function emptyToolStep(): ToolStep {
  return { names: [], definitions: new Map() }
}
