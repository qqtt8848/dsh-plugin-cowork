window.__ModuleLoader__.load({
  id: 'dsh-plugin-cowork',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const STATE_ROUTE = '/local/cowork/state'
    const SESSIONS_ROUTE = '/local/cowork/sessions'
    const ACTION_ROUTE = '/local/cowork/action'
    const HOST_ROUTE = '/local/cowork/host'

    const PERMISSIONS = [
      ['read-only', '仅可查看'],
      ['workspace-write', '工作区内修改'],
      ['danger-full-access', '完全权限'],
    ]
    const PERMISSION_NAME = Object.fromEntries(PERMISSIONS)

    /* ------------------------------------------------------------------ styles */
    const pageStyle = {
      display: 'flex', flexDirection: 'column', gap: '16px',
      padding: '24px 28px 48px', boxSizing: 'border-box', width: '100%', maxWidth: '1080px',
      color: 'var(--dsw-alias-label-primary, #e6e6e6)',
    }
    const headingStyle = { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 600 }
    const subheadingStyle = { margin: 0, fontSize: '14px', lineHeight: '20px', fontWeight: 600 }
    const descStyle = { margin: '4px 0 0', fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)' }
    const metaStyle = { fontSize: '11px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #7a7a7a)', wordBreak: 'break-word' }
    const smallStyle = { fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)' }
    const sectionStyle = { display: 'flex', flexDirection: 'column', gap: '10px' }
    const sectionHeadStyle = { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }
    const cardStyle = {
      padding: '14px 16px', borderRadius: '12px', boxSizing: 'border-box',
      border: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
      background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      display: 'flex', flexDirection: 'column', gap: '10px',
    }
    const listStyle = { display: 'flex', flexDirection: 'column', gap: '10px' }
    const rowBetweenStyle = { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }
    const actionsStyle = { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }
    const buttonStyle = {
      appearance: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
      background: 'transparent', color: 'var(--dsw-alias-label-secondary, #9a9a9a)',
      borderRadius: '8px', minHeight: '28px', padding: '0 10px', fontSize: '12px', lineHeight: '18px',
      cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
    }
    const primaryButtonStyle = {
      ...buttonStyle, border: '1px solid transparent', backgroundColor: '#4d6bfe', color: '#ffffff', fontWeight: 500,
    }
    const dangerButtonStyle = {
      ...buttonStyle, border: '1px solid var(--dsw-alias-state-error-primary, #e5484d)',
      color: 'var(--dsw-alias-state-error-primary, #e5484d)',
    }
    const inputStyle = {
      height: '30px', boxSizing: 'border-box', padding: '0 9px', borderRadius: '7px', fontFamily: 'inherit',
      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
      background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      color: 'var(--dsw-alias-label-primary, #e6e6e6)', fontSize: '12px', minWidth: 0,
    }
    const fieldStyle = { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '150px' }
    const fieldLabelStyle = { fontSize: '11px', lineHeight: '17px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)' }
    const formGridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }
    const noticeBase = {
      padding: '9px 12px', borderRadius: '9px', fontSize: '12px', lineHeight: '19px',
      border: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
    }
    const noticeOk = { ...noticeBase, borderColor: 'var(--dsw-alias-state-success-primary, #3ba55c)', color: 'var(--dsw-alias-state-success-primary, #3ba55c)' }
    const noticeError = { ...noticeBase, borderColor: 'var(--dsw-alias-state-error-primary, #e5484d)', color: 'var(--dsw-alias-state-error-primary, #e5484d)' }
    const badgeStyle = {
      display: 'inline-flex', alignItems: 'center', height: '20px', padding: '0 7px', borderRadius: '999px',
      border: '0.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.3))', fontSize: '11px', lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary, #9a9a9a)', whiteSpace: 'nowrap',
    }
    const preStyle = {
      margin: 0, padding: '9px 10px', borderRadius: '8px', overflowX: 'auto', whiteSpace: 'pre-wrap',
      wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: '11px', lineHeight: '17px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)',
      background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
    }

    function errorText(error) {
      return error && typeof error.message === 'string' ? error.message : String(error)
    }

    function fmtTime(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      try {
        return new Date(value).toLocaleString('zh-CN', {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        })
      } catch { return String(value) }
    }

    function clipText(value, length) {
      const text = String(value ?? '')
      return text.length > length ? `${text.slice(0, length)}…` : text
    }

    async function postAction(action, fields) {
      const response = await fetch(ACTION_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action, ...(fields ?? {}) }),
      })
      let payload
      try { payload = await response.json() } catch { throw new Error(`HTTP ${response.status}`) }
      if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
        throw new Error(payload?.error ?? `HTTP ${response.status}`)
      }
      return payload.result
    }

    function useApi(path, intervalMs) {
      const [snapshot, setSnapshot] = useState({ data: null, error: null, loading: true })
      const alive = useRef(true)
      const sequence = useRef(0)
      const load = useCallback(async () => {
        if (typeof path !== 'string' || path === '') return
        const mine = ++sequence.current
        try {
          const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin' })
          let payload
          try { payload = await response.json() } catch { throw new Error(`HTTP ${response.status}`) }
          if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
            throw new Error(payload?.error ?? `HTTP ${response.status}`)
          }
          if (alive.current && mine === sequence.current) {
            setSnapshot({ data: payload, error: null, loading: false })
          }
        } catch (error) {
          if (alive.current && mine === sequence.current) {
            setSnapshot(previous => ({ ...previous, error: errorText(error), loading: false }))
          }
        }
      }, [path])
      useEffect(() => {
        alive.current = true
        void load()
        const timer = setInterval(() => { void load() }, intervalMs)
        return () => { alive.current = false; clearInterval(timer) }
      }, [load, intervalMs])
      return { ...snapshot, reload: load }
    }

    function Button({ children, kind, style, ...rest }) {
      const base = kind === 'primary' ? primaryButtonStyle : (kind === 'danger' ? dangerButtonStyle : buttonStyle)
      return h('button', { type: 'button', ...rest, style: { ...base, ...style } }, children)
    }

    function Badge({ tone, children }) {
      const color = tone === 'ok' ? 'var(--dsw-alias-state-success-primary, #3ba55c)'
        : (tone === 'error' ? 'var(--dsw-alias-state-error-primary, #e5484d)'
          : (tone === 'accent' ? '#4d6bfe' : undefined))
      return h('span', { style: { ...badgeStyle, ...(color ? { color, borderColor: color } : {}) } }, children)
    }

    function Field({ label, hint, children }) {
      return h('label', { style: fieldStyle }, [
        h('span', { key: 'label', style: fieldLabelStyle }, label),
        children,
        hint ? h('span', { key: 'hint', style: metaStyle }, hint) : null,
      ])
    }

    function Section({ title, description, actions, children }) {
      return h('section', { style: sectionStyle }, [
        h('div', { key: 'head', style: sectionHeadStyle }, [
          h('div', { key: 'text' }, [
            h('h3', { key: 'title', style: subheadingStyle }, title),
            description ? h('p', { key: 'desc', style: descStyle }, description) : null,
          ]),
          actions ? h('div', { key: 'actions', style: actionsStyle }, actions) : null,
        ]),
        children,
      ])
    }

    /* --------------------------------------------------------------- Settings */

    function DeviceEditor({ mode, draft, onChange, onSave, onCancel, busy }) {
      const field = (key, label, type, extra) => h(Field, {
        label,
        key,
        hint: key === 'defaultCwd' ? '留空则用副机用户主目录。必须是副机上的绝对路径。' : undefined,
      }, h('input', {
        type: type ?? 'text', value: draft[key] ?? '',
        onChange: event => onChange(key, event.target.value),
        style: inputStyle,
        ...extra,
      }))
      return h('div', { style: { ...cardStyle, borderColor: '#4d6bfe' } }, [
        h('div', { key: 'title', style: subheadingStyle }, mode === 'add' ? '添加信任设备' : '编辑信任设备'),
        h('div', { key: 'grid', style: formGridStyle }, [
          field('name', '名称（唯一）'),
          field('address', 'IP 地址 / 主机名'),
          field('port', '端口', 'number', { min: 1, max: 65535 }),
          h(Field, { key: 'permission', label: '权限' }, h('select', {
            style: inputStyle, value: draft.permission,
            onChange: event => onChange('permission', event.target.value),
          }, PERMISSIONS.map(([value, label]) => h('option', { key: value, value }, label)))),
          field('defaultCwd', '默认工作目录（可选）'),
        ]),
        h('div', { key: 'actions', style: actionsStyle }, [
          h(Button, { key: 'save', kind: 'primary', disabled: busy, onClick: onSave }, '保存'),
          h(Button, { key: 'cancel', disabled: busy, onClick: onCancel }, '取消'),
        ]),
      ])
    }

    function SettingsPage() {
      const poll = useApi(STATE_ROUTE, 1500)
      const data = poll.data
      const [notice, setNotice] = useState(null)
      const [busyKey, setBusyKey] = useState(null)
      const [editor, setEditor] = useState(null)
      const [peerDraft, setPeerDraft] = useState(null)
      const [requestPermission, setRequestPermission] = useState({})

      const act = async (key, action, fields, successText) => {
        setBusyKey(key)
        setNotice(null)
        try {
          await postAction(action, fields)
          setNotice({ kind: 'ok', text: successText ?? '已完成' })
          await poll.reload()
          return true
        } catch (error) {
          setNotice({ kind: 'error', text: `${successText ? successText + '失败：' : ''}${errorText(error)}` })
          return false
        } finally {
          setBusyKey(null)
        }
      }

      const busy = busyKey !== null
      if (data === null) {
        return h('div', { style: pageStyle }, [
          h('h2', { key: 'title', style: headingStyle }, '协同工作'),
          h('div', { key: 'loading', style: subStyle(poll.error) }, poll.error ?? '正在载入协同工作设置…'),
        ])
      }

      const deviceSummaries = data.devices.map(device => {
        const pairing = device.pairing
        const waiting = pairing !== null && (pairing.status === 'waiting' || pairing.status === 'pending')
        return { device, pairing, waiting }
      })

      const pendingPairs = data.peer.pending ?? []
      const grants = data.peer.grants ?? []
      const peerFallback = {
        name: data.peer.name, enabled: data.peer.enabled,
        listenHost: data.peer.listenHost, port: String(data.peer.port),
      }
      const peerEditing = peerDraft ?? peerFallback
      const setPeerField = (key, value) => setPeerDraft({ ...peerEditing, [key]: value })
      const tailscaleAddresses = (data.peer.addresses ?? []).filter(item => item.tailscale)

      const submitPeer = async () => {
        const ok = await act('peer-configure', 'peer.configure', {
          name: peerEditing.name,
          enabled: Boolean(peerEditing.enabled),
          listenHost: peerEditing.listenHost,
          port: Number(peerEditing.port),
        }, '已保存本机监听设置')
        if (ok) setPeerDraft(null)
      }

      const openAdd = () => setEditor({
        mode: 'add',
        draft: { name: '', address: '', port: '17888', permission: 'workspace-write', defaultCwd: '' },
      })
      const openEdit = (device) => setEditor({
        mode: 'edit',
        draft: {
          id: device.id, name: device.name, address: device.address, port: String(device.port),
          permission: device.permission, defaultCwd: device.defaultCwd,
        },
      })
      const saveEditor = async () => {
        if (editor === null) return
        const draft = editor.draft
        const fields = {
          name: draft.name, address: draft.address, port: Number(draft.port),
          permission: draft.permission, defaultCwd: draft.defaultCwd,
        }
        if (editor.mode === 'edit') fields.id = draft.id
        const ok = await act('device-save', editor.mode === 'edit' ? 'device.update' : 'device.add',
          fields, editor.mode === 'edit' ? '设备已更新' : '设备已添加')
        if (ok) setEditor(null)
      }

      return h('div', { style: pageStyle, 'data-cowork-settings': '' }, [
        h('header', { key: 'header' }, [
          h('h2', { key: 'title', style: headingStyle }, '协同工作'),
          h('p', { key: 'desc', style: descStyle },
            '同一个主机 DSH Agent、同一个会话。在会话输入框的“环境”下拉里选已配对设备，即连接并切换。副机只执行工具，不运行第二个思考型代理；同一台副机同一时刻只供一个会话占用，切换会把其它使用它的会话顶回本机（连接保留）。'),
          h('p', { key: 'id', style: metaStyle }, `本机身份 ID：${data.identity.deviceId}`),
        ]),
        notice ? h('div', { key: 'notice', style: notice.kind === 'ok' ? noticeOk : noticeError }, notice.text) : null,
        poll.error ? h('div', { key: 'pollerr', style: noticeError }, `设置刷新失败：${poll.error}`) : null,

        h(Section, {
          key: 'devices',
          title: '信任设备',
          description: '我把哪一台副机当作环境？设备名称唯一。配对码由主机生成，必须在副机的“设置 → 协同工作”中确认；每个配对码只能使用一次。配对后，到会话输入框左下方的“环境”下拉选择它即可连接并切换。',
          actions: h(Button, { key: 'add', kind: 'primary', disabled: busy || editor !== null, onClick: openAdd }, '添加设备'),
        }, [
          editor === null ? null : h(DeviceEditor, {
            key: 'editor', mode: editor.mode, draft: editor.draft,
            onChange: (key, value) => setEditor(current => current === null ? current : { ...current, draft: { ...current.draft, [key]: value } }),
            onSave: saveEditor, onCancel: () => setEditor(null), busy,
          }),
          deviceSummaries.length === 0
            ? h('div', { key: 'empty', style: { ...cardStyle, ...smallStyle } }, '还没有信任设备。点右上角“添加设备”，填写副机的地址和端口。')
            : h('div', { key: 'list', style: listStyle }, deviceSummaries.map(({ device, pairing, waiting }) => {
              const connectedCount = device.connectedSessions.length
              return h('div', { key: device.id, style: cardStyle, 'data-cowork-device': device.id }, [
                h('div', { key: 'head', style: rowBetweenStyle }, [
                  h('div', { key: 'name', style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, [
                    h('strong', { key: 'text', style: { fontSize: '14px' } }, device.name),
                    h(Badge, { key: 'paired', tone: device.paired ? 'ok' : undefined }, device.paired ? '已配对' : '未配对'),
                    connectedCount > 0 ? h(Badge, { key: 'connected', tone: 'accent' }, `已连接 ${connectedCount} 个会话`) : null,
                  ]),
                  h('div', { key: 'actions', style: actionsStyle }, [
                    waiting
                      ? h(Button, { key: 'cancelpair', disabled: busy, onClick: () => act('pair-cancel-' + device.id, 'device.pair.cancel', { deviceId: device.id }, '已取消配对请求') }, '取消配对')
                      : h(Button, { key: 'pair', disabled: busy, onClick: () => act('pair-start-' + device.id, 'device.pair.start', { deviceId: device.id }, '配对请求已发送') }, device.paired ? '重新配对' : '发起配对'),
                    connectedCount > 0 ? h(Button, { key: 'disconnect', disabled: busy, onClick: () => act('disconnect-' + device.id, 'device.disconnect', { deviceId: device.id }, '已断开设备的所有会话连接') }, '全部断开') : null,
                    h(Button, { key: 'test', disabled: busy, onClick: () => act('test-' + device.id, 'device.test', { deviceId: device.id }, '连接测试通过') }, '测试'),
                    h(Button, { key: 'edit', disabled: busy, onClick: () => openEdit(device) }, '编辑'),
                    h(Button, { key: 'delete', kind: 'danger', disabled: busy, onClick: () => {
                      if (window.confirm(`删除设备“${device.name}”？会断开它的所有连接并删除保存的配对密钥。`)) {
                        void act('delete-' + device.id, 'device.delete', { id: device.id }, '设备已删除')
                      }
                    } }, '删除'),
                  ]),
                ]),
                h('div', { key: 'meta', style: metaStyle },
                  `地址：${device.address}:${device.port} · 权限：${device.permissionLabel} · 默认目录：${device.defaultCwd || '（副机用户主目录）'}${device.peerName ? ` · 副机：${device.peerName}` : ''}`),
                waiting ? h('div', { key: 'pairing', style: { ...cardStyle, padding: '10px 12px', borderColor: '#4d6bfe' } }, [
                  h('div', { key: 'code', style: { fontSize: '15px', fontWeight: 600, letterSpacing: '1px' } }, `配对码 ${pairing.code}`),
                  h('div', { key: 'hint', style: smallStyle }, pairing.status === 'pending'
                    ? '请求已到达副机。请到副机的“设置 → 协同工作 → 本机作为副机”确认此主机；确认后这里会自动变为“已配对”。'
                    : '正在向副机发送配对请求，等待副机显示确认请求…'),
                ]) : null,
                pairing !== null && pairing.error && pairing.status !== 'accepted'
                  ? h('div', { key: 'pairerr', style: noticeError }, `${pairing.error}`)
                  : null,
                device.lastError ? h('div', { key: 'error', style: noticeError }, device.lastError) : null,
              ])
            })),
        ]),

        h(Section, { key: 'peer', title: '本机作为副机', description: '默认关闭。打开后，已配对的主机才能连接本机；本机 DSH 必须正在运行，没有独立后台服务。' }, [
          h('div', { key: 'form', style: formGridStyle }, [
            h(Field, { key: 'name', label: '本机显示名称' }, h('input', {
              type: 'text', value: peerEditing.name, style: inputStyle,
              onChange: event => setPeerField('name', event.target.value),
            })),
            h(Field, { key: 'listen', label: '监听地址（IP 或 0.0.0.0）' }, h('input', {
              type: 'text', value: peerEditing.listenHost, style: inputStyle,
              onChange: event => setPeerField('listenHost', event.target.value),
            })),
            h(Field, { key: 'port', label: '端口' }, h('input', {
              type: 'number', min: 1, max: 65535, value: peerEditing.port, style: inputStyle,
              onChange: event => setPeerField('port', event.target.value),
            })),
            h('label', { key: 'enabled', style: { ...fieldStyle, justifyContent: 'flex-end' } }, [
              h('span', { key: 'label', style: fieldLabelStyle }, '允许其他设备连接'),
              h('span', { key: 'check', style: { display: 'flex', gap: '7px', alignItems: 'center', fontSize: '12px' } }, [
                h('input', {
                  key: 'box', type: 'checkbox', checked: Boolean(peerEditing.enabled),
                  onChange: event => setPeerField('enabled', event.target.checked),
                }),
                h('span', { key: 'text' }, peerEditing.enabled ? '已开启（保存后生效）' : '已关闭'),
              ]),
            ]),
          ]),
          h('div', { key: 'actions', style: actionsStyle }, [
            h(Button, { key: 'save', kind: 'primary', disabled: busy, onClick: submitPeer }, '保存并应用'),
            peerDraft === null ? null : h(Button, { key: 'reset', disabled: busy, onClick: () => setPeerDraft(null) }, '撤销未保存修改'),
          ]),
          tailscaleAddresses.length > 0 ? h('div', { key: 'suggest', style: smallStyle }, [
            h('span', { key: 'text' }, `${tailscaleAddresses[0].interfaze} 地址：${tailscaleAddresses[0].address}。`),
            h(Button, { key: 'use', style: { marginLeft: '6px', minHeight: '22px' }, disabled: busy, onClick: () => setPeerField('listenHost', tailscaleAddresses[0].address) }, '填入监听地址'),
          ]) : null,
          data.peer.listening
            ? h('div', { key: 'listening', style: smallStyle }, `正在监听 ${data.peer.actualAddress ?? data.peer.listenHost}:${data.peer.actualPort ?? data.peer.port}。其他设备可用你的 Tailscale/WireGuard 地址访问。`)
            : h('div', { key: 'notlistening', style: data.peer.enabled ? noticeError : smallStyle },
              data.peer.enabled ? `监听未启动：${data.peer.error ?? '未知错误'}` : '未开启监听。'),
          data.peer.enabled ? h('div', { key: 'firewall', style: metaStyle },
            '第一次开启监听时 Windows 可能询问防火墙权限；同一 Tailscale 网络内的设备需要能访问该端口。')
            : null,
          pendingPairs.length > 0 ? h('div', { key: 'pending', style: sectionStyle }, [
            h('div', { key: 'title', style: subheadingStyle }, `待确认的配对请求（${pendingPairs.length}）`),
            ...pendingPairs.map(pair => h('div', { key: pair.requestId, style: { ...cardStyle, borderColor: '#4d6bfe' } }, [
              h('div', { key: 'head', style: rowBetweenStyle }, [
                h('div', { key: 'name' }, [
                  h('strong', { key: 'n', style: { fontSize: '14px' } }, `${pair.hostName} 请求配对`),
                  h('div', { key: 'meta', style: metaStyle }, `配对码 ${pair.code} · 来自 ${pair.address} · ${fmtTime(pair.createdAt)}`),
                ]),
                h('div', { key: 'actions', style: actionsStyle }, [
                  h('select', {
                    key: 'perm', style: inputStyle,
                    value: requestPermission[pair.requestId] ?? 'workspace-write',
                    onChange: event => setRequestPermission(previous => ({ ...previous, [pair.requestId]: event.target.value })),
                  }, PERMISSIONS.map(([value, label]) => h('option', { key: value, value }, label))),
                  h(Button, { key: 'accept', kind: 'primary', disabled: busy, onClick: () => act('pair-accept-' + pair.requestId, 'peer.pair.respond', { requestId: pair.requestId, accept: true, permission: requestPermission[pair.requestId] ?? 'workspace-write' }, '已允许这台主机配对') }, '确认配对'),
                  h(Button, { key: 'reject', kind: 'danger', disabled: busy, onClick: () => act('pair-reject-' + pair.requestId, 'peer.pair.respond', { requestId: pair.requestId, accept: false }, '已拒绝配对') }, '拒绝'),
                ]),
              ]),
              h('div', { key: 'desc', style: smallStyle }, `主机 ID：${pair.hostId}。确认后，这台主机获得的权限上限按上面所选项生效；主机侧条目和主机会话权限会与其取较严者。`),
            ])),
          ]) : null,
          grants.length > 0 ? h('div', { key: 'grants', style: sectionStyle }, [
            h('div', { key: 'title', style: subheadingStyle }, '已授权主机'),
            ...grants.map(grant => h('div', { key: grant.hostId, style: { ...cardStyle, padding: '10px 12px' } }, [
              h('div', { key: 'head', style: rowBetweenStyle }, [
                h('div', { key: 'name' }, [
                  h('strong', { key: 'n', style: { fontSize: '13px' } }, grant.hostName),
                  h('div', { key: 'meta', style: metaStyle }, `${grant.hostId} · ${grant.online > 0 ? `在线 ${grant.online}` : '离线'}`),
                ]),
                h('div', { key: 'actions', style: actionsStyle }, [
                  h('select', {
                    key: 'perm', style: inputStyle, value: grant.permission, disabled: busy,
                    onChange: event => act('grant-update-' + grant.hostId, 'peer.grant.update', { hostId: grant.hostId, permission: event.target.value }, '已更新副机授权上限'),
                  }, PERMISSIONS.map(([value, label]) => h('option', { key: value, value }, label))),
                  h(Button, { key: 'revoke', kind: 'danger', disabled: busy, onClick: () => {
                    if (window.confirm(`撤销对“${grant.hostName}”的授权？会断开它的所有连接，之后必须重新配对。`)) {
                      void act('grant-revoke-' + grant.hostId, 'peer.grant.revoke', { hostId: grant.hostId }, '已撤销主机授权')
                    }
                  } }, '撤销主机'),
                ]),
              ]),
            ])),
          ]) : null,
        ]),

        h('p', { key: 'foot', style: metaStyle },
          '安全说明：IP 只是地址，不是身份。连接使用配对时生成的随机共享密钥做双向挑战响应；请通过 Tailscale / WireGuard 等已有加密网络传输。本插件不做公网穿透、端口映射或防火墙设置。'),
      ])
    }

    function subStyle(error) {
      return error ? { ...smallStyle, color: 'var(--dsw-alias-state-error-primary, #e5484d)' } : smallStyle
    }

    /* --------------------------------------------------- Remote session (peer) */

    const entryStatus = {
      running: ['执行中', 'accent'], success: ['成功', 'ok'], error: ['失败', 'error'], cancelled: ['已取消', undefined],
    }

    function RemoteSessionCard({ session, busy, onDisconnect, onRevoke }) {
      const connected = session.status === 'connected'
      const entries = Array.isArray(session.entries) ? session.entries : []
      return h('div', { style: { ...cardStyle, gap: '12px' }, 'data-cowork-session': session.id }, [
        h('div', { key: 'head', style: rowBetweenStyle }, [
          h('div', { key: 'left' }, [
            h('div', { key: 'name', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
              h('strong', { key: 'title', style: { fontSize: '15px' } }, `来自 ${session.hostName}`),
              h(Badge, { key: 'status', tone: connected ? 'ok' : undefined }, connected ? '连接中' : '已断开'),
            ]),
            h('div', { key: 'meta', style: metaStyle },
              `地址 ${session.address} · 连接于 ${fmtTime(session.connectedAt)} · 权限 ${session.permissionLabel} · 授权上限 ${session.grantPermissionLabel}`),
            h('div', { key: 'cwd', style: metaStyle }, `工作目录：${session.cwd}`),
            connected ? null : h('div', { key: 'closed', style: metaStyle }, `断开于 ${fmtTime(session.closedAt)}${session.closeReason ? ` · ${session.closeReason}` : ''}`),
          ]),
          connected ? h('div', { key: 'actions', style: actionsStyle }, [
            h(Button, { key: 'disconnect', kind: 'danger', disabled: busy, onClick: onDisconnect }, '断开此会话'),
            h(Button, { key: 'revoke', disabled: busy, onClick: onRevoke, title: '撤销后此主机需要重新配对' }, '撤销此主机'),
          ]) : null,
        ]),
        h('div', { key: 'tools', style: metaStyle }, `可用环境工具：${(session.tools ?? []).join('、') || '—'}`),
        entries.length === 0
          ? h('div', { key: 'empty', style: smallStyle }, '还没有工具调用。主机 agent 在这个会话里的环境工具调用会显示在这里。')
          : h('div', { key: 'entries', style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, entries.map((entry, index) => {
            const [label, tone] = entryStatus[entry.status] ?? [entry.status, undefined]
            return h('div', { key: entry.id + '-' + index, style: { ...cardStyle, padding: '10px 12px', gap: '6px' } }, [
              h('div', { key: 'head', style: rowBetweenStyle }, [
                h('div', { key: 'tool', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
                  h('strong', { key: 'name', style: { fontSize: '13px' } }, entry.tool),
                  h(Badge, { key: 'status', tone }, label),
                  h('span', { key: 'time', style: metaStyle }, fmtTime(entry.startedAt)),
                ]),
                h('span', { key: 'duration', style: metaStyle }, entry.durationMs === null || entry.durationMs === undefined ? '' : `${entry.durationMs} ms`),
              ]),
              h('div', { key: 'args', style: metaStyle }, `参数摘要：${clipText(entry.argumentsSummary || '（空）', 300)}`),
              entry.error ? h('div', { key: 'error', style: noticeError }, entry.error) : null,
              h('details', { key: 'details', style: { marginTop: '2px' } }, [
                h('summary', { key: 'summary', style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)' } }, '展开参数与结果'),
                h('div', { key: 'body', style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' } }, [
                  h('div', { key: 'arglabel', style: metaStyle }, '参数'),
                  h('pre', { key: 'argtext', style: preStyle }, entry.argumentsSummary || '（空）'),
                  h('div', { key: 'reslabel', style: metaStyle }, '结果'),
                  h('pre', { key: 'restext', style: preStyle }, entry.resultPreview || (entry.status === 'running' ? '（尚未返回）' : '（无文本结果）')),
                ]),
              ]),
            ])
          })),
      ])
    }

    function RemoteSessionsPage() {
      const poll = useApi(SESSIONS_ROUTE, 1200)
      const data = poll.data
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)

      const act = async (action, fields, successText) => {
        setBusy(true)
        setNotice(null)
        try {
          await postAction(action, fields)
          setNotice({ kind: 'ok', text: successText })
          await poll.reload()
        } catch (error) {
          setNotice({ kind: 'error', text: errorText(error) })
        } finally {
          setBusy(false)
        }
      }

      if (data === null) {
        return h('div', { style: pageStyle }, [
          h('h2', { key: 'title', style: headingStyle }, '远程会话'),
          h('div', { key: 'loading', style: subStyle(poll.error) }, poll.error ?? '正在载入远程会话…'),
        ])
      }

      const sessions = data.sessions ?? []
      const connectedCount = sessions.filter(session => session.status === 'connected').length
      const settingsHint = '在左侧栏左下角的齿轮进入 设置 → 协同工作 → 本机作为副机。'
      return h('div', { style: pageStyle, 'data-cowork-sessions': '' }, [
        h('header', { key: 'header' }, [
          h('h2', { key: 'title', style: headingStyle }, '远程会话'),
          h('p', { key: 'desc', style: descStyle },
            '本机作为副机时的只读执行记录。这里没有聊天输入框；主机 agent 发来的工具调用、返回、耗时与权限会显示在下面的时间线里。'),
        ]),
        notice ? h('div', { key: 'notice', style: notice.kind === 'ok' ? noticeOk : noticeError }, notice.text) : null,
        poll.error ? h('div', { key: 'pollerr', style: noticeError }, `刷新失败：${poll.error}`) : null,
        h('div', { key: 'summary', style: { ...cardStyle, padding: '10px 14px', flexDirection: 'row', flexWrap: 'wrap', gap: '16px' } }, [
          h('span', { key: 'name', style: smallStyle }, `本机：${data.name}`),
          h('span', { key: 'enabled', style: smallStyle }, `允许连接：${data.enabled ? '已开启' : '未开启'}`),
          h('span', { key: 'active', style: smallStyle }, `活动连接：${data.activeCount ?? connectedCount}`),
          h('span', { key: 'listening', style: smallStyle }, data.enabled ? `监听：${data.listening ? '是' : '否'}` : ''),
        ]),
        !data.enabled ? h('div', { key: 'off', style: { ...cardStyle, ...smallStyle } }, `当前没有允许其他设备连接。${settingsHint}勾选“允许其他设备连接”并保存后，本机才会监听端口。`) : null,
        data.enabled && !data.listening ? h('div', { key: 'listen', style: noticeError }, '允许连接已开启，但监听没有启动。请到设置中检查监听地址、端口和错误信息。') : null,
        sessions.length === 0
          ? h('div', { key: 'empty', style: { ...cardStyle, ...smallStyle } },
            data.enabled
              ? '还没有远程会话。在另一台已配对并连接到本机的主机里，使用协同工作环境执行工具后，记录会出现在这里。'
              : `还没有远程会话。${settingsHint}`)
          : h('div', { key: 'sessions', style: listStyle }, sessions.map(session => h(RemoteSessionCard, {
            key: session.id,
            session,
            busy,
            onDisconnect: () => act('peer.session.disconnect', { id: session.id }, '已断开此远程会话'),
            onRevoke: () => {
              if (window.confirm(`撤销“${session.hostName}”的主机授权？它会断开这台主机的所有连接，之后必须重新配对。`)) {
                void act('peer.grant.revoke', { hostId: session.hostId }, '已撤销这台主机的授权')
              }
            },
          }))),
      ])
    }

    /* ----------------------------------------------------- Current env chip */

    function EnvironmentBar(props) {
      const sessionId = props.sessionId ?? props.session?.id ?? ''
      const path = sessionId ? `${HOST_ROUTE}?sessionId=${encodeURIComponent(sessionId)}` : null
      const poll = useApi(path, 1200)
      const data = poll.data
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)

      if (data === null || data.ok !== true) return null
      const environments = Array.isArray(data.environments) ? data.environments : []
      const connectableDevices = (Array.isArray(data.trustedDevices) ? data.trustedDevices : [])
        .filter(device => device.paired === true && device.connected !== true)
      const current = environments.find(item => item.current === true) ?? environments.find(item => item.id === data.current)
      const isRemote = data.currentKind === 'remote'

      const choose = async (event) => {
        const value = event.target.value
        if (busy || value === data.current) return
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const result = value.startsWith('device:')
            ? await postAction('host.connectAndSwitch', { sessionId, deviceId: value.slice('device:'.length) })
            : await postAction('host.switch', { sessionId, environment: value })
          const bumped = Array.isArray(result?.bumpedSessions) ? result.bumpedSessions.length : 0
          if (bumped > 0) setNotice(`已将同一副机的 ${bumped} 个其它会话顶回本机（连接保留）`)
          await poll.reload()
        } catch (err) {
          setError(errorText(err))
          await poll.reload()
        } finally {
          setBusy(false)
        }
      }

      return h('label', {
        title: isRemote && current
          ? `当前在副机「${current.name ?? current.label}」：环境工具集与副机 DSH 的极简模式同步，操作的是副机。同一台副机同一时刻只供一个会话占用。`
          : '当前环境是本机。同一台副机同一时刻只供一个会话占用；切换会把其它使用它的会话顶回本机（连接保留）。选择“连接并切换”的设备会先连接再切过去。',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '5px', minWidth: 0,
          fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #9a9a9a)', whiteSpace: 'nowrap',
        },
      }, [
        h('span', { key: 'label', style: { color: isRemote ? '#4d6bfe' : undefined } }, isRemote ? '环境（副机）' : '环境'),
        h('select', {
          key: 'select',
          value: data.current,
          disabled: busy,
          onChange: choose,
          style: {
            ...inputStyle, height: '24px', padding: '0 5px', fontSize: '11px', maxWidth: '240px',
            color: isRemote ? '#4d6bfe' : undefined,
          },
        }, [
          ...environments.map(environment => h('option', { key: environment.id, value: environment.id },
            environment.kind === 'local' ? '本机' : `副机：${environment.name ?? environment.label}`)),
          ...connectableDevices.map(device => h('option', { key: 'device:' + device.id, value: 'device:' + device.id },
            `连接并切换：${device.name}`)),
        ]),
        busy ? h('span', { key: 'busy', style: metaStyle }, '切换中…') : null,
        notice ? h('span', { key: 'notice', style: metaStyle }, notice) : null,
        error ? h('span', { key: 'error', style: { color: 'var(--dsw-alias-state-error-primary, #e5484d)' } }, error) : null,
      ])
    }

    function PanelIcon({ size }) {
      const edge = typeof size === 'number' ? size : 20
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 36 36', 'aria-hidden': true, fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, [
        h('rect', { key: 'a', x: 4.5, y: 7.5, width: 11, height: 8, rx: 2.2 }),
        h('rect', { key: 'b', x: 20.5, y: 20.5, width: 11, height: 8, rx: 2.2 }),
        h('path', { key: 'c', d: 'M15.5 11.5h5a3 3 0 0 1 3 3v6M20.5 24.5h-5a3 3 0 0 1-3-3v-6' }),
      ])
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'cowork', order: 65, label: '协同工作',
      }, SettingsPage)), 'cowork: settings section')
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: 'cowork', order: 20, label: '远程会话',
      }, PanelIcon)), 'cowork: sidebar panel')
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: 'cowork',
      }, RemoteSessionsPage)), 'cowork: main panel')
      ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left', id: 'cowork-environment', order: 30,
      }, EnvironmentBar)), 'cowork: environment bar')
    }

    return { inject: ['slots'], apply }
  },
})
