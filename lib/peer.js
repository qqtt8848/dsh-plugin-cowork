/** Peer side: accepts authenticated hosts, runs tool-only environment Agents, keeps a read-only log. */
import { randomBytes, randomUUID } from 'node:crypto'
import net from 'node:net'
import { networkInterfaces } from 'node:os'
import os from 'node:os'
import {
  MODE_LABEL,
  attachLineSocket,
  clip,
  contentText,
  equalProof,
  errorText,
  isMode,
  makeSecret,
  randomId,
  strictestMode,
  summarizeArguments,
  wait,
} from './common.js'
import { hostProof, peerProof } from './host.js'

const AUTH_TIMEOUT_MS = 15000
const PAIR_TIMEOUT_MS = 120000
const MAX_LOG_ENTRIES = 200
const MAX_RETAINED_CLOSED_SESSIONS = 20

function localAddresses() {
  const out = []
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.internal) continue
      if (item.family !== 'IPv4' && item.family !== 'IPv6') continue
      out.push({
        interfaze: name,
        address: item.address,
        family: item.family,
        tailscale: item.family === 'IPv4' && item.address.startsWith('100.') && isTailscale(item.address),
      })
    }
  }
  out.sort((left, right) => Number(right.tailscale) - Number(left.tailscale) || left.address.localeCompare(right.address))
  return out
}

function isTailscale(address) {
  const parts = address.split('.')
  if (parts.length !== 4) return false
  const first = Number(parts[0])
  const second = Number(parts[1])
  return first === 100 && second >= 64 && second <= 127
}

function errorFrame(code, message) {
  return { v: 1, type: 'error', code, message }
}

function parseModelSelection(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.provider !== 'string' || value.provider.length === 0 || value.provider.length > 200) return undefined
  if (typeof value.model !== 'string' || value.model.length === 0 || value.model.length > 300) return undefined
  return {
    provider: value.provider,
    model: value.model,
    ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort.length <= 100
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
  }
}

export class PeerManager {
  constructor(ctx, store, runtime) {
    this.ctx = ctx
    this.store = store
    this.runtime = runtime
    this.server = null
    this.listenerError = null
    this.sessions = new Map()
    this.pendingPairs = new Map()
    this.openSockets = new Set()
    this.unsubscribeQuestions = null
    this._starting = null
  }

  async init() {
    if (this.unsubscribeQuestions === null) {
      // Side agents have no conversation page on this DSH. Claim their user questions
      // before the Web answerer and relay them to the host session instead.
      this.unsubscribeQuestions = this.ctx.on('user-questions/request',
        (request, next) => this.relayUserQuestion(request, next), { prepend: true })
    }
    if (this.store.state.peer.enabled === true) {
      try { await this.startListener() } catch (error) { this.listenerError = errorText(error) }
    }
  }

  get listening() {
    return this.server !== null && this.server.listening === true
  }

  get actualPort() {
    const address = this.server?.address?.()
    return address !== null && typeof address === 'object' ? address.port : null
  }

  get activeSessions() {
    return [...this.sessions.values()].filter(session => session.status === 'connected')
  }

  listAddresses() {
    return localAddresses()
  }

  async startListener() {
    if (this.server !== null) return
    if (this._starting !== null) return await this._starting
    const host = this.store.state.peer.listenHost || '0.0.0.0'
    const port = this.store.state.peer.port
    this._starting = new Promise((resolve) => {
      const server = net.createServer(socket => this.acceptSocket(socket))
      let settled = false
      const onError = (error) => {
        if (settled) return
        settled = true
        this.listenerError = errorText(error)
        try { server.close() } catch { /* ignore */ }
        if (this.server === server) this.server = null
        resolve()
      }
      server.once('error', onError)
      server.listen({ host, port }, () => {
        if (settled) return
        settled = true
        server.off('error', onError)
        this.server = server
        this.listenerError = null
        server.on('error', (error) => {
          this.listenerError = errorText(error)
          if (this.server === server) {
            this.server = null
            try { server.close() } catch { /* ignore */ }
          }
        })
        resolve()
      })
    })
    try { await this._starting } finally { this._starting = null }
    if (this.server === null && this.listenerError !== null) {
      this.ctx.logger?.warn?.('cowork: listener could not start: %s', this.listenerError)
    }
  }

  async stopListener(closeSessions) {
    if (closeSessions === true) {
      for (const session of this.activeSessions) this.disconnectSession(session.id, '副机关闭了允许连接')
      for (const pending of [...this.pendingPairs.values()]) {
        try { pending.conn.send(errorFrame('PAIR_CANCELLED', '副机关闭了允许连接')) } catch { /* ignore */ }
        try { pending.conn.close('副机关闭了允许连接') } catch { /* ignore */ }
      }
      this.pendingPairs.clear()
    }
    const server = this.server
    this.server = null
    if (server !== null) {
      try { server.close() } catch { /* ignore */ }
    }
  }

  async configure({ name, enabled, listenHost, port } = {}) {
    let nextEnabled = this.store.state.peer.enabled
    let nextHost = this.store.state.peer.listenHost
    let nextPort = this.store.state.peer.port
    let nextName = this.store.state.peer.name
    if (name !== undefined) {
      const text = String(name).trim()
      if (text === '' || text.length > 80) throw new Error('本机名称必须是 1–80 个字符')
      nextName = text
    }
    if (listenHost !== undefined) {
      const text = String(listenHost).trim()
      if (text === '' || text.length > 200) throw new Error('监听地址不能为空')
      if (text.includes('\0')) throw new Error('监听地址包含非法字符')
      nextHost = text
    }
    if (port !== undefined) {
      const value = Number(port)
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('端口必须是 1–65535 的整数')
      nextPort = value
    }
    if (enabled !== undefined) nextEnabled = Boolean(enabled)
    const wasEnabled = this.store.state.peer.enabled
    const moved = nextHost !== this.store.state.peer.listenHost || nextPort !== this.store.state.peer.port
    await this.store.mutate((state) => {
      state.peer.name = nextName
      state.peer.enabled = nextEnabled
      state.peer.listenHost = nextHost
      state.peer.port = nextPort
    })
    if (!nextEnabled) {
      if (wasEnabled) await this.stopListener(true)
      return
    }
    if (this.server !== null && moved) await this.stopListener(false)
    if (this.server === null) await this.startListener()
    else if (!this.listening) await this.startListener()
  }

  acceptSocket(socket) {
    if (this.openSockets.size >= 48) {
      socket.destroy()
      return
    }
    const conn = attachLineSocket(socket)
    conn.phase = 'await-hello'
    conn.createdAt = Date.now()
    conn.timer = null
    conn.pendingRequestId = null
    conn.session = null
    this.openSockets.add(conn)
    this.armDeadline(conn, AUTH_TIMEOUT_MS, '握手超时')
    conn.onFrame = frame => this.handleFrame(conn, frame)
    conn.onClose = reason => this.handleSocketClosed(conn, reason)
  }

  armDeadline(conn, ms, reason) {
    if (conn.timer !== null) clearTimeout(conn.timer)
    conn.timer = setTimeout(() => {
      conn.timer = null
      if (conn.phase !== 'ready') conn.close(reason)
    }, ms)
    conn.timer.unref?.()
  }

  clearDeadline(conn) {
    if (conn.timer !== null) clearTimeout(conn.timer)
    conn.timer = null
  }

  async handleFrame(conn, frame) {
    try {
      if (conn.closed) return
      if (frame === null || typeof frame !== 'object' || frame.v !== 1) {
        conn.send(errorFrame('BAD_FRAME', '协议帧格式无效'))
        conn.close('bad frame')
        return
      }
      if (conn.phase === 'await-hello') {
        if (frame.type === 'hello') await this.handleHello(conn, frame)
        else {
          conn.send(errorFrame('HELLO_REQUIRED', '需要先发送握手'))
          conn.close('hello required')
        }
        return
      }
      if (conn.phase === 'await-auth') {
        if (frame.type === 'auth') await this.handleAuth(conn, frame)
        else {
          conn.send(errorFrame('AUTH_REQUIRED', '需要先完成认证'))
          conn.close('auth required')
        }
        return
      }
      if (conn.phase === 'creating' || conn.phase === 'pair-pending' || conn.phase === 'pair-done') return
      if (conn.phase !== 'ready' || conn.session === null) return
      const session = conn.session
      if (session.status !== 'connected') return
      if (frame.type === 'tool') {
        if (typeof frame.id !== 'string' || frame.id.length === 0 || frame.id.length > 200) return
        if (typeof frame.name !== 'string' || typeof frame.arguments !== 'string') {
          conn.send({ v: 1, type: 'result', id: frame.id, result: { isError: true, content: [{ type: 'text', text: 'Invalid tool call frame' }], error: { message: 'Invalid tool call frame' } } })
          return
        }
        let work
        work = this.runTool(session, frame).catch((error) => {
          session.entries.push({
            id: frame.id,
            tool: frame.name,
            status: 'error',
            argumentsSummary: '',
            startedAt: Date.now(),
            endedAt: Date.now(),
            durationMs: 0,
            error: errorText(error),
            resultPreview: '',
          })
        }).finally(() => { session.inFlight.delete(work) })
        session.inFlight.add(work)
        return
      }
      if (frame.type === 'cancel') {
        const pending = session.pending.get(frame.id)
        if (pending !== undefined) pending.controller.abort(new Error('主机取消'))
        return
      }
      if (frame.type === 'question_answer' || frame.type === 'question_error') {
        if (typeof frame.id !== 'string' || frame.id.length === 0 || frame.id.length > 200) return
        const question = session.questions.get(frame.id)
        if (question === undefined) return
        session.questions.delete(frame.id)
        if (frame.type === 'question_answer') question.resolve(frame.answer)
        else question.reject(new Error(typeof frame.error === 'string' && frame.error.length > 0
          ? frame.error
          : '主机未能返回授权结果'))
        return
      }
      if (frame.type === 'set_cwd') {
        void this.handleSetCwd(session, frame)
        return
      }
      if (frame.type === 'disconnect') {
        conn.close('主机断开')
        return
      }
      if (frame.type === 'ping') {
        conn.send({ v: 1, type: 'pong', t: frame.t })
      }
    } catch (error) {
      try { conn.send(errorFrame('INTERNAL', errorText(error))) } catch { /* ignore */ }
      conn.close('internal error')
    }
  }

  /** Relay a side-agent question to the host session, where the user has a conversation page. */
  relayUserQuestion(request, next) {
    const agent = request?.agent
    if (agent === undefined) return next()
    const session = [...this.sessions.values()].find(item => item.status === 'connected' && item.agent === agent)
    if (session === undefined) return next()
    if (session.questions.size >= 8) return Promise.reject(new Error('副机上待确认的授权问题太多，请稍后重试'))
    const id = randomId('question-')
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        session.questions.delete(id)
        try { session.wire.send({ v: 1, type: 'question_cancel', id }) } catch { /* connection gone */ }
        reject(request.signal?.reason instanceof Error ? request.signal.reason : new Error('副机上的授权确认已取消'))
      }
      if (request.signal?.aborted) { onAbort(); return }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      session.questions.set(id, {
        resolve: (answer) => {
          if (settled) return
          settled = true
          request.signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          request.signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      })
      if (!session.wire.send({ v: 1, type: 'question', id, questions: request.questions })) {
        const pending = session.questions.get(id)
        session.questions.delete(id)
        pending?.reject(new Error('无法把用户问题发送给主机'))
      }
    })
  }

  async handleHello(conn, frame) {
    if (frame.mode !== 'connect' && frame.mode !== 'pair') {
      conn.send(errorFrame('BAD_MODE', '未知连接模式'))
      conn.close('bad mode')
      return
    }
    if (this.store.state.peer.enabled !== true) {
      conn.send(errorFrame('DISABLED', '副机尚未开启“允许其他设备连接”'))
      conn.close('disabled')
      return
    }
    const hostId = typeof frame.hostId === 'string' ? frame.hostId : ''
    const hostName = clip(String(frame.hostName ?? '未知主机'), 120)
    if (hostId.length < 4 || hostId.length > 200) {
      conn.send(errorFrame('BAD_HOST', '主机身份无效'))
      conn.close('bad host')
      return
    }
    if (frame.mode === 'pair') {
      const code = typeof frame.code === 'string' ? frame.code : ''
      if (!/^\d{6}$/.test(code)) {
        conn.send(errorFrame('BAD_PAIR_CODE', '配对码格式无效'))
        conn.close('bad pair code')
        return
      }
      if (this.pendingPairs.size >= 8) {
        conn.send(errorFrame('PAIR_BUSY', '待确认的配对请求太多，请稍后重试'))
        conn.close('pair busy')
        return
      }
      if ([...this.pendingPairs.values()].some(pending => pending.hostId === hostId)) {
        conn.send(errorFrame('PAIR_BUSY', '这台主机已有待确认的配对请求'))
        conn.close('pair duplicate')
        return
      }
      const requestId = randomId('pair-')
      const pending = {
        requestId,
        conn,
        hostId,
        hostName,
        code,
        createdAt: Date.now(),
        expiresAt: Date.now() + PAIR_TIMEOUT_MS,
        remoteAddress: conn.remoteAddress,
      }
      this.pendingPairs.set(requestId, pending)
      conn.pendingRequestId = requestId
      conn.phase = 'pair-pending'
      this.armDeadline(conn, PAIR_TIMEOUT_MS, '配对请求超时')
      conn.send({
        v: 1,
        type: 'pair_pending',
        requestId,
        hostId,
        hostName,
        code,
        peerId: this.store.state.identity.deviceId,
        peerName: this.store.state.peer.name,
        expiresAt: pending.expiresAt,
      })
      return
    }
    const grant = this.store.state.peer.grants.find(item => item.hostId === hostId)
    const secret = this.store.getHostSecret(hostId)
    if (grant === undefined || typeof secret !== 'string') {
      conn.send(errorFrame('NOT_PAIRED', '这台主机尚未与副机配对'))
      conn.close('not paired')
      return
    }
    if (typeof frame.clientNonce !== 'string' || frame.clientNonce.length < 16 || frame.clientNonce.length > 300) {
      conn.send(errorFrame('BAD_NONCE', '客户端随机数无效'))
      conn.close('bad nonce')
      return
    }
    conn.hostId = hostId
    conn.hostName = hostName
    conn.clientNonce = frame.clientNonce
    conn.grant = grant
    conn.secret = secret
    conn.serverNonce = randomBytes(24).toString('base64')
    conn.requestedCwd = typeof frame.cwd === 'string' ? frame.cwd : undefined
    conn.requestedMode = typeof frame.requestedMode === 'string' ? frame.requestedMode : undefined
    conn.requestedModel = parseModelSelection(frame.modelSelection)
    conn.phase = 'await-auth'
    this.armDeadline(conn, AUTH_TIMEOUT_MS, '认证超时')
    conn.send({
      v: 1,
      type: 'challenge',
      serverNonce: conn.serverNonce,
      peerId: this.store.state.identity.deviceId,
      peerName: this.store.state.peer.name,
    })
  }

  async handleAuth(conn, frame) {
    const peerId = this.store.state.identity.deviceId
    const expected = hostProof(conn.secret, conn.hostId, peerId, conn.clientNonce, conn.serverNonce)
    if (!equalProof(frame.proof, expected)) {
      conn.send(errorFrame('AUTH_FAILED', '主机身份验证失败'))
      conn.close('auth failed')
      return
    }
    conn.phase = 'creating'
    this.clearDeadline(conn)
    try {
      const cwd = await this.runtime.validateDirectory(conn.requestedCwd, os.homedir())
      const mode = strictestMode(conn.grant.permission, conn.requestedMode)
      const handle = await this.runtime.createExecutionAgent({ cwd, mode, model: conn.requestedModel })
      if (conn.closed) {
        await handle.dispose().catch(() => {})
        return
      }
      const tools = this.runtime.toolSchemas(handle.agent)
      if (tools.length === 0) throw new Error('副机环境预设没有可用的工具')
      const connectionId = `env-${randomUUID()}`
      const session = {
        id: connectionId,
        hostId: conn.hostId,
        hostName: conn.hostName,
        address: conn.remoteAddress,
        connectedAt: Date.now(),
        cwd,
        grantPermission: conn.grant.permission,
        permission: mode,
        status: 'connected',
        closedAt: null,
        closeReason: null,
        entries: [],
        pending: new Map(),
        questions: new Map(),
        inFlight: new Set(),
        agentHandle: handle,
        agent: handle.agent,
        wire: conn,
        toolNames: tools.map(tool => tool.name),
      }
      this.sessions.set(connectionId, session)
      conn.session = session
      conn.phase = 'ready'
      this.clearDeadline(conn)
      this._trimClosedSessions()
      const proof = peerProof(conn.secret, conn.hostId, peerId, conn.clientNonce, conn.serverNonce)
      const sent = conn.send({
        v: 1,
        type: 'welcome',
        proof,
        connectionId,
        peerId,
        peerName: this.store.state.peer.name,
        cwd,
        platform: process.platform,
        home: os.homedir(),
        permission: mode,
        grant: conn.grant.permission,
        tools,
      })
      if (!sent) {
        session.status = 'closed'
        session.closedAt = Date.now()
        session.closeReason = '无法发送欢迎帧'
        conn.close('welcome failed')
      }
    } catch (error) {
      conn.send(errorFrame('ENVIRONMENT_FAILED', errorText(error)))
      conn.close('environment failed')
    }
  }

  async _serializeContent(content) {
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }]
    const out = []
    for (const block of content) {
      if (block?.type === 'image' && block.attachment !== undefined) {
        try {
          const stored = await this.ctx.attachments.readImage(block.attachment)
          out.push({
            type: 'image',
            __coworkImage: {
              data: Buffer.from(stored.data).toString('base64'),
              mediaType: block.attachment.mediaType,
              ...(typeof block.attachment.name === 'string' ? { name: block.attachment.name } : {}),
            },
          })
        } catch (error) {
          out.push({ type: 'text', text: `[副机图片读取失败：${errorText(error)}]` })
        }
      } else {
        out.push(block)
      }
    }
    return out
  }

  async runTool(session, frame) {
    const id = String(frame.id)
    const startedAt = Date.now()
    const entry = {
      id,
      callId: typeof frame.callId === 'string' ? frame.callId : null,
      tool: String(frame.name),
      argumentsSummary: summarizeArguments(frame.arguments),
      startedAt,
      endedAt: null,
      durationMs: null,
      status: 'running',
      resultPreview: '',
      error: null,
    }
    session.entries.push(entry)
    if (session.entries.length > MAX_LOG_ENTRIES) session.entries.splice(0, session.entries.length - MAX_LOG_ENTRIES)
    const controller = new AbortController()
    session.pending.set(id, { controller, entry })
    try {
      if (!session.toolNames.includes(frame.name)) throw new Error(`副机环境不支持工具：${frame.name}`)
      const liveGrant = this.store.state.peer.grants.find(grant => grant.hostId === session.hostId)
      const targetMode = strictestMode(liveGrant?.permission ?? session.grantPermission, frame.allowedMode)
      if (targetMode !== session.permission) {
        await this.runtime.setMode(session.agent, targetMode)
        session.permission = targetMode
      }
      session.grantPermission = liveGrant?.permission ?? session.grantPermission
      const callId = `cowork-${randomId('')}`
      const batch = await this.ctx.agents.withInitiator(session.agent, () => this.ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: frame.name,
          arguments: frame.arguments,
        }],
        signal: controller.signal,
        agent: session.agent,
      }))
      const result = batch.results.find(item => item.callId === callId)?.result ?? batch.results[0]?.result
      if (result === undefined) throw new Error('副机工具没有返回结果')
      const content = await this._serializeContent(result.content)
      const wantsValue = frame.wantValue === true && !result.isError && Object.hasOwn(result, 'value')
      const text = contentText(content)
      entry.resultPreview = clip(text, 8000)
      entry.durationMs = Date.now() - startedAt
      entry.endedAt = Date.now()
      entry.status = controller.signal.aborted ? 'cancelled' : (result.isError ? 'error' : 'success')
      if (result.isError) entry.error = clip(result.error?.message ?? text, 1000)
      if (session.status === 'connected') {
        session.wire.send({
          v: 1,
          type: 'result',
          id,
          result: {
            isError: result.isError === true,
            content,
            ...(wantsValue ? { value: result.value } : {}),
            ...(result.isError && result.error !== undefined ? { error: result.error } : {}),
          },
        })
      }
    } catch (error) {
      const message = errorText(error)
      entry.status = controller.signal.aborted ? 'cancelled' : 'error'
      entry.error = clip(message, 1000)
      entry.resultPreview = clip(message, 8000)
      entry.durationMs = Date.now() - startedAt
      entry.endedAt = Date.now()
      if (session.status === 'connected') {
        session.wire.send({
          v: 1,
          type: 'result',
          id,
          result: { isError: true, content: [{ type: 'text', text: message }], error: { message } },
        })
      }
    } finally {
      session.pending.delete(id)
    }
  }

  async handleSetCwd(session, frame) {
    try {
      if (typeof frame.id !== 'string' || typeof frame.cwd !== 'string') throw new Error('无效的目录请求')
      const cwd = await this.runtime.changeDirectory(session.agent, frame.cwd)
      session.cwd = cwd
      session.wire.send({ v: 1, type: 'cwd_result', id: frame.id, ok: true, cwd })
    } catch (error) {
      if (typeof frame.id === 'string') {
        session.wire.send({ v: 1, type: 'cwd_result', id: frame.id, ok: false, error: errorText(error) })
      }
    }
  }

  handleSocketClosed(conn, reason) {
    this.clearDeadline(conn)
    this.openSockets.delete(conn)
    if (conn.pendingRequestId !== null) {
      this.pendingPairs.delete(conn.pendingRequestId)
      conn.pendingRequestId = null
    }
    const session = conn.session
    if (session === null || session.status !== 'connected') return
    session.status = 'closed'
    session.closedAt = Date.now()
    session.closeReason = reason || '连接已断开'
    for (const question of [...session.questions.values()]) question.reject(new Error('副机连接已断开，授权确认已取消'))
    session.questions.clear()
    for (const pending of session.pending.values()) {
      pending.controller.abort(new Error('副机连接已断开'))
      if (pending.entry.status === 'running') {
        pending.entry.status = 'cancelled'
        pending.entry.error = '副机连接已断开，调用已取消'
        pending.entry.endedAt = Date.now()
        pending.entry.durationMs = Math.max(0, pending.entry.endedAt - pending.entry.startedAt)
      }
    }
    void this.cleanupClosedSession(session)
  }

  async cleanupClosedSession(session) {
    try {
      await Promise.race([
        Promise.allSettled([...session.inFlight]),
        wait(5000),
      ])
      if (session.agentHandle !== null) {
        await session.agentHandle.dispose().catch(() => {})
        session.agentHandle = null
        session.agent = null
      }
    } catch { /* cleanup is best-effort after a disconnect */ }
    this._trimClosedSessions()
  }

  _trimClosedSessions() {
    const closed = [...this.sessions.values()].filter(session => session.status !== 'connected')
      .sort((left, right) => (left.closedAt ?? 0) - (right.closedAt ?? 0))
    while (closed.length > MAX_RETAINED_CLOSED_SESSIONS) {
      const old = closed.shift()
      this.sessions.delete(old.id)
    }
  }

  disconnectSession(connectionId, reason = '本地用户断开') {
    const session = this.sessions.get(String(connectionId))
    if (session === undefined || session.status !== 'connected') return false
    session.wire.close(reason)
    return true
  }

  async acceptPairing(requestId, permission) {
    if (!isMode(permission)) throw new Error('权限模式无效')
    const pending = this.pendingPairs.get(String(requestId))
    if (pending === undefined) throw new Error('这个配对请求已不存在或已过期')
    const secret = makeSecret()
    await this.store.setHostSecret(pending.hostId, secret)
    await this.store.mutate((state) => {
      const existing = state.peer.grants.find(grant => grant.hostId === pending.hostId)
      if (existing !== undefined) {
        existing.hostName = pending.hostName
        existing.permission = permission
        existing.createdAt = Date.now()
      } else {
        state.peer.grants.push({
          hostId: pending.hostId,
          hostName: pending.hostName,
          permission,
          createdAt: Date.now(),
        })
      }
    })
    this.pendingPairs.delete(pending.requestId)
    pending.conn.pendingRequestId = null
    this.clearDeadline(pending.conn)
    pending.conn.phase = 'pair-done'
    const sent = pending.conn.send({
      v: 1,
      type: 'pair_accept',
      hostId: pending.hostId,
      peerId: this.store.state.identity.deviceId,
      peerName: this.store.state.peer.name,
      secret,
      permission,
    })
    setTimeout(() => { try { pending.conn.close('配对完成') } catch { /* gone */ } }, 100).unref?.()
    if (!sent) throw new Error('配对已确认，但无法把结果发送给主机；请让主机重试')
    return { ok: true, hostId: pending.hostId, hostName: pending.hostName, permission }
  }

  rejectPairing(requestId) {
    const pending = this.pendingPairs.get(String(requestId))
    if (pending === undefined) return false
    this.pendingPairs.delete(pending.requestId)
    pending.conn.pendingRequestId = null
    pending.conn.send({
      v: 1,
      type: 'pair_reject',
      hostId: pending.hostId,
      reason: '副机用户拒绝了配对',
    })
    pending.conn.close('pair rejected')
    return true
  }

  async updateGrant(hostId, permission) {
    if (!isMode(permission)) throw new Error('权限模式无效')
    await this.store.mutate((state) => {
      const grant = state.peer.grants.find(item => item.hostId === hostId)
      if (grant === undefined) throw new Error('已授权主机不存在')
      grant.permission = permission
    })
    for (const session of this.sessions.values()) {
      if (session.hostId !== hostId || session.status !== 'connected') continue
      session.grantPermission = permission
      session.wire.send({ v: 1, type: 'grant', permission })
    }
  }

  async revokeGrant(hostId) {
    for (const session of this.sessions.values()) {
      if (session.hostId === hostId && session.status === 'connected') {
        session.closeReason = '副机撤销了这台主机的授权'
        session.wire.close(session.closeReason)
      }
    }
    await this.store.removeHostSecret(hostId)
    await this.store.mutate((state) => {
      state.peer.grants = state.peer.grants.filter(grant => grant.hostId !== hostId)
    })
  }

  stateView() {
    const pending = [...this.pendingPairs.values()].map(pair => ({
      requestId: pair.requestId,
      hostId: pair.hostId,
      hostName: pair.hostName,
      code: pair.code,
      address: pair.remoteAddress,
      createdAt: pair.createdAt,
      expiresAt: pair.expiresAt,
    }))
    const grants = this.store.state.peer.grants.map(grant => ({
      hostId: grant.hostId,
      hostName: grant.hostName,
      permission: grant.permission,
      permissionLabel: MODE_LABEL[grant.permission],
      createdAt: grant.createdAt,
      online: [...this.sessions.values()].filter(session => session.hostId === grant.hostId && session.status === 'connected').length,
    }))
    const address = this.server?.address?.()
    return {
      name: this.store.state.peer.name,
      enabled: this.store.state.peer.enabled,
      listenHost: this.store.state.peer.listenHost,
      port: this.store.state.peer.port,
      listening: this.listening,
      actualAddress: address !== null && typeof address === 'object' ? address.address : null,
      actualPort: this.actualPort,
      error: this.listenerError,
      addresses: this.listAddresses(),
      pending,
      grants,
      activeCount: this.activeSessions.length,
    }
  }

  sessionsView() {
    return [...this.sessions.values()]
      .sort((left, right) => {
        if ((left.status === 'connected') !== (right.status === 'connected')) return left.status === 'connected' ? -1 : 1
        return (right.connectedAt ?? 0) - (left.connectedAt ?? 0)
      })
      .map(session => ({
        id: session.id,
        hostId: session.hostId,
        hostName: session.hostName,
        address: session.address,
        connectedAt: session.connectedAt,
        closedAt: session.closedAt,
        closeReason: session.closeReason,
        cwd: session.cwd,
        permission: session.permission,
        permissionLabel: MODE_LABEL[session.permission],
        grantPermission: session.grantPermission,
        grantPermissionLabel: MODE_LABEL[session.grantPermission],
        status: session.status,
        tools: [...(session.toolNames ?? [])],
        entries: session.entries.map(entry => ({ ...entry })),
      }))
  }

  async stop() {
    if (this.unsubscribeQuestions !== null) {
      try { this.unsubscribeQuestions() } catch { /* already gone */ }
      this.unsubscribeQuestions = null
    }
    for (const session of this.activeSessions) this.disconnectSession(session.id, '协同工作插件卸载')
    for (const pending of [...this.pendingPairs.values()]) {
      try { pending.conn.close('协同工作插件卸载') } catch { /* gone */ }
    }
    this.pendingPairs.clear()
    for (const conn of [...this.openSockets]) {
      try { conn.close('协同工作插件卸载') } catch { /* gone */ }
    }
    const works = []
    for (const session of this.sessions.values()) {
      if (session.agentHandle !== null) {
        works.push(Promise.allSettled([...session.inFlight]).then(async () => {
          if (session.agentHandle !== null) {
            await session.agentHandle.dispose().catch(() => {})
            session.agentHandle = null
            session.agent = null
          }
        }))
      }
    }
    await Promise.race([Promise.allSettled(works), wait(5000)])
    this.sessions.clear()
    await this.stopListener(false)
  }
}
