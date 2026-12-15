/** Host side: connects trusted peers and temporarily swaps the current Session's tools/environment. */
import { randomBytes, randomInt } from 'node:crypto'
import {
  MODE_LABEL,
  attachLineSocket,
  clip,
  connectTcp,
  contentText,
  equalProof,
  errorText,
  isMode,
  jsonClone,
  makeHmac,
  oneLine,
  randomId,
  strictestMode,
} from './common.js'

const TOOL_NAMES = Object.freeze([
  'list_environments', 'switch_environment', 'environment_status',
  'connect_device', 'disconnect_device',
])

const AUTH_DOMAIN = 'cowork-auth-v1'

function hostProof(secret, hostId, peerId, clientNonce, serverNonce) {
  return makeHmac(secret, [AUTH_DOMAIN, 'host', hostId, peerId, clientNonce, serverNonce])
}

function peerProof(secret, hostId, peerId, clientNonce, serverNonce) {
  return makeHmac(secret, [AUTH_DOMAIN, 'peer', hostId, peerId, clientNonce, serverNonce])
}

function publicError(error) {
  return errorText(error)
}

class HostConnection {
  constructor(manager, options) {
    this.manager = manager
    this.device = options.device
    this.deviceId = options.device.id
    this.deviceName = options.device.name
    this.devicePermission = options.device.permission
    this.secret = options.secret
    this.hostId = options.hostId
    this.hostName = options.hostName
    this.wire = options.wire
    this.id = null
    this.peerId = null
    this.peerName = null
    this.cwd = null
    this.grantPermission = 'read-only'
    this.permission = 'read-only'
    this.peerPlatform = null
    this.peerHome = null
    this.tools = []
    this.connectedAt = null
    this.closedAt = null
    this.closeReason = null
    this.status = 'connecting'
    this.clientNonce = randomBytes(24).toString('base64')
    this.serverNonce = null
    this.pending = new Map()
    this.peerQuestions = new Map()
    this._handshakeTimer = null
    this._resolveHandshake = null
    this._rejectHandshake = null
    this._closedNotified = false
  }

  async start(cwd, hostMode, modelSelection) {
    return await new Promise((resolve, reject) => {
      this._resolveHandshake = resolve
      this._rejectHandshake = reject
      this._handshakeTimer = setTimeout(() => {
        this._failHandshake(new Error('连接副机的握手超时'))
      }, 20000)
      this._handshakeTimer.unref?.()
      this.wire.onFrame = frame => this.onFrame(frame)
      this.wire.onClose = reason => this.onWireClose(reason)
      if (!this.wire.send({
        v: 1,
        type: 'hello',
        mode: 'connect',
        hostId: this.hostId,
        hostName: this.hostName,
        clientNonce: this.clientNonce,
        cwd: cwd || undefined,
        requestedMode: strictestMode(hostMode, this.devicePermission),
        ...(modelSelection === undefined ? {} : { modelSelection }),
      })) this._failHandshake(new Error('无法向副机发送连接握手'))
    })
  }

  _failHandshake(error) {
    if (this._rejectHandshake !== null) {
      const reject = this._rejectHandshake
      this._rejectHandshake = null
      this._resolveHandshake = null
      if (this._handshakeTimer !== null) clearTimeout(this._handshakeTimer)
      this._handshakeTimer = null
      this.wire.destroy(errorText(error))
      reject(error)
    }
  }

  _completeHandshake() {
    if (this._resolveHandshake === null) return
    const resolve = this._resolveHandshake
    this._resolveHandshake = null
    this._rejectHandshake = null
    if (this._handshakeTimer !== null) clearTimeout(this._handshakeTimer)
    this._handshakeTimer = null
    resolve(this)
  }

  async onFrame(frame) {
    if (frame === null || typeof frame !== 'object') return
    if (this.status === 'connecting') {
      if (frame.type === 'challenge') {
        if (this.serverNonce !== null) return
        if (typeof frame.serverNonce !== 'string' || frame.serverNonce.length < 8) {
          this._failHandshake(new Error('副机发来的挑战无效'))
          return
        }
        if (typeof frame.peerId !== 'string' || typeof frame.peerName !== 'string') {
          this._failHandshake(new Error('副机身份信息无效'))
          return
        }
        this.serverNonce = frame.serverNonce
        this.peerId = frame.peerId
        this.peerName = frame.peerName
        this.wire.send({
          v: 1,
          type: 'auth',
          proof: hostProof(this.secret, this.hostId, this.peerId, this.clientNonce, this.serverNonce),
        })
        return
      }
      if (frame.type === 'error') {
        this._failHandshake(new Error(String(frame.message ?? frame.code ?? '副机拒绝了连接')))
        return
      }
      if (frame.type === 'welcome') {
        if (this.serverNonce === null) {
          this._failHandshake(new Error('副机在挑战之前发送了欢迎帧'))
          return
        }
        const expected = peerProof(this.secret, this.hostId, this.peerId, this.clientNonce, this.serverNonce)
        if (!equalProof(frame.proof, expected)) {
          this._failHandshake(new Error('副机身份验证失败'))
          return
        }
        if (typeof frame.connectionId !== 'string' || frame.connectionId.length < 4
          || typeof frame.cwd !== 'string' || !Array.isArray(frame.tools)
          || !isMode(frame.permission) || !isMode(frame.grant)) {
          this._failHandshake(new Error('副机返回的环境信息无效'))
          return
        }
        this.id = frame.connectionId
        this.peerName = typeof frame.peerName === 'string' ? frame.peerName : this.peerName
        this.peerPlatform = typeof frame.platform === 'string' ? frame.platform : null
        this.peerHome = typeof frame.home === 'string' ? frame.home : null
        this.grantPermission = frame.grant
        this.permission = frame.permission
        this.cwd = frame.cwd
        const seen = new Set()
        this.tools = []
        for (const tool of frame.tools) {
          if (tool === null || typeof tool !== 'object') continue
          if (typeof tool.name !== 'string' || typeof tool.description !== 'string'
            || tool.parameters === null || typeof tool.parameters !== 'object' || Array.isArray(tool.parameters)
            || seen.has(tool.name)) continue
          seen.add(tool.name)
          this.tools.push({
            name: tool.name,
            description: tool.description,
            parameters: jsonClone(tool.parameters),
          })
        }
        if (this.tools.length === 0) {
          this._failHandshake(new Error('副机没有返回可用的环境工具'))
          return
        }
        this.status = 'connected'
        this.connectedAt = Date.now()
        this._completeHandshake()
        return
      }
      return
    }
    if (this.status !== 'connected') return
    if (frame.type === 'question') {
      this._handleQuestionFrame(frame)
      return
    }
    if (frame.type === 'question_cancel') {
      this._cancelPeerQuestion(typeof frame.id === 'string' ? frame.id : '')
      return
    }
    if (frame.type === 'result') {
      await this._handleResult(frame)
      return
    }
    if (frame.type === 'cwd_result') {
      const pending = this.pending.get(frame.id)
      if (pending === undefined) return
      this.pending.delete(frame.id)
      pending.cleanup()
      if (frame.ok === true && typeof frame.cwd === 'string') {
        this.cwd = frame.cwd
        pending.resolve(frame.cwd)
      } else pending.reject(new Error(String(frame.error ?? '副机无法切换目录')))
      return
    }
    if (frame.type === 'grant' && isMode(frame.permission)) {
      this.grantPermission = frame.permission
      this.manager.refreshOwnerContext(this)
      return
    }
    if (frame.type === 'error') {
      this.manager.noteError(this, String(frame.message ?? frame.code ?? '副机返回错误'))
    }
  }

  async _handleResult(frame) {
    const pending = this.pending.get(frame.id)
    if (pending === undefined) return
    this.pending.delete(frame.id)
    pending.cleanup()
    try {
      if (frame.result === null || typeof frame.result !== 'object') {
        pending.reject(new Error('副机返回了无效的工具结果'))
        return
      }
      const content = await this.manager.reviveContent(frame.result.content)
      pending.resolve({
        isError: frame.result.isError === true,
        content,
        error: frame.result.error,
        ...(Object.hasOwn(frame.result, 'value') ? { value: frame.result.value } : {}),
      })
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(errorText(error)))
    }
  }

  _cancelPeerQuestion(id) {
    const controller = this.peerQuestions.get(id)
    if (controller === undefined) return
    this.peerQuestions.delete(id)
    controller.abort(new Error('副机已取消这个授权确认'))
  }

  /** Show a side-agent question in its owner host conversation, then return the answer to the peer. */
  _handleQuestionFrame(frame) {
    const id = typeof frame.id === 'string' ? frame.id : ''
    const questions = frame.questions
    if (id.length === 0 || id.length > 200 || !Array.isArray(questions) || questions.length === 0) return
    if (this.peerQuestions.has(id)) return
    const sendError = (message) => {
      try { this.wire.send({ v: 1, type: 'question_error', id, error: message }) } catch { /* connection gone */ }
    }
    if (!questions.every(item => item !== null && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.question === 'string')) {
      sendError('副机发来的用户问题格式无效')
      return
    }
    const owner = this.manager.sessions.get(this._ownerSessionId)
    const userQuestions = this.manager.ctx.get('userQuestions')
    if (owner === undefined || userQuestions === undefined) {
      sendError('主机当前会话无法显示授权确认')
      return
    }
    const controller = new AbortController()
    this.peerQuestions.set(id, controller)
    void (async () => {
      try {
        const answer = await userQuestions.ask({
          agent: owner.agent,
          questions,
          signal: controller.signal,
        })
        if (this.status === 'connected' && this.peerQuestions.get(id) === controller) {
          this.wire.send({ v: 1, type: 'question_answer', id, answer })
        }
      } catch (error) {
        if (this.status === 'connected' && this.peerQuestions.get(id) === controller) {
          sendError(errorText(error))
        }
      } finally {
        if (this.peerQuestions.get(id) === controller) this.peerQuestions.delete(id)
      }
    })()
  }

  hostModeFor(agent) {
    try { return this.manager.ctx.sandboxPolicy.resolve({ session: agent.session }).mode } catch { return 'read-only' }
  }

  effectivePermission(agent) {
    return strictestMode(this.hostModeFor(agent), this.devicePermission, this.grantPermission)
  }

  callTool({ name, argumentsText, allowedMode, signal, callId, wantValue = false }) {
    if (this.status !== 'connected') {
      return Promise.reject(new Error(`副机环境已断开（${this.closeReason ?? '没有连接'}），本次调用没有在主机执行`))
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('工具调用在发送到副机前已被取消'))
        return
      }
      const id = randomId('call-')
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      const onAbort = () => {
        const current = this.pending.get(id)
        if (current === undefined) return
        this.pending.delete(id)
        current.cleanup()
        this.wire.send({ v: 1, type: 'cancel', id })
        current.reject(new Error('工具调用已取消'))
      }
      const pending = { resolve, reject, cleanup }
      this.pending.set(id, pending)
      signal?.addEventListener('abort', onAbort, { once: true })
      const sent = this.wire.send({
        v: 1,
        type: 'tool',
        id,
        callId: callId === undefined ? undefined : String(callId),
        name,
        arguments: argumentsText,
        allowedMode,
        wantValue: wantValue === true ? true : undefined,
      })
      if (!sent) {
        this.pending.delete(id)
        cleanup()
        reject(new Error('无法把工具调用发送给副机'))
      }
    })
  }

  setCwd(cwd, signal) {
    if (this.status !== 'connected') return Promise.reject(new Error('副机环境已断开'))
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('取消'))
        return
      }
      const id = randomId('cwd-')
      const onAbort = () => {
        const current = this.pending.get(id)
        if (current === undefined) return
        this.pending.delete(id)
        current.cleanup()
        current.reject(new Error('取消'))
      }
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      this.pending.set(id, { resolve, reject, cleanup })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (!this.wire.send({ v: 1, type: 'set_cwd', id, cwd })) {
        this.pending.delete(id)
        cleanup()
        reject(new Error('无法发送切换目录请求'))
      }
    })
  }

  markClosed(reason) {
    if (this.status === 'closed') return
    this.status = 'closed'
    this.closedAt = Date.now()
    this.closeReason = reason || '连接已断开'
    for (const controller of this.peerQuestions.values()) controller.abort(new Error(`副机环境已断开：${this.closeReason}`))
    this.peerQuestions.clear()
    if (this._handshakeTimer !== null) clearTimeout(this._handshakeTimer)
    this._handshakeTimer = null
    if (this._rejectHandshake !== null) {
      const reject = this._rejectHandshake
      this._rejectHandshake = null
      this._resolveHandshake = null
      reject(new Error(this.closeReason))
    }
    for (const pending of this.pending.values()) {
      pending.cleanup()
      pending.reject(new Error(`副机环境已断开：${this.closeReason}。调用没有在主机重试`))
    }
    this.pending.clear()
    if (!this._closedNotified) {
      this._closedNotified = true
      this.manager.onConnectionClosed(this)
    }
  }

  onWireClose(reason) {
    if (this.status === 'connecting') {
      this._failHandshake(new Error(`连接副机失败：${reason}`))
      return
    }
    this.markClosed(reason)
  }

  close(reason = '用户断开') {
    if (this.status === 'closed') return
    this.wire.close(reason)
    this.markClosed(reason)
  }
}

export class HostManager {
  constructor(ctx, store, runtime) {
    this.ctx = ctx
    this.store = store
    this.runtime = runtime
    this.sessions = new Map()
    this.pairings = new Map()
    this.deviceErrors = new Map()
    this.unsubscribers = []
    this.interceptedContent = new WeakMap()
    this._started = false
  }

  start() {
    if (this._started) return
    this._started = true
    for (const agent of this.ctx.agents.list()) this.consider(agent)
    this.unsubscribers.push(this.ctx.on('agent/created', ({ agent }) => this.consider(agent)))
    this.unsubscribers.push(this.ctx.on('agent/disposed', ({ agent }) => this.onAgentDisposed(agent)))
    this.unsubscribers.push(this.ctx.on('agent/status', ({ agent, status }) => {
      const session = this.sessions.get(String(agent.id))
      if (session !== undefined) {
        session.lastActiveAt = Date.now()
        session.status = status
      }
    }))
    // The stock working-directory context is a required context that is restored by
    // its own assemble listener. Run outermost so, while a remote environment is
    // selected, the model sees the peer's directory and the peer's effective policy
    // rather than the host's facts.
    this.unsubscribers.push(this.ctx.on('system-prompt/assemble', (assembly, context, next) => {
      return this.rewriteRemoteAssembly(assembly, context, next)
    }, { prepend: true }))
    this.unsubscribers.push(this.ctx.on('tools/execute', (exec, next) => this.forwardConflictingRemoteCall(exec, next)))
    this.unsubscribers.push(this.ctx.on('tools/post-execute', (exec, result, next) => this.restoreInterceptedRemoteContent(exec, result, next)))
  }

  /**
   * Some per-Agent providers (notably CUA's cua_run_code) register in the Agent's own
   * scope, which tools.restrict() cannot mask. When the minimal preset includes such a
   * host-local tool, keep its schema visible but short-circuit its dispatch to the peer.
   */
  async forwardConflictingRemoteCall(exec, next) {
    const agent = exec.agent
    if (agent === undefined || agent === null) return next()
    const session = this.sessions.get(String(agent.id))
    if (session === undefined || session.current === null || session.overlay === null) return next()
    if (!session.overlay.intercepts.has(exec.name)) return next()
    const connection = session.connections.get(session.current)
    if (connection === undefined || connection.status !== 'connected') return next()
    const allowedMode = strictestMode(this.hostMode(session), connection.devicePermission)
    try {
      const result = await connection.callTool({
        name: exec.name,
        argumentsText: JSON.stringify(exec.arguments ?? {}),
        allowedMode,
        signal: exec.signal,
        callId: exec.callId,
        wantValue: true,
      })
      if (result.isError) {
        const raw = result.error !== null && typeof result.error === 'object' ? result.error : undefined
        const message = typeof raw?.message === 'string' && raw.message !== ''
          ? raw.message
          : (contentText(result.content) || '副机工具执行失败')
        return {
          isError: true,
          content: Array.isArray(result.content) && result.content.length > 0
            ? result.content
            : [{ type: 'text', text: `Error: ${message}` }],
          error: {
            message,
            ...(raw?.info !== null && typeof raw?.info === 'object' ? { info: raw.info } : {}),
          },
        }
      }
      if (!Object.hasOwn(result, 'value')) {
        const message = `副机没有返回 ${exec.name} 的规范结果值`
        return { isError: true, content: [{ type: 'text', text: `Error: ${message}` }], error: { message } }
      }
      this.interceptedContent.set(exec, result.content)
      return { isError: false, value: result.value, content: result.content }
    } catch (error) {
      const message = `副机「${connection.peerName ?? connection.deviceName}」调用失败：${errorText(error)}。未在主机重试。`
      return { isError: true, content: [{ type: 'text', text: `Error: ${message}` }], error: { message } }
    }
  }

  /** Preserve the peer's verified content (including screenshots) after the host contract rendered the value. */
  async restoreInterceptedRemoteContent(exec, result, next) {
    const content = this.interceptedContent.get(exec)
    if (content === undefined) return next()
    try {
      const decision = await next()
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
      return { ...decision, content }
    } finally {
      this.interceptedContent.delete(exec)
    }
  }

  async rewriteRemoteAssembly(assembly, context, next) {
    const result = await next()
    const agent = context?.agent
    if (agent === undefined) return result
    const session = this.sessions.get(String(agent.id))
    if (session === undefined || session.current === null) return result
    const connection = session.connections.get(session.current)
    if (connection === undefined || connection.status !== 'connected') return result
    const effective = connection.effectivePermission(agent)
    const remoteName = connection.peerName ?? connection.deviceName
    const contexts = result.contexts.map((entry) => {
      if (entry.name === 'working-directory:current') {
        return {
          ...entry,
          text: `Current working directory (remote peer "${remoteName}" environment, not the host): ${JSON.stringify(connection.cwd)}.`,
          interpolate: false,
        }
      }
      if (entry.name === 'sandbox:policy') {
        const detail = effective === 'danger-full-access'
          ? 'The peer DSH file sandbox does not restrict file modifications.'
          : (effective === 'workspace-write'
            ? `Writes are limited to the peer workspace ${JSON.stringify(connection.cwd)} and the peer DSH's permitted temporary areas; the peer DSH sandbox enforces this.`
            : 'The peer DSH sandbox permits reading and searching but refuses writes and mutation side effects.')
        return {
          ...entry,
          text: `Current DSH file policy: ${effective} (on remote peer "${remoteName}"). ${detail}`,
          interpolate: false,
        }
      }
      if (entry.name === 'approval:policy') {
        return {
          ...entry,
          text: 'Approval prompts are disabled in the remote peer environment: actions that require approval are rejected automatically. Do not request sandbox escalation on remote tools (do not set sandbox_permissions).',
          interpolate: false,
        }
      }
      return entry
    })
    return { ...result, contexts }
  }

  async stop() {
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try { unsubscribe?.() } catch { /* best effort */ }
    }
    for (const pairing of this.pairings.values()) {
      if (pairing.timer !== null) clearTimeout(pairing.timer)
      try { pairing.socket?.destroy('插件卸载') } catch { /* gone */ }
    }
    this.pairings.clear()
    for (const session of [...this.sessions.values()]) {
      this.closeSession(session, '协同工作插件卸载')
    }
    this.sessions.clear()
  }

  closeSession(session, reason) {
    this.clearOverlay(session)
    if (session.contextDispose !== null) {
      try { session.contextDispose() } catch { /* already disposed */ }
      session.contextDispose = null
    }
    for (const connection of [...session.connections.values()]) {
      try { connection.close(reason) } catch { /* already closed */ }
    }
    session.connections.clear()
    // A close callback may refresh the context while the connection map is unwinding.
    if (session.contextDispose !== null) {
      try { session.contextDispose() } catch { /* already disposed */ }
      session.contextDispose = null
    }
  }

  consider(agent) {
    if (this._started === false) return
    if (agent === null || agent === undefined) return
    const id = String(agent.id)
    if (this.sessions.has(id)) return
    const origin = agent.session?.header?.origin
    if (origin === 'side' || origin === 'subagent') return
    const session = {
      id,
      agent,
      connections: new Map(),
      current: null,
      overlay: null,
      contextDispose: null,
      lastActiveAt: Date.now(),
      status: agent.status ?? 'idle',
    }
    this.sessions.set(id, session)
    // Prefer the session that is currently running when a UI asks which Session is active.
    if (agent.status === 'running') session.lastActiveAt = Date.now() + 1000
  }

  onAgentDisposed(agent) {
    const id = String(agent.id)
    const session = this.sessions.get(id)
    if (session === undefined) return
    this.sessions.delete(id)
    this.clearOverlay(session)
    if (session.contextDispose !== null) {
      try { session.contextDispose() } catch { /* already gone */ }
      session.contextDispose = null
    }
    for (const connection of [...session.connections.values()]) {
      try { connection.close('主机会话已结束') } catch { /* gone */ }
    }
    session.connections.clear()
  }

  onConnectionClosed(connection) {
    const owner = connection._ownerSessionId === undefined ? undefined : this.sessions.get(connection._ownerSessionId)
    const found = owner
    if (found === undefined) return
    if (found.current === connection.id) {
      this.clearOverlay(found)
      this.refreshContext(found, true)
    }
    found.connections.delete(connection.id)
    if (!found.current) found.current = null
    this.refreshContext(found, true)
  }

  refreshOwnerContext(connection) {
    if (connection._ownerSessionId === undefined) return
    const session = this.sessions.get(connection._ownerSessionId)
    if (session !== undefined) this.refreshContext(session, true)
  }

  noteError(connection, message) {
    if (connection._ownerSessionId !== undefined) this.deviceErrors.set(connection.deviceId, clip(message, 500))
  }

  hostMode(session) {
    try { return this.ctx.sandboxPolicy.resolve({ session: session.agent.session }).mode } catch { return 'read-only' }
  }

  /** The host's current model route, used only for peer-side capability checks such as read_image. */
  modelSelectionOf(agent) {
    let selection = agent?.model?.current?.()
    if (selection === undefined) {
      const options = agent?.options ?? {}
      if (typeof options.provider === 'string' && typeof options.model === 'string') {
        selection = { provider: options.provider, model: options.model }
      }
    }
    if (selection === undefined) {
      try { selection = this.ctx.get('agentDefaultModel')?.currentSelection?.() } catch { selection = undefined }
    }
    if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string'
      || selection.provider.length === 0 || selection.model.length === 0) return undefined
    return {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: selection.reasoningEffort } : {}),
    }
  }

  updateDevicePermission(deviceId, permission) {
    let changed = false
    for (const session of this.sessions.values()) {
      for (const connection of session.connections.values()) {
        if (connection.deviceId !== deviceId) continue
        connection.devicePermission = permission
        connection.permission = connection.effectivePermission(session.agent)
        this.refreshContext(session, true)
        changed = true
      }
    }
    return changed
  }

  environmentContext(session) {
    const connected = [...session.connections.values()].filter(connection => connection.status === 'connected')
    const current = session.current === null ? null : session.connections.get(session.current) ?? null
    const header = '【协同工作 · 环境状态】'
    if (current !== null) {
      const hostMode = this.hostMode(session)
      const effective = current.effectivePermission(session.agent)
      const names = current.tools.map(tool => tool.name).join('、')
      return [
        header,
        `当前环境：副机「${current.peerName ?? current.deviceName}」（environment id: ${current.id}），不是主机。`,
        `工作目录：${current.cwd}`,
        `平台：${current.peerPlatform ?? 'win32'} · 默认目录：${current.device.defaultCwd || current.peerHome || '副机用户主目录'}`,
        `有效权限：${effective}（${MODE_LABEL[effective]}；主机当前 ${hostMode}、设备条目 ${current.devicePermission}、副机授权 ${current.grantPermission}，取最严者）。`,
        `当前可用的环境工具：${names}。这些工具全部在副机执行。`,
        '副机环境工具集与副机 DSH 的“极简模式”预设同步；只同步工具定义，不引入其语言提示词。',
        '主机本地专有工具在当前环境不可用；其余额外工具调用会被拒绝，不会在主机执行。',
        '同一台副机同一时刻只供一个会话占用；其它正在使用这台副机的会话已被顶回本机（连接保留）。',
        '需要操作主机时，请先调用 switch_environment（environment 设为 "local"）切回本机；list_environments 可查看全部已连接环境和可用设备。',
      ].join('\n')
    }
    if (connected.length > 0) {
      const lines = [
        header,
        '当前环境：本机。本机工具都在主机执行。',
        '已连接但尚未切换的副机环境：',
        ...connected.map(connection => `- ${connection.id}：副机「${connection.peerName ?? connection.deviceName}」，目录 ${connection.cwd}，有效权限 ${connection.effectivePermission(session.agent)}`),
        '连接只挂载环境，不会自动切换当前环境。要使用副机，请显式调用 switch_environment（environment 填上面的 id）；切回本机用 "local"。',
        '同一台副机同一时刻只供一个会话占用：若本会话刚被顶回本机，是另一个会话切换到了这台副机；连接仍保留，可重新切换（会顶回对方）。',
        '副机环境工具集与副机 DSH 的“极简模式”预设同步，且操作对象是副机，不是主机。',
      ]
      return lines.join('\n')
    }
    return null
  }

  refreshContext(session, force = false) {
    if (!this.sessions.has(session.id)) return
    if (session.contextDispose !== null) {
      try { session.contextDispose() } catch { /* already disposed */ }
      session.contextDispose = null
    }
    const text = this.environmentContext(session)
    if (text === null) return
    try {
      session.contextDispose = session.agent.ctx.systemPrompt.context({
        name: 'cowork-environment',
        order: 300,
        text: () => this.environmentContext(session) ?? '',
        required: true,
      })
    } catch (error) {
      this.ctx.logger?.warn?.('cowork: failed to register environment context: %s', errorText(error))
    }
  }

  async reviveContent(content) {
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }]
    const out = []
    for (const block of content) {
      if (block?.type === 'image' && block.__coworkImage !== null && typeof block.__coworkImage === 'object') {
        const raw = block.__coworkImage
        try {
          const ref = await this.ctx.attachments.saveImage({
            data: Buffer.from(String(raw.data ?? ''), 'base64'),
            mediaType: raw.mediaType,
            ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
          })
          out.push({ type: 'image', attachment: ref })
        } catch (error) {
          out.push({ type: 'text', text: `[副机返回的图片无法在主机保存：${errorText(error)}]` })
        }
      } else if (block?.type === 'image') {
        out.push({ type: 'text', text: '[副机返回了一个无法跨机显示的图片引用]' })
      } else {
        out.push(block)
      }
    }
    return out
  }

  describeConnection(session, connection) {
    const hostMode = this.hostMode(session)
    const effective = strictestMode(hostMode, connection.devicePermission, connection.grantPermission)
    return {
      id: connection.id,
      kind: 'remote',
      deviceId: connection.deviceId,
      name: connection.peerName ?? connection.deviceName,
      label: `副机「${connection.peerName ?? connection.deviceName}」`,
      connected: connection.status === 'connected',
      current: session.current === connection.id,
      cwd: connection.cwd,
      platform: connection.peerPlatform ?? 'win32',
      home: connection.peerHome,
      defaultCwd: connection.device.defaultCwd || connection.peerHome || null,
      permission: effective,
      permissionLabel: MODE_LABEL[effective],
      hostPermission: hostMode,
      devicePermission: connection.devicePermission,
      grantPermission: connection.grantPermission,
      tools: connection.tools.map(tool => tool.name),
      connectedAt: connection.connectedAt,
    }
  }

  environments(session) {
    const hostCwd = this.ctx.workingDirectory.get(session.agent.session)
    return [
      {
        id: 'local',
        kind: 'local',
        label: '本机',
        current: session.current === null,
        cwd: hostCwd,
        permission: this.hostMode(session),
        permissionLabel: MODE_LABEL[this.hostMode(session)],
      },
      ...[...session.connections.values()]
        .filter(connection => connection.status === 'connected')
        .map(connection => this.describeConnection(session, connection)),
    ]
  }

  findSession(agent) {
    if (agent === undefined || agent === null) return undefined
    const session = this.sessions.get(String(agent.id))
    if (session !== undefined) return session
    return undefined
  }

  requireSession(agent) {
    const session = this.findSession(agent)
    if (session === undefined) throw new Error('当前会话不支持协同工作环境切换（只有普通主机会话可以切换环境）。')
    return session
  }

  environmentSnapshot(session) {
    const envs = this.environments(session)
    const current = envs.find(env => env.current === true) ?? envs[0]
    const devices = this.store.state.devices.map(device => {
      const connected = [...session.connections.values()].find(connection => connection.deviceId === device.id
        && connection.status === 'connected')
      return {
        id: device.id,
        name: device.name,
        address: device.address,
        port: device.port,
        permission: device.permission,
        permissionLabel: MODE_LABEL[device.permission],
        defaultCwd: device.defaultCwd || null,
        paired: typeof this.store.getDeviceSecret(device.id) === 'string',
        connected: connected !== undefined,
        environmentId: connected?.id ?? null,
        lastError: this.deviceErrors.get(device.id) ?? null,
      }
    })
    const note = session.current === null && envs.length > 1
      ? '当前环境是本机。已连接的副机环境已挂载，但连接不等于切换；请显式调用 switch_environment。'
      : (session.current !== null
        ? '当前环境是副机。副机工具会操作副机的文件与进程，不是主机。'
        : '当前环境是本机，没有已连接的副机环境。')
    return {
      current: current.id,
      currentKind: current.kind,
      environments: envs,
      trustedDevices: devices,
      note,
    }
  }

  currentSummary(session) {
    const snapshot = this.environmentSnapshot(session)
    return {
      current: snapshot.current,
      currentKind: snapshot.currentKind,
      environments: snapshot.environments,
      note: snapshot.note,
    }
  }

  resolveConnection(session, value) {
    const wanted = String(value ?? '').trim()
    if (wanted === '') return undefined
    for (const connection of session.connections.values()) {
      if (connection.status !== 'connected') continue
      if (connection.id === wanted || connection.deviceId === wanted || String(connection.deviceName) === wanted) {
        return connection
      }
    }
    return undefined
  }

  clearOverlay(session) {
    const overlay = session.overlay
    session.overlay = null
    session.current = null
    if (overlay === null) return
    for (const dispose of [...overlay.disposers].reverse()) {
      try { dispose() } catch { /* scope may already be disposed */ }
    }
    try { overlay.restrictDispose?.() } catch { /* already gone */ }
    try { overlay.guardDispose?.() } catch { /* already gone */ }
  }

  makeRemoteProxy(session, connection, descriptor) {
    const manager = this
    return {
      name: descriptor.name,
      description: `${descriptor.description}\n\n【协同工作】当前指向副机「${connection.peerName ?? connection.deviceName}」；操作的是副机环境，不是主机。`,
      parameters: descriptor.parameters,
      output: {
        schema: { type: 'object' },
        render: (_args, value) => value.content,
      },
      async execute(args, exec) {
        if (session.current !== connection.id || connection.status !== 'connected') {
          throw new Error('当前环境已不是该副机；调用没有执行。请用 list_environments 确认当前环境。')
        }
        const hostMode = manager.hostMode(session)
        const allowedMode = strictestMode(hostMode, connection.devicePermission)
        let result
        try {
          result = await connection.callTool({
            name: descriptor.name,
            argumentsText: JSON.stringify(args ?? {}),
            allowedMode,
            signal: exec.signal,
            callId: exec.callId,
          })
        } catch (error) {
          throw new Error(`副机「${connection.peerName ?? connection.deviceName}」调用失败：${errorText(error)}。未在主机重试。`)
        }
        if (result.isError) {
          const message = result.error?.message || contentText(result.content) || '副机工具执行失败'
          throw new Error(message)
        }
        return { content: result.content }
      },
    }
  }

  applyRemote(session, connection) {
    if (connection.status !== 'connected') throw new Error('该副机环境已断开')
    this.clearOverlay(session)
    const visibleBefore = this.ctx.tools.getAll(session.agent)
    const allowed = new Set([...TOOL_NAMES, ...connection.tools.map(tool => tool.name)])
    const deny = visibleBefore.map(tool => tool.name).filter(name => !allowed.has(name))
    const overlay = { disposers: [], restrictDispose: null, guardDispose: null, intercepts: new Set() }
    if (deny.length > 0) {
      overlay.restrictDispose = session.agent.ctx.tools.restrict({ deny })
    }
    overlay.guardDispose = session.agent.ctx.tools.guard(exec => {
      if (allowed.has(exec.name)) return undefined
      return { reason: `当前是副机环境，工具 ${exec.name} 不在当前环境工具集，已被拒绝；不会在主机执行。请先用 switch_environment 切回 local。` }
    })
    const visibleAfterRestrict = new Set(this.ctx.tools.getAll(session.agent).map(tool => tool.name))
    for (const descriptor of connection.tools) {
      let ownScope = false
      if (visibleAfterRestrict.has(descriptor.name)) {
        // An allowed inherited tool stays visible after the main restriction. Distinguish it
        // from an Agent-own registration (CUA's cua_run_code) by temporarily denying it too:
        // only the own-scope registration ignores the inherited-tool mask.
        let trial
        try {
          trial = session.agent.ctx.tools.restrict({ deny: [descriptor.name] })
          ownScope = this.ctx.tools.getAll(session.agent).some(tool => tool.name === descriptor.name)
        } finally {
          try { trial?.() } catch { /* ignore */ }
        }
      }
      if (ownScope) {
        // Keep the schema, but route its dispatch through tools/execute above.
        overlay.intercepts.add(descriptor.name)
        continue
      }
      const proxy = this.makeRemoteProxy(session, connection, descriptor)
      try {
        overlay.disposers.push(session.agent.ctx.tools.register(proxy))
      } catch (error) {
        for (const dispose of overlay.disposers.reverse()) { try { dispose() } catch { /* ignore */ } }
        try { overlay.guardDispose() } catch { /* ignore */ }
        try { overlay.restrictDispose?.() } catch { /* ignore */ }
        throw error
      }
    }
    session.overlay = overlay
    session.current = connection.id
    this.refreshContext(session, true)
  }

  toLocal(session) {
    this.clearOverlay(session)
    this.refreshContext(session, true)
  }

  bumpOtherSessionsUsingPeer(session, connection) {
    const bumpedSessions = []
    for (const other of this.sessions.values()) {
      if (other === session || other.current === null) continue
      const current = other.connections.get(other.current)
      if (current === undefined || current.status !== 'connected') continue
      const sameDevice = current.deviceId === connection.deviceId
        || (connection.peerId !== null && current.peerId === connection.peerId)
      if (!sameDevice) continue
      this.toLocal(other)
      bumpedSessions.push({
        sessionId: other.id,
        environmentId: current.id,
        deviceId: current.deviceId,
      })
    }
    return bumpedSessions
  }

  async switchEnvironment(agent, rawEnvironment, cwd) {
    const session = this.requireSession(agent)
    const value = String(rawEnvironment ?? '').trim()
    if (value === 'local' || value === '本机' || value === '主机') {
      this.toLocal(session)
      return { ...this.currentSummary(session), bumpedSessions: [] }
    }
    const connection = this.resolveConnection(session, value)
    if (connection === undefined) throw new Error(`没有找到已连接的副机环境：${value}。用 list_environments 查看可用 id。`)
    if (cwd !== undefined && cwd !== null && String(cwd).trim() !== '') {
      const newCwd = await connection.setCwd(String(cwd), new AbortController().signal)
      connection.cwd = newCwd
    }
    if (session.current !== connection.id) this.applyRemote(session, connection)
    const bumpedSessions = this.bumpOtherSessionsUsingPeer(session, connection)
    return { ...this.currentSummary(session), bumpedSessions }
  }

  async connectDevice(agent, rawDevice, cwd) {
    const session = this.requireSession(agent)
    const wanted = String(rawDevice ?? '').trim()
    const device = this.store.state.devices.find(candidate => candidate.id === wanted || candidate.name === wanted)
    if (device === undefined) throw new Error(`没有找到信任设备：${wanted}。用 list_environments 查看 device id 和名称。`)
    const existing = [...session.connections.values()].find(connection => connection.deviceId === device.id
      && connection.status === 'connected')
    if (existing !== undefined) throw new Error(`该设备已在此会话连接：${existing.id}`)
    if (typeof this.store.getDeviceSecret(device.id) !== 'string') {
      throw new Error('该设备还没有完成配对；请先在 设置 → 协同工作 → 信任设备 中发起配对。')
    }
    if (typeof device.address !== 'string' || device.address.trim() === '') {
      throw new Error('该设备没有配置 IP 地址。')
    }
    if (session.connections.size >= 8) throw new Error('这个会话已连接的副机环境过多（上限 8）。')
    const secret = this.store.getDeviceSecret(device.id)
    const hostMode = this.hostMode(session)
    const modelSelection = this.modelSelectionOf(session.agent)
    const requestedCwd = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : (device.defaultCwd || undefined)
    let wire
    try {
      wire = await connectTcp({ host: device.address, port: device.port, timeoutMs: 12000 })
    } catch (error) {
      this.deviceErrors.set(device.id, clip(`TCP 连接失败：${errorText(error)}`, 500))
      throw new Error(`连接 ${device.address}:${device.port} 失败：${errorText(error)}`)
    }
    const connection = new HostConnection(this, {
      device,
      secret,
      wire,
      hostId: this.store.state.identity.deviceId,
      hostName: this.store.state.peer.name,
    })
    connection._ownerSessionId = session.id
    try {
      await connection.start(requestedCwd, hostMode, modelSelection)
    } catch (error) {
      this.deviceErrors.set(device.id, clip(errorText(error), 500))
      connection.markClosed(errorText(error))
      throw new Error(`连接 ${device.name} 失败：${errorText(error)}`)
    }
    this.deviceErrors.delete(device.id)
    connection.cwd = connection.cwd || requestedCwd || ''
    session.connections.set(connection.id, connection)
    this.refreshContext(session, true)
    return {
      ok: true,
      connection: this.describeConnection(session, connection),
      current: this.currentSummary(session).current,
      note: session.current === connection.id
        ? '已重新连接到当前正在使用的环境。'
        : '已连接并挂载副机环境；当前环境没有改变。若要使用副机，请调用 switch_environment。',
    }
  }

  async connectDeviceForSessionId(sessionId, deviceId, cwd) {
    const session = this.sessions.get(String(sessionId))
    if (session === undefined) throw new Error('目标会话当前不在运行。')
    return await this.connectDevice(session.agent, deviceId, cwd)
  }

  async connectDeviceAndSwitch(agent, rawDevice, cwd) {
    const connected = await this.connectDevice(agent, rawDevice, cwd)
    return await this.switchEnvironment(agent, connected.connection.id)
  }

  async disconnectDevice(agent, rawEnvironment) {
    const session = this.requireSession(agent)
    let connection
    if (rawEnvironment === undefined || rawEnvironment === null || String(rawEnvironment).trim() === '') {
      if (session.current === null) throw new Error('当前环境是本机；请指定要断开的已连接环境。')
      connection = session.connections.get(session.current)
    } else {
      connection = this.resolveConnection(session, rawEnvironment)
    }
    if (connection === undefined) throw new Error('没有找到该已连接副机环境。')
    if (session.current === connection.id) {
      this.clearOverlay(session)
      this.refreshContext(session, true)
    }
    connection.close('主机断开')
    return { ok: true, disconnected: connection.id, current: this.currentSummary(session).current }
  }

  async disconnectEverywhere(deviceId) {
    let count = 0
    for (const session of this.sessions.values()) {
      for (const connection of [...session.connections.values()]) {
        if (connection.deviceId !== deviceId) continue
        if (session.current === connection.id) {
          this.clearOverlay(session)
          this.refreshContext(session, true)
        }
        connection.close('设置里断开了设备')
        count++
      }
    }
    return count
  }

  hostBarView(sessionId) {
    const session = this.sessions.get(String(sessionId))
    if (session === undefined) return { ok: false, error: 'not a live cowork host session' }
    const snapshot = this.environmentSnapshot(session)
    return {
      ok: true,
      sessionId: session.id,
      current: snapshot.current,
      currentKind: snapshot.currentKind,
      trustedDevices: snapshot.trustedDevices,
      environments: snapshot.environments.map(env => ({
        id: env.id,
        kind: env.kind,
        label: env.label,
        cwd: env.cwd,
        permission: env.permission,
        current: env.current,
        tools: env.tools ?? [],
      })),
    }
  }

  sessionsSummary() {
    return [...this.sessions.values()]
      .map(session => ({
        id: session.id,
        cwd: this.ctx.workingDirectory.get(session.agent.session),
        status: session.agent.status ?? session.status ?? 'idle',
        lastActiveAt: session.lastActiveAt,
        current: session.current ?? 'local',
        connectionCount: [...session.connections.values()].filter(c => c.status === 'connected').length,
      }))
      .sort((left, right) => right.lastActiveAt - left.lastActiveAt)
  }

  pairingView(deviceId) {
    const pairing = this.pairings.get(deviceId)
    if (pairing === undefined) return null
    return {
      deviceId,
      code: pairing.code,
      status: pairing.status,
      error: pairing.error,
      requestId: pairing.requestId ?? null,
      createdAt: pairing.createdAt,
      peerName: pairing.peerName ?? null,
    }
  }

  async startPairing(deviceId) {
    const device = this.store.state.devices.find(item => item.id === deviceId)
    if (device === undefined) throw new Error('设备不存在')
    if (typeof device.address !== 'string' || device.address.trim() === '') throw new Error('请先填写设备 IP 地址')
    const existing = this.pairings.get(deviceId)
    if (existing !== undefined && (existing.status === 'waiting' || existing.status === 'pending')) {
      return this.pairingView(deviceId)
    }
    const code = String(randomInt(0, 1000000)).padStart(6, '0')
    const pairing = {
      deviceId,
      code,
      status: 'waiting',
      error: null,
      createdAt: Date.now(),
      requestId: null,
      peerName: null,
      socket: null,
      timer: null,
    }
    // Replace any old completed/failed entry for the same device.
    this.pairings.set(deviceId, pairing)
    try {
      pairing.socket = await connectTcp({ host: device.address, port: device.port, timeoutMs: 10000 })
    } catch (error) {
      pairing.status = 'failed'
      pairing.error = `连接设备失败：${errorText(error)}`
      return this.pairingView(deviceId)
    }
    const wire = pairing.socket
    wire.onFrame = (frame) => { void this.handlePairFrame(pairing, frame).catch((error) => {
      pairing.status = 'failed'
      pairing.error = errorText(error)
    }) }
    wire.onClose = (reason) => {
      if (pairing.socket !== wire) return
      if (pairing.status === 'waiting' || pairing.status === 'pending') {
        pairing.status = 'failed'
        pairing.error = reason && reason !== 'closed' ? `连接已关闭：${reason}` : '连接已关闭'
      }
      if (pairing.timer !== null) clearTimeout(pairing.timer)
      pairing.timer = null
    }
    pairing.timer = setTimeout(() => {
      if (pairing.status === 'waiting' || pairing.status === 'pending') {
        pairing.status = 'failed'
        pairing.error = '配对等待超时，请重试'
        wire.close('pair timeout')
      }
    }, 120000)
    const sent = wire.send({
      v: 1,
      type: 'hello',
      mode: 'pair',
      hostId: this.store.state.identity.deviceId,
      hostName: this.store.state.peer.name,
      code,
      clientNonce: randomBytes(24).toString('base64'),
    })
    if (!sent) {
      pairing.status = 'failed'
      pairing.error = '无法发送配对请求'
      wire.destroy('pair hello failed')
    }
    return this.pairingView(deviceId)
  }

  async handlePairFrame(pairing, frame) {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'pair_pending') {
      pairing.status = 'pending'
      pairing.requestId = typeof frame.requestId === 'string' ? frame.requestId : null
      pairing.peerName = typeof frame.peerName === 'string' ? frame.peerName : null
      return
    }
    if (frame.type === 'pair_reject' || frame.type === 'error') {
      pairing.status = 'rejected'
      pairing.error = String(frame.message ?? frame.reason ?? '副机拒绝了配对')
      if (pairing.timer !== null) clearTimeout(pairing.timer)
      pairing.timer = null
      pairing.socket?.close('pair rejected')
      return
    }
    if (frame.type === 'pair_accept') {
      if (pairing.status === 'accepted') return
      if (typeof frame.secret !== 'string' || frame.secret.length < 32
        || typeof frame.peerId !== 'string' || !isMode(frame.permission)) {
        pairing.status = 'failed'
        pairing.error = '副机的配对响应缺少有效字段'
        pairing.socket?.close('bad pair accept')
        return
      }
      await this.store.setDeviceSecret(pairing.deviceId, frame.secret)
      await this.store.mutate((state) => {
        const device = state.devices.find(item => item.id === pairing.deviceId)
        if (device !== undefined) {
          device.peerId = frame.peerId
          device.peerName = typeof frame.peerName === 'string' ? frame.peerName : device.peerName
          device.updatedAt = Date.now()
        }
      })
      pairing.status = 'accepted'
      pairing.error = null
      pairing.peerName = typeof frame.peerName === 'string' ? frame.peerName : pairing.peerName
      if (pairing.timer !== null) clearTimeout(pairing.timer)
      pairing.timer = null
      const wire = pairing.socket
      setTimeout(() => { try { wire?.close('配对完成') } catch { /* gone */ } }, 80).unref?.()
    }
  }

  cancelPairing(deviceId) {
    const pairing = this.pairings.get(deviceId)
    if (pairing === undefined) return
    if (pairing.timer !== null) clearTimeout(pairing.timer)
    pairing.timer = null
    if (pairing.status === 'waiting' || pairing.status === 'pending') {
      pairing.status = 'cancelled'
      pairing.error = '已取消'
      pairing.socket?.close('pair cancelled')
    }
  }

  /** Test a device's TCP endpoint and, when paired, perform the authenticated handshake too. */
  async testDevice(deviceId) {
    const device = this.store.state.devices.find(item => item.id === deviceId)
    if (device === undefined) throw new Error('设备不存在')
    const wire = await connectTcp({ host: device.address, port: device.port, timeoutMs: 8000 })
    if (typeof this.store.getDeviceSecret(device.id) !== 'string') {
      wire.close('tcp test done')
      return { ok: true, message: '端口可以连接（尚未配对）' }
    }
    // Use the same host handshake, then immediately close: no Session environment is mounted.
    const probe = new HostConnection(this, {
      device,
      secret: this.store.getDeviceSecret(device.id),
      wire,
      hostId: this.store.state.identity.deviceId,
      hostName: this.store.state.peer.name,
    })
    probe._ownerSessionId = '__device-test__'
    try {
      await probe.start(device.defaultCwd || undefined, 'read-only')
      probe.close('连接测试完成')
      return { ok: true, message: '已认证，可以连接', peerName: probe.peerName, cwd: probe.cwd }
    } catch (error) {
      probe.markClosed(errorText(error))
      throw new Error(`连接测试失败：${errorText(error)}`)
    }
  }

  async deleteDevice(deviceId) {
    const device = this.store.state.devices.find(item => item.id === deviceId)
    if (device === undefined) throw new Error('设备不存在')
    await this.disconnectEverywhere(deviceId)
    await this.store.removeDeviceSecret(deviceId)
    await this.store.mutate((state) => {
      state.devices = state.devices.filter(item => item.id !== deviceId)
    })
    this.pairings.delete(deviceId)
    this.deviceErrors.delete(deviceId)
  }
}

export { HostConnection, TOOL_NAMES, hostProof, peerProof }
