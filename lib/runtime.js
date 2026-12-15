/** The peer-side execution scope: a DSH Agent with a tool-only preset and native sandbox policy. */
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { errorText } from './common.js'

export const ENV_PRESET_ID = 'cowork-environment'
export const ENV_TOOL_NAMES = Object.freeze([
  'read', 'read_image', 'write', 'edit', 'apply_patch',
  'glob', 'grep', 'pwsh',
])

const PRESET_PLUGINS = [
  { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
  { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', config: { enableRunInBackground: false } },
]

export class EnvironmentRuntime {
  constructor(ctx) {
    this.ctx = ctx
    this.disposePreset = null
    this.initPromise = null
  }

  async init() {
    if (this.initPromise !== null) return this.initPromise
    this.initPromise = (async () => {
      this.disposePreset = await this.ctx.agentPresets.register({
        id: ENV_PRESET_ID,
        name: '协同工作环境（内部）',
        description: '协同工作插件的副机执行环境：只挂载文件、搜索与 PowerShell 工具，不是聊天预设。',
        order: 900,
        plugins: PRESET_PLUGINS,
      })
    })()
    return this.initPromise
  }

  async dispose() {
    if (this.initPromise !== null) {
      try { await this.initPromise } catch { /* init failed; nothing to dispose */ }
    }
    const dispose = this.disposePreset
    this.disposePreset = null
    this.initPromise = null
    if (dispose !== null) await dispose()
  }

  /** Check a directory before it becomes the peer's workspace root. */
  async validateDirectory(candidate, fallback) {
    const chosen = typeof candidate === 'string' && candidate.trim() !== ''
      ? candidate.trim()
      : fallback
    if (typeof chosen !== 'string' || chosen.trim() === '') throw new Error('没有可用的副机工作目录')
    if (chosen.includes('\0')) throw new Error('工作目录包含非法字符')
    if (!path.isAbsolute(chosen)) throw new Error(`副机工作目录必须是绝对路径：${chosen}`)
    let info
    try { info = await stat(chosen) } catch { throw new Error(`副机工作目录不存在：${chosen}`) }
    if (!info.isDirectory()) throw new Error(`副机工作目录不是文件夹：${chosen}`)
    return path.resolve(chosen)
  }

  async createExecutionAgent({ cwd, mode, model }) {
    if (this.initPromise === null) await this.init()
    const sessionId = `cowork-env-${randomUUID()}`
    const handle = await this.ctx.agents.create({
      sessionId,
      meta: {
        cwd,
        origin: 'side',
        agentPreset: ENV_PRESET_ID,
      },
      agentOptions: model !== undefined && model !== null
        ? {
          provider: model.provider,
          model: model.model,
          ...(typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {}),
        }
        : {},
      setup: async (agentCtx) => {
        await this.ctx.agentPresets.mount(agentCtx, ENV_PRESET_ID)
      },
    })
    try {
      const visible = this.ctx.tools.getAll(handle.agent).map(tool => tool.name)
      const missing = ENV_TOOL_NAMES.filter(name => !visible.includes(name))
      if (missing.length > 0) {
        throw new Error(`副机环境预设缺少工具：${missing.join(', ')}（当前可见：${visible.join(', ')}）`)
      }
      const deny = visible.filter(name => !ENV_TOOL_NAMES.includes(name))
      if (deny.length > 0) handle.agent.ctx.tools.restrict({ deny })
      // Some per-agent providers register in their own child scope (for example CUA's
      // program tool), where the inherited-tool mask cannot hide them. The guard is
      // the hard backstop; it still never lets a non-environment tool reach a body.
      handle.agent.ctx.tools.guard(exec => ENV_TOOL_NAMES.includes(exec.name)
        ? undefined
        : { reason: `当前是副机环境作用域，工具 ${exec.name} 不可用` })
      await this.setMode(handle.agent, mode)
      return handle
    } catch (error) {
      await handle.dispose().catch(() => {})
      throw error
    }
  }

  /** Change the environment Agent's native DSH sandbox preset; approval never prompts a remote host. */
  async setMode(agent, mode) {
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(mode)) {
      throw new Error(`未知权限模式：${String(mode)}`)
    }
    this.ctx.permissionPresets.set(agent.session, mode)
    this.ctx.approval.setPolicy(agent, 'never')
  }

  toolSchemas(agent) {
    const all = this.ctx.tools.getAll(agent)
    const found = new Map(all.map(tool => [tool.name, tool]))
    return ENV_TOOL_NAMES.map(name => found.get(name)).filter(Boolean).map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(JSON.stringify(tool.parameters ?? { type: 'object', properties: {} })),
    }))
  }

  async changeDirectory(agent, cwd) {
    const value = await this.validateDirectory(cwd, this.ctx.workingDirectory.get(agent.session))
    if (value === this.ctx.workingDirectory.get(agent.session)) return value
    return await this.ctx.workingDirectory.set(agent, value)
  }

  async describeFailure(error) {
    return errorText(error)
  }
}
