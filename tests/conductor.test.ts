import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const TOOL = 'mcp__conductor__giao_viec'
let lastEnv: Record<string, string>[] = []

const ACCOUNTS = (a3: { h5: number; d7: number }, a2 = { h5: 34, d7: 11 }) =>
  JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { number: 2, active: true, usageStatus: 'ok', usage: { fiveHour: { pct: a2.h5 }, sevenDay: { pct: a2.d7 } } },
      { number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: a3.h5, resetsAt: '2026-12-15T20:00:00Z' }, sevenDay: { pct: a3.d7 } } },
      { number: 4, active: false, usageStatus: 'relogin_required', usage: null },
    ],
  })

/** Giả lập cswap: `list --json` trả danh sách; `spawn` ghi lại argv và phát các dòng cho trước. */
function fakeCswap(on: On, list: string, lines: string[] | 'hang') {
  const spawned: string[][] = []
  const spawnedEnv: Record<string, string>[] = []
  lastEnv = spawnedEnv
  on('ui.status', () => ({ value: undefined }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'cswap') return { value: { exitCode: 0, stdout: list, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: ' M src/a.ts\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* (_$, e) {
    spawned.push([...e.argv])
    spawnedEnv.push({ ...(e.env ?? {}) })
    if (lines === 'hang') {
      yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s-hang"}\n' }
      await new Promise(() => undefined) // treo, không bao giờ ra thêm
    } else {
      for (const l of lines) yield { stream: 'stdout' as const, text: l + '\n' }
    }
    return { value: { code: 0, signal: null } }
  })
  return spawned
}

function textOf(r: { result?: unknown; deny?: string }) {
  if (r.deny !== undefined) return r.deny
  expect(typeof r.result).toBe('string') // schema đầu ra của tool plugin: chuỗi
  return r.result as string
}

test('phiên chính bị ẩn Edit/Write, subagent vẫn có', async ($, on) => {
  mock.env(on, {})
  on('tool.offer', () => ({ isOffered: true }))
  const provider = { kind: 'engine' } as never
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider })).isOffered).toBe(false)
  expect((await $.tool.offer({ tool: 'Write', for: 'list', provider })).isOffered).toBe(false)
  expect((await $.tool.offer({ tool: 'Read', for: 'list', provider })).isOffered).toBe(true)
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider, agentId: 'a1', subagentType: 'conductor:coder' })).isOffered).toBe(true)
})

test('quy tắc: phiên chính nhận điều phối, subagent nhận tự đánh giá, không có Agent thì không chèn', async ($, on) => {
  mock.env(on, {})
  on('prompt.compose', () => ({ sections: [] }))
  const ids = async (tools: string[]) => (await $.prompt.compose({ tools, model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', outputStyle: null, surfaces: [], traits: [] })).sections.map(s => s.id)
  expect(await ids(['Agent', 'Read', 'Bash'])).toEqual(['conductor:quy-tac'])
  expect(await ids(['Agent', 'Read', 'Edit'])).toEqual(['conductor:tu-danh-gia'])
  expect(await ids(['Read', 'Edit'])).toEqual([])
})

test('có sửa file thì chặn kết thúc; reviewer chạy xong thì cho kết thúc', async ($, on) => {
  mock.env(on, {})
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()

  await $.tool.call({ tool: 'Edit', file_path: 'a.ts', old_string: 'x', new_string: 'y', agentId: 'a1' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
  // Đã chặn một lần thì không chặn lặp.
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()

  await $.tool.call({ tool: 'Agent', subagent_type: 'conductor:reviewer', prompt: 'review', description: 'r' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('/conductor off tắt chặn Edit và chặn kết thúc', async ($, on) => {
  mock.env(on, {})
  on('tool.offer', () => ({ isOffered: true }))
  on('command.run', () => ({ text: '' }))
  await $.command.run({ command: 'conductor', args: 'off' })
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider: { kind: 'engine' } as never })).isOffered).toBe(true)
  await $.command.run({ command: 'conductor', args: 'on' })
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider: { kind: 'engine' } as never })).isOffered).toBe(false)
})

test('giao_viec chọn tài khoản dư quota nhất (tài khoản đang dùng bị cộng phạt) và model theo mức', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 40, d7: 20 }), [
    'Account-3 notice line',
    '{"type":"system","subtype":"init","session_id":"s-1"}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use"}]}}',
    '{"type":"result","result":"XONG","total_cost_usd":0.12,"session_id":"s-1"}',
  ])
  const r = await $.tool.run({ tool: TOOL, viec: 'làm X', muc: 'thuong', cho_sua: false } as never)
  const t = textOf(r)
  expect(spawned[0]?.slice(0, 7)).toEqual(['cswap', 'run', '3', '--', '-p', '--model', 'sonnet'])
  expect(spawned[0]).not.toContain('acceptEdits')
  expect(t).toContain('XONG')
  expect(t).toContain('session_id: s-1')
  expect(t).toContain('1 bước')
  expect(lastEnv[0]?.CONDUCTOR_WORKER).toBe('1')
})

test('giao_viec cho_sua + tiep_phien truyền đúng cờ', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s-2"}'])
  await $.tool.run({ tool: TOOL, viec: 'làm tiếp', muc: 'kho', cho_sua: true, tai_khoan: 2, tiep_phien: 's-old' } as never)
  const argv = spawned[0] ?? []
  expect(argv.slice(0, 7)).toEqual(['cswap', 'run', '2', '--', '-p', '--model', 'opus'])
  expect(argv).toContain('acceptEdits')
  expect(argv.slice(-2)).toEqual(['--resume', 's-old'])
})

test('mọi tài khoản quá ngưỡng thì không giao', async ($, on) => {
  mock.env(on, {})
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 95, d7: 20 }, { h5: 88, d7: 30 }), [])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned.length).toBe(0)
  expect(t).toContain('Không giao được')
  expect(t).toContain('2026-12-15T20:00:00Z')
})

test('worker treo: ngắt sau 5 phút im lặng, trả session_id và file đã đổi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), 'hang')
  const pending = $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: true } as never)
  await clock.advance(4 * 60_000)
  await clock.advance(2 * 60_000)
  const t = textOf(await pending)
  expect(t).toContain('treo')
  expect(t).toContain('tiep_phien="s-hang"')
  expect(t).toContain('src/a.ts')
})

test('worker chạy lâu nhưng vẫn hoạt động (20 phút, 4 phút có output một lần) thì không bị ngắt', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  on('ui.status', () => ({ value: undefined }))
  on('process.run', async () => ({
    value: { exitCode: 0, stdout: ACCOUNTS({ h5: 10, d7: 10 }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  // Test tự mở từng nhịp output (mỗi nhịp sau khi đồng hồ nhảy 4 phút).
  const gates: (() => void)[] = []
  const gate = () => new Promise<void>(res => gates.push(res))
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s-long"}\n' }
    for (let i = 0; i < 5; i++) {
      await gate()
      yield { stream: 'stdout' as const, text: '{"type":"assistant","message":{"content":[{"type":"tool_use"}]}}\n' }
    }
    yield { stream: 'stdout' as const, text: '{"type":"result","result":"XONG-DAI","session_id":"s-long"}\n' }
    return { value: { code: 0, signal: null } }
  })
  const pending = $.tool.run({ tool: TOOL, viec: 'việc dài', muc: 'thuong', cho_sua: false } as never)
  for (let i = 0; i < 5; i++) {
    await clock.advance(4 * 60_000)
    while (!gates.length) await clock.advance(0)
    gates.shift()?.()
  }
  const t = textOf(await pending)
  expect(t).not.toContain('treo')
  expect(t).toContain('XONG-DAI')
  expect(t).toContain('5 bước')
})

test('phiên worker (CONDUCTOR_WORKER=1): không ẩn Edit, không chặn kết thúc, nhận quy tắc tự đánh giá', async ($, on) => {
  mock.env(on, { CONDUCTOR_WORKER: '1' })
  on('tool.offer', () => ({ isOffered: true }))
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  on('prompt.compose', () => ({ sections: [] }))
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider: { kind: 'engine' } as never })).isOffered).toBe(true)
  await $.tool.call({ tool: 'Edit', file_path: 'a.ts', old_string: 'x', new_string: 'y' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  const ids = (await $.prompt.compose({ tools: ['Agent', 'Edit'], model: 'm', promptModel: 'm', outputStyle: null, surfaces: [], traits: [] })).sections.map(x => x.id)
  expect(ids).toEqual(['conductor:tu-danh-gia'])
})

test('hết lượt mà còn code chưa review thì tự gửi lượt nhắc, tối đa 2 lần; reviewer chạy rồi thì thôi', async ($, on) => {
  mock.env(on, {})
  const sent: string[] = []
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  on('tool.call', () => ({ result: {} as never }))
  on('turn.complete', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  const done = () => $.turn.complete({ reason: 'answer', answer: 'xong', durationMs: 1, isAborted: false, turnId: 't' } as never)

  await done()
  expect(sent.length).toBe(0)
  await $.tool.call({ tool: 'Edit', file_path: 'a.ts', old_string: 'x', new_string: 'y', agentId: 'a1' } as never)
  await done()
  await done()
  await done()
  expect(sent.length).toBe(2)
  expect(sent[0]).toContain('conductor:reviewer')
  // Lượt của subagent không tính.
  await $.turn.complete({ reason: 'answer', answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'a1' } as never)
  expect(sent.length).toBe(2)

  await $.tool.call({ tool: 'Agent', subagent_type: 'conductor:reviewer', prompt: 'r', description: 'r' } as never)
  await done()
  expect(sent.length).toBe(2)
})


test('phiên chính: Bash ghi file bị từ chối, Bash đọc vẫn chạy; subagent không bị chặn', async ($, on) => {
  mock.env(on, {})
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  const run = (command: string, agentId?: string) => $.tool.call({ tool: 'Bash', command, ...(agentId ? { agentId } : {}) } as never)
  expect((await run("printf 'x' > hello.txt")).deny).toContain('giao_viec')
  expect((await run('git diff')).deny).toBeUndefined()
  expect((await run('npm test > /dev/null 2>&1')).deny).toBeUndefined()
  expect((await run("printf 'x' > hello.txt", 'a1')).deny).toBeUndefined()
})
