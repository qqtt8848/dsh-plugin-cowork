/** Peer-side execution scope: an Agent composed with this DSH's built-in "minimal" preset. */
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { errorText } from './common.js'
import { TOOL_NAMES } from './host.js'

/** The built-in preset whose actual tool set the remote environment mirrors. */
export const ENV_PRESET_ID = 'minimal'

/** Cowork's own host-management tools. They stay on the host and are not environment tools. */
const ENVIRONMENT_MANAGEMENT_NAMES = new Set(TOOL_NAMES)

export class EnvironmentRuntime {
  constructor(ctx) {
    this.ctx = ctx
  }

  async init() {
    // The preset is resolved for every new peer connection, so later edits to this DSH's
    // `minimal` preset are picked up by the next connection. There is no private preset to register.
  }

  async dispose() {
    // No preset registration owned by this runtime.
  }

  /** Read the peer DSH's own built-in minimal preset, or explain why it cannot be used. */
  async resolveMinimalPreset() {
    let preset
    try {
      preset = await this.ctx.agentPresets.resolve(ENV_PRESET_ID)
    } catch (error) {
      throw new Error(`副机 DSH 的“极简模式”预设（${ENV_PRESET_ID}）不可用：${errorText(error)}`)
    }
    if (preset?.broken) {
      throw new Error(`副机 DSH 的“极简模式”预设（${ENV_PRESET_ID}）不可用：${preset.broken}`)
    }
    return preset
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
    await this.resolveMinimalPreset()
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
      // Snapshot what the minimal preset actually makes available to this Agent: its own
      // plugins, DSH's provider-supplied tools (for example cua_run_code), and host-level
      // plugin tools. The five cowork management tools remain host-only.
      const visible = this.ctx.tools.getAll(handle.agent).map(tool => tool.name)
      const allowed = visible.filter(name => !ENVIRONMENT_MANAGEMENT_NAMES.has(name))
      if (allowed.length === 0) {
        throw new Error('副机 DSH 的“极简模式”预设没有提供可用工具')
      }
      const allowedSet = new Set(allowed)
      const deny = visible.filter(name => !allowedSet.has(name))
      if (deny.length > 0) handle.agent.ctx.tools.restrict({ deny })
      // cua_run_code's private PTC runtime exposes its native CUA tool as `tools.cua`.
      // That internal binding is not in ctx.tools.getAll(), so allow it only as part of
      // the public cua_run_code tool that the preset actually made available.
      const allowedCalls = new Set(allowedSet)
      if (allowedCalls.has('cua_run_code')) allowedCalls.add('cua')
      // CUA's cua_run_code is registered in the Agent's own scope, so a restriction
      // cannot mask it. The guard is the hard backstop for any non-minimal call.
      handle.agent.ctx.tools.guard(exec => allowedCalls.has(exec.name)
        ? undefined
        : { reason: `当前是副机环境作用域，工具 ${exec.name} 不在副机“极简模式”工具集里，不可用` })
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

  /** Model-visible tool definitions from the actual minimal-preset composition on this peer. */
  toolSchemas(agent) {
    return this.ctx.tools.getAll(agent)
      .filter(tool => !ENVIRONMENT_MANAGEMENT_NAMES.has(tool.name))
      .map(tool => ({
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
