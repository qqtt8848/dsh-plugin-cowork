/**
 * 协同工作 — Host 半边。
 *
 * 同一个主机 DSH Agent/Session；连接副机后，仅在显式切换环境时把当前会话的
 * 文件、搜索与 PowerShell 工具临时换成副机环境。副机侧只建一个工具型执行
 * 作用域（专用环境预设），不调用 LLM，不创建对话界面。
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { CoworkStore, DEFAULT_PORT } from './lib/store.js'
import { EnvironmentRuntime } from './lib/runtime.js'
import { HostManager } from './lib/host.js'
import { PeerManager } from './lib/peer.js'
import { environmentTools } from './lib/environment-tools.js'
import { errorText, isMode } from './lib/common.js'

export const name = 'cowork'
export const inject = [
  'tools', 'webServer', 'agents', 'agentPresets', 'permissionPresets',
  'approval', 'workingDirectory', 'sandboxPolicy', 'credentials', 'attachments', 'systemPrompt',
]

const ROUTE_STATE = '/local/cowork/state'
const ROUTE_SESSIONS = '/local/cowork/sessions'
const ROUTE_HOST = '/local/cowork/host'
const ROUTE_ACTION = '/local/cowork/action'

function replyJson(response, status, value) {
  const text = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  response.end(text)
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let text = ''
    let settled = false
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      if (settled) return
      text += chunk
      if (text.length > 1048576) {
        settled = true
        reject(new Error('请求体过大'))
      }
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      if (text.trim() === '') {
        resolve({})
        return
      }
      try { resolve(JSON.parse(text)) } catch { reject(new Error('请求体不是合法 JSON')) }
    })
    request.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

function deviceFields(body, base) {
  const name = String(body.name ?? base?.name ?? '').trim().replace(/\s+/g, ' ')
  if (name === '' || name.length > 80) throw new Error('设备名称必须是 1–80 个字符')
  const address = String(body.address ?? base?.address ?? '').trim()
  if (address === '' || address.length > 255 || /\s/.test(address)) throw new Error('请填写有效的 IP 地址或主机名')
  const port = Number(body.port ?? base?.port ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1–65535 的整数')
  const permission = String(body.permission ?? base?.permission ?? 'workspace-write')
  if (!isMode(permission)) throw new Error('权限模式无效')
  const defaultCwd = String(body.defaultCwd ?? base?.defaultCwd ?? '').trim()
  if (defaultCwd !== '' && !path.win32.isAbsolute(defaultCwd)) throw new Error('默认工作目录必须是副机上的绝对路径')
  return { name, address, port, permission, defaultCwd }
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    address: device.address,
    port: device.port,
    permission: device.permission,
    defaultCwd: device.defaultCwd,
    peerId: device.peerId ?? null,
    peerName: device.peerName ?? null,
    createdAt: device.createdAt,
    updatedAt: device.updatedAt,
  }
}

export function apply(ctx) {
  const store = new CoworkStore(ctx)
  const runtime = new EnvironmentRuntime(ctx)
  const host = new HostManager(ctx, store, runtime)
  const peer = new PeerManager(ctx, store, runtime)

  let disposed = false
  let ready
  const boot = (async () => {
    await store.init()
    if (disposed) return
    await runtime.init()
    if (disposed) return
    host.start()
    if (disposed) return
    await peer.init()
  })()
  ready = boot.catch((error) => {
    ctx.logger?.warn?.('cowork: initialization failed: %s', errorText(error))
    throw error
  })
  ready.catch(() => {})

  ctx.effect(() => async () => {
    disposed = true
    try { await ready } catch { /* init failure already logged */ }
    try { await host.stop() } catch (error) { ctx.logger?.warn?.('cowork: host cleanup: %s', errorText(error)) }
    try { await peer.stop() } catch (error) { ctx.logger?.warn?.('cowork: peer cleanup: %s', errorText(error)) }
    try { await runtime.dispose() } catch (error) { ctx.logger?.warn?.('cowork: preset cleanup: %s', errorText(error)) }
  }, 'cowork: lifecycle')

  for (const tool of environmentTools(host)) {
    ctx.effect(() => ctx.tools.register(tool), `cowork.tool.${tool.name}`)
  }

  function connectedSessionsForDevice(deviceId) {
    const out = []
    for (const session of host.sessions.values()) {
      for (const connection of session.connections.values()) {
        if (connection.deviceId === deviceId && connection.status === 'connected') {
          out.push({ sessionId: session.id, environmentId: connection.id })
        }
      }
    }
    return out
  }

  function stateView() {
    const devices = store.state.devices.map(device => ({
      ...publicDevice(device),
      permissionLabel: { 'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限' }[device.permission],
      paired: typeof store.getDeviceSecret(device.id) === 'string',
      connectedSessions: connectedSessionsForDevice(device.id),
      pairing: host.pairingView(device.id),
      lastError: host.deviceErrors.get(device.id) ?? null,
    }))
    return {
      ok: true,
      revision: Date.now(),
      identity: { deviceId: store.state.identity.deviceId },
      devices,
      hostSessions: host.sessionsSummary(),
      peer: peer.stateView(),
    }
  }

  function sessionsView() {
    return {
      ok: true,
      revision: Date.now(),
      sessions: peer.sessionsView(),
      activeCount: peer.activeSessions.length,
      name: store.state.peer.name,
      enabled: store.state.peer.enabled,
      listening: peer.listening,
    }
  }

  async function doAction(body) {
    if (body === null || typeof body !== 'object') throw new Error('请求体必须是对象')
    const action = String(body.action ?? '')
    switch (action) {
      case 'device.add': {
        const input = deviceFields(body, null)
        if (store.state.devices.some(device => device.name.toLowerCase() === input.name.toLowerCase())) {
          throw new Error(`设备名称已存在：${input.name}`)
        }
        const device = {
          id: randomUUID(),
          ...input,
          peerId: null,
          peerName: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        await store.mutate((state) => { state.devices.push(device) })
        return { device: publicDevice(device) }
      }
      case 'device.update': {
        const id = String(body.id ?? '')
        const existing = store.state.devices.find(device => device.id === id)
        if (existing === undefined) throw new Error('设备不存在')
        const input = deviceFields(body, existing)
        if (store.state.devices.some(device => device.id !== id && device.name.toLowerCase() === input.name.toLowerCase())) {
          throw new Error(`设备名称已存在：${input.name}`)
        }
        const permissionChanged = input.permission !== existing.permission
        await store.mutate((state) => {
          const device = state.devices.find(item => item.id === id)
          if (device === undefined) throw new Error('设备不存在')
          Object.assign(device, input, { updatedAt: Date.now() })
        })
        if (permissionChanged) host.updateDevicePermission(id, input.permission)
        host.deviceErrors.delete(id)
        return { ok: true }
      }
      case 'device.delete': {
        await host.deleteDevice(String(body.id ?? ''))
        return { ok: true }
      }
      case 'device.connect': {
        const sessionId = String(body.sessionId ?? '')
        const result = await host.connectDeviceForSessionId(sessionId, String(body.deviceId ?? ''), typeof body.cwd === 'string' ? body.cwd : undefined)
        return result
      }
      case 'device.disconnect': {
        return { count: await host.disconnectEverywhere(String(body.deviceId ?? '')) }
      }
      case 'device.pair.start': {
        const pairing = await host.startPairing(String(body.deviceId ?? ''))
        return { pairing }
      }
      case 'device.pair.cancel': {
        host.cancelPairing(String(body.deviceId ?? ''))
        return { ok: true }
      }
      case 'device.test': {
        const result = await host.testDevice(String(body.deviceId ?? ''))
        return result
      }
      case 'host.connect': {
        const result = await host.connectDeviceForSessionId(String(body.sessionId ?? ''), String(body.deviceId ?? ''), typeof body.cwd === 'string' ? body.cwd : undefined)
        return result
      }
      case 'host.connectAndSwitch': {
        const session = host.sessions.get(String(body.sessionId ?? ''))
        if (session === undefined) throw new Error('目标会话当前不在运行')
        return await host.connectDeviceAndSwitch(session.agent, String(body.deviceId ?? ''), typeof body.cwd === 'string' ? body.cwd : undefined)
      }
      case 'host.switch': {
        const session = host.sessions.get(String(body.sessionId ?? ''))
        if (session === undefined) throw new Error('目标会话当前不在运行')
        const result = await host.switchEnvironment(session.agent, String(body.environment ?? 'local'), typeof body.cwd === 'string' ? body.cwd : undefined)
        return result
      }
      case 'host.disconnect': {
        const session = host.sessions.get(String(body.sessionId ?? ''))
        if (session === undefined) throw new Error('目标会话当前不在运行')
        return await host.disconnectDevice(session.agent, body.environment)
      }
      case 'peer.configure': {
        await peer.configure({
          name: body.name,
          enabled: body.enabled,
          listenHost: body.listenHost,
          port: body.port,
        })
        return { ok: true }
      }
      case 'peer.pair.respond': {
        const requestId = String(body.requestId ?? '')
        if (body.accept === true) {
          return await peer.acceptPairing(requestId, String(body.permission ?? 'workspace-write'))
        }
        if (!peer.rejectPairing(requestId)) throw new Error('这个配对请求已不存在或已过期')
        return { ok: true, rejected: true }
      }
      case 'peer.grant.update': {
        await peer.updateGrant(String(body.hostId ?? ''), String(body.permission ?? ''))
        return { ok: true }
      }
      case 'peer.grant.revoke': {
        await peer.revokeGrant(String(body.hostId ?? ''))
        return { ok: true }
      }
      case 'peer.session.disconnect': {
        const disconnected = peer.disconnectSession(String(body.id ?? ''), '本地用户断开')
        return { ok: true, disconnected }
      }
      default:
        throw new Error(`未知操作：${action}`)
    }
  }

  function route(handler) {
    return (request, response) => {
      void (async () => {
        try {
          await ready
          await handler(request, response)
        } catch (error) {
          replyJson(response, 200, { ok: false, error: errorText(error) })
        }
      })()
    }
  }

  const registrations = [
    [ROUTE_STATE, route(async (request, response) => {
      replyJson(response, 200, stateView())
    })],
    [ROUTE_SESSIONS, route(async (request, response) => {
      replyJson(response, 200, sessionsView())
    })],
    [ROUTE_HOST, route(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      replyJson(response, 200, host.hostBarView(url.searchParams.get('sessionId') ?? ''))
    })],
    [ROUTE_ACTION, route(async (request, response) => {
      if (String(request.method ?? 'GET').toUpperCase() !== 'POST') {
        replyJson(response, 405, { ok: false, error: 'POST required' })
        return
      }
      let body
      try { body = await readJsonBody(request) } catch (error) {
        replyJson(response, 200, { ok: false, error: errorText(error) })
        return
      }
      try {
        const result = await doAction(body)
        replyJson(response, 200, { ok: true, result })
      } catch (error) {
        replyJson(response, 200, { ok: false, error: errorText(error) })
      }
    })],
  ]
  for (const [routePath, handler] of registrations) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: routePath,
      handler,
    }, `cowork: ${routePath}`), `cowork.route.${routePath}`)
  }
}
