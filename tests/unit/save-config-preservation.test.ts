// 回归测试：saveConfig 不得把密钥环境变量引用固化为明文（审查 P0/P1 修复）
//
// 背景：旧实现以 loadConfig()（已解析 ${ENV} 的结果）为合并基准并整体落盘，
// 导致任何一次保存都让 `${ENV_VAR}` / `env:ENV` 引用永久丢失；
// 同时 mcp.json / providers 目录的运行时合并项会被复制进 config.yaml。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { loadConfig, saveConfig, _resetConfigCache } from '../../src/core/Config.js'
import { getTestConfigDir, resetTestHome } from '../helpers/tempHome.js'

const CONFIG_YAML = 'config.yaml'

function writeConfigYaml(lines: string[]): void {
  writeFileSync(`${getTestConfigDir()}/${CONFIG_YAML}`, lines.join('\n'), 'utf-8')
  _resetConfigCache()
}

function readConfigYaml(): string {
  return readFileSync(`${getTestConfigDir()}/${CONFIG_YAML}`, 'utf-8')
}

describe('saveConfig 保存保真（密钥引用与合并语义）', () => {
  beforeEach(() => {
    resetTestHome()
    process.env.HRIDS_SAVE_TEST_KEY = 'sk-should-not-leak'
  })

  afterEach(() => {
    delete process.env.HRIDS_SAVE_TEST_KEY
    _resetConfigCache()
  })

  it('保存后 ${ENV} 顶层 apiKey 引用保持原样，不固化为明文', () => {
    writeConfigYaml([
      'model: my-model',
      'apiKey: "${HRIDS_SAVE_TEST_KEY}"',
    ])
    saveConfig({ agent: { permissionMode: 'craft' } })

    const yaml = readConfigYaml()
    expect(yaml).toContain('${HRIDS_SAVE_TEST_KEY}')
    expect(yaml).not.toContain('sk-should-not-leak')
    // 内存缓存中仍是解析后的值（运行时语义不变）
    expect(loadConfig().apiKey).toBe('sk-should-not-leak')
    expect(loadConfig().agent?.permissionMode).toBe('craft')
  })

  it('保存后 llm.fallbacks 中的 env:ENV 引用保持原样', () => {
    writeConfigYaml([
      'llm:',
      '  fallbacks:',
      '    - provider: deepseek',
      '      models: [deepseek-chat]',
      '      apiKey: "env:HRIDS_SAVE_TEST_KEY"',
    ])
    saveConfig({ model: 'another-model' })

    const yaml = readConfigYaml()
    expect(yaml).toContain('env:HRIDS_SAVE_TEST_KEY')
    expect(yaml).not.toContain('sk-should-not-leak')
    expect(loadConfig().llm?.fallbacks?.[0]?.apiKey).toBe('sk-should-not-leak')
  })

  it('部分 agent 分组补丁不丢失分组内其他字段（深合并）', () => {
    writeConfigYaml([
      'agent:',
      '  model: custom-model',
      '  maxTurns: 42',
      '  permissionMode: ask',
    ])
    // gateway PUT /config 只传 permissionMode 的真实场景
    saveConfig({ agent: { permissionMode: 'plan' } })

    const config = loadConfig()
    expect(config.agent?.model).toBe('custom-model')
    expect(config.agent?.maxTurns).toBe(42)
    expect(config.agent?.permissionMode).toBe('plan')
  })

  it('mcp.json 的运行时合并项不会被复制进 config.yaml', () => {
    writeConfigYaml(['model: my-model'])
    writeFileSync(`${getTestConfigDir()}/mcp.json`, JSON.stringify({
      mcpServers: {
        secretServer: { command: 'npx', args: ['-y', 'some-server'], env: { TOKEN: 'sk-mcp-secret' } },
      },
    }), 'utf-8')
    _resetConfigCache()

    saveConfig({ model: 'new-model' })

    const yaml = readConfigYaml()
    expect(yaml).not.toContain('secretServer')
    expect(yaml).not.toContain('sk-mcp-secret')
    // 运行时仍然合并 mcp.json
    expect(loadConfig().mcpServers.some(s => s.name === 'secretServer')).toBe(true)
  })

  it('全新安装（无 config.yaml）也能保存', () => {
    expect(existsSync(`${getTestConfigDir()}/${CONFIG_YAML}`)).toBe(false)
    saveConfig({ model: 'first-model' })
    expect(loadConfig().model).toBe('first-model')
  })
})
