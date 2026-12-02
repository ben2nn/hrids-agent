import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { buildTool, type ToolDef } from '../../src/core/Tool.js'
import { filterSubAgentTools } from '../../src/tools/AgentTool.js'

function tool(name: string): ToolDef {
  return buildTool({
    name,
    description: name,
    inputSchema: z.object({}),
    readonly: true,
    async execute() {
      return { type: 'success' as const, output: name }
    },
  })
}

describe('filterSubAgentTools', () => {
  const tools = [tool('echo'), tool('file_write'), tool('agent'), tool('ask_user')]

  it('allowed_tools 不能绕过子 Agent 黑名单', () => {
    const result = filterSubAgentTools(tools, {
      allowedTools: ['agent', 'ask_user', 'echo'],
      deniedTools: new Set(['agent', 'ask_user']),
    })
    expect(result.map(t => t.name)).toEqual(['echo'])
  })

  it('profile 白名单同样受黑名单约束', () => {
    const result = filterSubAgentTools(tools, {
      profileAllowedTools: ['file_write', 'agent'],
      deniedTools: new Set(['agent']),
    })
    expect(result.map(t => t.name)).toEqual(['file_write'])
  })

  it('无白名单时仅按黑名单过滤', () => {
    const result = filterSubAgentTools(tools, {
      deniedTools: new Set(['ask_user']),
    })
    expect(result.map(t => t.name)).toEqual(['echo', 'file_write', 'agent'])
  })
})
