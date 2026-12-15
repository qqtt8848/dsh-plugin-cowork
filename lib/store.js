/** Public preferences and DSH-owned credential records for the cowork plugin. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isMode } from './common.js'

export const DEFAULT_PORT = 17888
const SECRET_KEY = 'cowork/secrets'

function defaultState() {
  const host = os.hostname()
  return {
    version: 1,
    identity: { deviceId: randomUUID() },
    devices: [],
    peer: {
      name: host,
      enabled: false,
      listenHost: '0.0.0.0',
      port: DEFAULT_PORT,
      grants: [],
    },
  }
}

function normalizePort(value) {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT
}

function normalizeState(raw) {
  const defaults = defaultState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return defaults
  const state = {
    version: 1,
    identity: {
      deviceId: typeof raw.identity?.deviceId === 'string' && raw.identity.deviceId.length <= 200
        ? raw.identity.deviceId
        : defaults.identity.deviceId,
    },
    devices: [],
    peer: {
      name: typeof raw.peer?.name === 'string' && raw.peer.name.trim() !== ''
        ? raw.peer.name.trim().slice(0, 120)
        : defaults.peer.name,
      enabled: raw.peer?.enabled === true,
      listenHost: typeof raw.peer?.listenHost === 'string' && raw.peer.listenHost.trim() !== ''
        ? raw.peer.listenHost.trim().slice(0, 200)
        : defaults.peer.listenHost,
      port: normalizePort(raw.peer?.port),
      grants: [],
    },
  }
  const seen = new Set()
  for (const rawDevice of Array.isArray(raw.devices) ? raw.devices : []) {
    if (rawDevice === null || typeof rawDevice !== 'object') continue
    const id = typeof rawDevice.id === 'string' && rawDevice.id.length <= 200 ? rawDevice.id : randomUUID()
    if (seen.has(id)) continue
    seen.add(id)
    const permission = isMode(rawDevice.permission) ? rawDevice.permission : 'workspace-write'
    state.devices.push({
      id,
      name: typeof rawDevice.name === 'string' && rawDevice.name.trim() !== '' ? rawDevice.name.trim() : '未命名设备',
      address: typeof rawDevice.address === 'string' ? rawDevice.address.trim() : '',
      port: normalizePort(rawDevice.port),
      permission,
      defaultCwd: typeof rawDevice.defaultCwd === 'string' ? rawDevice.defaultCwd.trim() : '',
      peerId: typeof rawDevice.peerId === 'string' ? rawDevice.peerId : null,
      peerName: typeof rawDevice.peerName === 'string' ? rawDevice.peerName : null,
      createdAt: Number.isFinite(rawDevice.createdAt) ? rawDevice.createdAt : Date.now(),
      updatedAt: Number.isFinite(rawDevice.updatedAt) ? rawDevice.updatedAt : Date.now(),
    })
  }
  const grantSeen = new Set()
  for (const grant of Array.isArray(raw.peer?.grants) ? raw.peer.grants : []) {
    if (grant === null || typeof grant !== 'object' || typeof grant.hostId !== 'string' || grantSeen.has(grant.hostId)) continue
    grantSeen.add(grant.hostId)
    state.peer.grants.push({
      hostId: grant.hostId,
      hostName: typeof grant.hostName === 'string' ? grant.hostName : '未知主机',
      permission: isMode(grant.permission) ? grant.permission : 'read-only',
      createdAt: Number.isFinite(grant.createdAt) ? grant.createdAt : Date.now(),
    })
  }
  return state
}

function normalizeSecrets(raw) {
  const out = { version: 1, deviceSecrets: {}, hostSecrets: {} }
  if (raw === null || typeof raw !== 'object') return out
  for (const key of ['deviceSecrets', 'hostSecrets']) {
    if (raw[key] !== null && typeof raw[key] === 'object' && !Array.isArray(raw[key])) {
      for (const [id, secret] of Object.entries(raw[key])) {
        if (typeof secret === 'string' && secret.length > 0) out[key][id] = secret
      }
    }
  }
  return out
}

export class CoworkStore {
  constructor(ctx) {
    this.ctx = ctx
    this.dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
      ? path.resolve(process.env.DSH_HOME)
      : path.join(os.homedir(), '.dsh')
    this.dir = path.join(this.dshHome, 'cowork')
    this.file = path.join(this.dir, 'state.json')
    this.state = null
    this.secrets = null
    this._tail = Promise.resolve()
  }

  async init() {
    await mkdir(this.dir, { recursive: true })
    let raw = null
    try {
      raw = JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') this.ctx.logger?.warn?.('cowork: state.json unreadable, starting with defaults: %s', typeof error?.message === 'string' ? error.message : String(error))
    }
    this.state = normalizeState(raw)
    let secrets = null
    try {
      const record = await this.ctx.credentials.readRecord(SECRET_KEY)
      if (record?.kind === 'grant') secrets = normalizeSecrets(record.payload)
    } catch (error) {
      this.ctx.logger?.warn?.('cowork: secret record unreadable: %s', typeof error?.message === 'string' ? error.message : String(error))
    }
    this.secrets = secrets ?? { version: 1, deviceSecrets: {}, hostSecrets: {} }
    await this.saveState()
    return this
  }

  async saveState() {
    const text = JSON.stringify(this.state, null, 2) + '\n'
    const temp = `${this.file}.tmp`
    await writeFile(temp, text, { encoding: 'utf8' })
    await rename(temp, this.file)
  }

  _serial(operation) {
    const run = this._tail.then(operation, operation)
    this._tail = run.then(() => undefined, () => undefined)
    return run
  }

  /** Serialised public-state mutation. The callback must validate before mutating. */
  mutate(operation) {
    return this._serial(async () => {
      const before = JSON.stringify(this.state)
      try {
        const result = await operation(this.state)
        await this.saveState()
        return result
      } catch (error) {
        try { this.state = JSON.parse(before) } catch { /* keep current */ }
        throw error
      }
    })
  }

  getDeviceSecret(id) {
    return this.secrets?.deviceSecrets?.[id]
  }

  getHostSecret(hostId) {
    return this.secrets?.hostSecrets?.[hostId]
  }

  async _modifySecretMap(kind, mutate) {
    const operation = async (current) => {
      const record = current ?? { version: 1, deviceSecrets: {}, hostSecrets: {} }
      const copy = normalizeSecrets(record.payload ?? record)
      const result = await mutate(copy)
      if (result === false) return current
      return { kind: 'grant', payload: copy }
    }
    const next = await this.ctx.credentials.modifyRecord(SECRET_KEY, operation)
    this.secrets = normalizeSecrets(next?.payload)
    return this.secrets
  }

  setDeviceSecret(id, secret) {
    return this._modifySecretMap('deviceSecrets', (map) => {
      map.deviceSecrets[id] = secret
    })
  }

  removeDeviceSecret(id) {
    return this._modifySecretMap('deviceSecrets', (map) => {
      if (!Object.hasOwn(map.deviceSecrets, id)) return false
      delete map.deviceSecrets[id]
    })
  }

  setHostSecret(hostId, secret) {
    return this._modifySecretMap('hostSecrets', (map) => {
      map.hostSecrets[hostId] = secret
    })
  }

  removeHostSecret(hostId) {
    return this._modifySecretMap('hostSecrets', (map) => {
      if (!Object.hasOwn(map.hostSecrets, hostId)) return false
      delete map.hostSecrets[hostId]
    })
  }
}
