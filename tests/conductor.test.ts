import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const TOOL = 'mcp__conductor__giao_viec'
let lastEnv: Record<string, string>[] = []
/** Nội dung `$.store` đặt sẵn cho test kế tiếp (fakeCswap / countingCswap dựng store từ đây rồi xoá). */
let presetStore: Record<string, unknown> = {}
const takeStore = () => {
  const s = presetStore
  presetStore = {}
  return s
}

const ACCOUNTS = (a3: { h5: number; d7: number }, a2 = { h5: 34, d7: 11 }) =>
  JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { number: 2, email: 'a@example.com', organizationName: 'Org A', active: true, usageStatus: 'ok', usage: { fiveHour: { pct: a2.h5 }, sevenDay: { pct: a2.d7 } } },
      { number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: a3.h5, resetsAt: '2026-12-15T20:00:00Z' }, sevenDay: { pct: a3.d7 } } },
      { number: 4, active: false, usageStatus: 'relogin_required', usage: null },
    ],
  })

/** Giả lập cswap: `list --json` trả danh sách; `spawn` ghi lại argv và phát các dòng cho trước. */
function fakeCswap(on: On, list: string, lines: string[] | 'hang') {
  const spawned: string[][] = []
  const spawnedEnv: Record<string, string>[] = []
  lastEnv = spawnedEnv
  mock.store(on, takeStore())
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
  await $.command.run({ command: 'conductor', args: 'off' } as never)
  expect((await $.tool.offer({ tool: 'Edit', for: 'list', provider: { kind: 'engine' } as never })).isOffered).toBe(true)
  await $.command.run({ command: 'conductor', args: 'on' } as never)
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
  mock.clock(on)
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
  mock.store(on)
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

// ---- Cây điều phối + pane ----

const PANE = {
  plugin: 'conductor',
  component: 'Pane',
  requestId: 'conductor-tree',
  props: { title: 'Conductor', isFocused: false, bodyColumns: 160, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

/** Tầng nền chung cho test cây: đồng hồ, trạng thái, spawn/report subagent. */
function treeBase(on: On, withStatus = true) {
  mock.env(on, {})
  mock.clock(on)
  if (withStatus) on('ui.status', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} as never }))
  on('agent.spawn', (_$, e) => ({ model: e.subagentType.endsWith('search') ? 'claude-haiku-5-5' : 'claude-sonnet-5-5', agentId: `ag-${e.description}` }) as never)
  on('agent.report', (_$, e) => ({ text: e.text }) as never)
}

const spawn = ($: { agent: { spawn: (x: never) => Promise<unknown> } }, description: string, subagentType: string, parentAgentId?: string) =>
  $.agent.spawn({ description, subagentType, prompt: 'x', parentModel: 'claude-opus-5-5', tool_use_id: `tu-${description}`, ...(parentAgentId ? { parentAgentId } : {}) } as never)

test('cây: subagent dưới phiên chính, subagent cháu dưới subagent, bước theo agentId, report đóng nút', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua API', 'conductor:coder')
  await spawn($, 'Tim noi goi', 'conductor:search', 'ag-Sua API')
  await $.tool.call({ tool: 'Read', file_path: 'C:/repo/handler/om_order.go', agentId: 'ag-Sua API', tool_use_id: 'r1' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'OmOrder', agentId: 'ag-Tim noi goi', tool_use_id: 'g1' } as never)
  await $.agent.report({ agentId: 'ag-Tim noi goi', subagentType: 'conductor:search', status: 'completed', text: 'ok', provider: { plugin: 'conductor', tier: 'user' } } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Điều phối · claude-opus-5-5/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /conductor:coder · claude-sonnet-5-5/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /✓ conductor:search · claude-haiku-5-5/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /Read handler\/om_order\.go/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /Grep OmOrder/ }))).toBeDefined()
    await ui.unmount()
  }
})

test('pane: bấm thẻ để thu gọn / mở các bước', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua API', 'conductor:coder')
  await $.tool.call({ tool: 'Read', file_path: 'a/b.go', agentId: 'ag-Sua API', tool_use_id: 'r1' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeDefined()
  await ui.press({ key: 'toggle-ag-Sua API' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined()
  await ui.press({ key: 'toggle-ag-Sua API' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeDefined()
  await ui.unmount()
})

test('cây: giao_viec tạo nút CLI có model, tài khoản và từng bước của worker', async ($, on) => {
  treeBase(on, false)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [
    '{"type":"system","subtype":"init","session_id":"s-9"}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"src/app/page.tsx"}}]}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"npm test"}}]}}',
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true}]}}',
    '{"type":"result","result":"XONG","total_cost_usd":0.05,"session_id":"s-9"}',
  ])
  await $.tool.run({ tool: TOOL, viec: 'Sửa trang chủ\nchi tiết...', muc: 'thuong', cho_sua: true, tool_use_id: 'tu-cli' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /✓ CLI · sonnet@TK3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Sửa trang chủ$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✓ Edit app\/page\.tsx/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✗ Bash npm test/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0\.05 USD/ })).toBeDefined()
  await ui.unmount()
})

test('cấu hình: model theo mức và ngưỡng quota lấy từ userConfig', { options: { modelThuong: 'claude-sonnet-5-5', max5h: 30 } }, async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 40, d7: 10 }, { h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.run({ tool: TOOL, viec: 'x', muc: 'thuong', cho_sua: false } as never)
  // TK3 40% vượt ngưỡng 30% → chọn TK2; model lấy từ cấu hình.
  expect(spawned[0]?.slice(0, 7)).toEqual(['cswap', 'run', '2', '--', '-p', '--model', 'claude-sonnet-5-5'])
})

// ---- Quota: danh sách tài khoản trên pane, đọc rẻ theo TTL ----

const T0 = Date.parse('2026-12-15T10:00:00Z')

/** Giả lập cswap có đếm số lần `list` và có thể báo lỗi. */
function countingCswap(on: On, list: string) {
  const state = { reads: 0, fail: false, exitCode: 0, list }
  mock.store(on, takeStore())
  on('ui.status', () => ({ value: undefined }))
  on('command.run', () => ({ text: '' }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] !== 'cswap') return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    state.reads++
    if (state.fail) return { value: { exitCode: 1, stdout: '', stderr: 'cswap hỏng', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: state.exitCode, stdout: state.list, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return state
}

/** Mở phiên để đăng ký hẹn giờ mỗi phút của plugin. */
function stubSession(on: On) {
  on('command.register', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  on('session.start', () => ({ cwd: 'C:/repo' }) as never)
}
/** Gọi session.start (stand-in phải đăng ký trước bằng stubSession, trước lần gọi `$` đầu tiên). */
async function startSession($: { session: { start: (x: never) => Promise<unknown> } }) {
  await $.session.start({ source: 'startup', cwd: 'C:/repo' } as never)
}

const status = ($: { command: { run: (x: never) => Promise<unknown> } }) => $.command.run({ command: 'conductor', args: 'status' } as never)

test('pane: danh sách tài khoản với % còn lại, giờ đặt lại; cần đăng nhập lại màu đỏ; quá ngưỡng màu vàng', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  countingCswap(on, ACCOUNTS({ h5: 90, d7: 20 }))
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /TÀI KHOẢN · cập nhật 0' trước/ })).toBeDefined()
  expect((await ui.find({ key: 'quota-refresh' }))?.type).toBe('Button')
  // TK2 có email: dòng 1 là email (đậm vì đang đăng nhập, kèm "đang đăng nhập" mờ), dòng 2 thụt vào là quota.
  expect((await ui.find({ type: 'Text', text: /^a@example\.com$/ }))?.props.bold).toBe(true)
  expect((await ui.find({ type: 'Text', text: /đang đăng nhập/ }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: /TK2/ })).toBeUndefined() // có email thì không hiện TK2
  expect((await ui.find({ type: 'Text', text: /^\s+5h còn 66% · 7d còn 89%$/ }))?.props.color).toBeUndefined()
  // TK3 không có email: dòng 1 là "TK3". 5h dùng 90% ≥ ngưỡng 85% → vàng; đặt lại 20:00Z = 03:00 giờ VN, trong vòng 24 giờ nên chỉ có HH:mm.
  expect(await ui.find({ type: 'Text', text: /^TK3$/ })).toBeDefined()
  const tk3 = await ui.find({ type: 'Text', text: /^\s+5h còn 10% · 7d còn 80%  ↻03:00$/ })
  expect(tk3?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /^TK4$/ })).toBeDefined()
  const tk4 = await ui.find({ type: 'Text', text: /^\s+cần đăng nhập lại$/ })
  expect(tk4?.props.color).toBe('error')
  expect((await ui.find({ key: 'prio-2' }))?.type).toBe('Button')
  await ui.unmount()
})

test('đọc không ép: trong TTL không gọi cswap lại, quá TTL thì gọi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1) // session.start đọc ép
  await clock.advance(60_000 * 4) // 4 lần hẹn giờ mỗi phút, còn trong TTL 5 phút
  expect(st.reads).toBe(1)
  await clock.advance(60_000 * 2) // phút thứ 6: quá TTL
  expect(st.reads).toBe(2)
})

test('nút ↻ ép đọc ngay dù còn trong TTL', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await status($)
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(2)
  await ui.unmount()
})

test('ép đọc khi lần đọc không ép đang bị TTL bỏ qua: cswap vẫn được gọi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const advancing = clock.advance(60_000) // hẹn giờ phút gọi đọc không ép (còn trong TTL → bỏ qua)
  await ui.press({ key: 'quota-refresh' })
  await advancing
  await clock.settle()
  expect(st.reads).toBe(2)
  await ui.unmount()
})

test('JSON hợp lệ nhưng không có accounts: ghi quotaErr, giữ dữ liệu cũ', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 40, d7: 20 }))
  await status($)
  st.list = 'thông báo lạ\n{"error":"boom"}\n'
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Lỗi đọc quota: .*accounts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn 60%/ })).toBeDefined()
  await ui.unmount()
})

// TTL 0: mỗi lần hẹn giờ phút bắn là một lần đọc cswap thật, nên số lần đọc = số hẹn giờ còn sống × số phút.
test('session.start lần hai huỷ hẹn giờ cũ: mỗi phút chỉ một lần đọc', { options: { quotaRefreshMinutes: 0 } }, async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on) // mọi stand-in đăng ký trước lần gọi `$` đầu tiên
  await startSession($)
  await clock.settle()
  await startSession($)
  await clock.settle()
  const base = st.reads
  await clock.advance(60_000 * 3)
  // Một hẹn giờ sống → 3 lần đọc sau 3 phút; hẹn giờ cũ không huỷ thì ra 6.
  expect(st.reads - base).toBe(3)
})

test('thẻ CLI có email thì tiêu đề không còn @TK, kèm dòng mờ email của tài khoản worker', async ($, on) => {
  treeBase(on, false)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false, tai_khoan: 2, tool_use_id: 'tu-e' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^✓ CLI · haiku$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /@TK/ })).toBeUndefined()
  // Email xuất hiện ở danh sách tài khoản (đậm) và ở thẻ CLI (mờ).
  const mails = await ui.findAll({ type: 'Text', text: /^a@example\.com$/ })
  expect(mails.some(m => m.props.dimColor === true)).toBe(true)
  await ui.unmount()
})

// ---- Mức ưu tiên tài khoản ----

test('pane: bấm prio-2 xoay thường → ưu tiên → không dùng → thường, và được lưu (mở lại vẫn giữ)', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await status($)
  const label = async (ui: { find: (q: never) => Promise<unknown> }, re: RegExp) => ui.find({ type: 'Button', key: 'prio-2', text: re } as never)
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await label(ui, /· thường/)).toBeDefined()
  await ui.press({ key: 'prio-2' })
  await clock.settle()
  expect(await label(ui, /★ ưu tiên/)).toBeDefined()
  await ui.unmount()
  // Mở lại pane: mức đọc từ store chứ không phải từ bộ nhớ của pane cũ.
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await label(ui, /★ ưu tiên/)).toBeDefined()
  await ui.press({ key: 'prio-2' })
  await clock.settle()
  expect(await label(ui, /⊘ không dùng/)).toBeDefined()
  await ui.press({ key: 'prio-2' })
  await clock.settle()
  expect(await label(ui, /· thường/)).toBeDefined()
  await ui.unmount()
})

test('giao_viec: tài khoản "ưu tiên" được chọn trước dù dùng nhiều hơn tài khoản thường (còn dưới ngưỡng)', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'uu-tien' } }
  // TK3 dùng 70% (dưới ngưỡng 85%), TK2 chỉ dùng 34% → không ưu tiên thì chọn TK2.
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 70, d7: 20 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  expect(t).toContain('tài khoản 3: ưu tiên')
})

test('giao_viec: ưu tiên nhưng quá ngưỡng thì rơi xuống tài khoản thường; lý do ghi email và điểm phạt', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'uu-tien' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 95, d7: 20 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '2'])
  expect(t).toContain('tài khoản 2 (a@example.com): thường · ít dùng nhất')
  expect(t).toContain('đang đăng nhập bị cộng 15')
  expect(t).toContain('(tài khoản ưu tiên đã quá ngưỡng)')
})

test('giao_viec: tài khoản ưu tiên còn dưới ngưỡng thì lý do không có ghi chú "đã quá ngưỡng"', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'uu-tien' } }
  fakeCswap(on, ACCOUNTS({ h5: 70, d7: 20 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(t).not.toContain('đã quá ngưỡng')
})

test('/conductor status ghi mức ưu tiên của từng tài khoản (thường không ghi gì)', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = { priority: { '2': 'uu-tien', '3': 'khong-dung' } }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  const text = ((await status($)) as { text: string }).text
  expect(text).toContain('Tài khoản 2 (a@example.com) · đang đăng nhập · ưu tiên:')
  expect(text).toContain('Tài khoản 3 · không dùng:')
  expect(text).toContain('Tài khoản 4: ') // thường: không thêm gì
})

test('giao_viec: tài khoản "không dùng" không bao giờ được chọn dù ít dùng nhất', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'khong-dung' } }
  // TK3 ít dùng nhất (10%) nhưng bị loại → chọn TK2.
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never)
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '2'])
})

test('giao_viec: mọi tài khoản dùng được đều "không dùng" → Không giao được, nêu lý do', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '2': 'khong-dung', '3': 'khong-dung' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned.length).toBe(0)
  expect(t).toContain('Không giao được')
  expect(t).toContain('không dùng')
})

test('giao_viec: chỉ định tai_khoan thì bỏ qua mức ưu tiên', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'khong-dung' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.run({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false, tai_khoan: 3 } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  expect(t).toContain('chỉ định tài khoản 3')
  expect(t).toContain('(đang đặt không dùng, vẫn giao vì chỉ định)')
})

test('cswap thoát mã 1 nhưng có JSON hợp lệ: vẫn đọc được dữ liệu, không báo lỗi', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 40, d7: 20 }))
  st.exitCode = 1
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn 60%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Lỗi đọc quota/ })).toBeUndefined()
  await ui.unmount()
})

test('pct null: pane hiện "?" chứ không phải "còn 100%"', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  countingCswap(
    on,
    JSON.stringify({
      accounts: [{ number: 2, active: true, usageStatus: 'ok', usage: { fiveHour: { pct: null }, sevenDay: { pct: 11 } } }],
    }),
  )
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^TK2$/ })).toBeDefined() // không có email: dòng 1 là TK2
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn \?% · 7d còn 89%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /còn 100%/ })).toBeUndefined()
  await ui.unmount()
})

test('cswap lỗi: giữ dữ liệu cũ và hiện dòng lỗi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 40, d7: 20 }))
  await status($)
  st.fail = true
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Lỗi đọc quota: .*cswap hỏng/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn 60%/ })).toBeDefined() // số liệu cũ vẫn còn
  await ui.unmount()
})
