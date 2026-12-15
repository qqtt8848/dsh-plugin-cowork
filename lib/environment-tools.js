/** The five environment-management tools exposed to ordinary host Sessions. */

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const output = { schema: { type: 'object' }, render: renderJson }

function objectSchema(properties, required = []) {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

export function environmentTools(manager) {
  const sessionOf = (exec) => manager.requireSession(exec.agent)

  return [
    {
      name: 'list_environments',
      description:
        '列出当前会话的本机环境、已连接的副机环境，以及已配对的信任设备。'
        + '本机和每个副机环境的 id、工作目录、工具与有效权限都会返回。'
        + '连接设备后必须再用 switch_environment 才会切换当前环境。'
        + '同一台副机同一时刻只供一个会话占用；切到它时，其它正在使用这台副机的会话会被顶回本机（连接保留）。',
      parameters: objectSchema({}),
      output,
      async execute(_args, exec) {
        const session = sessionOf(exec)
        return { sessionId: session.id, ...manager.environmentSnapshot(session) }
      },
    },
    {
      name: 'environment_status',
      description: '查看当前会话现在的环境（本机或副机）、工作目录、有效权限和可切换的环境。',
      parameters: objectSchema({}),
      output,
      async execute(_args, exec) {
        const session = sessionOf(exec)
        return { sessionId: session.id, ...manager.currentSummary(session) }
      },
    },
    {
      name: 'switch_environment',
      description:
        '切换当前会话的操作环境。environment 填环境 id（或已连接设备的名称），填 "local" 切回本机。'
        + '切到副机后，read/read_image/write/edit/apply_patch/glob/grep/pwsh 都会在副机执行，操作副机的文件与进程；'
        + '连接设备不会自动切换。可以用 cwd 指定副机上的绝对工作目录（需目录存在）。'
        + '同一台副机同一时刻只供一个会话占用；切到它时，其它正在使用这台副机的会话会被顶回本机（连接保留）。',
      parameters: objectSchema({
        environment: { type: 'string', description: '环境 id、"local"（本机），或已连接设备名称。' },
        cwd: { type: 'string', description: '可选：副机上的绝对目录。省略则保持该环境当前目录。' },
      }, ['environment']),
      output,
      async execute(args, exec) {
        const session = sessionOf(exec)
        const result = await manager.switchEnvironment(session.agent, args?.environment, args?.cwd)
        return { switched: true, sessionId: session.id, ...result }
      },
    },
    {
      name: 'connect_device',
      description:
        '连接一台已经在 设置 → 协同工作 里配对过的信任设备。device 填设备名称或设备 id。'
        + '成功只挂载副机环境，不改变当前环境；随后用 switch_environment 选择它。'
        + '可选 cwd 是副机上的绝对工作目录；不填使用设备条目的默认目录或副机用户主目录。',
      parameters: objectSchema({
        device: { type: 'string', description: '信任设备的名称或 id（见 list_environments）。' },
        cwd: { type: 'string', description: '可选：副机上的绝对工作目录。' },
      }, ['device']),
      output,
      async execute(args, exec) {
        const session = sessionOf(exec)
        const result = await manager.connectDevice(session.agent, args?.device, args?.cwd)
        return { sessionId: session.id, ...result }
      },
    },
    {
      name: 'disconnect_device',
      description:
        '断开当前会话的一台已连接副机环境。environment 填环境 id 或设备名称；省略时断开当前正在使用的副机环境。'
        + '若断开当前环境，会自动切回本机。在途副机调用失败，绝不会在主机重跑。',
      parameters: objectSchema({
        environment: { type: 'string', description: '可选：要断开的已连接环境 id 或设备名称。' },
      }),
      output,
      async execute(args, exec) {
        const session = sessionOf(exec)
        return await manager.disconnectDevice(session.agent, args?.environment)
      },
    },
  ]
}
