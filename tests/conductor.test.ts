import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { mergeJobs } from '../hooks/journal.tsx'
import { applyLive, effective, keepNewerLive, measureTarget } from '../hooks/quota.tsx'
import { parseStatus } from '../hooks/gitsnap.tsx'
import { changedRepos, parseChecks, pickChecks } from '../hooks/checks.tsx'
import { RISK_LOG, RISK_NONE, addRisk, changeOf, changedLineCount, clearReviewed, isHighRiskPath, logChanges, markReview, riskLine, totalRisk, workerChanges } from '../hooks/risk.tsx'
import { isNewer } from '../hooks/tree.tsx'
import type { QuotaAccount } from '../types'

const TOOL = 'mcp__conductor__giao_viec'
/** n dòng khác nhau, để dựng thay đổi mức thường (quá 10 dòng). */
const LINES = (n: number, prefix = 'dòng') => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join('\n')
/** Subagent sửa code ở mức rủi ro thường (12 dòng) → bật "chưa review". */
const CODE_EDIT = { tool: 'Edit', file_path: 'a.ts', old_string: LINES(12, 'cũ'), new_string: LINES(12, 'mới'), agentId: 'a1' } as never
let lastEnv: Record<string, string>[] = []
/** Brief (stdin) mà mỗi worker nhận, theo thứ tự spawn của fakeCswap gần nhất. */
let lastInputs: string[] = []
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

/**
 * Repo git giả (gốc C:/r). `stdout` = git status sau khi worker chạy, `before` = trước khi chạy (mặc định sạch); `edited` = file đã bẩn mà worker đổi nội dung;
 * `committed` = file nằm trong commit worker tạo.
 */
type FakeGit = { stdout: string; exitCode: number; before?: string; edited?: string[]; committed?: string[]; calls?: { argv: string[]; stdin: string }[]; slow?: () => Promise<unknown> }
function gitAnswer(git: FakeGit, argv: readonly string[], stdin: string, isAfter: boolean): string {
  git.calls?.push({ argv: [...argv], stdin })
  const has = (x: string) => argv.includes(x)
  if (has('--show-toplevel')) return 'C:/r\n'
  if (has('--verify')) return isAfter && git.committed ? 'h2\n' : 'h1\n'
  if (has('hash-object')) return stdin.trim().split('\n').map(f => (isAfter && git.edited?.some(x => f.endsWith(`/${x}`)) ? `new-${f}` : `old-${f}`)).join('\n') + '\n'
  if (has('diff')) return (git.committed ?? []).map(f => `M\0${f}\0`).join('')
  return has('-z') ? (isAfter ? git.stdout : (git.before ?? '')).replace(/\n/g, '\0') : git.stdout
}

/** Giả lập cswap: `list --json` trả danh sách; `spawn` ghi lại argv và phát các dòng cho trước. */
function fakeCswap(on: On, list: string, lines: string[] | 'hang', git: FakeGit = { stdout: ' M src/a.ts\n', exitCode: 0 }, hangAfter: string[] = []) {
  const spawned: string[][] = []
  const spawnedEnv: Record<string, string>[] = []
  lastEnv = spawnedEnv
  const spawnedInput: string[] = []
  lastInputs = spawnedInput
  mock.store(on, takeStore())
  on('ui.status', () => ({ value: undefined }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'cswap') return { value: { exitCode: 0, stdout: list, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    await git.slow?.()
    const stdin = String((e as { init?: { stdin?: unknown }; stdin?: unknown }).init?.stdin ?? (e as { stdin?: unknown }).stdin ?? '')
    return { value: { exitCode: git.exitCode, stdout: gitAnswer(git, e.argv, stdin, spawned.length > 0), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* (_$, e) {
    spawned.push([...e.argv])
    spawnedEnv.push({ ...(e.env ?? {}) })
    spawnedInput.push(String((e as { input?: unknown }).input ?? ''))
    if (lines === 'hang') {
      yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s-hang"}\n' }
      for (const l of hangAfter) yield { stream: 'stdout' as const, text: l + '\n' }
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

/** Gọi Edit/Write/Read (có thể kèm agentId) và trả `deny` nếu bị chặn. */
const editDeny = async ($: { tool: { call: (x: never) => Promise<{ deny?: string }> } }, tool: string, agentId?: string) =>
  (await $.tool.call({ tool, file_path: 'a.ts', old_string: 'x', new_string: 'y', content: 'x', ...(agentId ? { agentId } : {}) } as never)).deny

test('phiên chính bị chặn Edit/Write (deny kèm lời nhắc giao_viec), subagent vẫn dùng được', async ($, on) => {
  mock.env(on, {})
  on('tool.call', () => ({ result: {} as never }))
  on('tool.check', () => ({ decision: 'allow' as const }))
  on('ui.status', () => ({ value: undefined }))
  expect(await editDeny($, 'Edit')).toContain('giao_viec')
  expect(await editDeny($, 'Write')).toContain('giao_viec')
  expect(await editDeny($, 'Read')).toBeUndefined()
  expect(await editDeny($, 'Edit', 'a1')).toBeUndefined()
  expect((await $.tool.check({ tool: 'Edit', input: {} } as never)).decision).toBe('deny')
  expect((await $.tool.check({ tool: 'Read', input: {} } as never)).decision).toBe('allow')
})

test('quy tắc: phiên chính nhận điều phối, subagent nhận tự đánh giá, không có Agent thì không chèn', async ($, on) => {
  mock.env(on, {})
  on('prompt.compose', () => ({ sections: [] }))
  let sent = ''
  on('tool.call', (_$, x) => ((sent = String((x as { prompt?: unknown }).prompt ?? '')), { result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  const ids = async (tools: string[], extra: Record<string, unknown> = {}) =>
    (await $.prompt.compose({ tools, model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', outputStyle: null, surfaces: [], traits: [], ...extra } as never)).sections.map(s => s.id)
  expect(await ids(['Agent', 'Read', 'Bash'])).toEqual(['conductor:quy-tac'])
  // Phiên chính có Edit (không còn bị ẩn) vẫn nhận quy tắc điều phối.
  expect(await ids(['Agent', 'Read', 'Edit'])).toEqual(['conductor:quy-tac'])
  expect(await ids(['Agent', 'Read', 'Edit'], { agentId: 'a1' })).toEqual(['conductor:tu-danh-gia'])
  expect(await ids(['Read', 'Edit'])).toEqual([])
  // Subagent nhận SUB_RULES ở đầu prompt qua lời gọi Agent.
  await $.tool.call({ tool: 'Agent', subagent_type: 'conductor:coder', prompt: 'làm X', description: 'd' } as never)
  expect(sent).toContain('làm X')
  expect(sent.indexOf('làm X')).toBeGreaterThan(0)
})

test('có sửa file thì chặn kết thúc; reviewer chạy xong thì cho kết thúc', async ($, on) => {
  mock.env(on, {})
  on('tool.call', () => ({ result: { status: 'completed', agentId: 'ag' } as never }))
  on('classic.Stop', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()

  await $.tool.call(CODE_EDIT)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
  // Đã chặn một lần thì không chặn lặp.
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()

  await $.tool.call({ tool: 'Agent', subagent_type: 'conductor:reviewer', prompt: 'review', description: 'r' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('/conductor off tắt chặn Edit và chặn kết thúc', async ($, on) => {
  mock.env(on, {})
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  on('command.run', () => ({ text: '' }))
  await $.command.run({ command: 'conductor', args: 'off' } as never)
  expect(await editDeny($, 'Edit')).toBeUndefined()
  await $.command.run({ command: 'conductor', args: 'on' } as never)
  expect(await editDeny($, 'Edit')).toContain('giao_viec')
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
  const r = await $.tool.call({ tool: TOOL, viec: 'làm X', muc: 'thuong', cho_sua: false } as never)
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
  await $.tool.call({ tool: TOOL, viec: 'làm tiếp', muc: 'kho', cho_sua: true, tai_khoan: 2, tiep_phien: 's-old' } as never)
  const argv = spawned[0] ?? []
  expect(argv.slice(0, 7)).toEqual(['cswap', 'run', '2', '--', '-p', '--model', 'opus'])
  expect(argv.join(' ')).toContain('--permission-mode auto')
  expect(argv).not.toContain('--disallowedTools')
  expect(argv.slice(-2)).toEqual(['--resume', 's-old'])
})

test('ngưỡng mềm: mọi tài khoản qua max5h nhưng còn quota thật thì vẫn giao, lý do ghi "sắp hết"', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: Date.parse('2026-12-15T10:00:00Z') })
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 95, d7: 20 }, { h5: 88, d7: 30 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  // TK3: 95 điểm; TK2: 88 + 15 phạt đang đăng nhập = 103 → chọn TK3.
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  expect(t).toContain('sắp hết: 5 giờ còn 5%, 7 ngày còn 80%')
})

test('mọi tài khoản đã hết 100%: không giao, câu từ chối nêu cửa sổ hết và giờ đặt lại giờ Việt Nam', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: Date.parse('2026-12-15T10:00:00Z') })
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 100, d7: 20 }, { h5: 100, d7: 30 }), [])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned.length).toBe(0)
  expect(t).toContain('Không giao được')
  // TK3 hết 5 giờ, đặt lại 20:00Z = 03:00 ngày 16/12 giờ Việt Nam (khác ngày với T0 = 17:00 15/12).
  expect(t).toContain('tài khoản 3: HẾT 5 giờ (đặt lại 03:00 16/12) · 5 giờ còn 0%, 7 ngày còn 80%')
  expect(t).toContain('tài khoản 4: cần đăng nhập lại')
  expect(t).toContain('Chờ tới 03:00 16/12')
  expect(t).toContain('AskUserQuestion')
})

test('worker treo: ngắt sau 5 phút im lặng, trả session_id và file đã đổi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), 'hang')
  const pending = $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: true } as never)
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
  const pending = $.tool.call({ tool: TOOL, viec: 'việc dài', muc: 'thuong', cho_sua: false } as never)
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

test('phiên worker (CONDUCTOR_WORKER=1): không chặn Edit, không chặn kết thúc, nhận quy tắc tự đánh giá', async ($, on) => {
  mock.env(on, { CONDUCTOR_WORKER: '1' })
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  on('prompt.compose', () => ({ sections: [] }))
  expect(await editDeny($, 'Edit')).toBeUndefined()
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  const ids = (await $.prompt.compose({ tools: ['Agent', 'Edit'], model: 'm', promptModel: 'm', outputStyle: null, surfaces: [], traits: [] })).sections.map(x => x.id)
  expect(ids).toEqual(['conductor:tu-danh-gia'])
})

test('hết lượt mà còn code chưa review thì tự gửi lượt nhắc, tối đa 2 lần; reviewer chạy rồi thì thôi', async ($, on) => {
  mock.env(on, {})
  const sent: string[] = []
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  on('tool.call', () => ({ result: { status: 'completed', agentId: 'ag' } as never }))
  on('turn.complete', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  const done = () => $.turn.complete({ reason: 'answer', answer: 'xong', durationMs: 1, isAborted: false, turnId: 't' } as never)

  await done()
  expect(sent.length).toBe(0)
  await $.tool.call(CODE_EDIT)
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
  expect((await run("printf 'x' > hello.ts")).deny).toContain('giao_viec')
  expect((await run('git diff')).deny).toBeUndefined()
  expect((await run('npm test > /dev/null 2>&1')).deny).toBeUndefined()
  expect((await run("printf 'x' > hello.ts", 'a1')).deny).toBeUndefined()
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
  on('turn.complete', () => ({ text: '' }))
}

/** Subagent kết thúc: lượt của nó xong (turn.complete mang agentId); 'completed' → answer, còn lại → error. */
const finish = ($: { turn: { complete: (x: never) => Promise<unknown> } }, agentId: string, status = 'completed') =>
  $.turn.complete({ reason: status === 'completed' ? 'answer' : 'error', answer: 'x', durationMs: 1, isAborted: false, turnId: `t-${agentId}`, agentId } as never)

const spawn = ($: { agent: { spawn: (x: never) => Promise<unknown> } }, description: string, subagentType: string, parentAgentId?: string) =>
  $.agent.spawn({ description, subagentType, prompt: 'x', parentModel: 'claude-opus-5-5', tool_use_id: `tu-${description}`, ...(parentAgentId ? { parentAgentId } : {}) } as never)

test('cây: subagent dưới phiên chính, subagent cháu dưới subagent, bước theo agentId, report đóng nút', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua API', 'conductor:coder')
  await spawn($, 'Tim noi goi', 'conductor:search', 'ag-Sua API')
  await $.tool.call({ tool: 'Read', file_path: 'C:/repo/handler/om_order.go', agentId: 'ag-Sua API', tool_use_id: 'r1' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'OmOrder', agentId: 'ag-Tim noi goi', tool_use_id: 'g1' } as never)
  await finish($, 'ag-Tim noi goi')

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'collapse-all' }) // trạng thái mở / đóng giữ giữa hai lần mount: về mặc định trước khi kiểm
    expect((await ui.find({ type: 'Text', text: /Điều phối · claude-opus-5-5/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /conductor:coder · claude-sonnet-5-5/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /✓ conductor:search · claude-haiku-5-5/ }))).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Read handler\/om_order\.go/ })).toBeUndefined() // mặc định thu gọn
    await ui.press({ key: 'expand-all' })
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
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined() // mặc định thu gọn
  expect(await ui.find({ type: 'Text', text: /^▸ 1 bước/ })).toBeDefined()
  await ui.press({ key: 'toggle-ag-Sua API' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^▾ 1 bước/ })).toBeDefined()
  await ui.press({ key: 'toggle-ag-Sua API' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined()
  await ui.unmount()
})

test('pane: Mở hết mở mọi thẻ, Thu hết đóng lại; bấm từng thẻ vẫn mở riêng được', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua API', 'conductor:coder')
  await spawn($, 'Tim noi goi', 'conductor:search')
  await $.tool.call({ tool: 'Read', file_path: 'a/b.go', agentId: 'ag-Sua API', tool_use_id: 'r1' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'OmOrder', agentId: 'ag-Tim noi goi', tool_use_id: 'g1' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'expand-all' }))?.type).toBe('Button')
  expect((await ui.find({ key: 'collapse-all' }))?.type).toBe('Button')
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Grep OmOrder/ })).toBeUndefined()
  await ui.press({ key: 'expand-all' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Grep OmOrder/ })).toBeDefined()
  await ui.press({ key: 'collapse-all' })
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Grep OmOrder/ })).toBeUndefined()
  await ui.press({ key: 'toggle-ag-Tim noi goi' })
  expect(await ui.find({ type: 'Text', text: /Grep OmOrder/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Read a\/b\.go/ })).toBeUndefined()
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
  await $.tool.call({ tool: TOOL, viec: 'Sửa trang chủ\nchi tiết...', muc: 'thuong', cho_sua: true, tool_use_id: 'tu-cli' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /✓ CLI · sonnet@TK3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Sửa trang chủ$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✓ Edit app\/page\.tsx/ })).toBeUndefined() // mặc định thu gọn
  await ui.press({ key: 'expand-all' })
  expect(await ui.find({ type: 'Text', text: /✓ Edit app\/page\.tsx/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✗ Bash npm test/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /0\.05 USD/ })).toBeDefined()
  await ui.unmount()
})

test('cấu hình: model theo mức và ngưỡng quota lấy từ userConfig', { options: { modelThuong: 'claude-sonnet-5-5', max5h: 30 } }, async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 40, d7: 10 }, { h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'thuong', cho_sua: false } as never)
  // TK3 40% vượt ngưỡng 30% → chọn TK2; model lấy từ cấu hình.
  expect(spawned[0]?.slice(0, 7)).toEqual(['cswap', 'run', '2', '--', '-p', '--model', 'claude-sonnet-5-5'])
})

// ---- Quota: danh sách tài khoản trên pane, đọc rẻ theo TTL ----

const T0 = Date.parse('2026-12-15T10:00:00Z')

/**
 * Giả lập cswap có đếm và có thể báo lỗi. `reads`: số lần `cswap list --json` (lần đọc số liệu);
 * `refreshes`: số lần `cswap list` không --json (nút ↻ làm mới cache cswap); `calls`: thứ tự các lời gọi.
 */
function countingCswap(on: On, list: string) {
  const state = { reads: 0, refreshes: 0, calls: [] as string[], fail: false, exitCode: 0, list }
  mock.store(on, takeStore())
  on('ui.status', () => ({ value: undefined }))
  on('command.run', () => ({ text: '' }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] !== 'cswap') return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const isJson = e.argv.includes('--json')
    state.calls.push(isJson ? 'json' : 'list')
    if (!isJson) {
      state.refreshes++
      return { value: { exitCode: 0, stdout: 'bảng tài khoản', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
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
  expect((await ui.find({ type: 'Text', text: /^\s+5h còn\s+66% · 7d còn\s+89%$/ }))?.props.color).toBeUndefined()
  // TK3 không có email: dòng 1 là "TK3". 5h dùng 90% ≥ ngưỡng 85% → vàng; cửa sổ căng nhất là 5h, đặt lại 20:00Z = 03:00 ngày 16/12 giờ VN (khác ngày).
  expect(await ui.find({ type: 'Text', text: /^TK3$/ })).toBeDefined()
  const tk3 = await ui.find({ type: 'Text', text: /^\s+5h còn\s+10% · 7d còn\s+80%  ↻5h 03:00 16\/12$/ })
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
  await clock.advance(60_000 * 14) // 14 lần hẹn giờ mỗi phút, còn trong TTL 15 phút
  expect(st.reads).toBe(1)
  await clock.advance(60_000 * 5) // phút thứ 19: quá TTL kể cả lệch ngẫu nhiên tối đa 20% (18 phút)
  expect(st.reads).toBe(2)
})

test('nút ↻ ép đọc ngay dù còn trong TTL', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await status($)
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(st.refreshes).toBe(0) // đọc không ép: không chạy `cswap list`
  await clock.advance(61_000) // ↻ ép tối đa một lần mỗi 60 giây
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(2)
  expect(st.refreshes).toBe(1) // ↻: đúng một `cswap list` làm mới cache…
  expect(st.calls.slice(-2)).toEqual(['list', 'json']) // …chạy ngay trước `--json`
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
  await clock.advance(61_000) // hẹn giờ phút gọi đọc không ép (còn trong TTL → bỏ qua)
  expect(st.reads).toBe(1)
  expect(st.refreshes).toBe(0) // session.start và nhịp mỗi phút không chạy `cswap list`
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(2)
  expect(st.refreshes).toBe(1)
  expect(st.calls.slice(-2)).toEqual(['list', 'json'])
  await ui.unmount()
})

test('JSON hợp lệ nhưng không có accounts: ghi quotaErr, giữ dữ liệu cũ', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 40, d7: 20 }))
  await status($)
  st.list = 'thông báo lạ\n{"error":"boom"}\n'
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await clock.advance(61_000)
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Lỗi đọc quota: .*accounts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+60%/ })).toBeDefined()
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
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false, tai_khoan: 2, tool_use_id: 'tu-e' } as never)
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
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  expect(t).toContain('tài khoản 3: ưu tiên')
})

test('giao_viec: ưu tiên nhưng quá ngưỡng thì rơi xuống tài khoản thường; lý do ghi email và điểm phạt', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'uu-tien' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 95, d7: 20 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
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
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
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
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never)
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '2'])
})

test('giao_viec: mọi tài khoản dùng được đều "không dùng" → Không giao được, nêu lý do', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '2': 'khong-dung', '3': 'khong-dung' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned.length).toBe(0)
  expect(t).toContain('Không giao được')
  expect(t).toContain('không dùng')
})

test('giao_viec: chỉ định tai_khoan thì bỏ qua mức ưu tiên', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  presetStore = { priority: { '3': 'khong-dung' } }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false, tai_khoan: 3 } as never))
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
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+60%/ })).toBeDefined()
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
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+\?% · 7d còn\s+89%/ })).toBeDefined()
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
  await clock.advance(61_000)
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Lỗi đọc quota: .*cswap hỏng/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+60%/ })).toBeDefined() // số liệu cũ vẫn còn
  await ui.unmount()
})

// ---- Quota dùng chung giữa các phiên: bản chung trong $.store, khoá đọc, lùi khi 429 ----

/** Bản quota chung do một phiên khác đã ghi vào `$.store` (khoá quotaCache). */
const sharedQuota = (o: Record<string, unknown> = {}) => ({
  quotaCache: {
    at: T0 - 60_000,
    accounts: [
      { number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 30, d7: 10 },
      { number: 3, active: false, status: 'ok', hasUsage: true, h5: 5, d7: 5 },
    ],
    backoffUntil: 0,
    failCount: 0,
    lockUntil: 0,
    tryAt: T0 - 60_000,
    err: '',
    ...o,
  },
})
/** Danh sách cswap mà usage bị 429 (không đọc được, kèm Retry-After nếu có). */
const RATE_LIMITED = (retryAt?: number) =>
  JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { number: 2, email: 'a@example.com', active: true, usageStatus: 'ok', usageAgeSeconds: 2000, usage: { fiveHour: { pct: 30 }, sevenDay: { pct: 10 } } },
      { number: 3, active: false, usageStatus: 'unavailable', usage: null, usageError: 'http-429', ...(retryAt ? { usageRetryAt: new Date(retryAt).toISOString() } : {}) },
    ],
  })
/** Đếm toast. */
function toastsOf(on: On) {
  const toasts: string[] = []
  on('ui.toast', (_$, e) => (toasts.push(e.text), { value: undefined }))
  return toasts
}

test('bản quota chung còn mới (phiên khác vừa đọc): session.start không gọi cswap, pane vẽ từ bản chung', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = sharedQuota()
  const st = countingCswap(on, ACCOUNTS({ h5: 90, d7: 90 }))
  stubSession(on)
  await startSession($)
  await clock.advance(60_000 * 3) // vài nhịp hẹn giờ mỗi phút, vẫn trong TTL
  expect(st.reads).toBe(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /TÀI KHOẢN · cập nhật 4' trước/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+70% · 7d còn\s+90%$/ })).toBeDefined() // số của bản chung, không phải của cswap
  await ui.unmount()
})

test('một phiên khác đang giữ khoá đọc: không gọi cswap; khoá hết hạn (phiên chết) thì đọc', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { quotaCache: { ...sharedQuota().quotaCache, at: 0, accounts: [], lockUntil: T0 + 90_000 } }
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await clock.advance(60_000)
  expect(st.reads).toBe(0)
  await clock.advance(60_000 * 2) // quá 90 giây
  expect(st.reads).toBe(1)
})

test('cswap báo 429: lùi 5 → 10 → 20 phút, hiện "dữ liệu cũ · thử lại HH:mm", dữ liệu cũ vẫn còn', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, RATE_LIMITED())
  const toasts = toastsOf(on)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // T0 = 17:00 giờ VN; lùi 5 phút → thử lại 17:05.
  expect(await ui.find({ type: 'Text', text: /TÀI KHOẢN · .*dữ liệu cũ · thử lại 17:05/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+5h còn\s+70% · 7d còn\s+90%$/ })).toBeDefined()
  await clock.advance(60_000 * 4)
  expect(st.reads).toBe(1) // còn trong thời gian lùi
  await clock.advance(60_000 * 2) // 17:06: đã hết lùi 5 phút
  expect(st.reads).toBe(2) // lỗi lần hai: lùi 10 phút (tới 17:15)
  expect(await ui.find({ type: 'Text', text: /thử lại 17:15/ })).toBeDefined()
  await clock.advance(60_000 * 8)
  expect(st.reads).toBe(2) // 17:14
  await clock.advance(60_000 * 2)
  expect(st.reads).toBe(3) // lỗi lần ba: lùi 20 phút (tới 17:35)
  expect(await ui.find({ type: 'Text', text: /thử lại 17:35/ })).toBeDefined()
  void toasts
  // Hết 429: lần đọc kế tiếp thành công thì dấu "dữ liệu cũ" biến mất.
  st.list = ACCOUNTS({ h5: 10, d7: 10 })
  await clock.advance(60_000 * 21)
  expect(st.reads).toBe(4)
  expect(await ui.find({ type: 'Text', text: /dữ liệu cũ/ })).toBeUndefined()
  await ui.unmount()
})

test('một tài khoản cần đăng nhập lại (lastGoodAgeSeconds lớn) cạnh tài khoản tốt: không lùi, mốc cập nhật được làm mới', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const list = JSON.stringify({
    accounts: [
      { number: 2, email: 'a@example.com', active: true, usageStatus: 'ok', usageAgeSeconds: 3, usage: { fiveHour: { pct: 30 }, sevenDay: { pct: 10 } } },
      { number: 4, active: false, usageStatus: 'relogin_required', usage: null, lastGoodAgeSeconds: 5000 },
    ],
  })
  const st = countingCswap(on, list)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /dữ liệu cũ/ })).toBeUndefined()
  await clock.advance(60_000 * 19) // quá TTL (kể cả jitter): đọc lại ngay, không bị lùi
  expect(st.reads).toBe(2)
  expect(await ui.find({ type: 'Text', text: /TÀI KHOẢN · cập nhật [0-4]' trước/ })).toBeDefined()
  await ui.unmount()
})

test('mọi tài khoản dùng được đều http-429: lùi', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const list = JSON.stringify({
    accounts: [
      { number: 2, active: true, usageStatus: 'unavailable', usage: null, usageError: 'http-429' },
      { number: 3, active: false, usageStatus: 'unavailable', usage: null, usageError: 'http-429' },
      { number: 4, active: false, usageStatus: 'relogin_required', usage: null, lastGoodAgeSeconds: 5000 },
    ],
  })
  const st = countingCswap(on, list)
  stubSession(on)
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /dữ liệu cũ · thử lại 17:05/ })).toBeDefined()
  await clock.advance(60_000 * 4)
  expect(st.reads).toBe(1)
  await ui.unmount()
})

test('429: số liệu cũ giữ lại tối đa 2 giờ (usageAt), quá thì bỏ; status lấy từ hàng mới', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const old = (h: number) => ({ number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 30, d7: 10, usageAt: T0 - h * 3_600_000 })
  presetStore = sharedQuota({ at: T0 - 3 * 3_600_000, tryAt: T0 - 3 * 3_600_000, accounts: [old(1), { ...old(3), number: 3, active: false }] })
  const list = JSON.stringify({
    accounts: [2, 3].map(n => ({ number: n, email: n === 2 ? 'a@example.com' : undefined, active: n === 2, usageStatus: 'unavailable', usage: null, usageError: 'http-429' })),
  })
  countingCswap(on, list)
  const t = textOf({ result: ((await status($)) as { text: string }).text })
  expect(t).toMatch(/Tài khoản 2 .*đang đăng nhập: 5 giờ 30%, 7 ngày 10%/) // 1 giờ trước: còn dùng
  expect(t).toMatch(/Tài khoản 3: không dùng được \(unavailable\)/) // 3 giờ trước: bỏ
  void clock
})

test('bản plugin mới nạp lần đầu: xoá bản quota cũ (cả backoff) và đọc cswap một lần; cùng bản thì không đọc', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  // Bản cũ còn mới và đang lùi: nếu không xoá thì không có lần đọc nào.
  presetStore = { ...sharedQuota({ failCount: 3, backoffUntil: T0 + 3_600_000 }), quotaCacheVersion: '0.8.1' }
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('fs.read', () => ({ value: JSON.stringify({ name: 'conductor', version: '0.8.2' }) }) as never)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1)
  await startSession($) // cùng bản: dùng bản vừa đọc, không đọc nữa
  await clock.settle()
  expect(st.reads).toBe(1)
})

test('bản mới nạp lần đầu mà cswap 429: giữ số liệu cũ nên giao_viec vẫn chọn được tài khoản', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { ...sharedQuota({ failCount: 3, backoffUntil: T0 + 3_600_000 }), quotaCacheVersion: '0.8.1' }
  const { st, spawned } = countingWorker(on, RATE_LIMITED())
  on('fs.read', () => ({ value: JSON.stringify({ name: 'conductor', version: '0.8.2' }) }) as never)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1) // đã đọc lại một lần, gặp 429
  const r = await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never)
  expect(textOf(r)).toContain('OK')
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3']) // số của bản chung (TK3 ít dùng) còn dùng được
  expect(st.reads).toBe(1)
})

test('bản đang cài cũ hơn bản đã ghi (hai bản chạy song song): không xoá backoff', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { ...sharedQuota({ failCount: 3, backoffUntil: T0 + 3_600_000 }), quotaCacheVersion: '0.9.0' }
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('fs.read', () => ({ value: JSON.stringify({ name: 'conductor', version: '0.8.2' }) }) as never)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(0)
})

test('cùng bản plugin: bản quota cũ còn mới / đang lùi thì session.start không đọc', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { ...sharedQuota({ failCount: 3, backoffUntil: T0 + 3_600_000 }), quotaCacheVersion: '0.8.2' }
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('fs.read', () => ({ value: JSON.stringify({ name: 'conductor', version: '0.8.2' }) }) as never)
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(0)
})

test('429 kèm Retry-After dài: lùi theo Retry-After (tối đa 60 phút)', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, RATE_LIMITED(T0 + 30 * 60_000))
  stubSession(on)
  await startSession($)
  await clock.settle()
  expect(st.reads).toBe(1)
  await clock.advance(60_000 * 29)
  expect(st.reads).toBe(1) // 5 phút đã qua, nhưng Retry-After bắt đợi 30 phút
  await clock.advance(60_000 * 2)
  expect(st.reads).toBe(2)
})

test('nút ↻: tối đa một lần mỗi 60 giây; đang lùi thì không đọc và toast giờ thử lại', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  const st = countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  const toasts = toastsOf(on)
  await status($)
  expect(st.reads).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(1) // vừa đọc chưa tới 60 giây
  expect(st.refreshes).toBe(0) // bị chặn 60 giây: cũng không chạy `cswap list`
  expect(toasts.some(t => /chưa tới 60 giây/.test(t))).toBe(true)
  await clock.advance(61_000)
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(2)
  expect(st.refreshes).toBe(1)
  expect(st.calls.slice(-2)).toEqual(['list', 'json'])
  await ui.press({ key: 'quota-refresh' }) // bấm dồn: bỏ qua
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(2)
  expect(st.refreshes).toBe(1)
  // Đang lùi vì 429: bấm ↻ không đọc, toast giờ thử lại.
  st.list = RATE_LIMITED()
  await clock.advance(61_000)
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(3)
  await clock.advance(61_000)
  await ui.press({ key: 'quota-refresh' })
  await clock.settle()
  expect(st.reads).toBe(3)
  expect(st.refreshes).toBe(2) // đang lùi: không đọc, cũng không chạy `cswap list`
  expect(toasts.some(t => /Quota đang bị giới hạn, thử lại sau 17:0\d/.test(t))).toBe(true)
  await ui.unmount()
})

/** countingCswap + worker giả (spawn) để chạy giao_viec thật. */
function countingWorker(on: On, list: string) {
  const st = countingCswap(on, list)
  const spawned: string[][] = []
  on('process.spawn', async function* (_$, e) {
    spawned.push([...e.argv])
    yield { stream: 'stdout' as const, text: '{"type":"result","result":"OK","session_id":"s-q"}\n' }
    return { value: { code: 0, signal: null } }
  })
  return { st, spawned }
}

test('giao_viec không ép đọc: bản chung còn mới thì không gọi cswap list, vẫn chọn tài khoản từ bản chung', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota()
  const { st, spawned } = countingWorker(on, ACCOUNTS({ h5: 90, d7: 90 }))
  const r = await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never)
  expect(textOf(r)).toContain('OK')
  expect(st.reads).toBe(0)
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3']) // TK3 ít dùng nhất theo bản chung
})

test('giao_viec: bản chung quá TTL thì đọc một lần; đang lùi vì 429 thì dùng số liệu cũ, không gọi cswap', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = sharedQuota({ at: T0 - 30 * 60_000, tryAt: T0 - 30 * 60_000 })
  const { st, spawned } = countingWorker(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never)
  expect(st.reads).toBe(1)
  st.list = RATE_LIMITED()
  await clock.advance(60_000 * 20)
  await $.tool.call({ tool: TOOL, viec: 'y', muc: 'nhe', cho_sua: false } as never) // quá TTL: đọc, gặp 429
  expect(st.reads).toBe(2)
  await $.tool.call({ tool: TOOL, viec: 'z', muc: 'nhe', cho_sua: false } as never) // đang lùi: không đọc, vẫn giao được
  await $.tool.call({ tool: TOOL, viec: 'w', muc: 'nhe', cho_sua: false } as never)
  expect(st.reads).toBe(2)
  expect(spawned.length).toBe(4)
})

// ---- Mở lại / reload: nhật ký việc đã giao ($.store 'jobs') ----

const TOOL_LIST = 'mcp__conductor__viec_da_giao'

/** Một dòng nhật ký mẫu (mặc định: việc gián đoạn của TK2 ở C:/repo, nhịp cuối 5 phút trước T0). */
const JOB = (o: Record<string, unknown> = {}) => ({
  id: 'j1',
  convId: 'conv-old',
  cwd: 'C:/repo',
  title: 'Sửa API om-order',
  brief: 'brief gốc',
  muc: 'thuong',
  model: 'sonnet',
  account: 2,
  choSua: true,
  state: 'gian-doan',
  startedAt: T0 - 600_000,
  beatAt: T0 - 300_000,
  stepCount: 7,
  lastSteps: ['Edit a.go'],
  ...o,
})

/** Hội thoại + thư mục hiện tại của phiên thử. */
function stubConv(on: On) {
  on('session.id', () => ({ value: 'conv-1' }) as never)
  on('session.cwd', () => ({ value: 'C:/repo' }) as never)
}

/**
 * Nhật ký đang có, đọc qua tool `viec_da_giao` (tat_ca_thu_muc): bộ test không có tay cầm đọc store.
 * Tool ẩn việc 'bo-qua' và chỉ trả tối đa 20 việc mới nhất.
 */
async function listed($: { tool: { run: (x: never) => Promise<{ result?: unknown; deny?: string }> } }) {
  const text = textOf(await $.tool.call({ tool: TOOL_LIST, tat_ca_thu_muc: true } as never))
  const items = text
    .split(/\n(?=- \[)/)
    .filter(b => b.startsWith('- ['))
    .map(block => ({
      block,
      state: /^- \[([^\]]+)\]/.exec(block)?.[1] ?? '',
      title: /^- \[[^\]]+\] (.*)$/m.exec(block)?.[1] ?? '',
      session: /session_id: (\S+)/.exec(block)?.[1],
      steps: Number(/· (\d+) bước/.exec(block)?.[1] ?? NaN),
    }))
  return { text, items }
}

test('gộp nhật ký: phiên khác revive việc A trong lúc phiên này sửa việc B thì A giữ nguyên bản revive', async () => {
  const base = [JOB({ id: 'a', state: 'ok', endedAt: T0 - 1000 }), JOB({ id: 'b', state: 'run', beatAt: T0 - 5000 })] as never[]
  const next = [base[0], { ...(base[1] as object), beatAt: T0 }] as never[] // phiên này chỉ sửa B
  const latest = [JOB({ id: 'a', state: 'run', beatAt: T0 }), base[1]] as never[] // phiên khác revive A
  const merged = mergeJobs(base, next, latest) as unknown as Array<{ id: string; state: string; beatAt: number; endedAt?: number }>
  expect(merged.find(j => j.id === 'a')?.state).toBe('run')
  expect(merged.find(j => j.id === 'a')?.endedAt).toBeUndefined()
  expect(merged.find(j => j.id === 'b')?.beatAt).toBe(T0)
})

test('nhật ký: ghi việc kèm workerSession ngay sau dòng init, trước khi worker xong', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  stubConv(on)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), 'hang') // phát dòng init (s-hang) rồi treo
  const pending = $.tool.call({ tool: TOOL, viec: 'Sửa trang chủ\nchi tiết', muc: 'thuong', cho_sua: true } as never)
  await clock.advance(1000)
  // Worker đã phát dòng init rồi treo: chưa xong mà nhật ký phải có session_id.
  const mid = (await listed($)).items
  expect(mid.length).toBe(1)
  expect(mid[0]?.state).toBe('đang chạy')
  expect(mid[0]?.session).toBe('s-hang')
  expect(mid[0]?.title).toBe('Sửa trang chủ')
  expect(mid[0]?.block).toContain('tài khoản 3')
  await clock.advance(4 * 60_000)
  await clock.advance(2 * 60_000)
  textOf(await pending)
  const end = (await listed($)).items
  expect(end.length).toBe(1)
  expect(end[0]?.state).toBe('bị ngắt (treo / quá trần)')
  expect(end[0]?.session).toBe('s-hang')
  expect(end[0]?.block).toContain('file đã đổi: src/a.ts')
})

test('session.start: việc run cũ (beatAt quá 90 giây) → gian-doan, việc run còn nhịp giữ nguyên, có toast', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = {
    jobs: [
      JOB({ id: 'old', title: 'Việc cũ', state: 'run', beatAt: T0 - 200_000 }),
      JOB({ id: 'fresh', title: 'Việc còn nhịp', state: 'run', beatAt: T0 - 10_000 }),
    ],
  }
  const toasts: string[] = []
  on('ui.toast', (_$, e) => (toasts.push(e.text), { value: undefined }))
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  stubConv(on)
  await startSession($)
  await clock.settle()
  const items = (await listed($)).items
  expect(items.find(j => j.title === 'Việc cũ')?.state).toBe('gián đoạn')
  expect(items.find(j => j.title === 'Việc còn nhịp')?.state).toBe('đang chạy')
  expect(toasts.some(t => /^1 việc giao trước đó bị gián đoạn — xem pane Conductor$/.test(t))).toBe(true)
})

test('pane: khối VIỆC TRƯỚC ĐÓ có ▶ làm tiếp; bấm thì prompt.submit có tiep_phien', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ workerSession: 'sess-1' })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  const sent: string[] = []
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^VIỆC TRƯỚC ĐÓ$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /⚠ Sửa API om-order/ }))?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /sonnet · a@example\.com · 7 bước · 5 phút trước/ })).toBeDefined()
  expect((await ui.find({ key: 'resume-j1' }))?.type).toBe('Button')
  expect((await ui.find({ key: 'dismiss-j1' }))?.type).toBe('Button')
  await ui.press({ key: 'resume-j1' })
  await clock.settle()
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('tiep_phien=sess-1')
  expect(sent[0]).toContain('tai_khoan=2')
  expect(sent[0]).toContain('muc=thuong')
  expect(sent[0]).toContain('cho_sua=true')
  expect(sent[0]).toContain('Việc gốc: Sửa API om-order')
  await ui.unmount()
})

test('pane: việc gián đoạn chưa có session_id thì lời nhắc yêu cầu giao lại từ đầu kèm brief gốc', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB()] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  const sent: string[] = []
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'resume-j1' })
  await clock.settle()
  expect(sent[0]).not.toContain('tiep_phien')
  expect(sent[0]).toContain('giao lại từ đầu')
  expect(sent[0]).toContain('brief gốc')
  await ui.unmount()
})

test('pane: ✕ bỏ qua → state bo-qua, việc biến khỏi khối', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ workerSession: 'sess-1' })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'resume-j1' })).toBeDefined()
  await ui.press({ key: 'dismiss-j1' })
  await clock.settle()
  // 'bo-qua' bị viec_da_giao ẩn: việc biến khỏi danh sách.
  expect((await listed($)).text).toContain('Không có việc nào')
  expect(await ui.find({ key: 'resume-j1' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /VIỆC TRƯỚC ĐÓ/ })).toBeUndefined() // hết dữ liệu thì khối ẩn
  await ui.unmount()
})

test('pane: việc đã xong hiện trong danh sách thu gọn (mặc định đóng), bấm history-toggle để mở', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = {
    jobs: [
      JOB({ id: 'h1', title: 'Việc xong', state: 'ok', endedAt: T0 - 120_000 }),
      JOB({ id: 'h2', title: 'Việc lỗi', state: 'err', endedAt: T0 - 3 * 3_600_000 }),
      JOB({ id: 'h3', title: 'Việc ở thư mục khác', state: 'ok', cwd: 'C:/other', endedAt: T0 - 60_000 }),
    ],
  }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'history-toggle' }))?.type).toBe('Button')
  expect(await ui.find({ type: 'Text', text: /Việc xong/ })).toBeUndefined()
  await ui.press({ key: 'history-toggle' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /✓ Việc xong · sonnet · 2 phút trước/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✗ Việc lỗi · sonnet · lỗi · 3 giờ trước/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Việc lỗi/ }))?.props.color).toBe('error')
  await ui.press({ key: 'history-hide-h2' }) // × ẩn khỏi pane, nhật ký giữ nguyên
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Việc lỗi/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Việc ở thư mục khác/ })).toBeUndefined()
  await ui.unmount()
})

test('viec_da_giao: liệt kê việc của thư mục hiện tại, mới nhất trước; lọc chi_gian_doan / tat_ca_thu_muc; bỏ việc bo-qua', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = {
    jobs: [
      JOB({ id: 'a', title: 'Việc A', workerSession: 'sess-a', startedAt: T0 - 1000 }),
      JOB({ id: 'b', title: 'Việc B', state: 'ok', startedAt: T0 - 5000, endedAt: T0 - 4000, workerSession: 'sess-b', result: 'KẾT QUẢ B', changed: ['src/b.ts'] }),
      JOB({ id: 'c', title: 'Việc C khác thư mục', cwd: 'C:/other', state: 'ok', startedAt: T0 - 2000 }),
      JOB({ id: 'd', title: 'Việc D bỏ qua', state: 'bo-qua' }),
    ],
  }
  mock.store(on, takeStore())
  stubConv(on)
  const t = textOf(await $.tool.call({ tool: TOOL_LIST } as never))
  expect(t).toContain('Việc A')
  expect(t.indexOf('Việc A')).toBeLessThan(t.indexOf('Việc B'))
  expect(t).toContain('[gián đoạn]')
  expect(t).toContain('session_id: sess-a')
  expect(t).toContain('tiep_phien="sess-a"')
  expect(t).toContain('src/b.ts')
  expect(t).toContain('KẾT QUẢ B')
  expect(t).not.toContain('Việc C')
  expect(t).not.toContain('Việc D')
  const onlyBroken = textOf(await $.tool.call({ tool: TOOL_LIST, chi_gian_doan: true } as never))
  expect(onlyBroken).toContain('Việc A')
  expect(onlyBroken).not.toContain('Việc B')
  const all = textOf(await $.tool.call({ tool: TOOL_LIST, tat_ca_thu_muc: true } as never))
  expect(all).toContain('Việc C khác thư mục')
})

test('giao_viec với tiep_phien cập nhật việc cũ (tìm theo workerSession), không tạo việc mới', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'old', workerSession: 's-old', stepCount: 3, title: 'Việc gốc' })] }
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [
    '{"type":"system","subtype":"init","session_id":"s-new"}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"src/a.ts"}}]}}',
    '{"type":"result","result":"XONG","total_cost_usd":0.1,"session_id":"s-new"}',
  ])
  await $.tool.call({ tool: TOOL, viec: 'Làm tiếp việc đang dở', muc: 'thuong', cho_sua: true, tai_khoan: 2, tiep_phien: 's-old' } as never)
  const { items } = await listed($)
  expect(items.length).toBe(1) // không có dòng mới
  expect(items[0]?.state).toBe('xong')
  expect(items[0]?.title).toBe('Việc gốc') // giữ tiêu đề gốc, không lấy "Làm tiếp việc đang dở"
  expect(items[0]?.steps).toBe(4) // 3 bước cũ + 1 bước mới
  expect(items[0]?.session).toBe('s-new')
  expect(items[0]?.block).toContain('kết quả: XONG')
})

// Trần 60 việc không kiểm được qua tool (viec_da_giao chỉ trả ≤ 20) và test không đọc được store: chỉ kiểm phần bỏ việc quá 30 ngày.
test('nhật ký bỏ việc quá 30 ngày ở lần ghi kế tiếp, việc còn hạn giữ nguyên', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = {
    jobs: [
      JOB({ id: 'recent', title: 'Việc gần đây', state: 'ok', startedAt: T0 - 29 * 86_400_000, endedAt: T0 - 29 * 86_400_000 }),
      JOB({ id: 'ancient', title: 'Việc quá cũ', state: 'ok', startedAt: T0 - 40 * 86_400_000, endedAt: T0 - 40 * 86_400_000 }),
    ],
  }
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.call({ tool: TOOL, viec: 'việc mới', muc: 'nhe', cho_sua: false } as never)
  const titles = (await listed($)).items.map(i => i.title)
  expect(titles).toEqual(['việc mới', 'Việc gần đây'])
})

// ---- Việc đang chạy không bị đánh dấu nhầm; chống mở trùng; lỗi giữa chừng không kẹt 'run' ----

/** Phiên đầy đủ (session.start + hẹn giờ) với worker treo sau dòng init. Mọi stand-in đăng ký trước lần gọi `$` đầu tiên. */
function liveSetup(on: On) {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  stubSession(on)
  stubConv(on)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), 'hang')
  return clock
}
const END = (reason: string) => ({ reason, sessionId: 'conv-1', resume: {} }) as never

test('việc còn chạy bị đánh dấu gián đoạn (thoát giả) → nhịp 30 giây đưa về đang chạy, không để mở trùng', async ($, on) => {
  const clock = liveSetup(on)
  await startSession($)
  await clock.settle()
  const pending = $.tool.call({ tool: TOOL, viec: 'Việc sống', muc: 'nhe', cho_sua: false } as never)
  await clock.advance(1000)
  expect((await listed($)).items[0]?.state).toBe('đang chạy')
  await $.session.end(END('prompt_input_exit')) // thoát thật: đánh dấu ngay
  expect((await listed($)).items[0]?.state).toBe('gián đoạn')
  await clock.advance(30_000) // worker vẫn còn chạy ở module này → nhịp kế tiếp phải đưa về 'run'
  expect((await listed($)).items[0]?.state).toBe('đang chạy')
  await clock.advance(6 * 60_000)
  textOf(await pending)
})

test("session.end lý do 'clear' / 'resume' không đánh dấu gián đoạn", async ($, on) => {
  const clock = liveSetup(on)
  await startSession($)
  await clock.settle()
  const pending = $.tool.call({ tool: TOOL, viec: 'Việc sống', muc: 'nhe', cho_sua: false } as never)
  await clock.advance(1000)
  await $.session.end(END('clear'))
  expect((await listed($)).items[0]?.state).toBe('đang chạy')
  await $.session.end(END('resume'))
  expect((await listed($)).items[0]?.state).toBe('đang chạy')
  await clock.advance(6 * 60_000)
  textOf(await pending)
})

test('bấm ▶ làm tiếp hai lần cùng lúc: prompt.submit đúng một lần, việc được giữ chỗ là đang chạy', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ workerSession: 'sess-1' })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  on('ui.toast', () => ({ value: undefined }))
  const sent: string[] = []
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await Promise.all([ui.press({ key: 'resume-j1' }), ui.press({ key: 'resume-j1' }).catch(() => undefined)])
  await clock.settle()
  expect(sent.length).toBe(1)
  expect((await listed($)).items[0]?.state).toBe('đang chạy') // giữ chỗ: nhịp mới + resumeSentAt
  await ui.unmount()
})

test('giao_viec tiep_phien: từ chối khi đang có worker khác chạy (nhịp mới), nhận khi nhịp là của cú bấm ▶ làm tiếp', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'busy', title: 'Việc đang chạy', state: 'run', beatAt: T0 - 10_000, workerSession: 'sess-busy' })] }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"sess-busy"}'])
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'Làm tiếp', muc: 'nhe', cho_sua: false, tiep_phien: 'sess-busy' } as never))
  expect(t).toContain('không mở trùng')
  expect(t).toContain('sess-busy')
  expect(spawned.length).toBe(0)
})

test('giao_viec tiep_phien: việc do cú bấm ▶ giữ chỗ (resumeSentAt = beatAt) thì được làm tiếp, không tạo dòng mới', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'held', title: 'Việc giữ chỗ', state: 'run', beatAt: T0 - 5000, resumeSentAt: T0 - 5000, workerSession: 'sess-held' })] }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"sess-held"}'])
  await $.tool.call({ tool: TOOL, viec: 'Làm tiếp', muc: 'nhe', cho_sua: false, tiep_phien: 'sess-held' } as never)
  expect(spawned.length).toBe(1)
  const { items } = await listed($)
  expect(items.length).toBe(1)
  expect(items[0]?.state).toBe('xong')
  expect(items[0]?.title).toBe('Việc giữ chỗ')
})

test('hai giao_viec song song cùng tiep_phien: chỉ một worker chạy, lời gọi còn lại bị từ chối', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'p', title: 'Việc song song', workerSession: 'sess-p' })] }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"sess-p"}'])
  const call = () => $.tool.call({ tool: TOOL, viec: 'Làm tiếp', muc: 'nhe', cho_sua: false, tiep_phien: 'sess-p' } as never)
  const [a, b] = await Promise.all([call(), call()])
  const texts = [textOf(a), textOf(b)]
  expect(spawned.length).toBe(1)
  expect(texts.filter(t => t.includes('không mở trùng')).length).toBe(1)
  expect(texts.filter(t => t.includes('OK')).length).toBe(1)
  const { items } = await listed($)
  expect(items.length).toBe(1)
  expect(items[0]?.state).toBe('xong')
})

test('giao_viec tiep_phien khi chính module này đang chạy việc đó (dù bị đánh dấu gián đoạn): từ chối, không mở worker thứ hai', async ($, on) => {
  const clock = liveSetup(on)
  await startSession($)
  await clock.settle()
  const pending = $.tool.call({ tool: TOOL, viec: 'Việc sống', muc: 'nhe', cho_sua: false } as never)
  await clock.advance(1000) // worker phát init (s-hang) rồi treo
  await $.session.end(END('prompt_input_exit')) // việc thành 'gián đoạn' nhưng vẫn đang chạy ở đây
  expect((await listed($)).items[0]?.state).toBe('gián đoạn')
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'Làm tiếp', muc: 'nhe', cho_sua: false, tiep_phien: 's-hang' } as never))
  expect(t).toContain('không mở trùng')
  expect(t).toContain('s-hang')
  await clock.advance(6 * 60_000)
  textOf(await pending)
})

test('giao_viec thoát sớm sau khi giữ chỗ (không có tài khoản): việc về lại gián đoạn ngay, không phải chờ 90 giây', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'r', title: 'Việc nhả chỗ', workerSession: 'sess-r' })] }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 100, d7: 20 }, { h5: 100, d7: 30 }), []) // mọi tài khoản quá ngưỡng
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'Làm tiếp', muc: 'nhe', cho_sua: false, tiep_phien: 'sess-r' } as never))
  expect(t).toContain('Không giao được')
  expect(spawned.length).toBe(0)
  expect((await listed($)).items[0]?.state).toBe('gián đoạn')
})

test('markStaleNodes chỉ đụng nút worker CLI: nút subagent đang chạy vẫn giữ nguyên sau session.start', async ($, on) => {
  treeBase(on, false)
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  stubConv(on)
  await spawn($, 'Sua API', 'conductor:coder') // subagent đang chạy, chưa có agent.report
  await startSession($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^● conductor:coder · claude-sonnet-5-5$/ })).toBeDefined() // vẫn 'run', không thành ⚠
  expect(await ui.find({ type: 'Text', text: /⚠ conductor:coder/ })).toBeUndefined()
  await ui.unmount()
})

// Không có test ném lỗi thật: hook giả ném lỗi làm hỏng cả test (bộ kit coi là hook bị bỏ qua + test fail),
// nên nhánh `finally` ghi 'err' khi ném trước lúc ghi trạng thái cuối chưa được kiểm trực tiếp. Đây là đường gần nhất: worker lỗi.
test('worker lỗi (spawn chạy rồi thoát mã 1): việc là lỗi, viec_da_giao hiện lỗi, không kẹt đang chạy', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s-err"}\n' }
    yield { stream: 'stderr' as const, text: 'cswap hỏng\n' }
    return { value: { code: 1, signal: null } }
  })
  await $.tool.call({ tool: TOOL, viec: 'Việc worker lỗi', muc: 'nhe', cho_sua: false } as never)
  const { items } = await listed($)
  expect(items.length).toBe(1)
  expect(items[0]?.state).toBe('lỗi')
  expect(items[0]?.session).toBe('s-err')
})

// ---- Cây: con của Điều phối xếp dọc, cháu xếp ngang; đường nối co giãn theo hàng ----

test('cây: việc con của Điều phối xếp dọc (├─▶ / └─▶ + │), cháu xếp ngang (───▶, ─┬─▶ / └─▶); cột nối co giãn theo hàng, cả terminal / desktop / vscode', async ($, on) => {
  treeBase(on)
  const SURFACES = ['terminal', 'desktop', 'vscode'] as const
  const count = async (ui: { findAll: (q: never) => Promise<unknown[]> }, re: RegExp) => (await ui.findAll({ type: 'Text', text: re } as never)).length
  await spawn($, 'A', 'conductor:coder')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await count(ui, /^└─▶$/)).toBe(1)
    expect(await count(ui, /^├─▶$/)).toBe(0)
    expect(await count(ui, /^│/)).toBe(0) // một con: không có đường dọc đi tiếp
    await ui.unmount()
  }
  await spawn($, 'B', 'conductor:search')
  await spawn($, 'C', 'conductor:search')
  // VS Code không cắt lớp absolute: chỉ đầu nhánh, cột rộng hơn đầu nhánh 1 ô, không có dải │, không absolute / overflow.
  {
    const ui = await $.ui.mount({ ...PANE, surface: 'vscode' })
    expect(await count(ui, /^├─▶$/)).toBe(2)
    expect(await count(ui, /^└─▶$/)).toBe(1)
    expect(await count(ui, /│/)).toBe(0)
    const rail = await ui.find({ key: 'rail-ag-B' })
    expect(rail?.props.overflow).toBeUndefined()
    expect(rail?.props.position).toBeUndefined()
    expect(rail?.props.width).toBe(4)
    expect((await ui.find({ type: 'Text', text: /^├─▶$/ }))?.props.wrap).toBe('truncate-end')
    expect((await ui.find({ key: 'root-kids' }))?.props.marginLeft).toBe(2)
    await ui.unmount()
  }
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await count(ui, /^├─▶$/)).toBe(2)
    expect(await count(ui, /^└─▶$/)).toBe(1)
    expect(await count(ui, /^│ {2}$/)).toBeGreaterThan(0)
    // Không đếm dòng: hàng kéo giãn cột nối, cột cắt phần thừa của lớp dòng │ nằm `absolute`.
    expect((await ui.find({ key: 'edge-ag-A' }))?.props.alignItems).toBe('stretch')
    const rail = await ui.find({ key: 'rail-ag-B' })
    expect(rail?.props.overflow).toBe('hidden')
    expect(rail?.props.position).toBe('relative')
    expect((await ui.find({ key: 'root-kids' }))?.props.marginLeft).toBe(2)
    await ui.unmount()
  }
  await spawn($, 'A1', 'conductor:search', 'ag-A')
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await count(ui, /^───▶$/)).toBe(1)
  await ui.unmount()
  await spawn($, 'A2', 'conductor:search', 'ag-A')
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await count(ui, /^─┬─▶$/)).toBe(1)
  expect(await count(ui, /^ └─▶$/)).toBe(1)
  expect(await count(ui, /^───▶$/)).toBe(0)
  await ui.unmount()
})

test('cây: việc mới nhất lên đầu, ở tầng con lẫn tầng cháu', async ($, on) => {
  treeBase(on)
  for (const d of ['A', 'B', 'C']) await spawn($, d, 'conductor:search')
  for (const d of ['C1', 'C2', 'C3']) await spawn($, d, 'conductor:search', 'ag-C')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const titles = (await ui.findAll({ type: 'Text', text: /^(A|B|C|C1|C2|C3)$/ })).map(x => x.text)
  expect(titles).toEqual(['C', 'C3', 'C2', 'C1', 'B', 'A'])
  await ui.unmount()
})

// ---- 0.8.0: nút ẩn / hiện email ----

test('pane: 👁 Ẩn mail đổi email thành TK{n} và thẻ Điều phối thành "tài khoản app Claude"; bấm lại thì hiện; lựa chọn giữ sau session.start', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ email: 'a@example.com' })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('ui.toast', () => ({ value: undefined }))
  stubSession(on)
  stubConv(on)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as never)
  await startSession($)
  await clock.settle()
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // Mặc định: hiện email.
  expect((await ui.find({ key: 'toggle-email' }))?.type).toBe('Button')
  expect(await ui.find({ type: 'Text', text: /^👁 Ẩn mail$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^a@example\.com$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^a@example\.com · tài khoản điều phối$/ })).toBeDefined()
  // Ẩn: không còn email ở đâu; TK2 (đậm, đang đăng nhập), "tài khoản app Claude", dòng việc gián đoạn ghi TK2.
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /example\.com/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^TK2$/ }))?.props.bold).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^tài khoản app Claude$/ }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: /sonnet · TK2 · 7 bước/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^👁 Hiện mail$/ })).toBeDefined()
  // Bấm lại: hiện như cũ.
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^a@example\.com$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /tài khoản app Claude/ })).toBeUndefined()
  // Ẩn rồi mở phiên mới: vẫn ẩn (đọc từ $.store).
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  await ui.unmount()
  await startSession($)
  await clock.settle()
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /example\.com/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^tài khoản app Claude$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^👁 Hiện mail$/ })).toBeDefined()
  await ui.unmount()
})

test('toggle-email bấm hai lần liên tiếp (không chờ vẽ lại) → trở về hiện mail', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await Promise.all([ui.press({ key: 'toggle-email' }), ui.press({ key: 'toggle-email' }).catch(() => undefined)])
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^a@example\.com$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^👁 Ẩn mail$/ })).toBeDefined()
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^👁 Hiện mail$/ })).toBeDefined()
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^a@example\.com$/ })).toBeDefined()
  await ui.unmount()
})

test('ẩn mail: dòng email của thẻ CLI thành TK{n}, tiêu đề vẫn không có @TK', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  on('tool.call', () => ({ result: {} as never }))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), ['{"type":"result","result":"OK","session_id":"s"}'])
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false, tai_khoan: 2, tool_use_id: 'tu-e' } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'toggle-email' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /example\.com/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^✓ CLI · haiku$/ })).toBeDefined()
  const tk2 = await ui.findAll({ type: 'Text', text: /^TK2$/ })
  expect(tk2.some(m => m.props.dimColor === true)).toBe(true) // dòng mờ trên thẻ CLI
  await ui.unmount()
})

// ---- loai: review / tra-cuu / y-kien chạy trên tài khoản CLI ----

const OKLINE = (r: string) => `{"type":"result","result":"${r}","session_id":"s"}`

test('giao_viec loai=review: luôn chỉ đọc (kể cả cho_sua=true), brief có lời dặn review, muc mặc định theo rủi ro, thẻ ghi "CLI review"', async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('Không thấy lỗi')], { stdout: ' M db/migrations/001_init.sql\n', exitCode: 0 })
  await $.tool.call({ tool: TOOL, viec: 'Sửa API', muc: 'kho', cho_sua: true, tool_use_id: 'tu-w' } as never)
  const t = textOf(await $.tool.call({ tool: TOOL, loai: 'review', viec: 'Vừa sửa API om-order', cho_sua: true, tool_use_id: 'tu-r' } as never))
  const argv = spawned[1] ?? []
  expect(argv.slice(5, 7)).toEqual(['--model', 'opus']) // chạm migration: rủi ro cao → kho
  expect(argv).not.toContain('acceptEdits')
  expect(argv).toContain('--disallowedTools') // review chỉ đọc: tắt Edit/Write
  expect(spawned[0]).not.toContain('--disallowedTools') // lần 'lam' cho_sua vẫn sửa được
  expect(lastInputs[1]).toContain('[REVIEW')
  expect(lastInputs[1]).toContain('git diff --cached')
  expect(lastInputs[1]).toContain('Không thấy lỗi')
  expect(lastInputs[1]).toContain('Vừa sửa API om-order')
  expect(lastInputs[0]).toBe('Sửa API') // việc 'lam' không bị gắn lời dặn
  expect(t).toContain('review · opus')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^✓ CLI review · opus@TK3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^✓ CLI · opus@TK3/ })).toBeDefined()
  await ui.unmount()
})

test('giao_viec loai=review chưa có lần sửa nào: mặc định sonnet; muc truyền vào thì theo muc', async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm', muc: 'nhe' } as never)
  expect(spawned[0]?.slice(5, 7)).toEqual(['--model', 'sonnet'])
  expect(spawned[1]?.slice(5, 7)).toEqual(['--model', 'haiku'])
})

test('giao_viec loai=tra-cuu mặc định haiku, y-kien mặc định opus, cả hai chỉ đọc; không truyền muc / cho_sua vẫn hợp lệ', async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  await $.tool.call({ tool: TOOL, loai: 'tra-cuu', viec: 'Tìm nơi gọi OmOrder', cho_sua: true } as never)
  await $.tool.call({ tool: TOOL, loai: 'y-kien', viec: 'Nên chọn A hay B?' } as never)
  expect(spawned[0]?.slice(5, 7)).toEqual(['--model', 'haiku'])
  expect(spawned[1]?.slice(5, 7)).toEqual(['--model', 'opus'])
  expect(spawned[0]).not.toContain('acceptEdits')
  expect(spawned[1]).not.toContain('acceptEdits')
  expect(lastInputs[0]).toContain('Tìm nơi gọi OmOrder')
  expect(lastInputs[0]).toContain('CHỈ ĐỌC')
  // loai='lam' không truyền muc: thuong (sonnet), chỉ đọc khi không cho_sua.
  await $.tool.call({ tool: TOOL, viec: 'x' } as never)
  expect(spawned[2]?.slice(5, 7)).toEqual(['--model', 'sonnet'])
  expect(spawned[2]).not.toContain('acceptEdits')
})

test('review thành công xoá "chưa review" (cho kết thúc, không nhắc); chưa review thì Stop nhắc giao review', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('Không thấy lỗi')])
  await $.tool.call(CODE_EDIT)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain("loai='review'")
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('chỉ sửa tài liệu thì không chặn / không nhắc; sửa code thì có', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  const edit = (tool: string, path: string, key = 'file_path') => $.tool.call({ tool, [key]: path, agentId: 'a1' } as never)

  await edit('Write', 'docs/README.md')
  await edit('Edit', 'C:\\repo\\CHANGELOG')
  await edit('Write', 'notes/Guide.TXT')
  await edit('NotebookEdit', 'n/readme.mdx', 'notebook_path')
  expect(await stop()).toBeUndefined()

  await edit('Write', 'config.json')
  expect(await stop()).toContain('chưa review')
})

test('Write vào .ts từ subagent thì chặn kết thúc', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  await $.tool.call({ tool: 'Write', file_path: 'src/a.ts', content: 'x', agentId: 'a1' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

async function workerEdits(
  $: { tool: { run: (x: never) => Promise<unknown> }; classic: { Stop: (x: { stop_hook_active: boolean }) => Promise<{ block?: string }> } },
  on: On, git: { stdout: string; exitCode: number }) {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('xong')], git)
  await $.tool.call({ tool: TOOL, viec: 'sửa', muc: 'nhe', cho_sua: true } as never)
  return (await $.classic.Stop({ stop_hook_active: false })).block
}

test('giao_viec cho_sua: worker chỉ đổi tài liệu (docs/x.md, CHANGELOG) → không dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M docs/x.md\n?? CHANGELOG\n', exitCode: 0 })).toBeUndefined()
})

test('giao_viec cho_sua: docs/a.md → không dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M docs/a.md\n', exitCode: 0 })).toBeUndefined()
})

test('giao_viec cho_sua: agents/coder.md → dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M agents/coder.md\n', exitCode: 0 })).toContain('chưa review')
})

test('giao_viec cho_sua: skills/x/SKILL.md → dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M Skills/x/SKILL.md\n', exitCode: 0 })).toContain('chưa review')
})

test('giao_viec cho_sua: requirements.txt → dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M requirements.txt\n', exitCode: 0 })).toContain('chưa review')
})

for (const [name, file] of [
  ['CMakeLists.txt', 'CMakeLists.txt'],
  ['requirements-dev.txt', 'req/requirements-dev.txt'],
  ['CLAUDE.md', 'CLAUDE.md'],
  ['.claude/x.md', '.claude/x.md'],
] as const) {
  test(`giao_viec cho_sua: ${name} → dirty`, async ($, on) => {
    expect(await workerEdits($, on, { stdout: ` M ${file}\n`, exitCode: 0 })).toContain('chưa review')
  })
}

test('giao_viec cho_sua: git sạch (worker có thể đã commit / stash) → dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: '', exitCode: 0 })).toContain('chưa review')
})

test('subagent Write vào agents/coder.md → chặn; docs/a.md → không', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  await $.tool.call({ tool: 'Write', file_path: 'docs/a.md', content: 'x', agentId: 'a1' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  await $.tool.call({ tool: 'Write', file_path: 'C:\\r\\Agents\\coder.md', content: 'x', agentId: 'a1' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

test('giao_viec cho_sua: worker đổi cả src/a.ts → dirty', async ($, on) => {
  expect(await workerEdits($, on, { stdout: ' M docs/x.md\n M src/a.ts\n', exitCode: 0 })).toContain('chưa review')
})

test('giao_viec cho_sua: git status lỗi → vẫn dirty (mặc định an toàn)', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('xong')], { stdout: '', exitCode: 128 })
  await $.tool.call({ tool: TOOL, viec: 'sửa', muc: 'nhe', cho_sua: true } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

test('review không giao được (mọi tài khoản quá ngưỡng): vẫn chưa review, kết quả dặn hỏi người dùng', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  fakeCswap(on, ACCOUNTS({ h5: 100, d7: 20 }, { h5: 100, d7: 30 }), [])
  await $.tool.call(CODE_EDIT)
  const t = textOf(await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never))
  expect(t).toContain('Không giao được')
  expect(t).toContain('AskUserQuestion')
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

// $.tool.call của giao_viec đi vào tool.run của chính plugin (stand-in `tool.call` chỉ đỡ các tool dựng sẵn như Edit),
// nên hai nhánh dưới đây dùng fakeCswap thật: kết quả là dòng "[conductor] review · … · xong" hoặc "Không giao được".
test('tool.call giao_viec loai=review thành công (qua tool.run): xoá chưa review', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('Không thấy lỗi')])
  await $.tool.call(CODE_EDIT)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('tool.call giao_viec loai=review không giao được (mọi tài khoản quá ngưỡng): vẫn chưa review', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 100, d7: 20 }, { h5: 100, d7: 30 }), [])
  await $.tool.call(CODE_EDIT)
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect(spawned.length).toBe(0)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

// ---- Cập nhật plugin ----

/** Phiên có kiểm bản: plugin.json đang cài là `local`, bản trên GitHub là `remote` (rỗng = tải lỗi 404). */
function updateSetup(on: On, local: string, remote: string, opts: { hangSpawn?: boolean } = {}) {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  mock.store(on, takeStore())
  const seen = { cmds: [] as string[][], fetches: 0, toasts: [] as string[], failClaude: false, reloads: 0, failReload: false, installed: local, spawned: 0 }
  // Mọi stand-in phải đăng ký TRƯỚC lần đầu test gọi $: fs.read đọc từ biến `seen.installed`, spawn treo khi cần worker "đang chạy".
  if (opts.hangSpawn) {
    on('process.spawn', async function* () {
      seen.spawned++
      yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s-run"}\n' }
      await new Promise(() => undefined)
      return { value: { code: 0, signal: null } }
    })
  }
  // Lệnh built-in /reload-plugins (khác hook command.run của chính plugin cho 'conductor').
  on('command.run', { command: 'reload-plugins' }, () => {
    seen.reloads++
    if (seen.failReload) throw new Error('bị từ chối')
    return { text: '' }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => (seen.toasts.push(e.text), { value: undefined }))
  on('fs.read', () => ({ value: JSON.stringify({ name: 'conductor', version: seen.installed }) }) as never)
  on('http.fetch', () => {
    seen.fetches++
    return { value: remote ? { status: 200, ok: true, headers: {}, text: JSON.stringify({ version: remote }) } : { status: 404, ok: false, headers: {}, text: 'Not Found' } } as never
  })
  on('process.run', async (_$, e) => {
    seen.cmds.push([...e.argv])
    if (e.argv[0] === 'cswap') return { value: { exitCode: 0, stdout: ACCOUNTS({ h5: 10, d7: 10 }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: seen.failClaude ? 1 : 0, stdout: '', stderr: seen.failClaude ? 'mạng lỗi' : '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  stubSession(on)
  stubConv(on)
  return { clock, seen }
}

test('nút cập nhật chỉ hiện khi bản trên GitHub mới hơn bản đang cài', async ($, on) => {
  const { clock } = updateSetup(on, '0.6.0', '0.7.0')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'update' }))?.type).toBe('Button')
  expect(await ui.find({ type: 'Text', text: /⟳ Cập nhật 0\.7\.0/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /· v0\.6\.0$/ })).toBeDefined()
  await ui.unmount()
})

test('không hiện nút cập nhật khi bản bằng nhau hoặc tải bản mới nhất lỗi (404)', async ($, on) => {
  const { clock } = updateSetup(on, '0.6.0', '0.6.0')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  await ui.unmount()
})

test('tải bản mới nhất lỗi (404): không nút, không lỗi', async ($, on) => {
  const { clock } = updateSetup(on, '0.6.0', '')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  await ui.unmount()
})

test('bản trên GitHub cũ hơn: không có nút', async ($, on) => {
  const { clock } = updateSetup(on, '0.7.0', '0.6.9')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  await ui.unmount()
})

test('mỗi lần session.start hỏi GitHub một lần (2 session.start → 2 fetch)', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  await startSession($)
  await clock.settle()
  expect(seen.fetches).toBe(1)
  await startSession($)
  await clock.settle()
  expect(seen.fetches).toBe(2)
})

test('mạng lỗi: dùng bản đã lưu trong store để hiện nút, không lỗi', async ($, on) => {
  presetStore = { latestVersion: '0.7.0' }
  const { clock, seen } = updateSetup(on, '0.6.0', '')
  await startSession($)
  await clock.settle()
  expect(seen.fetches).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /⟳ Cập nhật 0\.7\.0/ })).toBeDefined() // bản đã lưu
  await ui.unmount()
})

test('bấm ⬆ Cập nhật chạy đúng hai lệnh claude plugin, tự gọi reload-plugins, toast "đang nạp lại plugin"', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  const claude = seen.cmds.filter(c => c[0] === 'claude')
  expect(claude).toEqual([
    ['claude', 'plugin', 'marketplace', 'update', 'conductor'],
    ['claude', 'plugin', 'update', 'conductor@conductor'],
  ])
  expect(seen.toasts.some(t => t.includes('Đã cập nhật lên 0.7.0') && t.includes('đang nạp lại plugin'))).toBe(true)
  expect(seen.reloads).toBe(1)
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /↻ Reload để áp dụng/ })).toBeDefined()
  await ui.unmount()
})

test('reload-plugins lỗi sau cập nhật: nút thật key "reload"; bấm gọi lại, lỗi nữa thì toast hướng dẫn Reload Window', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  seen.failReload = true
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  expect(seen.reloads).toBe(1)
  expect((await ui.find({ key: 'reload' }))?.type).toBe('Button')
  await ui.press({ key: 'reload' })
  await clock.settle()
  expect(seen.reloads).toBe(2)
  expect(seen.toasts.some(t => t.includes('Không tự nạp lại được') && t.includes('Developer: Reload Window'))).toBe(true)
  seen.failReload = false
  await ui.press({ key: 'reload' })
  await clock.settle()
  expect(seen.reloads).toBe(3)
  await ui.unmount()
})

/** Cho một worker treo chạy trong phiên (atom `running` = 1). */
async function startHangingWorker($: { tool: { run: (x: never) => Promise<unknown> } }, seen: { spawned: number }, clock: { advance: (ms: number) => Promise<unknown> }) {
  // Worker treo suốt test; lời gọi bị huỷ lúc dọn môi trường thì không được thành rejection không ai xử lý.
  void $.tool.call({ tool: TOOL, viec: 'việc dài', muc: 'nhe', cho_sua: false } as never).catch(() => undefined)
  for (let i = 0; i < 20 && !seen.spawned; i++) await clock.advance(0)
  for (let i = 0; i < 5; i++) await clock.advance(0) // để running tăng xong
  expect(seen.spawned).toBe(1)
}

test('cập nhật khi còn worker chạy: không gọi reload-plugins, toast báo số việc, nút ↻ Reload vẫn còn', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0', { hangSpawn: true })
  await startSession($)
  await clock.settle()
  await startHangingWorker($, seen, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  expect(seen.reloads).toBe(0)
  expect(seen.toasts.some(t => t.includes('Đã cập nhật lên 0.7.0') && t.includes('Còn 1 việc đang chạy') && t.includes('bấm ↻ Reload khi xong'))).toBe(true)
  expect((await ui.find({ key: 'reload' }))?.type).toBe('Button')
  await ui.unmount()
})

test('còn worker chạy: bấm ↻ Reload lần đầu chỉ cảnh báo, lần hai trong 10 giây mới reload; quá 10 giây thì cảnh báo lại', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0', { hangSpawn: true })
  await startSession($)
  await clock.settle()
  await startHangingWorker($, seen, clock)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  await ui.press({ key: 'reload' })
  await clock.settle()
  expect(seen.reloads).toBe(0)
  expect(seen.toasts.some(t => t.includes('reload sẽ dừng chúng') && t.includes('10 giây'))).toBe(true)
  await ui.press({ key: 'reload' })
  await clock.settle()
  expect(seen.reloads).toBe(1)
  await ui.unmount()
})

test('/conductor reload khi còn worker: trả cảnh báo, không reload; /conductor reload ngay thì reload', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0', { hangSpawn: true })
  await startSession($)
  await clock.settle()
  await startHangingWorker($, seen, clock)
  const r = (await $.command.run({ command: 'conductor', args: 'reload' } as never)) as { text: string }
  for (let i = 0; i < 3; i++) await clock.advance(0)
  expect(r.text).toContain('Còn 1 việc đang chạy')
  expect(r.text).toContain('/conductor reload ngay')
  expect(seen.reloads).toBe(0)
  await $.command.run({ command: 'conductor', args: 'reload ngay' } as never)
  for (let i = 0; i < 5 && !seen.reloads; i++) await clock.advance(0)
  expect(seen.reloads).toBe(1)
})

// Không có test cho "session.start đặt running = liveJobs.size": `$` của test (Engine) không có `$.state`, nên không seed được atom `running` của plugin.

test('cập nhật lần hai khi phase đã "done" và hết worker: gọi reload-plugins, /conductor update báo đúng việc đã làm', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  seen.failReload = true
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  expect(seen.reloads).toBe(1) // lần tự động bị từ chối, phase vẫn 'done'
  seen.failReload = false
  const r = (await $.command.run({ command: 'conductor', args: 'update' } as never)) as { text: string }
  for (let i = 0; i < 5 && seen.reloads < 2; i++) await clock.advance(0)
  expect(seen.reloads).toBe(2)
  expect(seen.cmds.filter(c => c[0] === 'claude').length).toBe(2) // không cài lại
  expect(r.text).toContain('đang nạp lại plugin')
  await ui.unmount()
})

test('/conductor reload  ngay (hai dấu cách) vẫn là reload ép, bỏ qua cảnh báo worker', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0', { hangSpawn: true })
  await startSession($)
  await clock.settle()
  await startHangingWorker($, seen, clock)
  await $.command.run({ command: 'conductor', args: '  reload  ngay ' } as never)
  for (let i = 0; i < 5 && !seen.reloads; i++) await clock.advance(0)
  expect(seen.reloads).toBe(1)
})

test('sau reload (bản đang cài = bản mới nhất): không còn nút "↻ Reload để áp dụng" dù updatePhase còn "done"', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  expect(await ui.find({ key: 'reload' })).toBeDefined()
  // Mô phỏng sau reload: plugin.json đã là 0.7.0, hỏi lại phiên bản.
  seen.installed = '0.7.0' // stand-in fs.read đã đăng ký từ đầu, đọc biến này
  await $.command.run({ command: 'conductor', args: 'update' } as never)
  await clock.settle()
  expect(await ui.find({ key: 'reload' })).toBeUndefined()
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  expect(seen.reloads).toBe(1)
  await ui.unmount()
})

test('/conductor reload gọi reload-plugins', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  const r = (await $.command.run({ command: 'conductor', args: 'reload' } as never)) as { text: string }
  for (let i = 0; i < 5 && !seen.reloads; i++) await clock.advance(0) // reload chạy sau khi hook trả về (clock.after 0)
  expect(r.text).toContain('nạp lại')
  expect(seen.reloads).toBe(1)
})

test('cập nhật lỗi: toast lỗi ngắn, nút ⬆ còn để thử lại', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  seen.failClaude = true
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'update' })
  await clock.settle()
  expect(seen.toasts.some(t => t.startsWith('Cập nhật lỗi'))).toBe(true)
  expect(seen.cmds.filter(c => c[0] === 'claude').length).toBe(1) // lệnh đầu lỗi thì dừng
  expect((await ui.find({ key: 'update' }))?.type).toBe('Button')
  await ui.unmount()
})

test('/conductor update: có bản mới thì chạy cập nhật; không có thì báo không có bản mới', async ($, on) => {
  const { clock, seen } = updateSetup(on, '0.6.0', '0.7.0')
  on('command.run', () => ({ text: '' }))
  const r = (await $.command.run({ command: 'conductor', args: 'update' } as never)) as { text: string }
  for (let i = 0; i < 5 && !seen.reloads; i++) await clock.advance(0) // reload chạy sau khi hook trả về (clock.after 0)
  expect(r.text).toContain('0.7.0')
  expect(r.text).toContain('nạp lại')
  expect(seen.cmds.filter(c => c[0] === 'claude').length).toBe(2)
  expect(seen.reloads).toBe(1)
})

test('bản trên GitHub có hậu tố (0.7.0-beta.1) chỉ lấy x.y.z; không khớp x.y.z thì không có nút', async ($, on) => {
  const { clock } = updateSetup(on, '0.6.0', '0.7.0-beta.1')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /⟳ Cập nhật 0\.7\.0$/ })).toBeDefined()
  await ui.unmount()
})

test('bản trên GitHub không phải x.y.z (latest): không có nút', async ($, on) => {
  const { clock } = updateSetup(on, '0.6.0', 'latest')
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'update' })).toBeUndefined()
  await ui.unmount()
})

// ---- Làm tiếp giữ loai; tiêu đề một dòng; Mở hết giữ khối việc gần đây ----

test('tiep_phien của việc review không truyền loai: vẫn chỉ đọc (không acceptEdits dù cho_sua=true), không gắn lại lời dặn', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  stubConv(on)
  presetStore = { jobs: [JOB({ id: 'rv', title: 'Review diff', loai: 'review', choSua: false, workerSession: 's-rv' })] }
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('Không thấy lỗi')])
  await $.tool.call({ tool: TOOL, viec: 'Làm tiếp', cho_sua: true, tai_khoan: 2, tiep_phien: 's-rv' } as never)
  expect(spawned.length).toBe(1)
  expect(spawned[0]).not.toContain('acceptEdits')
  expect(spawned[0]?.slice(-2)).toEqual(['--resume', 's-rv'])
  expect(lastInputs[0]).toBe('Làm tiếp')
})

test('viec_da_giao: dòng làm tiếp của việc review có loai=review', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ id: 'rv', loai: 'review', workerSession: 's-rv' })] }
  mock.store(on, takeStore())
  stubConv(on)
  const t = textOf(await $.tool.call({ tool: TOOL_LIST } as never))
  expect(t).toContain('tiep_phien="s-rv"')
  expect(t).toContain('loai=review')
})

test('tiêu đề subagent nhiều dòng được gộp thành một dòng trên thẻ', async ($, on) => {
  treeBase(on)
  await spawn($, 'Dòng một\n  Dòng hai', 'conductor:coder')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Dòng một Dòng hai$/ })).toBeDefined()
  await ui.unmount()
})

test('Mở hết giữ khối việc gần đây đang mở; Thu hết thì đóng', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = { jobs: [JOB({ id: 'h1', title: 'Việc xong', state: 'ok', endedAt: T0 - 120_000 })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  await status($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'history-toggle' })
  expect(await ui.find({ type: 'Text', text: /✓ Việc xong/ })).toBeDefined()
  await ui.press({ key: 'expand-all' })
  expect(await ui.find({ type: 'Text', text: /✓ Việc xong/ })).toBeDefined()
  await ui.press({ key: 'collapse-all' })
  expect(await ui.find({ type: 'Text', text: /✓ Việc xong/ })).toBeUndefined()
  await ui.unmount()
})

// ---- 0.7.0: Dọn việc xong, VIỆC CHỜ (todo, câu hỏi chờ, việc gián đoạn) ----

const TOOL_ASK = 'mcp__conductor__cho_tra_loi'
const TODO = (content: string, s: 'pending' | 'in_progress' | 'completed', activeForm?: string) => ({ content, status: s, activeForm: activeForm ?? content })

/** Cây mẫu: Cha (xong) có con Con (đang chạy); Xong (xong); Loi (lỗi); Chay (đang chạy). */
async function doneTree($: Parameters<typeof spawn>[0] & Parameters<typeof finish>[0]) {
  await spawn($, 'Cha', 'conductor:coder')
  await spawn($, 'Con', 'conductor:search', 'ag-Cha')
  await spawn($, 'Xong', 'conductor:search')
  await spawn($, 'Loi', 'conductor:search')
  await spawn($, 'Chay', 'conductor:search')
  const report = (id: string, st: string) => finish($, `ag-${id}`, st)
  await report('Cha', 'completed')
  await report('Xong', 'completed')
  await report('Loi', 'failed')
}

test('pane: 🧹 Dọn bỏ nút xong và nút lỗi / bị ngắt, giữ main / chạy và nhánh cha của nút đang chạy', async ($, on) => {
  treeBase(on)
  await doneTree($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'clear-done' }))?.type).toBe('Button')
  expect(await ui.find({ type: 'Text', text: /^Xong$/ })).toBeDefined()
  await ui.press({ key: 'clear-done' })
  for (const gone of [/^Xong$/, /^Loi$/]) expect(await ui.find({ type: 'Text', text: gone })).toBeUndefined()
  for (const keep of [/^Cha$/, /^Con$/, /^Chay$/, /Điều phối/]) expect(await ui.find({ type: 'Text', text: keep })).toBeDefined()
  await ui.unmount()
})

test('pane: nút lỗi hiện nhãn "lỗi" màu đỏ, bấm × xoá riêng nút đó; nút đang chạy không có ×', async ($, on) => {
  treeBase(on)
  await doneTree($)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^✗ conductor:search · .* · lỗi$/ }))?.props.color).toBe('error')
  expect(await ui.find({ key: 'remove-ag-Chay' })).toBeUndefined()
  await ui.press({ key: 'remove-ag-Loi' })
  expect(await ui.find({ type: 'Text', text: /^Loi$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Xong$/ })).toBeDefined()
  await ui.unmount()
})

test('/conductor don: dọn như nút, báo số việc; nhật ký việc (viec_da_giao) không đổi; chạy lại thì báo không có gì', async ($, on) => {
  treeBase(on)
  presetStore = { jobs: [JOB({ id: 'h1', title: 'Việc cũ đã xong', state: 'ok', endedAt: T0 - 1000 })] }
  mock.store(on, takeStore())
  stubConv(on)
  on('command.run', () => ({ text: '' }))
  await doneTree($)
  const r = (await $.command.run({ command: 'conductor', args: 'don' } as never)) as { text: string }
  expect(r.text).toContain('Đã dọn 2 nút')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Xong$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Cha$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Loi$/ })).toBeUndefined()
  await ui.unmount()
  expect((await listed($)).items.map(i => i.title)).toEqual(['Việc cũ đã xong'])
  expect(((await $.command.run({ command: 'conductor', args: 'don' } as never)) as { text: string }).text).toContain('Không có việc đã kết thúc')
})

test('TodoWrite của phiên chính cập nhật VIỆC CHỜ: đang làm (claude) trước, chờ sau, dòng đã xong mờ; header đếm đang làm + chờ', async ($, on) => {
  treeBase(on)
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('Viết test', 'pending'), TODO('Sửa API', 'in_progress', 'Đang sửa API'), TODO('Đọc code', 'completed'), TODO('Review', 'pending'), TODO('Xong 2', 'completed')] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^▾ VIỆC CHỜ · 3$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^▶ Đang sửa API$/ }))?.props.color).toBe('claude')
  expect(await ui.find({ type: 'Text', text: /^○ Viết test$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^○ Review$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^✓ 2 việc đã xong$/ }))?.props.dimColor).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Đọc code/ })).toBeUndefined() // việc đã xong chỉ đếm, không liệt kê
  expect(((await ui.findAll({ type: 'Text', text: /^[▶○] / }))[0])?.props.color).toBe('claude') // đang làm đứng trước chờ
  await ui.unmount()
})

test('VIỆC CHỜ hiện tối đa 8 dòng việc rồi "… n việc nữa"', async ($, on) => {
  treeBase(on)
  await $.tool.call({ tool: 'TodoWrite', todos: Array.from({ length: 11 }, (_, i) => TODO(`Việc ${i + 1}`, 'pending')) } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.findAll({ type: 'Text', text: /^○ Việc / })).length).toBe(8)
  expect(await ui.find({ type: 'Text', text: /^… 3 việc nữa$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^▾ VIỆC CHỜ · 11$/ })).toBeDefined()
  await ui.unmount()
})

test('TodoWrite của subagent không đổi VIỆC CHỜ', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua', 'conductor:coder')
  await $.tool.call({ tool: 'TodoWrite', agentId: 'ag-Sua', todos: [TODO('Việc của subagent', 'in_progress')] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /VIỆC CHỜ/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Việc của subagent/ })).toBeUndefined()
  await ui.unmount()
})

test('TodoWrite của worker (CONDUCTOR_WORKER=1) không đổi VIỆC CHỜ', async ($, on) => {
  mock.env(on, { CONDUCTOR_WORKER: '1' })
  mock.clock(on)
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} as never }))
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('Việc worker', 'in_progress')] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Việc worker/ })).toBeUndefined()
  await ui.unmount()
})

test('cho_tra_loi: thêm câu hỏi (id q1, q2), đóng theo id hoặc theo nguyên văn, xoá hết; bỏ câu trùng', async ($, on) => {
  treeBase(on)
  const ask = async (a: Record<string, unknown>) => textOf(await $.tool.call({ tool: TOOL_ASK, ...a } as never))
  let t = await ask({ them: ['Dùng Postgres hay MySQL?', '  Deploy lên đâu? ', ''] })
  expect(t).toContain('(2)')
  expect(t).toContain('q1: Dùng Postgres hay MySQL?')
  expect(t).toContain('q2: Deploy lên đâu?')
  t = await ask({ them: ['dùng postgres hay mysql?', 'Có cần i18n không?'] }) // câu đầu trùng (không phân biệt hoa thường)
  expect(t).toContain('(3)')
  expect(t).toContain('q3: Có cần i18n không?')
  t = await ask({ xong: ['q1', 'deploy lên đâu?'] })
  expect(t).toContain('(1)')
  expect(t).toContain('q3: Có cần i18n không?')
  expect(t).not.toContain('q1:')
  t = await ask({ them: ['Câu mới'], xoa_het: true }) // xoá hết rồi mới thêm
  expect(t).toContain('(1)')
  expect(t).toContain('q4: Câu mới') // bộ đếm không lùi dù đã xoá hết
  expect(await ask({ xoa_het: true })).toContain('Không còn câu hỏi')
})

test('cho_tra_loi: đóng q3 rồi thêm câu mới thì được q4, không dùng lại q3', async ($, on) => {
  treeBase(on)
  const ask = async (a: Record<string, unknown>) => textOf(await $.tool.call({ tool: TOOL_ASK, ...a } as never))
  await ask({ them: ['A?', 'B?', 'C?'] })
  let t = await ask({ xong: ['q3'] })
  expect(t).not.toContain('q3:')
  t = await ask({ them: ['D?'] })
  expect(t).toContain('q4: D?')
  expect(t).not.toContain('q3:')
})

test('cho_tra_loi: xong theo nguyên văn khớp cả câu dài hơn 200 ký tự (cùng chuẩn hoá với them)', async ($, on) => {
  treeBase(on)
  const long = `Câu hỏi rất dài ${'x'.repeat(260)}?`
  await $.tool.call({ tool: TOOL_ASK, them: [long] } as never)
  const t = textOf(await $.tool.call({ tool: TOOL_ASK, xong: [`  ${long.toUpperCase()} `] } as never))
  expect(t).toContain('Không còn câu hỏi')
})

test('cho_tra_loi: quá 20 câu thì bỏ câu cũ nhất và nói rõ trong kết quả', async ($, on) => {
  treeBase(on)
  const t = textOf(await $.tool.call({ tool: TOOL_ASK, them: Array.from({ length: 22 }, (_, i) => `Câu ${i + 1}?`) } as never))
  expect(t).toContain('Đã bỏ 2 câu cũ nhất vì quá 20 câu')
  expect(t).toContain('(20)')
  expect(t).not.toContain('q1:')
  expect(t).toContain('q3: Câu 3?')
  expect(t).toContain('q22: Câu 22?')
})

test('TodoWrite xong hết thì danh sách bị xoá, khối VIỆC CHỜ biến mất (còn việc dở thì vẫn hiện số đã xong)', async ($, on) => {
  treeBase(on)
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('A', 'completed'), TODO('B', 'in_progress')] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^✓ 1 việc đã xong$/ })).toBeDefined()
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('A', 'completed'), TODO('B', 'completed')] } as never)
  expect(await ui.find({ type: 'Text', text: /VIỆC CHỜ/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /đã xong/ })).toBeUndefined()
  await ui.unmount()
})

test('cho_tra_loi từ subagent bị từ chối, không ghi câu hỏi', async ($, on) => {
  treeBase(on)
  const t = textOf(await $.tool.call({ tool: TOOL_ASK, them: ['Câu của subagent?'], agentId: 'ag-x' } as never))
  expect(t).toContain('Chỉ phiên điều phối')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Câu của subagent/ })).toBeUndefined()
  await ui.unmount()
})

test('pane: câu hỏi chờ hiện "? …" (vàng) kèm nút ✓; bấm ✓ bỏ đúng câu đó', async ($, on) => {
  treeBase(on)
  await $.tool.call({ tool: TOOL_ASK, them: ['Câu A?', 'Câu B?'] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^▾ VIỆC CHỜ · 2$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^\? Câu A\?$/ }))?.props.color).toBe('warning')
  expect((await ui.find({ key: 'q-done-q1' }))?.type).toBe('Button')
  expect((await ui.find({ key: 'q-done-q2' }))?.type).toBe('Button')
  await ui.press({ key: 'q-done-q1' })
  expect(await ui.find({ type: 'Text', text: /Câu A\?/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^\? Câu B\?$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^▾ VIỆC CHỜ · 1$/ })).toBeDefined()
  await ui.unmount()
})

test('VIỆC CHỜ: bấm pending-toggle thu gọn / mở (mặc định mở)', async ($, on) => {
  treeBase(on)
  await $.tool.call({ tool: TOOL_ASK, them: ['Câu A?'] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^\? Câu A\?$/ })).toBeDefined()
  await ui.press({ key: 'pending-toggle' })
  expect(await ui.find({ type: 'Text', text: /^▸ VIỆC CHỜ · 1$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Câu A\?/ })).toBeUndefined()
  await ui.press({ key: 'pending-toggle' })
  expect(await ui.find({ type: 'Text', text: /^\? Câu A\?$/ })).toBeDefined()
  await ui.unmount()
})

test('VIỆC CHỜ: header = đang làm + chờ + câu hỏi + việc gián đoạn; việc gián đoạn chỉ một dòng nhắc, không lặp chi tiết', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  on('tool.call', () => ({ result: {} as never }))
  presetStore = { jobs: [JOB({ workerSession: 'sess-1' })] }
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubConv(on)
  await status($)
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('A', 'in_progress'), TODO('B', 'pending'), TODO('C', 'completed')] } as never)
  await $.tool.call({ tool: TOOL_ASK, them: ['Hỏi 1?', 'Hỏi 2?'] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^▾ VIỆC CHỜ · 5$/ })).toBeDefined() // 1 + 1 + 2 câu hỏi + 1 gián đoạn
  expect(await ui.find({ type: 'Text', text: /^⚠ 1 việc gián đoạn — xem bên trên$/ })).toBeDefined()
  expect((await ui.findAll({ type: 'Text', text: /Sửa API om-order/ })).length).toBe(1) // chi tiết chỉ ở VIỆC TRƯỚC ĐÓ
  expect((await ui.find({ key: 'resume-j1' }))?.type).toBe('Button')
  await ui.unmount()
})

test('VIỆC CHỜ ẩn khi không có todo, câu hỏi, việc gián đoạn', async ($, on) => {
  treeBase(on)
  await spawn($, 'Sua', 'conductor:coder')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /VIỆC CHỜ/ })).toBeUndefined()
  await ui.unmount()
})

// ---- Thẻ Điều phối: model và tài khoản ngay từ đầu phiên ----

test('thẻ Điều phối có model (đọc từ $.session.model) và dòng mờ email tài khoản đang đăng nhập ngay sau session.start, chưa cần spawn subagent', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  stubConv(on)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as never)
  await startSession($)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^● Điều phối · claude-opus-5-5$/ })).toBeDefined()
  const line = await ui.find({ type: 'Text', text: /^a@example\.com · tài khoản điều phối$/ })
  expect(line?.props.dimColor).toBe(true)
  await ui.unmount()
})

test('thẻ Điều phối: không có tài khoản đang đăng nhập thì không có dòng tài khoản; không đọc được model thì dùng parentModel của subagent đầu tiên', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  countingCswap(on, JSON.stringify({ accounts: [{ number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 10 } } }] }))
  stubSession(on)
  stubConv(on)
  on('agent.spawn', (_$, e) => ({ model: 'claude-sonnet-5-5', agentId: `ag-${e.description}` }) as never)
  on('tool.call', () => ({ result: {} as never }))
  await startSession($)
  await clock.settle()
  await spawn($, 'Sua', 'conductor:coder')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^● Điều phối · claude-opus-5-5$/ })).toBeDefined() // parentModel của spawn
  expect(await ui.find({ type: 'Text', text: /tài khoản điều phối/ })).toBeUndefined()
  await ui.unmount()
})

// ---- 0.9.0: quota trực tiếp, ngưỡng mềm, quyền worker, chốt ghi file ở phiên điều phối ----

const T0S = Date.parse('2026-12-15T10:00:00Z') / 1000
const statusText = async ($: { command: { run: (x: never) => Promise<unknown> } }) => String(((await status($)) as { text?: unknown }).text ?? '')
const rleLine = (info: Record<string, unknown>) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info })

test('rate_limit_event (unifiedWindows dạng object) cập nhật quota đúng tài khoản worker; bỏ cửa sổ theo model', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  on('command.run', () => ({ text: '' }))
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [
    '{"type":"system","subtype":"init","session_id":"s-r"}',
    rleLine({ status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: T0S + 3600, status: 'allowed' }, seven_day: { utilization: 0.9, resetsAt: T0S + 86400 }, seven_day_opus: { utilization: 0.99 } } }),
    OKLINE('XONG'),
  ])
  textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  const s = await statusText($)
  expect(s).toContain('Tài khoản 3: 5 giờ 42%, 7 ngày 90%')
  expect(s).toContain('Tài khoản 2 (a@example.com) · đang đăng nhập: 5 giờ 34%, 7 ngày 11%') // tài khoản khác không đổi
})

test('rate_limit_event dạng mảng và dạng cũ (rateLimitType + utilization); giá trị không hợp lệ bị bỏ qua', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  on('command.run', () => ({ text: '' }))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [
    rleLine({ unifiedWindows: [{ window: 'seven_day', utilization: 0.55, resetsAt: T0S + 86400 }, { window: 'five_hour', utilization: 'x' }, { window: 'seven_day_sonnet', utilization: 0.1 }] }),
    rleLine({ rateLimitType: 'five_hour', utilization: 0.25, resetsAt: T0S + 3600 }),
    OKLINE('XONG'),
  ])
  textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(await statusText($)).toContain('Tài khoản 3: 5 giờ 25%, 7 ngày 55%')
})

test('session.measure ghi số Claude Code hiển thị cho tài khoản active; cswap vừa đổi tài khoản thì ghi cho tài khoản khớp giờ đặt lại 7 ngày', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota({
    accounts: [
      { number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 30, d7: 10, d7Reset: '2026-12-20T00:00:00.000Z' },
      { number: 3, active: false, status: 'ok', hasUsage: true, h5: 5, d7: 5, d7Reset: '2026-12-18T00:00:00.000Z' },
    ],
  })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  const measure = (rateLimits: unknown[], changed = ['rateLimits']) => $.session.measure({ context: {}, rateLimits, changed } as never)
  // Giờ đặt lại 7 ngày khớp TK3 (lệch 3 phút), không khớp TK2 đang active → ghi cho TK3.
  await measure([{ kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-15T12:00:00Z' }, { kind: 'seven_day', percentUsed: 41, resetsAt: '2026-12-18T00:03:00Z' }])
  expect(await statusText($)).toContain('Tài khoản 3: 5 giờ 23.5%, 7 ngày 41%')
  // Khớp tài khoản active → ghi cho active.
  await measure([{ kind: 'seven_day', percentUsed: 12, resetsAt: '2026-12-20T00:00:30Z' }])
  expect(await statusText($)).toContain('Tài khoản 2 (a@example.com) · đang đăng nhập: 5 giờ 30%, 7 ngày 12%')
  // Không đổi rateLimits thì bỏ qua.
  await measure([{ kind: 'seven_day', percentUsed: 99, resetsAt: '2026-12-20T00:00:30Z' }], ['context'])
  expect(await statusText($)).toContain('7 ngày 12%')
})

test('session.measure trong phiên worker không ghi quota', async ($, on) => {
  mock.env(on, { CONDUCTOR_WORKER: '1' })
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota()
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  await $.session.measure({ context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: 77 }], changed: ['rateLimits'] } as never)
  expect(await statusText($)).toContain('5 giờ 30%')
})

test('số trực tiếp mới hơn không bị số cswap cũ hơn đè; số cswap mới hơn thì thay', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota({
    at: T0 - 30 * 60_000,
    tryAt: T0 - 30 * 60_000,
    accounts: [
      { number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 50, h5At: T0 - 20 * 60_000, d7: 10 },
      { number: 3, active: false, status: 'ok', hasUsage: true, h5: 60, h5At: T0 - 60_000, usageAt: T0 - 60_000, d7: 20 },
    ],
  })
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { number: 2, email: 'a@example.com', active: true, usageStatus: 'ok', usage: { fiveHour: { pct: 30 }, sevenDay: { pct: 10 } } },
      { number: 3, active: false, usageStatus: 'ok', usageAgeSeconds: 600, usage: { fiveHour: { pct: 10 }, sevenDay: { pct: 15 } } },
    ],
  })
  const st = countingCswap(on, list)
  const s = await statusText($) // bản chung quá TTL: đọc cswap một lần
  expect(st.reads).toBe(1)
  expect(s).toContain('Tài khoản 3: 5 giờ 60%, 7 ngày 15%') // 5 giờ: số trực tiếp (1 phút trước) mới hơn số cswap (10 phút trước)
  expect(s).toContain('Tài khoản 2 (a@example.com) · đang đăng nhập: 5 giờ 30%') // cswap (vừa đo) mới hơn số trực tiếp 20 phút trước
})

test('cửa sổ đã qua giờ đặt lại tính 0%: vẫn chọn được, status hiện 0%', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota({
    accounts: [
      { number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 100, d7: 10 },
      { number: 3, active: false, status: 'ok', hasUsage: true, h5: 100, h5Reset: new Date(T0 - 60_000).toISOString(), d7: 50 },
    ],
  })
  const { st, spawned } = countingWorker(on, ACCOUNTS({ h5: 10, d7: 10 }))
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(st.reads).toBe(0)
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '3'])
  expect(t).toContain('5 giờ 0%, 7 ngày 50%')
  expect(await statusText($)).toContain('Tài khoản 3: 5 giờ 0%, 7 ngày 50%')
})

test('mọi tài khoản 100%: đọc lại cswap đúng một lần (bỏ TTL) rồi từ chối, nêu đúng cửa sổ chặn và giờ đặt lại của cửa sổ đó', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  const rows = [
    { number: 2, active: true, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 25, h5Reset: '2026-12-15T12:00:00Z', d7: 100, d7Reset: '2026-12-16T06:10:00Z' },
    { number: 3, active: false, status: 'ok', hasUsage: true, h5: 100, h5Reset: '2026-12-15T11:30:00Z', d7: 50, d7Reset: '2026-12-20T00:00:00Z' },
  ]
  presetStore = sharedQuota({ at: T0 - 5 * 60_000, tryAt: T0 - 5 * 60_000, accounts: rows })
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: rows.map(r => ({
      number: r.number,
      email: r.email,
      active: r.active,
      usageStatus: 'ok',
      usage: { fiveHour: { pct: r.h5, resetsAt: r.h5Reset }, sevenDay: { pct: r.d7, resetsAt: r.d7Reset } },
    })),
  })
  const { st, spawned } = countingWorker(on, list)
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(st.reads).toBe(1) // đúng một lần đọc lại trước khi từ chối
  expect(st.refreshes).toBe(0) // không chạy `cswap list` làm mới bảng
  expect(spawned.length).toBe(0)
  expect(t).toContain('Không giao được')
  // TK2 bị chặn vì 7 ngày: giờ đặt lại là của cửa sổ 7 ngày (13:10 16/12), không phải giờ 5 giờ (19:00).
  expect(t).toContain("tài khoản 2 (a@example.com): HẾT 7 ngày (đặt lại 13:10 16/12) · 5 giờ còn 75%, 7 ngày còn 0% · số đo 0' trước")
  expect(t).toContain('tài khoản 3: HẾT 5 giờ (đặt lại 18:30) · 5 giờ còn 0%, 7 ngày còn 50%')
  expect(t).toContain('Chờ tới 18:30')
  expect(t).toContain('Dùng subagent trên tài khoản điều phối')
  // Gọi lại ngay: trong 60 giây kể từ lần thử, không đọc thêm.
  await $.tool.call({ tool: TOOL, viec: 'y', muc: 'nhe', cho_sua: false } as never)
  expect(st.reads).toBe(1)
})

test('quyền worker mặc định auto: cho_sua chỉ auto; lam chỉ đọc / review tắt Edit,Write và brief dặn chỉ đọc', async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  await $.tool.call({ tool: TOOL, viec: 'Sửa', cho_sua: true } as never)
  await $.tool.call({ tool: TOOL, viec: 'Chạy test' } as never)
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect(spawned[0]?.slice(10)).toEqual(['--permission-mode', 'auto'])
  const ro = ['--disallowedTools', 'Edit,Write,NotebookEdit', 'Bash(git stash *)', 'Bash(git checkout *)', 'Bash(git restore *)', 'Bash(git reset *)', 'Bash(git clean *)', '--permission-mode', 'auto']
  expect(spawned[1]?.slice(10)).toEqual(ro)
  expect(spawned[2]?.slice(10)).toEqual(ro)
  expect(lastInputs[0]).toBe('Sửa')
  expect(lastInputs[1]?.startsWith('[CHỈ ĐỌC]')).toBe(true)
  expect(lastInputs[1]).toContain('Chạy test')
  for (const a of spawned) expect(a.join(' ')).not.toMatch(/bypassPermissions|dangerously/)
})

test('workerPermission=acceptEdits giữ hành vi cũ', { options: { workerPermission: 'acceptEdits' } }, async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  await $.tool.call({ tool: TOOL, viec: 'Sửa', cho_sua: true } as never)
  await $.tool.call({ tool: TOOL, viec: 'Đọc' } as never)
  expect(spawned[0]?.slice(10)).toEqual(['--permission-mode', 'acceptEdits'])
  expect(spawned[1]?.slice(10)).toEqual([])
})

test('workerPermission lạ thì về auto', { options: { workerPermission: 'bypassPermissions' } }, async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  await $.tool.call({ tool: TOOL, viec: 'Sửa', cho_sua: true } as never)
  expect(spawned[0]?.slice(10)).toEqual(['--permission-mode', 'auto'])
})

const GUARD_ENV = { TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp', USERPROFILE: 'C:\\Users\\u' }

/** Bảng lệnh thật từ nhật ký phiên: các lệnh bị chặn nhầm trước 0.9.0 nay phải chạy. */
const BASH_ALLOWED = [
  "awk '(NR>=10 && NR<=40)' hooks/register.tsx",
  "grep -oE '<path[^>]*>' icon.svg",
  "grep -nE '(get|post|put|patch)\\(' src/api.ts",
  'git commit -m "fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>"',
  "git commit -m \"$(cat <<'EOF'\nfeat: a -> b\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nEOF\n)\"",
  "python - <<'EOF'\nimport json\nprint(1 if 3 > 2 else 0)\nEOF",
  'rm -rf dist && mkdir -p build && mv a.txt b.txt && cp x y && touch z',
  'git restore src/a.ts; git reset --hard; git stash; git rm old.ts; git mv a.ts b.ts',
  'Remove-Item -Recurse -Force out; Move-Item a b',
  'npm test > /dev/null 2>&1',
  'echo lỗi >&2',
  'dir 2>NUL',
  'git diff | tee /tmp/diff.txt',
  'echo hi > /tmp/a.ts',
  'echo hi > "C:/Users/u/AppData/Local/Temp/claude/x/out.ts"',
  'echo hi > $TEMP/x.ts',
  'OUT=/tmp/r.ts; echo hi > $OUT',
  'echo ghi chú >> notes.md',
  'echo m > ~/.claude/projects/c--repo/memory/a.md',
  'echo "a \\" > b"', // \" trong nháy kép là ký tự thoát: ">" vẫn nằm trong chuỗi
  "echo 'a \\' && cat x", // nháy đơn không có thoát: chuỗi đóng ở dấu ' thứ hai
]
const BASH_BLOCKED = [
  "printf 'x' > src/a.ts",
  'echo hi > "C:/repo/src/a.ts"',
  'echo hi > C:/Users/u/AppData/Local/Temp/../../../repo/src/a.ts',
  'echo hi > /tmp/../repo/a.ts',
  'echo x > $OUT',
  'git diff | tee src/b.ts',
  "sed -i 's/a/b/' src/a.ts",
  "Set-Content -Path src/a.ts -Value 'x'",
  'git apply fix.diff',
  'patch -p1 < fix.diff',
  'echo x >> hooks/notes.md',
  'echo "a \\"" > src/a.ts', // nháy kép đóng sau \" : chuyển hướng thật ra file code
  "echo 'a \\' > src/a.ts", // nháy đơn đóng ở \' : chuyển hướng thật
]

test('phiên chính: bảng lệnh Bash được phép / bị chặn (ví dụ thật, cả ".." thoát khỏi Temp)', async ($, on) => {
  mock.env(on, GUARD_ENV)
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  const run = (command: string) => $.tool.call({ tool: 'Bash', command } as never)
  for (const c of BASH_ALLOWED) expect([c, (await run(c)).deny]).toEqual([c, undefined])
  for (const c of BASH_BLOCKED) expect([c, String((await run(c)).deny ?? '').includes('giao_viec')]).toEqual([c, true])
})

test('phiên chính: Edit/Write vào Temp, memory, .md được phép và không đặt "chưa review"; .ts trong repo bị chặn', async ($, on) => {
  mock.env(on, GUARD_ENV)
  on('tool.call', () => ({ result: {} as never }))
  on('tool.check', () => ({ decision: 'allow' as const }))
  on('classic.Stop', () => ({}))
  on('ui.status', () => ({ value: undefined }))
  const edit = async (tool: string, file_path: string) => (await $.tool.call({ tool, file_path, old_string: 'x', new_string: 'y', content: 'x' } as never)).deny
  expect(await edit('Write', 'C:\\Users\\u\\AppData\\Local\\Temp\\claude\\s\\scratch.ts')).toBeUndefined()
  expect(await edit('Edit', 'C:/Users/u/.claude/projects/c--repo/memory/MEMORY.md')).toBeUndefined()
  expect(await edit('Edit', 'C:/repo/docs/guide.md')).toBeUndefined()
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await edit('Edit', 'C:/repo/src/a.ts')).toContain('giao_viec')
  expect(await edit('Write', 'C:/Users/u/AppData/Local/Temp/../../../repo/src/a.ts')).toContain('giao_viec')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: 'C:/Users/u/AppData/Local/Temp/x.ts' } } as never)).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Write', input: { file_path: 'C:/repo/src/a.ts' } } as never)).decision).toBe('deny')
})

// ---- Chế độ AFK ----

/** Đồng hồ của test AFK đang chạy: endTurn chờ các lời gọi bất đồng bộ (lời nhắc tự tiếp) xong rồi mới trả. */
let afkClock: { settle: () => Promise<unknown> } | undefined

/** Tầng nền cho test AFK: đồng hồ T0, ghi lại lời nhắc plugin gửi (`sent`) và context của tin nhắn (`ctx`), toast. */
function afkBase(on: On, env: Record<string, string> = {}, opts: { cswap?: boolean } = {}) {
  mock.env(on, env)
  const clock = mock.clock(on, { now: T0 })
  afkClock = clock
  const sent: string[] = []
  const ctx: (readonly string[] | undefined)[] = []
  const toasts = toastsOf(on)
  on('prompt.submit', (_$, e) => (sent.push(e.text), ctx.push(e.context), { text: e.text } as never))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  // countingCswap / countingWorker tự đăng ký store, ui.status, command.run.
  if (!opts.cswap) {
    mock.store(on, takeStore())
    on('ui.status', () => ({ value: undefined }))
    on('command.run', () => ({ text: '' }))
  }
  on('agent.spawn', (_$, e) => ({ model: 'claude-sonnet-5-5', agentId: `ag-${e.description}` }) as never)
  return { clock, sent, ctx, toasts }
}
const cmd = async ($: { command: { run: (x: never) => Promise<unknown> } }, args: string) =>
  String(((await $.command.run({ command: 'conductor', args } as never)) as { text?: unknown }).text ?? '')
const endTurn = async ($: { turn: { complete: (x: never) => Promise<unknown> } }, reason = 'answer') => {
  const result = await $.turn.complete({ reason, answer: 'x', durationMs: 1, isAborted: reason === 'aborted', turnId: 't' } as never)
  await afkClock?.settle()
  return result
}
const readTool = ($: { tool: { call: (x: never) => Promise<unknown> } }) => $.tool.call({ tool: 'Read', file_path: 'a.ts' } as never)
const TOOL_AFK = 'mcp__conductor__afk_xong'

test('AFK 3.1: /conductor afk đảo / on / off; pane có nút và dòng mờ; /conductor off tắt luôn AFK', async ($, on) => {
  const { toasts, clock } = afkBase(on)
  expect(await cmd($, 'afk')).toContain('AFK: BẬT')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^🌙 AFK: bật$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /AFK · đã chạy 0' · 0 lượt tự tiếp/ })).toBeDefined()
  await ui.press({ key: 'afk-toggle' }) // bấm nút: tắt
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^🌙 AFK: tắt$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /AFK đã dừng: người dùng tắt/ })).toBeDefined()
  expect(toasts.some(t => t.includes('AFK đã tắt: người dùng tắt'))).toBe(true)
  await ui.unmount()
  expect(await cmd($, 'afk on')).toContain('AFK: BẬT')
  expect(await cmd($, 'afk off')).toContain('AFK: TẮT')
  await cmd($, 'afk on')
  await cmd($, 'off')
  expect(toasts.some(t => t.includes('/conductor off'))).toBe(true)
  expect(await cmd($, 'afk on')).toContain('Điều phối đang tắt') // điều phối tắt thì không bật được AFK
})

test('AFK 3.2 + 3.5: tự tiếp sau mỗi lượt; lần đầu kèm AFK_RULES; còn code chưa review thì gộp vào cùng một lời nhắc', async ($, on) => {
  const { sent } = afkBase(on)
  await cmd($, 'afk on')
  await endTurn($)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('Tiếp tục phần còn lại')
  expect(sent[0]).toContain('Người dùng đang VẮNG MẶT') // bật giữa chừng: lời nhắc tự tiếp đầu tiên mang AFK_RULES
  expect(sent[0]).toContain('commit / push / merge / deploy')
  await readTool($)
  await $.tool.call(CODE_EDIT) // code bị sửa (subagent)
  await endTurn($)
  expect(sent.length).toBe(2) // một lời nhắc duy nhất, không gửi thêm nhắc review riêng
  expect(sent[1]).toContain('Tiếp tục phần còn lại')
  expect(sent[1]).toContain("loai='review'")
  expect(sent[1]).not.toContain('Người dùng đang VẮNG MẶT')
})

test('AFK 3.2: tin nhắn người dùng gõ nhận AFK_RULES dạng context; lời nhắc của plugin và AFK tắt thì không', async ($, on) => {
  const { ctx } = afkBase(on)
  const typed = (text: string, kind: string) => $.prompt.submit({ text, origin: { kind }, wait: false } as never)
  await typed('làm X', 'composer')
  expect(ctx[0] ?? []).toEqual([])
  await cmd($, 'afk on')
  await typed('làm Y', 'composer')
  expect((ctx[1] ?? []).some(c => c.includes('Người dùng đang VẮNG MẶT'))).toBe(true)
  await typed('lời nhắc plugin', 'plugin')
  expect((ctx[2] ?? []).some(c => c.includes('VẮNG MẶT'))).toBe(false)
})

test('AFK 3.3: AskUserQuestion ở phiên chính bị từ chối khi AFK bật, chạy bình thường khi tắt', async ($, on) => {
  afkBase(on)
  const ask = async () => ((await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)) as { deny?: string }).deny
  expect(await ask()).toBeUndefined()
  await cmd($, 'afk on')
  expect(await ask()).toContain('cho_tra_loi')
  await cmd($, 'afk off')
  expect(await ask()).toBeUndefined()
})

test('AFK 3.4: afk_xong tắt AFK, toast, dặn báo cáo và liệt kê câu hỏi chờ; gọi khi đang tắt thì báo nhẹ', async ($, on) => {
  const { sent, toasts } = afkBase(on)
  await cmd($, 'afk on')
  await $.tool.call({ tool: 'mcp__conductor__cho_tra_loi', them: ['Dùng thư viện A hay B? Đáp án: A (Khuyên dùng) / B'] } as never)
  const r = textOf((await $.tool.call({ tool: TOOL_AFK, tom_tat: 'xong phần 1' } as never)) as never)
  expect(r).toContain('Đã tắt AFK')
  expect(r).toContain('AskUserQuestion')
  expect(r).toContain('q1: Dùng thư viện A hay B?')
  expect(toasts.some(t => t.includes('AFK đã tắt'))).toBe(true)
  await endTurn($)
  expect(sent.length).toBe(0) // đã tắt: không tự tiếp
  expect(textOf((await $.tool.call({ tool: TOOL_AFK, tom_tat: 'x' } as never)) as never)).toContain('không bật')
})

test('AFK 3.5: còn subagent đang chạy thì không nhắc; bấm Stop thì tắt AFK và toast', async ($, on) => {
  const { sent, toasts } = afkBase(on)
  await cmd($, 'afk on')
  await spawn($, 'tìm', 'conductor:search')
  await endTurn($)
  expect(sent.length).toBe(0)
  await finish($, 'ag-tìm')
  await endTurn($, 'aborted')
  expect(toasts.some(t => t.includes('bấm Stop'))).toBe(true)
  await endTurn($)
  expect(sent.length).toBe(0)
})

test('AFK 3.6: hai lượt tự tiếp liền không gọi tool nào thì phanh; gọi tool thì đếm lại', async ($, on) => {
  const { sent, toasts } = afkBase(on)
  await cmd($, 'afk on')
  await endTurn($) // lượt của người dùng → tự tiếp lần 1
  await endTurn($) // tự tiếp 1 không gọi tool → rỗi 1, tự tiếp lần 2
  await readTool($)
  await endTurn($) // có gọi tool → đếm lại, tự tiếp lần 3
  await endTurn($) // rỗi 1 → tự tiếp lần 4
  expect(sent.length).toBe(4)
  await endTurn($) // rỗi 2 → phanh
  expect(sent.length).toBe(4)
  expect(toasts.some(t => t.includes('hai lượt tự tiếp liền không gọi tool nào'))).toBe(true)
})

test('AFK 3.6: quá afkMaxHours thì tắt; tin nhắn thường không tắt AFK', { options: { afkMaxHours: 1 } }, async ($, on) => {
  const { sent, toasts, clock } = afkBase(on)
  await cmd($, 'afk on')
  await $.prompt.submit({ text: 'thêm yêu cầu', origin: { kind: 'composer' }, wait: false } as never)
  await endTurn($)
  expect(sent.length).toBe(2) // tin nhắn gõ + một lời nhắc tự tiếp: AFK vẫn bật
  await clock.advance(61 * 60_000)
  await endTurn($)
  expect(sent.length).toBe(2)
  expect(toasts.some(t => t.includes('quá 1 giờ'))).toBe(true)
})

test('AFK 3.7: hết quota thì không dặn hỏi, chờ tới giờ đặt lại + 1 phút rồi tự tiếp đúng một lần', async ($, on) => {
  const { sent } = afkBase(on, {}, { cswap: true })
  const reset = new Date(T0 + 30 * 60_000).toISOString()
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: [
      { number: 2, active: true, usageStatus: 'ok', usage: { fiveHour: { pct: 100, resetsAt: reset }, sevenDay: { pct: 10 } } },
      { number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: 100, resetsAt: reset }, sevenDay: { pct: 10 } } },
    ],
  })
  countingWorker(on, list)
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  const t = textOf((await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe' } as never)) as never)
  expect(t).toContain('[AFK]')
  expect(t).toContain('tự gọi tiếp lúc 17:31') // 10:30Z + 1 phút = 17:31 giờ Việt Nam
  expect(t).not.toContain('AskUserQuestion')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /AFK · chờ quota tới 17:31/ })).toBeDefined()
  await ui.unmount()
  const before = sent.length
  await endTurn($) // đang chờ: không tự tiếp, không tính lượt rỗi
  expect(sent.length).toBe(before)
})

test('AFK 3.7: nhịp mỗi phút tự tiếp đúng một lần khi hết giờ chờ', async ($, on) => {
  const { sent, clock } = afkBase(on, {}, { cswap: true })
  const reset = new Date(T0 + 10 * 60_000).toISOString()
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: [{ number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: 100, resetsAt: reset }, sevenDay: { pct: 10 } } }],
  })
  countingWorker(on, list)
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe' } as never) // chờ tới T0 + 11 phút
  await clock.advance(10 * 60_000)
  expect(sent.length).toBe(0)
  await clock.advance(2 * 60_000)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('Tiếp tục phần còn lại')
  await clock.advance(5 * 60_000)
  expect(sent.length).toBe(1) // đúng một lần
})

test('AFK 3.7: lượt lỗi khi tài khoản active hết quota thì chờ; lỗi khác thử lại 1 / 5 / 15 phút rồi tắt', async ($, on) => {
  presetStore = sharedQuota({
    accounts: [{ number: 2, active: true, status: 'ok', hasUsage: true, h5: 100, h5Reset: new Date(T0 + 20 * 60_000).toISOString(), d7: 10 }],
  })
  const { sent } = afkBase(on, {}, { cswap: true })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  await status($) // nạp bản quota chung vào atom
  await cmd($, 'afk on')
  await endTurn($, 'error')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /AFK · chờ quota tới 17:21/ })).toBeDefined()
  await ui.unmount()
  expect(sent.length).toBe(0)
})

test('AFK 3.7: lỗi không do quota: thử lại sau 1, 5, 15 phút rồi tắt AFK', async ($, on) => {
  const { sent, toasts } = afkBase(on)
  await cmd($, 'afk on')
  await endTurn($, 'error')
  await endTurn($, 'error')
  await endTurn($, 'error')
  expect(toasts.some(t => t.includes('AFK đã tắt'))).toBe(false)
  await endTurn($, 'error')
  expect(toasts.some(t => t.includes('lượt lỗi 4 lần liền'))).toBe(true)
  expect(sent.length).toBe(0)
})

test('AFK 3.8: phiên worker không chịu ảnh hưởng (không tự tiếp, không chặn AskUserQuestion)', async ($, on) => {
  const { sent } = afkBase(on, { CONDUCTOR_WORKER: '1' })
  await cmd($, 'afk on')
  await endTurn($)
  expect(sent.length).toBe(0)
  expect(((await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)) as { deny?: string }).deny).toBeUndefined()
})

// ---- Sửa sau review 0.9.0 ----

const PS_ALLOWED = [
  'Get-ChildItem | Where-Object { $_.Length -gt 100 }',
  'Get-Content a.ts | ForEach-Object { $_ } > $null',
  'npm test 2>$null',
  '$out = "$env:TEMP\\x.ts"; \'x\' | Out-File $out',
  "Set-Content -Path C:\\Users\\u\\AppData\\Local\\Temp\\a.ts -Value 'x'",
  "[IO.File]::WriteAllText(\"$env:TEMP\\a.ts\", 'x')",
  '[IO.File]::WriteAllText($p, \'x\')', // đích không phải chuỗi viết thẳng: không bắt
  'Write-Output "a `" > b"', // backtick thoát dấu nháy: ">" vẫn trong chuỗi
  "Set-Content -Encoding utf8 notes.md -Value 'x'", // mục 8: utf8 là giá trị của -Encoding, không phải đích
  "'x' | Out-File -Width 200 -FilePath notes.md",
]
const PS_BLOCKED = [
  "'x' > src\\a.ts",
  "Set-Content src/a.ts 'x'",
  "Set-Content -Encoding utf8 -Value 'x' src/a.ts",
  "Add-Content -Value 'x' -Path C:\\repo\\src\\a.ts",
  'Get-Process | Out-File -Width 200 C:\\repo\\out.ts',
  "[IO.File]::WriteAllText('C:\\repo\\src\\a.ts', 'x')",
  "[System.IO.File]::AppendAllText(\"src/a.ts\", 'x')",
  "$out = 'C:\\repo\\a.ts'; 'x' > $out",
  'Get-ChildItem | ForEach-Object { $_.Name >> list.ts }',
]

test('mục 1 + 8: tool PowerShell ở phiên chính dùng cùng chốt ghi (cú pháp PowerShell); subagent không chặn', async ($, on) => {
  mock.env(on, GUARD_ENV)
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  const run = (command: string, agentId?: string) => $.tool.call({ tool: 'PowerShell', command, ...(agentId ? { agentId } : {}) } as never)
  for (const c of PS_ALLOWED) expect([c, (await run(c)).deny]).toEqual([c, undefined])
  for (const c of PS_BLOCKED) expect([c, String((await run(c)).deny ?? '').includes('giao_viec')]).toEqual([c, true])
  expect((await run("'x' > src\\a.ts", 'a1')).deny).toBeUndefined()
})

test('mục 11: git apply --check / --stat / --numstat không chặn; git apply thường vẫn chặn', async ($, on) => {
  mock.env(on, GUARD_ENV)
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
  const run = (command: string) => $.tool.call({ tool: 'Bash', command } as never)
  for (const c of ['git apply --check fix.diff', 'git apply --stat fix.diff', 'git apply --numstat fix.diff']) expect([c, (await run(c)).deny]).toEqual([c, undefined])
  expect((await run('git apply fix.diff')).deny).toContain('giao_viec')
  expect((await run('git apply --check --apply fix.diff')).deny).toContain('giao_viec')
})

test('mục 2: đang trong lượt thì nhịp phút không tự tiếp; hết lượt mà đã qua giờ chờ thì gửi đúng một lời nhắc; reload đặt cờ về false', async ($, on) => {
  const { sent, clock } = afkBase(on, {}, { cswap: true })
  const reset = new Date(T0 + 10 * 60_000).toISOString()
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: [{ number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: 100, resetsAt: reset }, sevenDay: { pct: 10 } } }],
  })
  countingWorker(on, list)
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await $.prompt.submit({ text: 'làm X', origin: { kind: 'composer' }, wait: false } as never) // lượt đang chạy
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe' } as never) // hết quota: chờ tới T0 + 11 phút
  await clock.advance(13 * 60_000)
  expect(sent.length).toBe(1) // chỉ tin nhắn gõ; nhịp phút không gửi khi đang trong lượt
  await endTurn($)
  expect(sent.length).toBe(2)
  await clock.advance(5 * 60_000)
  expect(sent.length).toBe(2) // đúng một lời nhắc
})

test('mục 2: session.start (reload) đặt cờ đang trong lượt về false để nhịp phút chạy lại', async ($, on) => {
  const { sent, clock } = afkBase(on, {}, { cswap: true })
  const reset = new Date(T0 + 10 * 60_000).toISOString()
  const list = JSON.stringify({
    schemaVersion: 1,
    accounts: [{ number: 3, active: false, usageStatus: 'ok', usage: { fiveHour: { pct: 100, resetsAt: reset }, sevenDay: { pct: 10 } } }],
  })
  countingWorker(on, list)
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await $.prompt.submit({ text: 'làm X', origin: { kind: 'composer' }, wait: false } as never)
  await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe' } as never)
  await clock.advance(12 * 60_000)
  expect(sent.length).toBe(1)
  await startSession($) // reload: lượt cũ đã bị cắt
  await clock.advance(60_000)
  expect(sent.length).toBe(2)
  expect(sent[1]).toContain('Tiếp tục phần còn lại')
})

test('mục 3a: gửi lời nhắc tự tiếp lỗi thì thử lại sau 1 / 5 / 15 phút rồi tắt AFK kèm lý do', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  afkClock = clock
  const toasts = toastsOf(on)
  let tries = 0
  on('prompt.submit', (_$, e) => {
    if (e.text.includes('Tiếp tục phần còn lại')) {
      tries++
      throw new Error('gửi lỗi')
    }
    return { text: e.text } as never
  })
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: {} as never }))
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await endTurn($)
  await clock.settle()
  expect(tries).toBe(1)
  for (let i = 0; i < 30; i++) await clock.advance(60_000)
  expect(tries).toBe(4)
  expect(toasts.some(t => t.includes('gửi lời nhắc tự tiếp lỗi 4 lần liền'))).toBe(true)
})

test('mục 3b: còn subagent khi hết lượt, subagent xong mà không có lượt mới thì tới mốc 10 phút tự tiếp', async ($, on) => {
  const { sent, clock } = afkBase(on, {}, { cswap: true })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await spawn($, 'tìm', 'conductor:search')
  await endTurn($)
  expect(sent.length).toBe(0)
  await clock.advance(5 * 60_000)
  await finish($, 'ag-tìm') // xong nhưng engine không mở lượt mới
  await clock.advance(4 * 60_000)
  expect(sent.length).toBe(0)
  await clock.advance(2 * 60_000)
  expect(sent.length).toBe(1)
  expect(sent[0]).toContain('Tiếp tục phần còn lại')
})

test('mục 3b: subagent còn chạy thì mốc dự phòng gia hạn, tối đa 60 phút rồi tự tiếp', async ($, on) => {
  const { sent, clock } = afkBase(on, {}, { cswap: true })
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  await spawn($, 'dài', 'conductor:coder')
  await endTurn($)
  for (let i = 0; i < 58; i++) await clock.advance(60_000)
  expect(sent.length).toBe(0)
  for (let i = 0; i < 3; i++) await clock.advance(60_000)
  expect(sent.length).toBe(1)
})

test('mục 4: ba lượt tự tiếp liền giao việc không thành công thì tắt AFK; lượt làm bằng tool khác hoặc có việc xong thì đếm lại', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  afkClock = clock
  const sent: string[] = []
  const toasts = toastsOf(on)
  on('prompt.submit', (_$, e) => (sent.push(e.text), { text: e.text } as never))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', (_$, e) => (String((e as { prompt?: unknown }).prompt ?? '').includes('hỏng') ? { result: 'lỗi', isError: true } : { result: {} }) as never)
  mock.store(on)
  on('ui.status', () => ({ value: undefined }))
  on('command.run', () => ({ text: '' }))
  on('agent.spawn', (_$, e) => ({ model: 'claude-sonnet-5-5', agentId: `ag-${e.description}` }) as never)
  const agent = (prompt: string) => $.tool.call({ tool: 'Agent', subagent_type: 'conductor:coder', prompt, description: 'd' } as never)
  const failTurn = async () => {
    await agent('hỏng')
    await endTurn($)
  }
  const off = () => toasts.some(t => t.includes('không việc nào thành công'))
  await cmd($, 'afk on')
  await endTurn($) // lượt người dùng → tự tiếp 1
  await failTurn()
  await failTurn()
  await readTool($)
  await endTurn($) // làm bằng tool khác: về 0
  await failTurn()
  await failTurn()
  await agent('hỏng')
  await agent('ok') // có một việc xong: về 0
  await endTurn($)
  await failTurn()
  await failTurn()
  expect(off()).toBe(false)
  const before = sent.length
  await failTurn()
  expect(off()).toBe(true)
  expect(sent.length).toBe(before)
})

test('mục 5: AFK bật thì classic.Stop cho qua dù còn code chưa review', async ($, on) => {
  afkBase(on)
  await $.tool.call(CODE_EDIT)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
  await cmd($, 'afk on')
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

const acc = (o: Partial<QuotaAccount> & { number: number }): QuotaAccount => ({ active: false, status: 'ok', hasUsage: true, ...o }) as QuotaAccount

test('mục 6: measureTarget chỉ chuyển tài khoản khi active có giờ đặt lại 7 ngày ở tương lai và lệch hẳn', async () => {
  const other = acc({ number: 3, d7Reset: '2026-12-18T00:00:00.000Z' })
  const live = { d7: { pct: 5, reset: '2026-12-18T00:01:00Z' } }
  expect(measureTarget([acc({ number: 2, active: true }), other], live, T0)).toBe(2) // active thiếu d7Reset
  expect(measureTarget([acc({ number: 2, active: true, d7Reset: '2026-12-10T00:00:00Z' }), other], live, T0)).toBe(2) // đã qua
  expect(measureTarget([acc({ number: 2, active: true, d7Reset: '2026-12-20T00:00:00Z' }), other], live, T0)).toBe(3)
  expect(measureTarget([acc({ number: 2, active: true, d7Reset: '2026-12-18T00:02:00Z' }), other], live, T0)).toBe(2) // khớp active
})

test('mục 7: số trực tiếp 100% không giờ đặt lại chỉ hiệu lực 15 phút; keepNewerLive không giữ khi có số cswap mới', async () => {
  const fresh = acc({ number: 2, h5: 100, h5At: T0 - 10 * 60_000, d7: 20 })
  expect(effective(fresh, T0).h5).toBe(100)
  const stale = acc({ number: 2, h5: 100, h5At: T0 - 16 * 60_000, d7: 20 })
  expect(effective(stale, T0).h5).toBeUndefined()
  expect(effective(stale, T0).d7).toBe(20)
  // Có giờ đặt lại (ở tương lai) thì giữ dù đo lâu.
  expect(effective(acc({ number: 2, h5: 100, h5At: T0 - 60 * 60_000, h5Reset: '2026-12-15T12:00:00Z' }), T0).h5).toBe(100)
  const row = acc({ number: 2, h5: 40, d7: 20, usageAt: T0 - 60_000 })
  expect(keepNewerLive(row, acc({ number: 2, h5: 100, h5At: T0 })).h5).toBe(40)
  expect(keepNewerLive(row, acc({ number: 2, h5: 100, h5At: T0, h5Reset: '2026-12-15T12:00:00Z' })).h5).toBe(100)
  expect(keepNewerLive(row, acc({ number: 2, h5: 60, h5At: T0 })).h5).toBe(60)
})

test('mục 12: thiếu một cửa sổ thì hiện "?", không coi là hết, xếp sau tài khoản đủ số', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota({
    accounts: [
      { number: 2, active: false, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 10 },
      { number: 3, active: true, status: 'ok', hasUsage: true, h5: 100, h5Reset: '2026-12-15T12:00:00Z' },
      { number: 4, active: false, status: 'ok', hasUsage: true, h5: 50, d7: 50 },
    ],
  })
  const { spawned } = countingWorker(on, ACCOUNTS({ h5: 10, d7: 10 }))
  textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '4']) // đủ số xếp trước dù điểm cao hơn
  expect(await statusText($)).toContain('5 giờ 10%, 7 ngày ?%')
})

test('mục 12: chỉ còn tài khoản thiếu một cửa sổ thì vẫn giao; cửa sổ có số >= 100 mới là hết', async ($, on) => {
  mock.env(on, {})
  mock.clock(on, { now: T0 })
  presetStore = sharedQuota({
    accounts: [
      { number: 2, active: false, email: 'a@example.com', status: 'ok', hasUsage: true, h5: 10 },
      { number: 3, active: true, status: 'ok', hasUsage: true, h5: 100, h5Reset: '2026-12-15T12:00:00Z' },
    ],
  })
  const { spawned } = countingWorker(on, ACCOUNTS({ h5: 10, d7: 10 }))
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'x', muc: 'nhe', cho_sua: false } as never))
  expect(spawned[0]?.slice(0, 3)).toEqual(['cswap', 'run', '2'])
  expect(t).toContain('5 giờ 10%, 7 ngày ?%')
})

test('mục 12: số trực tiếp của một cửa sổ không làm cửa sổ kia trông như mới đo (usageAt giữ nguyên)', async () => {
  const cur = acc({ number: 2, h5: 5, d7: 20, usageAt: T0 - 3 * 3_600_000 })
  const next = applyLive([cur], 2, { h5: { pct: 7 } }, T0)?.[0]
  expect(next?.usageAt).toBe(T0 - 3 * 3_600_000)
  expect(next?.h5At).toBe(T0)
  expect(next?.d7At).toBeUndefined()
})

test('mục 9: mọi việc chỉ đọc nhận cùng câu dặn (không git stash / checkout…, file tạm ở thư mục tạm) và chặn cứng lệnh git', async ($, on) => {
  treeBase(on, false)
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  for (const loai of ['review', 'tra-cuu', 'y-kien', 'lam']) await $.tool.call({ tool: TOOL, loai, viec: 'v' } as never)
  await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true } as never)
  for (const i of [0, 1, 2, 3]) {
    expect(lastInputs[i]).toContain('KHÔNG git stash / checkout / restore / reset / clean / commit')
    expect(lastInputs[i]).toContain('kể cả qua Bash / PowerShell')
    expect(lastInputs[i]).toContain('file tạm chỉ đặt trong thư mục tạm')
    expect(spawned[i]).toContain('Bash(git stash *)')
    expect(spawned[i]).toContain('Bash(git clean *)')
  }
  expect(spawned[4]).not.toContain('Bash(git stash *)')
})

// ---- Sửa AFK kẹt cờ inTurn + chốt PowerShell ----

/** Dựng AFK bật với prompt.submit giả: 'chặn' trả drop, còn lại cho qua. */
async function afkSubmitBase($: Parameters<Parameters<typeof test>[1]>[0], on: On) {
  mock.env(on, {})
  const clock = mock.clock(on, { now: T0 })
  afkClock = clock
  const sent: string[] = []
  on('prompt.submit', (_$, e) => {
    sent.push(e.text)
    if (e.text === 'chặn') return { drop: 'từ chối' } as never
    return { text: e.text } as never
  })
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  on('agent.spawn', (_$, e) => ({ model: 'claude-sonnet-5-5', agentId: `ag-${e.description}` }) as never)
  countingCswap(on, ACCOUNTS({ h5: 10, d7: 10 }))
  stubSession(on)
  await startSession($)
  await cmd($, 'afk on')
  return { sent, clock }
}
const submitAs = ($: { prompt: { submit: (x: never) => Promise<unknown> } }, text: string) =>
  $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false } as never).catch(() => undefined)

test('mục A1: prompt.submit bị chặn (drop) thì cờ inTurn về giá trị cũ; trước đó rảnh thì đặt mốc dự phòng 10 phút', async ($, on) => {
  const { sent, clock } = await afkSubmitBase($, on)
  await submitAs($, 'chặn')
  await clock.settle()
  expect(sent.length).toBe(1)
  await clock.advance(9 * 60_000)
  expect(sent.length).toBe(1)
  await clock.advance(2 * 60_000)
  expect(sent.length).toBe(2)
  expect(sent[1]).toContain('Tiếp tục phần còn lại')
})

test('mục A1: đang trong lượt mà một lời nhắc khác bị chặn thì cờ vẫn true, không đặt mốc dự phòng', async ($, on) => {
  const { sent, clock } = await afkSubmitBase($, on)
  await submitAs($, 'làm X')
  await submitAs($, 'chặn')
  await clock.advance(15 * 60_000)
  expect(sent).toEqual(['làm X', 'chặn']) // lượt thật vẫn đang chạy: không tự tiếp chồng
})

test('mục A2: inTurn kẹt quá 60 phút mà không còn nút chạy thì xoá cờ và tự tiếp; có hoạt động thì tính lại từ mốc đó', async ($, on) => {
  const { sent, clock } = await afkSubmitBase($, on)
  await submitAs($, 'làm X')
  await clock.advance(59 * 60_000)
  expect(sent.length).toBe(1)
  await clock.advance(3 * 60_000)
  expect(sent.length).toBe(2)
  expect(sent[1]).toContain('Tiếp tục phần còn lại')
  await endTurn($)
  await submitAs($, 'làm Y')
  await clock.advance(50 * 60_000)
  await readTool($) // gọi tool: activeAt mới
  await clock.advance(50 * 60_000)
  const n = sent.length
  await clock.advance(5 * 60_000)
  expect(sent.length).toBe(n) // mới 55 phút từ lần gọi tool
  await clock.advance(10 * 60_000)
  expect(sent.length).toBe(n + 1)
})

test('mục A2: inTurn quá 60 phút nhưng còn nút đang chạy (worker dài) thì không đụng', async ($, on) => {
  const { sent, clock } = await afkSubmitBase($, on)
  await submitAs($, 'làm X')
  await spawn($, 'tìm', 'conductor:search')
  await clock.advance(80 * 60_000)
  expect(sent.length).toBe(1)
})

test('mục A3: reason lạ ở turn.complete phiên chính: không gửi ngay, xoá inTurn, tới mốc 10 phút thì tự tiếp', async ($, on) => {
  const { sent, clock } = await afkSubmitBase($, on)
  await submitAs($, 'làm X')
  await endTurn($, 'max_tokens')
  expect(sent.length).toBe(1)
  await clock.advance(9 * 60_000)
  expect(sent.length).toBe(1)
  await clock.advance(2 * 60_000)
  expect(sent.length).toBe(2)
  expect(sent[1]).toContain('Tiếp tục phần còn lại')
})

/** Chạy lệnh PowerShell qua tool.call ở phiên chính; trả true nếu bị chặn (lời từ chối nhắc giao_viec). */
async function psBlocked($: { tool: { call: (x: never) => Promise<{ deny?: unknown }> } }, command: string): Promise<[string, boolean]> {
  const r = await $.tool.call({ tool: 'PowerShell', command } as never)
  return [command, String(r.deny ?? '').includes('giao_viec')]
}
const psGuardBase = (on: On) => {
  mock.env(on, GUARD_ENV)
  on('tool.call', () => ({ result: {} as never }))
  on('ui.status', () => ({ value: undefined }))
}

test('mục B1: vế phải là lệnh không nuốt tên lệnh; Join-Path đơn giản được hiểu', async ($, on) => {
  psGuardBase(on)
  const allowed = ["$t = Join-Path $env:TEMP 'a'; Set-Content $t 'x'", "$p = $env:TEMP; $q = Join-Path $p 'a.ts'; Set-Content $q 'x'"]
  const blocked = [
    "$null = Set-Content src/a.ts 'x'",
    '$r = Out-File x.ts',
    '$r=Out-File x.ts',
    "$t = Join-Path 'C:\\repo' 'a.ts'; Set-Content $t 'x'",
    "$t = Join-Path $env:TEMP $name; Set-Content $t 'x'",
  ]
  for (const c of allowed) expect(await psBlocked($, c)).toEqual([c, false])
  for (const c of blocked) expect(await psBlocked($, c)).toEqual([c, true])
})

test('mục B2: backtick rồi xuống dòng (\\n và \\r\\n) là nối dòng', async ($, on) => {
  psGuardBase(on)
  for (const c of ["Set-Content `\n  notes.md 'x'", "Set-Content `\r\n  notes.md 'x'"]) expect(await psBlocked($, c)).toEqual([c, false])
  for (const c of ["Set-Content `\n  src/a.ts 'x'", "Set-Content `\r\n  src/a.ts 'x'"]) expect(await psBlocked($, c)).toEqual([c, true])
})

test('mục B3: -ErrorAction / -ea / -ErrorVariable / -OutVariable / -WarningAction có giá trị; -WhatIf / -Confirm / -Force / -NoNewline / -Append là cờ bật/tắt', async ($, on) => {
  psGuardBase(on)
  const allowed = [
    "Set-Content -ErrorAction Stop notes.md 'x'",
    "Set-Content -ea Stop -ErrorVariable ev notes.md 'x'",
    'Out-File -OutVariable o -WarningAction SilentlyContinue notes.md',
    "Set-Content -NoNewline -Force notes.md 'x'",
    "Add-Content -Append -WhatIf -Confirm notes.md 'x'",
  ]
  const blocked = [
    "Set-Content -ErrorAction Stop src/a.ts 'x'",
    "Set-Content -ea Stop -OutVariable o src/a.ts 'x'",
    "Add-Content -Force -NoNewline src/a.ts 'x'",
    'Out-File -Append -WhatIf -Confirm src/a.ts',
  ]
  for (const c of allowed) expect(await psBlocked($, c)).toEqual([c, false])
  for (const c of blocked) expect(await psBlocked($, c)).toEqual([c, true])
})

// ---- 0.10.0: review theo mức rủi ro ----

test('rủi ro: đường dẫn nhạy cảm khớp theo từ, không khớp nhầm', async () => {
  for (const p of [
    'db/migrations/001.up.sql', 'seed.sql', 'internal/auth/verifier.go', 'src/useAuthToken.ts', 'src/OAuth2Client.ts', 'authorization.go', 'src/lib/permissions.ts', 'user_role.go', 'src/token.ts',
    'keycloak_client.go', 'pkg/crypto/aes.go', 'src/secrets.ts', 'src/upload/index.ts', 'order-import-dialog.tsx', 'payment.go', '.gitlab-ci.yml', '.github/workflows/ci.yml', 'Dockerfile', 'Dockerfile.prod',
    'src/login.tsx', 'src/pages/sign-in.tsx', 'src/session.go', 'internal/middleware/cors.go', 'iam/x.go', 'policy.go', 'src/accessControl.ts', 'access-control/x.go', 'billing/x.go', 'checkout.ts', 'encryptField.ts', 'decrypt.go',
    'bitbucket-pipelines.yml', 'infra/terraform/readme.go', 'infra/main.tf', 'internal/db/order_schema.go', 'src/config.prod.ts', 'src/apiKey.ts', 'api_key.go', 'prisma/x.ts', 'db/schema.prisma', 'schema.rb', 'alembic/env.py', 'Jenkinsfile', '.circleci/config.yml', 'azure-pipelines.yml', '.gitlab/ci/build.yml', '.github/actions/x/action.yml',
    'src/environments/environment.prod.ts', 'deploy/helm/values.yaml', 'k8s/app.yaml', 'internal/rolebinding/x.go', 'userrole.go', 'internal/tokenexchange/x.go', 'keycloakadmin.go', 'userpermission.go', 'src/theme/refreshToken.ts', 'designAccessToken.ts',
    'docker-compose.dev.yml', '.env.example', 'config.production.json', 'internal/ai/server.go', 'src/mcpServer.ts', 'C:\\repo\\internal\\Security\\x.go',
  ]) expect([p, isHighRiskPath(p)]).toEqual([p, true])
  for (const p of [
    'src/author.ts', 'src/authors/list.tsx', 'src/important.ts', 'src/tokens.css', 'src/theme/tokens.ts', 'src/design-tokens.ts', 'src/tokenizer.ts', 'src/a.ts', 'src/scroll.ts', 'internal/order/ai.go', 'src/device.json', 'tsconfig.dev.json', 'src/importMap.ts', 'src/form.schema.ts', 'src/config.ts', 'src/controller.go', 'petroleum.ts', 'src/charts/bar.tsx', 'src/theme/color-tokens.ts',
  ]) expect([p, isHighRiskPath(p)]).toEqual([p, false])
  // Tên thư mục làm việc không tính; chỉ xét phần bên trong.
  expect(isHighRiskPath('C:/work/auth-service/src/a.ts', 'c:\\work\\auth-service')).toBe(false)
  expect(isHighRiskPath('C:/work/auth-service/src/role.ts', 'c:\\work\\auth-service')).toBe(true)
})

test('rủi ro: đếm dòng đổi thật; replace_all, Write, tạo file là không xác định', async () => {
  expect(changedLineCount('a\nb\nc', 'a\nX\nc')).toBe(1)
  expect(changedLineCount('a\nb\nc\nd\ne', 'A\nb\nc\nd\nE')).toBe(2) // hai chỗ cách nhau, giữa không đổi
  expect(changedLineCount('a\nc', 'a\nb\nc')).toBe(1)
  expect(changedLineCount('a\r\nb', 'a\nb\nc')).toBe(1)
  expect(changedLineCount(LINES(12), '')).toBe(12)
  expect(changedLineCount(LINES(600, 'x'), LINES(600, 'y'))).toBe(600)
  const edit = { file_path: 'a.ts', old_string: 'x', new_string: 'y' }
  expect(changeOf('Edit', edit)).toEqual({ path: 'a.ts', lines: 1 })
  expect(changeOf('Edit', { ...edit, replace_all: true }).lines).toBeUndefined()
  expect(changeOf('Edit', { ...edit, old_string: '' }).lines).toBeUndefined()
  expect(changeOf('Write', { file_path: 'a.ts', content: 'x' }).lines).toBeUndefined()
  expect(changeOf('NotebookEdit', { notebook_path: 'a.ipynb', new_source: 'x' })).toEqual({ path: 'a.ipynb' })
})

test('rủi ro: cộng dồn dòng và file, mức chỉ tăng; tài liệu không tính; 0 dòng = luôn thường', async () => {
  const add = (list: { path: string; lines?: number }[], max = 10) => addRisk(RISK_NONE, list, max).level
  expect(add([{ path: 'a.ts', lines: 10 }])).toBe('nhe')
  expect(add([{ path: 'a.ts', lines: 6 }, { path: 'a.ts', lines: 5 }])).toBe('thuong')
  expect(add([{ path: 'a.ts', lines: 1 }, { path: 'b.ts', lines: 1 }])).toBe('nhe')
  expect(add([{ path: 'a.ts', lines: 1 }, { path: 'b.ts', lines: 1 }, { path: 'c.ts', lines: 1 }])).toBe('thuong')
  expect(add([{ path: 'a.ts' }])).toBe('thuong')
  expect(add([{ path: '' }])).toBe('thuong')
  expect(add([{ path: 'src/role.ts', lines: 1 }, { path: 'a.ts', lines: 1 }])).toBe('cao')
  expect(add([{ path: 'docs/a.md' }])).toBe('')
  expect(add([{ path: 'a.ts', lines: 1 }], 0)).toBe('thuong')
})

const G = (...paths: string[]) => ({ root: 'C:/r', changes: paths.map(p => (p.startsWith('-') ? { path: p.slice(1), isDeleted: true } : { path: p, isDeleted: false })) })

test('rủi ro worker: ghép lời gọi sửa với file đổi theo git', async () => {
  const edits = [{ path: 'C:\\R\\src\\a.ts', lines: 1 }]
  expect(workerChanges(edits, [], G('src/a.ts'))).toEqual(edits) // gạch ngược, hoa thường: vẫn khớp
  expect(workerChanges(edits, [], G('src/a.ts', 'db/x.sql'))).toEqual([...edits, { path: 'db/x.sql' }])
  expect(workerChanges(edits, [], G('-src/a.ts'))).toEqual([...edits, { path: 'src/a.ts' }]) // sửa rồi xoá
  expect(workerChanges(edits, [], G())).toEqual([{ path: 'C:\\R\\src\\a.ts' }]) // cwd chứa nhiều repo: git không thấy → không tin số dòng
  expect(workerChanges([{ path: 'C:/r/sub/README.md' }], [], G())).toEqual([{ path: '' }]) // tài liệu mà git không thấy cũng vậy
  const temps = { temps: ['C:/T'] }
  expect(workerChanges([...edits, { path: 'C:/t/x.md' }, { path: 'C:/t/x.ts', lines: 1 }], [], G('src/a.ts'), temps)).toEqual(edits) // file tạm: bỏ qua
  expect(workerChanges(edits, [], undefined)).toEqual([...edits, { path: '' }]) // không chụp được
  expect(workerChanges([], [], G('src/a.ts'))).toEqual([{ path: 'src/a.ts' }])
  expect(workerChanges([], [], G())).toEqual([{ path: '' }])
  // Cùng tên khác thư mục không được khớp nhầm.
  const pkg = [{ path: 'C:/r/web/package.json', lines: 1 }]
  expect(workerChanges(pkg, [], G('package.json'))).toEqual([{ path: 'C:/r/web/package.json' }, { path: 'package.json' }])
  expect(workerChanges([{ path: 'C:/r/package.json', lines: 1 }], [], G('web/package.json')).length).toBe(2)
  expect(workerChanges([{ path: 'web/package.json', lines: 1 }], [], G('web/package.json'), { cwd: 'C:/r' }).length).toBe(1)
  // Repo con chưa theo dõi hiện dạng "dir/": so tiền tố.
  expect(workerChanges([{ path: 'C:/r/sub/x.ts', lines: 1 }], [], G('sub/')).length).toBe(1)
  expect(workerChanges([{ path: 'C:/r/sub2/x.ts', lines: 1 }], [], G('sub/')).length).toBe(2)
  // Vừa Edit nhỏ vừa bị lệnh ghi thêm: không tin số dòng.
  expect(addRisk(RISK_NONE, workerChanges(edits, [{ path: 'src/a.ts' }], G('src/a.ts')), 10).level).toBe('thuong')
  // Chỉ sửa tài liệu thì không có gì; kèm script sửa file code thì có.
  const doc = [{ path: 'C:/r/README.md' }]
  const code = (l: { path: string }[]) => addRisk(RISK_NONE, l, 10).level
  expect(code(workerChanges(doc, [], G('README.md')))).toBe('')
  expect(code(workerChanges(doc, [], G('README.md', 'src/a.ts')))).toBe('thuong')
})

test('git status -z: tên có dấu cách / tiếng Việt, đổi tên, xoá, xung đột', async () => {
  expect(parseStatus(' M thư mục/á b.ts\0R  mới.ts\0cũ.ts\0 D xoá.ts\0UD x.ts\0?? a -> b.ts\0')).toEqual([
    { path: 'thư mục/á b.ts', isDeleted: false },
    { path: 'mới.ts', isDeleted: false },
    { path: 'cũ.ts', isDeleted: true },
    { path: 'xoá.ts', isDeleted: true },
    { path: 'x.ts', isDeleted: false },
    { path: 'a -> b.ts', isDeleted: false },
  ])
  expect(parseStatus('')).toEqual([])
})

test('sổ rủi ro: review xong chỉ xoá phần ghi trước lúc nó bắt đầu', async () => {
  const add = (log: typeof RISK_LOG, path: string, lines?: number) => logChanges(log, [{ path, ...(lines ? { lines } : {}) }], 10)
  const level = (log: typeof RISK_LOG) => totalRisk(log, 10).level
  const a = markReview(add(add(RISK_LOG, 'a.ts', 6), 'a.ts', 6))
  expect(level(a)).toBe('thuong')
  expect(level(clearReviewed(a, a.mark))).toBe('')
  const b = add(a, 'src/role.ts', 1)
  expect(level(clearReviewed(b, a.mark))).toBe('cao')
  expect(totalRisk(clearReviewed(add(a, 'a.ts', 2), a.mark), 10)).toEqual({ level: 'nhe', lines: 2, files: ['a.ts'], reason: '2 dòng, 1 file' })
  // Hai review chồng nhau: mỗi cái chỉ xoá tới mốc của mình.
  const c = add(markReview(b), 'c.ts')
  expect(level(clearReviewed(c, a.mark))).toBe('cao')
  expect(level(clearReviewed(c, 3))).toBe('thuong')
  // Hai phần nhẹ cộng lại quá ngưỡng thì là thường.
  expect(level(add(markReview(add(RISK_LOG, 'a.ts', 6)), 'a.ts', 6))).toBe('thuong')
})

test('subagent sửa nhẹ thì không chặn, không nhắc; cộng dồn quá 10 dòng thì chặn; review xong thì tính lại từ đầu', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  const spawned = fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('Không thấy lỗi')])
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  const edit = (n: number, file_path = 'a.ts') => $.tool.call({ tool: 'Edit', file_path, old_string: LINES(n, 'cũ'), new_string: LINES(n, 'mới'), agentId: 'a1' } as never)
  await edit(6)
  expect(await stop()).toBeUndefined()
  await edit(6)
  expect(await stop()).toContain('chưa review')
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect(spawned[0]?.slice(5, 7)).toEqual(['--model', 'sonnet'])
  expect(await stop()).toBeUndefined()
  await edit(6)
  expect(await stop()).toBeUndefined()
  await edit(1, 'src/permission.ts')
  expect(await stop()).toContain('chưa review')
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect(spawned[1]?.slice(5, 7)).toEqual(['--model', 'opus'])
})

test('reviewNheMaxDong = 0: sửa một dòng cũng phải review', { options: { reviewNheMaxDong: 0 } }, async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  await $.tool.call({ tool: 'Edit', file_path: 'a.ts', old_string: 'x', new_string: 'y', agentId: 'a1' } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

/** Các dòng stream-json của worker: từng lời gọi tool kèm tool_result. */
const toolLines = (calls: { name: string; input: Record<string, unknown>; isError?: boolean }[]) => [
  ...calls.flatMap((c, i) => [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: c.name, input: c.input }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: !!c.isError }] } }),
  ]),
  OKLINE('xong'),
]
const SMALL = { name: 'Edit', input: { file_path: 'C:/r/src/a.ts', old_string: 'x', new_string: 'y' } }
const DOC = { name: 'Edit', input: { ...SMALL.input, file_path: 'C:/r/README.md' } }
const SED = { name: 'Bash', input: { command: "sed -i 's/a/b/' src/c.ts && npm test" } }
const A = ' M src/a.ts\n'
type Call = { name: string; input: Record<string, unknown>; isError?: boolean }
const RISK_CASES: [string, Call[], Omit<FakeGit, 'exitCode'>, string, boolean, Record<string, unknown>?][] = [
  ['Edit nhỏ', [SMALL], { stdout: A }, 'Rủi ro: nhẹ (1 dòng, 1 file) → không cần review, chạy build + test', false],
  ['Edit nhỏ, git không thấy (cwd chứa nhiều repo)', [SMALL], { stdout: '' }, 'Rủi ro: thường (không rõ số dòng đổi ở C:/r/src/a.ts)', true],
  ['Edit tài liệu, git không thấy', [DOC], { stdout: '' }, 'Rủi ro: thường', true],
  ['Edit nhỏ, file khác bẩn sẵn mà không đổi', [SMALL], { stdout: `${A} M db/x.sql\n`, before: ' M db/x.sql\n' }, 'Rủi ro: nhẹ', false],
  ['Edit lỗi không tính', [SMALL, { name: 'Write', input: { file_path: 'C:/r/src/b.ts', content: 'x' }, isError: true }], { stdout: A }, 'Rủi ro: nhẹ', false],
  ['Write', [{ name: 'Write', input: { file_path: 'C:/r/src/b.ts', content: 'x' } }], { stdout: '?? src/b.ts\n' }, 'Rủi ro: thường', true],
  ['chạm auth', [{ name: 'Edit', input: { ...SMALL.input, file_path: 'C:/r/internal/auth/a.go' } }], { stdout: '' }, 'Rủi ro: cao (C:/r/internal/auth/a.go) → cần review mức kho', true],
  ['chỉ có git status', [], { stdout: A }, 'cần review mức thuong', true],
  ['chỉ tài liệu', [], { stdout: ' M docs/a.md\n' }, 'Rủi ro: nhẹ (không đổi file code) → không cần review.', false],
  ['làm tiếp việc dở: không xác định được', [SMALL], { stdout: A }, 'Rủi ro: thường', true, { tiep_phien: 's-old' }],
  ['mục 1: script sửa file đã bẩn từ trước', [SMALL], { stdout: `${A} M src/old.go\n`, before: ' M src/old.go\n', edited: ['src/old.go'] }, 'Rủi ro: thường (không rõ số dòng đổi ở src/old.go)', true],
  ['mục 1: chỉ Edit README, script sửa file code đã bẩn', [DOC], { stdout: ' M README.md\n M src/old.go\n', before: ' M src/old.go\n', edited: ['src/old.go'] }, 'Rủi ro: thường', true],
  ['mục 1: script sửa file nhạy cảm đã bẩn', [DOC], { stdout: ' M db/x.sql\n', before: ' M db/x.sql\n', edited: ['db/x.sql'] }, 'Rủi ro: cao (db/x.sql)', true],
  ['mục 1: file bẩn biến khỏi status', [DOC], { stdout: ' M README.md\n', before: ' M src/old.go\n' }, 'Rủi ro: thường', true],
  ['mục 1: worker tự commit', [DOC], { stdout: '', committed: ['README.md', 'internal/auth/a.go'] }, 'Rủi ro: cao (internal/auth/a.go)', true],
  ['mục 1: worker tự commit đúng file Edit nhỏ', [SMALL], { stdout: '', committed: ['src/a.ts'] }, 'Rủi ro: nhẹ', false],
  ['mục 1: quá nhiều file bẩn thì không xác định', [SMALL], { stdout: Array.from({ length: 401 }, (_, i) => `?? f${i}.ts\n`).join('') }, 'Rủi ro: thường', true],
  ['mục 2: lệnh sed báo lỗi vẫn tính đích ghi', [SMALL, { ...SED, isError: true }], { stdout: A }, 'Rủi ro: thường (không rõ số dòng đổi ở src/c.ts)', true],
  ['mục 3: Edit web/package.json, lệnh đổi package.json ở gốc', [{ name: 'Edit', input: { ...SMALL.input, file_path: 'C:/r/web/package.json' } }], { stdout: ' M package.json\n M web/package.json\n' }, 'Rủi ro: thường', true],
  ['mục 6: file trong thư mục mới', [], { stdout: '?? db/migrations/001.sql\n' }, 'Rủi ro: cao (db/migrations/001.sql)', true],
]
for (const [name, calls, git, line, isDirty, extra] of RISK_CASES) {
  test(`rủi ro giao_viec cho_sua: ${name}`, async ($, on) => {
    treeBase(on, false)
    on('classic.Stop', () => ({}))
    fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), toolLines(calls), { ...git, exitCode: 0 })
    const t = textOf(await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true, ...extra } as never))
    expect(t).toContain(line)
    expect(!!(await $.classic.Stop({ stop_hook_active: false })).block).toBe(isDirty)
  })
}

test('mục 1 + 6: git nhận đường dẫn qua stdin, không gộp thư mục mới, không đổi tên có dấu', async ($, on) => {
  treeBase(on, false)
  const calls: { argv: string[]; stdin: string }[] = []
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('xong')], { stdout: ' M thư mục/á b.ts\n', exitCode: 0, calls })
  await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true } as never)
  expect(calls.filter(c => c.argv.includes('status')).every(c => c.argv.includes('--untracked-files=all') && c.argv.includes('core.quotepath=false'))).toBe(true)
  const hash = calls.find(c => c.argv.includes('hash-object'))
  expect(hash?.stdin).toBe('C:/r/thư mục/á b.ts\n')
  expect(hash?.argv.join(' ')).not.toContain('á b.ts')
})

test('mục 1: không đọc được git thì luôn từ mức thường dù Edit nhỏ', async ($, on) => {
  treeBase(on, false)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), toolLines([SMALL]), { stdout: '', exitCode: 128 })
  expect(textOf(await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true } as never))).toContain('Rủi ro: thường')
})

test('mục 2 + 7: worker treo giữa lời gọi Edit nhỏ: từ mức thường, không bảo báo xong', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), 'hang', { stdout: '', exitCode: 0 }, [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't0', name: 'Edit', input: SMALL.input }] } })])
  const run = $.tool.call({ tool: TOOL, viec: 'x', cho_sua: true } as never)
  await clock.advance(6 * 60_000)
  const t = textOf(await run)
  expect(t).toContain('treo')
  expect(t).toContain('Rủi ro: thường (không rõ số dòng đổi ở C:/r/src/a.ts)')
  expect(t).not.toContain('báo xong')
})

test('mục 7: việc dở mà chỉ đổi tài liệu cũng không nói "không cần review … báo xong"', async () => {
  expect(riskLine(RISK_NONE, false)).toContain('CHƯA XONG')
  expect(riskLine({ level: 'nhe', lines: 1, files: ['a.ts'], reason: '1 dòng, 1 file' }, false)).not.toContain('không cần review')
})

test('mục 5: subagent sửa code trong lúc giao_viec review đang chạy thì vẫn chưa review; review lần sau mới hết', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  const gate: { open?: () => void; isHeld: boolean } = { isHeld: true }
  const models: string[] = []
  mock.store(on, {})
  on('ui.status', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: ACCOUNTS({ h5: 10, d7: 10 }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const started = new Promise<void>(res => {
    on('process.spawn', async function* (_$, e) {
      models.push(String(e.argv[6]))
      res()
      if (gate.isHeld) await new Promise<void>(r => (gate.open = r))
      yield { stream: 'stdout' as const, text: OKLINE('Không thấy lỗi') + '\n' }
      return { value: { code: 0, signal: null } }
    })
  })
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  await $.tool.call(CODE_EDIT)
  const review = $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  await started
  await $.tool.call({ tool: 'Edit', file_path: 'src/role.ts', old_string: 'x', new_string: 'y', agentId: 'a1' } as never)
  gate.isHeld = false
  gate.open?.()
  await review
  expect(await stop()).toContain('chưa review')
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  expect(models).toEqual(['sonnet', 'opus']) // phần sửa sau vẫn giữ mức cao
  expect(await stop()).toBeUndefined()
})

test('mục 5: subagent reviewer: sửa trong lúc review thì vẫn chưa review; chạy nền thì chờ nó xong mới tính', async ($, on) => {
  mock.env(on, {})
  mock.clock(on)
  const state = { isEditing: true, result: { status: 'completed', agentId: 'ag-r' } as Record<string, unknown> }
  on('tool.call', async (_$, e) => {
    if (e.tool === 'Agent' && state.isEditing) await $.tool.call(CODE_EDIT)
    return { result: (e.tool === 'Agent' ? state.result : {}) as never }
  })
  on('classic.Stop', () => ({}))
  on('turn.complete', () => ({ text: '' }))
  on('ui.status', () => ({ value: undefined }))
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  const review = () => $.tool.call({ tool: 'Agent', subagent_type: 'conductor:reviewer', prompt: 'review', description: 'r' } as never)
  await $.tool.call(CODE_EDIT)
  await review()
  expect(await stop()).toContain('chưa review')
  state.isEditing = false
  // Dạng kết quả không nhận ra / chạy từ xa: chưa chắc đã xong thì không xoá.
  for (const result of [{}, { status: 'remote_launched', taskId: 't' }, { text: 'xong' }]) {
    state.result = result
    await review()
    expect(await stop()).toContain('chưa review')
  }
  state.result = { status: 'async_launched', agentId: 'ag-r' }
  await review()
  expect(await stop()).toContain('chưa review') // mới bắt đầu
  await $.turn.complete({ reason: 'answer', answer: 'x', durationMs: 1, isAborted: false, turnId: 't', agentId: 'ag-r' } as never)
  expect(await stop()).toBeUndefined()
})

test('việc chỉ đọc không có dòng Rủi ro', async ($, on) => {
  treeBase(on, false)
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), [OKLINE('ok')])
  expect(textOf(await $.tool.call({ tool: TOOL, viec: 'xem' } as never))).not.toContain('Rủi ro')
})

// ---- 0.10.0: mẫu giao việc ----

const MAU = 'Mục tiêu: \nXong khi: \nKhông được đụng: \nCách kiểm tra: '
/** Ô nhập giả: giữ bản nháp, ghi lại các lần điền; `isRefused` = giao diện không có ô nhập. */
function promptBox(on: On, draft: string, isRefused = false) {
  const box = { text: draft, cursor: 0, modes: [] as string[] }
  on('prompt.read', () => ({ value: { text: box.text, cursor: box.text.length } }))
  on('prompt.fill', (_$, e) => {
    if (isRefused) return { isFilled: false, refusal: 'no_composer' as const }
    box.modes.push(e.mode)
    box.text = e.mode === 'append' ? box.text + e.text : e.text
    box.cursor = e.cursor ?? -1
    return { isFilled: true }
  })
  return box
}

test('/conductor mau: điền mẫu vào ô nhập, không gửi, giữ chữ đang gõ; đã có mẫu thì thôi', async ($, on) => {
  const { sent } = afkBase(on)
  const box = promptBox(on, 'đang gõ dở')
  expect(await cmd($, 'mau')).toContain('Đã điền mẫu')
  expect(box.text).toBe(`đang gõ dở\n${MAU}`)
  expect(box.text.slice(0, box.cursor)).toBe('đang gõ dở\nMục tiêu: ')
  expect(await cmd($, 'mau')).toContain('đã có mẫu')
  expect(box.modes).toEqual(['append'])
  expect(sent.length).toBe(0)
})

test('/conductor mau: không có ô nhập thì trả mẫu dạng văn bản', async ($, on) => {
  afkBase(on)
  promptBox(on, '', true)
  expect(await cmd($, 'mau')).toContain(MAU)
})

test('nút Mẫu việc: điền ô nhập; không điền được thì chép clipboard; cả hai không được thì toast chỉ lệnh', async ($, on) => {
  const { clock, toasts } = afkBase(on)
  const state = { isRefused: false, isCopied: true, copied: '', text: '' }
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('prompt.fill', (_$, e) => (state.isRefused ? { isFilled: false } : ((state.text = e.text), { isFilled: true })))
  on('ui.copy', (_$, e) => ({ value: state.isCopied ? ((state.copied = e.text), { isCopied: true as const }) : { isCopied: false as const, reason: 'no-clipboard' as const } }))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const press = async () => {
    await ui.press({ key: 'brief-template' })
    await clock.settle()
  }
  await press()
  expect(state.text).toBe(MAU)
  expect(state.copied).toBe('')
  state.isRefused = true
  await press()
  expect(state.copied).toBe(MAU)
  expect(toasts.some(t => t.includes('clipboard'))).toBe(true)
  state.isCopied = false
  await press()
  expect(toasts.some(t => t.includes('/conductor mau'))).toBe(true)
  await ui.unmount()
})

test('quy tắc điều phối: có 4 mục của brief và review theo rủi ro', async ($, on) => {
  mock.env(on, {})
  on('prompt.compose', () => ({ sections: [] }))
  on('ui.status', () => ({ value: undefined }))
  const r = await $.prompt.compose({ tools: ['Agent'], model: 'm', promptModel: 'm', outputStyle: null, surfaces: [], traits: [] } as never)
  const text = r.sections.map(x => x.text).join('\n')
  expect(text).toContain('Mục tiêu / Xong khi / Không được đụng / Cách kiểm tra')
  expect(text).toContain('cao → kho, thường → thuong')
})

// ---- 0.10.0: AFK chủ động làm hết ----

test('AFK: afk_xong khi todos còn dở bị từ chối lần đầu, lần hai cho qua; lần AFK sau tính lại', async ($, on) => {
  const { sent } = afkBase(on)
  const done = async () => textOf((await $.tool.call({ tool: TOOL_AFK, tom_tat: 'x' } as never)) as never)
  await cmd($, 'afk on')
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('Việc A', 'completed'), TODO('Việc B', 'in_progress'), TODO('Việc C', 'pending')] } as never)
  const first = await done()
  expect(first).toContain('Chưa tắt AFK')
  expect(first).toContain('- Việc B\n- Việc C')
  expect(first).not.toContain('Việc A')
  await endTurn($)
  expect(sent.length).toBe(1) // AFK còn bật: vẫn tự tiếp
  expect(sent[0]).toContain('Câu hỏi không được làm dừng việc')
  expect(sent[0]).toContain('phải rà TodoWrite')
  const second = await done()
  expect(second).toContain('Đã tắt AFK')
  expect(second).toContain('giả định đã tự chọn')
  await cmd($, 'afk on')
  expect(await done()).toContain('Chưa tắt AFK')
})

/** Worker review trả lần lượt: 'xong' hoặc 'treo' (im lặng tới khi bị ngắt); cùng một session. */
function reviewRuns(on: On, runs: ('xong' | 'treo')[]) {
  mock.store(on, takeStore())
  on('ui.status', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: ACCOUNTS({ h5: 10, d7: 10 }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('process.spawn', async function* () {
    yield { stream: 'stdout' as const, text: '{"type":"system","subtype":"init","session_id":"s"}\n' }
    if (runs.shift() === 'treo') await new Promise(() => undefined)
    yield { stream: 'stdout' as const, text: OKLINE('Không thấy lỗi') + '\n' }
    return { value: { code: 0, signal: null } }
  })
}
const LOST = 'Không tính là đã review'

test('N1: làm tiếp một review đã xong thì lấy mốc mới, xoá được cờ của phần sửa sau đó', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  reviewRuns(on, ['xong', 'xong'])
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  await $.tool.call(CODE_EDIT)
  await $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  await $.tool.call(CODE_EDIT)
  expect(await stop()).toContain('chưa review')
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'kiểm lại phần vừa sửa', tiep_phien: 's' } as never))
  expect(t).not.toContain(LOST)
  expect(await stop()).toBeUndefined()
})

test('N1: làm tiếp review bị ngắt thì giữ mốc cũ: phần sửa sau lúc bắt đầu vẫn chưa review', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  on('tool.call', () => ({ result: {} as never }))
  on('classic.Stop', () => ({}))
  reviewRuns(on, ['treo', 'xong'])
  const stop = async () => (await $.classic.Stop({ stop_hook_active: false })).block
  await $.tool.call(CODE_EDIT)
  const run = $.tool.call({ tool: TOOL, loai: 'review', viec: 'kiểm' } as never)
  await clock.advance(6 * 60_000)
  expect(textOf(await run)).toContain('treo')
  await $.tool.call({ tool: 'Edit', file_path: 'b.ts', old_string: LINES(12, 'cũ'), new_string: LINES(12, 'mới'), agentId: 'a1' } as never)
  const t = textOf(await $.tool.call({ tool: TOOL, viec: 'tiếp', tiep_phien: 's' } as never))
  expect(t).not.toContain(LOST)
  expect(await stop()).toContain('chưa review')
})

test('N1: mất mốc của review bị ngắt (nạp lại plugin) thì không xoá cờ và kết quả nói rõ', async ($, on) => {
  treeBase(on, false)
  on('classic.Stop', () => ({}))
  reviewRuns(on, ['xong'])
  await $.tool.call(CODE_EDIT)
  const t = textOf(await $.tool.call({ tool: TOOL, loai: 'review', viec: 'tiếp', tiep_phien: 's-cu' } as never))
  expect(t).toContain(LOST)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('chưa review')
})

test('chụp git có hạn chung: các lệnh chậm cộng lại quá 10 giây thì từ mức thường', async ($, on) => {
  mock.env(on, {})
  const clock = mock.clock(on)
  on('tool.call', () => ({ result: {} as never }))
  fakeCswap(on, ACCOUNTS({ h5: 10, d7: 10 }), toolLines([SMALL]), { stdout: A, exitCode: 0, slow: () => clock.advance(4_000) })
  expect(textOf(await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true } as never))).toContain('Rủi ro: thường (không xác định được file đổi)')
})

test('mục 8: người dùng gửi yêu cầu mới trong cùng lần AFK thì afk_xong lại phải rà TodoWrite; lời nhắc tự tiếp thì không', async ($, on) => {
  afkBase(on)
  const done = async () => textOf((await $.tool.call({ tool: TOOL_AFK, tom_tat: 'x' } as never)) as never)
  const submit = (kind: string) => $.prompt.submit({ text: 'làm thêm', origin: { kind }, wait: false } as never)
  await cmd($, 'afk on')
  await $.tool.call({ tool: 'TodoWrite', todos: [TODO('Việc B', 'pending')] } as never)
  expect(await done()).toContain('Chưa tắt AFK')
  await submit('composer')
  expect(await done()).toContain('Chưa tắt AFK')
  await submit('plugin')
  expect(await done()).toContain('Đã tắt AFK')
})

test('isNewer so số chứ không so chữ: 0.10.0 mới hơn 0.9.0', async () => {
  expect(isNewer('0.10.0', '0.9.0')).toBe(true)
  expect(isNewer('0.9.0', '0.10.0')).toBe(false)
})

// ---- 0.11.0: repo con trong thư mục cha + tự chạy kiểm tra ----

/** Một repo git giả: status trước / sau khi worker chạy, file bẩn sẵn bị đổi nội dung, chụp lỗi. */
type RepoFake = { before?: string; after?: string; edited?: string[]; fail?: boolean }
type MultiOpts = {
  /** Repo của chính thư mục làm việc C:/p; không có = C:/p không phải repo. */
  main?: RepoFake
  /** Repo con C:/p/<tên>. */
  subs?: Record<string, RepoFake>
  /** Nội dung ~/.claude/conductor-checks.json; không có = không có file. */
  checks?: string
  /** Kết quả lệnh kiểm tra (lần gọi thứ n); 'throw' = không chạy được. */
  run?: (argv: readonly string[], n: number) => { exitCode: number | null; out?: string } | 'throw' | 'timeout'
  /** Các dòng stream-json của từng lần spawn (lần sau dùng phần tử cuối). */
  workers: string[][]
  /** Mã thoát của từng lần spawn (mặc định 0). */
  codes?: number[]
  /** Việc đặt sẵn trong nhật ký (beatAt tính từ đồng hồ giả). */
  jobs?: (now: number) => unknown[]
}
const CHECK_CFG = JSON.stringify({
  repos: [
    {
      path: 'C:\\p\\auth-service',
      checks: [
        { name: 'go build', when: 'backend/', ext: ['.go'], cwd: 'backend', run: ['go', 'build', './...'] },
        { name: 'tsc', when: ['web/'], run: ['npx', 'tsc', '-b'], timeoutMinutes: 3 },
      ],
    },
  ],
})
function multiFake(on: On, o: MultiOpts) {
  const runs: { argv: string[]; cwd: string; timeoutMs?: number }[] = []
  const spawned: string[][] = []
  const inputs: string[] = []
  const clock = mock.clock(on)
  mock.store(on, o.jobs ? { jobs: o.jobs(clock.now()) } : {})
  mock.env(on, { USERPROFILE: 'C:\\u' })
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', () => ({ result: {} as never }))
  on('turn.complete', () => ({ text: '' }))
  on('session.cwd', () => ({ value: 'C:/p' }) as never)
  const subs = o.subs ?? {}
  on('fs.list', () => ({ value: [...Object.keys(subs), 'docs'].map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) }) as never)
  on('fs.exists', (_$, e) => {
    const p = e.path.replace(/\\/g, '/')
    if (p === 'C:/u/.claude/conductor-checks.json') return { value: o.checks !== undefined } as never
    if (p === 'C:/p/.git') return { value: !!o.main } as never
    return { value: Object.keys(subs).some(n => p === `C:/p/${n}/.git`) } as never
  })
  on('fs.read', (_$, e) => ({ value: String(e.path).includes('conductor-checks') ? (o.checks ?? '') : JSON.stringify({ name: 'conductor', version: '0.11.0' }) }) as never)
  const reply = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('process.run', async (_$, e) => {
    const cwd = String(e.init?.cwd ?? '').replace(/\\/g, '/')
    const stdin = String(e.init?.stdin ?? '')
    if (e.argv[0] === 'cswap') return reply(0, ACCOUNTS({ h5: 10, d7: 10 }))
    if (e.argv[0] !== 'git') {
      runs.push({ argv: [...e.argv], cwd, ...(e.init?.timeoutMs ? { timeoutMs: e.init.timeoutMs } : {}) })
      const r = o.run?.(e.argv, runs.length) ?? { exitCode: 0 }
      if (r === 'throw') throw new Error('Executable not found: go')
      if (r === 'timeout') {
        await clock.advance(e.init?.timeoutMs ?? 0) // chạy hết thời hạn rồi mới thoát (bị ngắt)
        return reply(1)
      }
      return reply(r.exitCode as number, r.out ?? '')
    }
    const name = cwd.startsWith('C:/p/') ? cwd.slice(5) : ''
    const repo = name ? subs[name] : o.main
    if (!repo || repo.fail) return reply(128)
    const isAfter = spawned.length > 0
    const has = (x: string) => e.argv.includes(x)
    if (has('--show-toplevel')) return reply(0, `C:/p${name ? `/${name}` : ''}\n`)
    if (has('--verify')) return reply(0, 'h1\n')
    if (has('hash-object')) return reply(0, stdin.trim().split('\n').map(f => (isAfter && repo.edited?.some(x => f.endsWith(`/${x}`)) ? `new-${f}` : `old-${f}`)).join('\n') + '\n')
    if (has('-z')) return reply(0, (isAfter ? (repo.after ?? '') : (repo.before ?? '')).replace(/\n/g, '\0'))
    return reply(0, isAfter ? (repo.after ?? '') : '')
  })
  on('process.spawn', async function* (_$, e) {
    spawned.push([...e.argv])
    inputs.push(String((e as { input?: unknown }).input ?? ''))
    for (const l of o.workers[spawned.length - 1] ?? o.workers[o.workers.length - 1] ?? []) yield { stream: 'stdout' as const, text: l + '\n' }
    return { value: { code: o.codes?.[spawned.length - 1] ?? 0, signal: null } }
  })
  return { runs, spawned, inputs, clock }
}
const subEdit = (file: string) => ({ name: 'Edit', input: { file_path: `C:/p/${file}`, old_string: 'x', new_string: 'y' } })
const giao = async ($: { tool: { call: (x: never) => Promise<unknown> } }) => textOf((await $.tool.call({ tool: TOOL, viec: 'sửa', cho_sua: true } as never)) as never)

test('repo con: sửa nhỏ trong repo con tên "auth-service" là mức nhẹ (tên repo không tính nhạy cảm)', async ($, on) => {
  multiFake(on, { main: { after: '?? auth-service/\n' }, subs: { 'auth-service': { after: ' M src/a.ts\n' } }, workers: [toolLines([subEdit('auth-service/src/a.ts')])] })
  const t = await giao($)
  expect(t).toContain('Rủi ro: nhẹ (1 dòng, 1 file)') // mục "auth-service/" của repo cha không tính trùng
})

test('repo con: file nhạy cảm trong repo con là mức cao, lý do có tên repo con', async ($, on) => {
  multiFake(on, { main: {}, subs: { 'auth-service': { after: '?? db/migrations/001.sql\n' }, web: {} }, workers: [toolLines([])] })
  expect(await giao($)).toContain('Rủi ro: cao (auth-service/db/migrations/001.sql)')
})

test('repo con: thư mục cha không phải repo git vẫn chụp các repo con', async ($, on) => {
  multiFake(on, { subs: { svc: { after: ' M a.ts\n' } }, workers: [toolLines([subEdit('svc/a.ts')])] })
  expect(await giao($)).toContain('Rủi ro: nhẹ (1 dòng, 1 file)')
})

test('repo con: một repo con chụp lỗi thì phần đó không xác định được (phải review)', async ($, on) => {
  multiFake(on, { main: {}, subs: { a: { after: ' M x.ts\n' }, b: { fail: true } }, workers: [toolLines([subEdit('a/x.ts')])] })
  expect(await giao($)).toContain('Rủi ro: thường (không rõ số dòng đổi ở b/)')
})

test('repo con: quá 12 repo con thì phần thừa không xác định được', async ($, on) => {
  const subs = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`s${String(i).padStart(2, '0')}`, {}])) as Record<string, RepoFake>
  subs.s00 = { after: ' M x.ts\n' }
  const { spawned } = multiFake(on, { main: {}, subs, workers: [toolLines([subEdit('s00/x.ts')])] })
  expect(await giao($)).toContain('Rủi ro: thường (không rõ số dòng đổi ở s12/)')
  expect(spawned.length).toBe(1)
})

test('kiểm tra: đọc cấu hình, khớp when / ext, file hỏng báo câu dễ hiểu', async () => {
  const cfg = parseChecks(CHECK_CFG)
  if ('error' in cfg) throw new Error(cfg.error)
  const checks = cfg.repos[0]?.checks ?? []
  const names = (files?: string[]) => pickChecks(checks, files).map(c => c.name)
  expect(names(['backend/a.go'])).toEqual(['go build'])
  expect(names(['backend/x.ts'])).toEqual([]) // ext không khớp
  expect(names(['web/a.tsx', 'go.mod'])).toEqual(['tsc'])
  expect(names(undefined)).toEqual(['go build', 'tsc'])
  expect(checks[1]?.timeoutMs).toBe(3 * 60_000)
  expect(parseChecks('{bad')).toEqual({ error: '~/.claude/conductor-checks.json không phải JSON hợp lệ' })
  expect(parseChecks('{"repos":[{"path":"C:/r","checks":[{"name":"x","run":"go build"}]}]}')).toEqual({ error: 'repos[0].checks[0].run phải là mảng chuỗi (argv), vd ["go","build","./..."]' })
  // Không xác định được file đổi: repo trong cấu hình mà Edit chạm tới, mọi kiểm tra; tài liệu không tính.
  expect(changedRepos(undefined, [{ path: 'C:/p/auth-service/a.go' }], cfg.repos, 'C:/p')).toEqual([{ root: 'C:\\p\\auth-service' }])
  expect(changedRepos(undefined, [{ path: 'C:/p/auth-service/README.md' }], cfg.repos, 'C:/p')).toEqual([])
})

const CHECK_BASE = { main: {}, subs: { 'auth-service': { after: ' M backend/a.go\n' } }, checks: CHECK_CFG }
const GO_EDIT = toolLines([subEdit('auth-service/backend/a.go')])

test('kiểm tra: đạt, chỉ chạy kiểm tra khớp file đổi, trong đúng thư mục', async ($, on) => {
  const { runs } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT] })
  const t = await giao($)
  expect(runs).toEqual([{ argv: ['go', 'build', './...'], cwd: 'C:/p/auth-service/backend', timeoutMs: 5 * 60_000 }])
  expect(t).toContain('Kiểm tra: đạt (go build).')
  expect(t).toContain('Rủi ro: nhẹ')
})

test('kiểm tra: lỗi thì trả đúng worker sửa (--resume, cùng tài khoản, cùng model) rồi đạt', async ($, on) => {
  const fail = (_a: readonly string[], n: number) => (n === 1 ? { exitCode: 1, out: 'a.go:3: undefined: foo' } : { exitCode: 0 })
  const { runs, spawned, inputs } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: fail })
  const t = await giao($)
  expect(runs.length).toBe(2)
  expect(spawned.length).toBe(2)
  expect(spawned[1]?.slice(0, 7)).toEqual(spawned[0]?.slice(0, 7))
  expect(spawned[1]?.slice(-2)).toEqual(['--resume', 's'])
  expect(inputs[1]).toContain('go build ./...')
  expect(inputs[1]).toContain('Mã thoát: 1')
  expect(inputs[1]).toContain('a.go:3: undefined: foo')
  expect(inputs[1]).toContain('KHÔNG tắt')
  expect(t).toContain('Kiểm tra: đạt (go build) sau 1 lần sửa.')
  expect(t).toContain('2 bước') // bước của cả vòng sửa
})

test('kiểm tra: hết 2 vòng sửa vẫn lỗi thì CHƯA ĐẠT, không được báo xong', async ($, on) => {
  const { runs, spawned } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: () => ({ exitCode: 2, out: 'lỗi build' }) })
  const t = await giao($)
  expect(spawned.length).toBe(3)
  expect(runs.length).toBe(3)
  expect(t).toContain('Kiểm tra: CHƯA ĐẠT sau 2 lần sửa: go build (exit 2)')
  expect(t).toContain('lỗi build')
  expect(t).toContain('CHƯA được báo xong')
  expect(t).not.toContain('không cần review')
})

test('kiểm tra: lệnh không chạy được thì báo, không trả worker sửa', async ($, on) => {
  const { spawned } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: () => 'throw' })
  const t = await giao($)
  expect(spawned.length).toBe(1)
  expect(t).toContain('Kiểm tra: không chạy được go build (go build ./...)')
})

test('kiểm tra: file cấu hình hỏng thì báo trong kết quả, không chạy, không chặn việc', async ($, on) => {
  const { runs } = multiFake(on, { ...CHECK_BASE, checks: '{bad', workers: [GO_EDIT] })
  const t = await giao($)
  expect(runs).toEqual([])
  expect(t).toContain('Kiểm tra: ~/.claude/conductor-checks.json không phải JSON hợp lệ')
  expect(t).toContain('Rủi ro: nhẹ')
})

test('kiểm tra: repo chưa khai thì nói rõ', async ($, on) => {
  const { runs } = multiFake(on, { main: {}, subs: { other: { after: ' M a.go\n' } }, checks: CHECK_CFG, workers: [toolLines([subEdit('other/a.go')])] })
  expect(await giao($)).toContain('Kiểm tra: chưa khai cho repo other (~/.claude/conductor-checks.json).')
  expect(runs).toEqual([])
})

test('kiểm tra: có việc cho_sua khác đang chạy cùng thư mục thì chỉ báo, không trả worker', async ($, on) => {
  const other = (now: number) => [{ id: 'j-khac', convId: 'c', cwd: 'C:/p', title: 'x', brief: 'x', muc: 'thuong', model: 'sonnet', account: 3, choSua: true, state: 'run', startedAt: now, beatAt: now, stepCount: 0, lastSteps: [] }]
  const { spawned } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: () => ({ exitCode: 1, out: 'x' }), jobs: other })
  const t = await giao($)
  expect(spawned.length).toBe(1)
  expect(t).toContain('Kiểm tra: CHƯA ĐẠT: go build (exit 1) — có việc khác đang sửa cùng repo')
})

test('kiểm tra: chỉ đổi tài liệu thì không chạy', async ($, on) => {
  const { runs } = multiFake(on, { main: {}, subs: { 'auth-service': { after: ' M README.md\n' } }, checks: CHECK_CFG, workers: [toolLines([subEdit('auth-service/README.md')])] })
  const t = await giao($)
  expect(runs).toEqual([])
  expect(t).not.toContain('Kiểm tra')
})

test('kiểm tra: không xác định được file đổi thì chạy mọi kiểm tra của repo Edit chạm tới', async ($, on) => {
  const { runs } = multiFake(on, { main: { fail: true }, subs: { 'auth-service': {} }, checks: CHECK_CFG, workers: [GO_EDIT] })
  await giao($)
  expect(runs.map(r => r.argv[0])).toEqual(['go', 'npx'])
})

test('kiểm tra: autoCheck = false thì không chạy', { options: { autoCheck: false } }, async ($, on) => {
  const { runs } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT] })
  expect(await giao($)).not.toContain('Kiểm tra')
  expect(runs).toEqual([])
})

const RESULT_LINES = (r: string) => [...GO_EDIT.slice(0, -1), OKLINE(r)]

test('kiểm tra: vòng sửa giữ tóm tắt gốc ở đầu (cả kết quả lẫn nhật ký), nối "Vòng sửa N"', async ($, on) => {
  multiFake(on, { ...CHECK_BASE, workers: [RESULT_LINES('tóm tắt gốc'), RESULT_LINES('đã sửa lỗi')], run: (_a, n) => ({ exitCode: n === 1 ? 1 : 0 }) })
  const t = await giao($)
  expect(t).toContain('tóm tắt gốc\n\nVòng sửa 1: đã sửa lỗi')
  const log = textOf((await $.tool.call({ tool: 'mcp__conductor__viec_da_giao', tat_ca_thu_muc: true } as never)) as never)
  expect(log).toContain('kết quả: tóm tắt gốc Vòng sửa 1')
})

test('kiểm tra: vòng sửa lỗi vẫn còn tóm tắt gốc', async ($, on) => {
  multiFake(on, { ...CHECK_BASE, workers: [RESULT_LINES('tóm tắt gốc'), []], codes: [0, 1], run: () => ({ exitCode: 1 }) })
  const t = await giao($)
  expect(t).toContain('vòng sửa 1 không xong')
  expect(t).toContain('tóm tắt gốc\n\nVòng sửa 1: (worker không trả kết quả cuối)')
})

test('kiểm tra: tính vào trần thời gian của việc; hết giờ thì dừng, không trả worker', { options: { hardMinutes: 1 } }, async ($, on) => {
  const cfg = JSON.stringify({ repos: [{ path: 'C:/p/auth-service', checks: [{ name: 'go vet', run: ['go', 'vet'] }, { name: 'go build', run: ['go', 'build'] }] }] })
  const { runs, spawned } = multiFake(on, { ...CHECK_BASE, checks: cfg, workers: [GO_EDIT], run: () => 'timeout' })
  const t = await giao($)
  expect(runs.length).toBe(1) // dừng, go build không chạy
  expect(runs[0]?.timeoutMs).toBeLessThanOrEqual(60_000)
  expect(spawned.length).toBe(1)
  expect(t).toContain('không chạy được go vet (go vet): hết trần thời gian của việc')
})

test('kiểm tra: quá hạn luôn là "không chạy được", không phải lỗi code', async ($, on) => {
  const { spawned } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: () => 'timeout' })
  const t = await giao($)
  expect(spawned.length).toBe(1)
  expect(t).toContain('không chạy được go build (go build ./...): quá hạn 5 phút')
  expect(t).not.toContain('CHƯA ĐẠT')
})

test('kiểm tra: exitCode không phải số coi là quá hạn', async ($, on) => {
  const { spawned } = multiFake(on, { ...CHECK_BASE, workers: [GO_EDIT], run: () => ({ exitCode: null }) })
  expect(await giao($)).toContain('không chạy được go build')
  expect(spawned.length).toBe(1)
})

test('kiểm tra: cwd tuyệt đối hoặc thoát khỏi repo là lỗi cấu hình', async () => {
  const cfg = (cwd: string) => parseChecks(JSON.stringify({ repos: [{ path: 'C:/r', checks: [{ name: 'x', run: ['go'], cwd }] }] }))
  const err = { error: 'repos[0].checks[0].cwd phải là thư mục con tính từ gốc repo (không tuyệt đối, không có "..")' }
  for (const bad of ['../x', 'a\\..\\..\\x', 'C:/x', '/x', '\\x']) expect(cfg(bad)).toEqual(err)
  expect('error' in cfg('./backend')).toBe(false)
})

test('kiểm tra CHƯA ĐẠT: nút cây và nhật ký là lỗi, nhật ký giữ dòng "Kiểm tra" trong 600 ký tự', async ($, on) => {
  multiFake(on, { ...CHECK_BASE, workers: [RESULT_LINES('x'.repeat(900))], run: () => ({ exitCode: 2, out: 'lỗi build' }) })
  await giao($)
  const log = textOf((await $.tool.call({ tool: 'mcp__conductor__viec_da_giao', tat_ca_thu_muc: true } as never)) as never)
  expect(log).toContain('[lỗi]')
  expect(log).toContain('Kiểm tra: CHƯA ĐẠT sau 2 lần sửa: go build (exit 2)')
  expect(log).not.toContain('lỗi build')
})

test('kiểm tra không chạy được: ghi rõ CHƯA KIỂM CHỨNG; hết trần liệt kê cả kiểm tra chưa kịp chạy', { options: { hardMinutes: 1 } }, async ($, on) => {
  const cfg = JSON.stringify({ repos: [{ path: 'C:/p/auth-service', checks: [{ name: 'go vet', run: ['go', 'vet'] }, { name: 'go build', run: ['go', 'build'] }] }] })
  multiFake(on, { ...CHECK_BASE, checks: cfg, workers: [GO_EDIT], run: () => 'timeout' })
  const t = await giao($)
  expect(t).toContain('CHƯA KIỂM CHỨNG, báo người dùng')
  expect(t).toContain('không chạy được go vet (go vet): hết trần thời gian của việc')
  expect(t).toContain('không chạy được go build (go build): hết trần thời gian của việc')
})
