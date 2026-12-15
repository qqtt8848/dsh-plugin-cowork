/** Shared helpers for the cowork bundle. Node built-ins only. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'

export const MODE_RANK = Object.freeze({
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
})

export const MODE_LABEL = Object.freeze({
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
})

export function isMode(value) {
  return typeof value === 'string' && Object.hasOwn(MODE_RANK, value)
}

/** Return the strictest of the supplied modes; missing values are ignored. */
export function strictestMode(...modes) {
  let winner
  for (const mode of modes) {
    if (mode === undefined || mode === null || mode === '') continue
    if (!isMode(mode)) return 'read-only'
    if (winner === undefined || MODE_RANK[mode] < MODE_RANK[winner]) winner = mode
  }
  return winner ?? 'read-only'
}

export function clip(value, limit = 4000) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）` : text
}

export function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function errorText(error) {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try { return JSON.stringify(error) } catch { return String(error) }
}

export function contentText(content) {
  if (!Array.isArray(content)) return String(content ?? '')
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[图片结果]')
    else if (block.type === 'file') parts.push('[文件附件]')
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(`[工具调用 ${block.name ?? ''}]`)
    else parts.push(`[${String(block.type ?? '内容')}]`)
  }
  return parts.join('\n')
}

export function summarizeArguments(raw) {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { value = raw }
  }
  let text
  try { text = JSON.stringify(value) } catch { text = String(value) }
  return clip(text, 1000)
}

/** Compare two base64 HMACs without throwing on malformed input. */
export function equalProof(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  let a
  let b
  try {
    a = Buffer.from(left, 'base64')
    b = Buffer.from(right, 'base64')
  } catch {
    return false
  }
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

export function makeHmac(secretBase64, parts) {
  const secret = Buffer.from(String(secretBase64 ?? ''), 'base64')
  return createHmac('sha256', secret).update(parts.join('\n')).digest('base64')
}

export function makeSecret() {
  return randomBytes(32).toString('base64')
}

export function randomId(prefix = '') {
  return `${prefix}${randomBytes(8).toString('hex')}`
}

export function normaliseAddress(address) {
  if (typeof address !== 'string') return ''
  return address.startsWith('::ffff:') ? address.slice(7) : address
}

/** A line-delimited JSON socket. Callbacks are assigned after attach, before data arrives. */
export function attachLineSocket(socket, maxFrameBytes = 32 * 1024 * 1024) {
  const api = {
    socket,
    closed: false,
    closeReason: null,
    lastError: null,
    remoteAddress: normaliseAddress(socket.remoteAddress),
    onFrame: null,
    onClose: null,
    _closingReason: null,
  }
  const decoder = new StringDecoder('utf8')
  let buffer = ''

  function finish(reason) {
    if (api.closed) return
    api.closed = true
    api.closeReason = reason ?? api._closingReason ?? api.lastError ?? 'closed'
    try { api.onClose?.(api.closeReason) } catch { /* teardown must not throw */ }
  }

  api.send = (frame) => {
    if (api.closed || socket.destroyed || !socket.writable) return false
    let text
    try { text = JSON.stringify(frame) + '\n' } catch { return false }
    if (Buffer.byteLength(text) > maxFrameBytes) return false
    try {
      socket.write(text)
      return true
    } catch (error) {
      api.lastError = errorText(error)
      api.destroy('write failed')
      return false
    }
  }

  api.close = (reason = 'closed') => {
    if (api.closed || api._closingReason !== null) return
    api._closingReason = reason
    try { socket.end() } catch { /* already gone */ }
  }

  api.destroy = (reason = 'closed') => {
    if (api.closed) return
    api._closingReason = reason
    try { socket.destroy() } catch { /* already gone */ }
  }

  socket.setNoDelay?.(true)
  socket.setKeepAlive?.(true, 30000)
  socket.on('data', (chunk) => {
    buffer += decoder.write(chunk)
    if (Buffer.byteLength(buffer) > maxFrameBytes) {
      api.destroy('frame too large')
      return
    }
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim() === '') continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        api.destroy('invalid JSON frame')
        return
      }
      try {
        const pending = api.onFrame?.(frame)
        if (pending !== undefined && typeof pending.then === 'function') {
          pending.catch((error) => {
            api.lastError = errorText(error)
            api.destroy('frame handler failed')
          })
        }
      } catch (error) {
        api.lastError = errorText(error)
        api.destroy('frame handler failed')
        return
      }
    }
  })
  socket.on('error', (error) => { api.lastError = errorText(error) })
  socket.on('close', () => finish())
  socket.on('end', () => {
    if (!api.closed) finish(api._closingReason ?? 'peer ended connection')
  })
  return api
}

export function connectTcp({ host, port, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.createConnection({ host, port })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`连接 ${host}:${port} 超时`))
    }, timeoutMs)
    timer.unref?.()
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners('error')
      resolve(attachLineSocket(socket))
    })
    socket.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
}

export function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function jsonClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}
