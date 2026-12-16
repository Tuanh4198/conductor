import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { ConductorNode, PrioLevel, PrioMap, QuotaAccount } from '../types'
import { PANE, addNode, addStep, endNode, endStep, ensureMain, nodeByToolUse, readPrio, renderPane, stepLabel } from './tree.tsx'

type Api = EngineInterface

const P = 'conductor'
const TOOL = 'giao_viec'
const TOOL_FULL = `mcp__${P}__${TOOL}`

const enabled = atom({ plugin: 'conductor', key: 'enabled' } as const, true)
const dirty = atom({ plugin: 'conductor', key: 'dirty' } as const, false)
const running = atom({ plugin: 'conductor', key: 'running' } as const, 0)
// Cùng địa chỉ với atom trong tree.tsx (trình kiểm tra cần atom khai báo trong chính file dùng nó).
const tree = atom({ plugin: 'conductor', key: 'tree' } as const, {} as Record<string, ConductorNode>, { shape: 'tree-1' })
const accounts = atom({ plugin: 'conductor', key: 'accounts' } as const, [] as QuotaAccount[], { shape: 'accounts-1' })
const quotaAt = atom({ plugin: 'conductor', key: 'quotaAt' } as const, 0)
const quotaErr = atom({ plugin: 'conductor', key: 'quotaErr' } as const, '')
const quotaBusy = atom({ plugin: 'conductor', key: 'quotaBusy' } as const, false)
const tick = atom({ plugin: 'conductor', key: 'tick' } as const, 0)

/** Tool phiên chính không được dùng: buộc giao cho worker. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

/** Lệnh Bash ghi / sửa / xoá file (chặn ở phiên chính). Lệnh đọc như `git diff`, `ls`, `cat` vẫn chạy. */
const BASH_WRITE =
  /(^|[^<>&|0-9])>>?(?!\s*(?:&|\/dev\/null|NUL\b))|\btee\b|\bsed\s+(-[a-zA-Z]*\s+)*-i|\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item)\b|(^|[;&|]\s*)(rm|mv|cp|mkdir|touch|truncate|dd)\s|\bgit\s+(commit|apply|checkout\s+--|restore|reset|stash|rm|mv)\b|\bpatch\b/

/**
 * Cấu hình (userConfig trong plugin.json; sửa trong /config hoặc settings `pluginConfigs.conductor`).
 * Tài khoản và subagent tự phát hiện: tài khoản từ `cswap list --json` (loại bỏ bằng `cswap disable`),
 * subagent qua sự kiện spawn; cấu hình chỉ chỉnh ngưỡng, model, thời gian treo, tự mở pane.
 */
type Cfg = { model: Record<string, string>; max5h: number; max7d: number; activePenalty: number; idleMs: number; hardMs: number; openPanel: boolean; quotaTtlMs: number }
const DEFAULT_CFG: Cfg = {
  model: { nhe: 'haiku', thuong: 'sonnet', kho: 'opus' },
  max5h: 85,
  max7d: 90,
  activePenalty: 15,
  idleMs: 5 * 60_000,
  hardMs: 90 * 60_000,
  openPanel: true,
  quotaTtlMs: 5 * 60_000,
}
let CFG: Cfg = DEFAULT_CFG

function readCfg(o: PluginOptions): Cfg {
  const num = (k: string, d: number) => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : d)
  const str = (k: string, d: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : d)
  return {
    model: { nhe: str('modelNhe', 'haiku'), thuong: str('modelThuong', 'sonnet'), kho: str('modelKho', 'opus') },
    max5h: num('max5h', DEFAULT_CFG.max5h),
    max7d: num('max7d', DEFAULT_CFG.max7d),
    activePenalty: num('activePenalty', DEFAULT_CFG.activePenalty),
    idleMs: num('idleMinutes', 5) * 60_000,
    hardMs: num('hardMinutes', 90) * 60_000,
    openPanel: typeof o.openPanel === 'boolean' ? o.openPanel : DEFAULT_CFG.openPanel,
    quotaTtlMs: Math.max(0, num('quotaRefreshMinutes', 5)) * 60_000,
  }
}

const MAIN_RULES = `# Điều phối – thực thi (plugin conductor)
Bạn là phiên ĐIỀU PHỐI. Không tự sửa file (Edit/Write đã bị ẩn); việc của bạn: hiểu yêu cầu, chia việc, giao, kiểm tra, báo kết quả.
- MẶC ĐỊNH mọi việc làm thật (sửa code, việc hàng loạt, phân tích dài) giao bằng tool \`${TOOL}\`: chạy Claude CLI qua cswap, plugin tự chọn model theo mức (nhe=haiku, thuong=sonnet, kho=opus) và tài khoản còn quota. Không tự gõ lệnh \`cswap\` / \`claude -p\` bằng Bash. Không cần người dùng nhắc.
- Việc độc lập thì gọi \`${TOOL}\` song song. Worker bị ngắt vì treo thì kết quả có session_id + file đã đổi: gọi lại \`${TOOL}\` với \`tiep_phien\` và cùng \`tai_khoan\` để làm tiếp.
- Chỉ khi \`${TOOL}\` báo không giao được (hết quota, cswap lỗi) mới dùng subagent \`conductor:coder\` (sonnet) / \`conductor:batch\` (haiku) trong phiên.
- Tra cứu nhanh chỉ đọc: subagent \`conductor:search\` (haiku), gọi song song được. Quyết định khó / kiến trúc: hỏi \`conductor:advisor\` (opus) trước khi chốt.
- Đã có code bị sửa thì PHẢI giao \`conductor:reviewer\` kiểm trước khi kết thúc; phiên không kết thúc được khi chưa review.
- Brief cho worker đầy đủ: mục tiêu, file liên quan, ràng buộc, cách kiểm tra. Worker không thấy hội thoại này.`

const TOOL_DESCRIPTION = `Giao việc cho Claude CLI chạy qua cswap (plugin conductor tự chọn model theo mức và tài khoản còn quota; chỉ ngắt khi worker treo). Trả về kết quả cuối, session_id, file đã đổi.
QUY TẮC (không cần người dùng nhắc):
- Phiên chính (không có Edit/Write) là ĐIỀU PHỐI: mọi việc làm thật (sửa code, việc hàng loạt, phân tích dài) giao bằng tool này, mức nhe=haiku / thuong=sonnet / kho=opus; việc độc lập gọi song song.
- Không tự gõ lệnh cswap / claude -p bằng Bash; luôn qua tool này.
- Brief đầy đủ (mục tiêu, file, ràng buộc, cách kiểm tra): worker không thấy hội thoại.
- Worker bị ngắt vì treo: gọi lại với tiep_phien = session_id và cùng tai_khoan.
- Tool báo không giao được mới dùng subagent conductor:coder / conductor:batch.
- Có code bị sửa thì phải giao subagent conductor:reviewer kiểm trước khi kết thúc.`

const REVIEW_NUDGE = `[conductor] Có code đã sửa nhưng chưa review. Giao subagent conductor:reviewer kiểm diff, xử lý kết quả rồi mới báo xong. (Người dùng có thể tắt bằng /conductor off.)`
/** Số lần đã nhắc review cho lần sửa hiện tại (tránh lặp vô hạn). */
let nudges = 0
const MAX_NUDGES = 2

const SUB_RULES = `# Tự đánh giá cỡ việc (plugin conductor)
Bạn là worker được giao việc. Trước khi làm, tự đánh giá:
- Việc vừa sức (một mục tiêu rõ, ít file, làm liền một mạch được): TỰ LÀM, không chia.
- Việc còn lớn (nhiều phần độc lập, nhiều module, hoặc cần tra cứu rộng trước): chia nhỏ, giao subagent \`conductor:search\` / \`conductor:coder\` / \`conductor:batch\` (gọi song song phần độc lập), rồi tự ghép và kiểm kết quả.
- Không chia chỉ để chuyển lời; mỗi phần giao đi phải có brief đầy đủ. Trả về cho cấp trên kết quả đã ghép, không dán nguyên báo cáo con.`

type Usage = { pct?: number | null; resetsAt?: string } | null | undefined
type RawAccount = {
  number: number
  email?: string | null
  organizationName?: string | null
  active?: boolean
  usageStatus?: string
  usage?: { fiveHour?: Usage; sevenDay?: Usage } | null
}
type Account = QuotaAccount

/** Thứ tự nhóm khi chọn: ưu tiên trước, thường sau ('khong-dung' bị loại trước đó). */
const TIER: Record<PrioLevel, number> = { 'uu-tien': 0, thuong: 1, 'khong-dung': 2 }

/** "tài khoản 2 (email)"; không có email thì "tài khoản 2". */
const named = (n: number, email?: string) => `tài khoản ${n}${email ? ` (${email})` : ''}`

/**
 * Chọn tài khoản: bỏ 'khong-dung' và tài khoản quá ngưỡng; nhóm 'uu-tien' trước 'thuong',
 * trong nhóm lấy tài khoản ít dùng nhất (điểm = max(5 giờ, 7 ngày) + phạt nếu đang đăng nhập).
 * Chỉ định `forced` thì bỏ qua mức ưu tiên (vẫn phải dùng được). Trả lý do khi không có.
 */
function pickAccount(accounts: Account[], forced?: number, prio: PrioMap = {}): { account?: Account; why: string } {
  const usable = accounts.filter(a => a.status === 'ok' && a.hasUsage)
  if (forced !== undefined) {
    const a = usable.find(x => x.number === forced)
    return a
      ? { account: a, why: `chỉ định ${named(forced, a.email)}${prio[forced] === 'khong-dung' ? ' (đang đặt không dùng, vẫn giao vì chỉ định)' : ''}` }
      : { why: `${named(forced, accounts.find(x => x.number === forced)?.email)} không dùng được (chưa đăng nhập hoặc thiếu số liệu quota)` }
  }
  const allowed = usable.filter(a => (prio[a.number] ?? 'thuong') !== 'khong-dung')
  const skipped = usable.length - allowed.length
  if (!allowed.length) {
    return {
      why: usable.length
        ? 'mọi tài khoản dùng được đều đặt "không dùng" (bấm nút mức ưu tiên trong pane để đổi)'
        : 'không có tài khoản nào dùng được (chưa đăng nhập hoặc thiếu số liệu quota)',
    }
  }
  const scored = allowed
    .map(a => {
      const h5 = a.h5 ?? 100
      const d7 = a.d7 ?? 100
      return { a, h5, d7, level: prio[a.number] ?? 'thuong', score: Math.max(h5, d7) + (a.active ? CFG.activePenalty : 0) }
    })
    .filter(x => x.h5 < CFG.max5h && x.d7 < CFG.max7d)
    .sort((x, y) => TIER[x.level] - TIER[y.level] || x.score - y.score)
  const best = scored[0]
  if (best) {
    const quota = `5 giờ ${best.h5}%, 7 ngày ${best.d7}%`
    const reason = best.level === 'uu-tien' ? `ưu tiên · ${quota}` : `thường · ít dùng nhất · ${quota}`
    const penalty = best.a.active ? ` (đang đăng nhập bị cộng ${CFG.activePenalty})` : ''
    // Người được chọn là 'thuong' mà trong nhóm có tài khoản ưu tiên: các tài khoản đó chắc chắn đã quá ngưỡng.
    const prioOver = best.level === 'thuong' && allowed.some(a => prio[a.number] === 'uu-tien') ? ' (tài khoản ưu tiên đã quá ngưỡng)' : ''
    return { account: best.a, why: `${named(best.a.number, best.a.email)}: ${reason}${penalty}${prioOver}` }
  }
  const resets = allowed
    .map(a => a.h5Reset)
    .filter((x): x is string => !!x)
    .sort()
  return {
    why: `mọi tài khoản có thể giao đã quá ngưỡng (5 giờ ${CFG.max5h}%, 7 ngày ${CFG.max7d}%)${skipped ? `; ${skipped} tài khoản đặt "không dùng"` : ''}${resets[0] ? `; đặt lại sớm nhất: ${resets[0]}` : ''}`,
  }
}

async function readAccounts($: Api): Promise<Account[]> {
  const list = await $.process.run(['cswap', 'list', '--json'], { timeoutMs: 60_000 })
  // cswap có thể in thêm dòng thông báo và thoát mã khác 0 mà vẫn có JSON: chỉ cần khối JSON đọc được.
  // Khối JSON: từ dòng đầu tiên bắt đầu bằng '{' đến '}' cuối cùng.
  let start = list.stdout.search(/^[ \t]*\{/m)
  if (start < 0) start = list.stdout.indexOf('{') // JSON nằm sau tiền tố trên cùng một dòng, ví dụ "WARN: x {...}"
  const end = list.stdout.lastIndexOf('}')
  let raw: RawAccount[]
  try {
    if (start < 0 || end < start) throw new Error('không có JSON')
    const parsed = JSON.parse(list.stdout.slice(start, end + 1)) as { accounts?: unknown }
    if (!Array.isArray(parsed.accounts)) throw new Error('JSON không có mảng accounts')
    raw = parsed.accounts as RawAccount[]
  } catch (err) {
    const se = list.stderr.trim().slice(0, 150)
    throw new Error(`cswap không trả JSON đọc được (mã ${list.exitCode}${se ? `, ${se}` : ''}): ${String(err).slice(0, 80)}`)
  }
  const pct = (u: Usage) => (u?.pct != null ? u.pct : undefined)
  return raw.map(a => {
    const out: Account = { number: a.number, active: !!a.active, status: a.usageStatus ?? '?', hasUsage: !!a.usage }
    if (typeof a.email === 'string' && a.email.trim()) out.email = a.email.trim()
    if (typeof a.organizationName === 'string' && a.organizationName.trim()) out.org = a.organizationName.trim()
    const h5 = pct(a.usage?.fiveHour)
    const d7 = pct(a.usage?.sevenDay)
    if (h5 !== undefined) out.h5 = h5
    if (d7 !== undefined) out.d7 = d7
    if (a.usage?.fiveHour?.resetsAt) out.h5Reset = a.usage.fiveHour.resetsAt
    if (a.usage?.sevenDay?.resetsAt) out.d7Reset = a.usage.sevenDay.resetsAt
    return out
  })
}

/** Lần chạy cswap đang diễn ra (chỉ đặt khi thật sự chạy): hai lần đọc không bao giờ chạy cswap cùng lúc. Giá trị: lỗi ('' nếu không lỗi). */
let reading: Promise<string> | undefined

async function doRead($: Api): Promise<string> {
  await update($, quotaBusy, () => true)
  try {
    const now = await $.clock.now().catch(() => 0)
    const list = await readAccounts($)
    await update($, accounts, () => list)
    if (now > 0) await update($, quotaAt, () => now) // không đọc được đồng hồ thì không ghi mốc giả
    await update($, quotaErr, () => '')
    return ''
  } catch (err) {
    const msg = String(err).slice(0, 200)
    await update($, quotaErr, () => msg)
    return msg
  } finally {
    await update($, quotaBusy, () => false)
  }
}

/**
 * Đọc quota vào atom. Không ép (force=false) thì bỏ qua khi lần đọc thành công gần nhất còn trong TTL;
 * ép thì luôn có một lần đọc mới (chờ lần đang chạy nếu có, vì nó cũng mới).
 * Lỗi chỉ ghi vào quotaErr, dữ liệu cũ giữ nguyên. Không bao giờ throw; trả lỗi ('' nếu không lỗi).
 */
async function refreshAccounts($: Api, force = false): Promise<string> {
  try {
    if (!force) {
      const now = await $.clock.now().catch(() => 0)
      const at = await read($, quotaAt)
      if (at > 0 && now >= at && now - at < CFG.quotaTtlMs) return '' // đồng hồ lùi (now < at) thì đọc lại
    }
    if (reading) return await reading
    const run = (async () => {
      try {
        return await doRead($)
      } finally {
        reading = undefined
      }
    })()
    reading = run
    return await run
  } catch (err) {
    return String(err).slice(0, 200)
  }
}

async function refreshStatus($: Api, extra = '') {
  if (!(await read($, enabled))) return $.ui.status('Điều phối: tắt')
  const n = await read($, running)
  const d = await read($, dirty)
  $.ui.status(`Điều phối${n ? ` · ${n} việc cswap` : ''}${d ? ' · chưa review' : ''}${extra}`)
}

type WorkerOutcome = {
  how: 'xong' | 'treo' | 'tran' | 'loi'
  code: number | null
  sessionId?: string
  result?: string
  cost?: number
  steps: number
  stderr: string
}

/**
 * Chạy worker qua cswap, đọc stream-json. Chỉ ngắt khi im lặng quá IDLE_MS (treo)
 * hoặc vượt trần HARD_MS; dùng hẹn giờ (không tính vào ngân sách thời gian của hook).
 */
type StepHooks = { start: (id: string, tool: string, label: string) => Promise<void>; end: (id: string, isError: boolean) => Promise<void> }

async function runWorker($: Api, argv: string[], input: string, label: string, steps: StepHooks): Promise<WorkerOutcome> {
  const out: WorkerOutcome = { how: 'xong', code: null, steps: 0, stderr: '' }
  const stream = $.process.spawn({ argv, input, env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1', CONDUCTOR_WORKER: '1' } })
  const startedAt = await $.clock.now()
  let stop: ((how: 'treo' | 'tran') => void) | undefined
  const stopped = new Promise<'treo' | 'tran'>(res => (stop = res))
  let idle = $.clock.after(CFG.idleMs, () => stop?.('treo'))
  const hard = $.clock.after(CFG.hardMs, () => stop?.('tran'))
  let buf = ''

  try {
    for (;;) {
      const r = await Promise.race([stream.next(), stopped])
      if (r === 'treo' || r === 'tran') {
        out.how = r
        void stream.return(undefined as never).catch(() => undefined) // ngắt tiến trình con
        break
      }
      if (r.done) {
        out.code = r.value.code
        break
      }
      idle.cancel()
      idle = $.clock.after(CFG.idleMs, () => stop?.('treo'))
      if (r.value.stream === 'stderr') {
        out.stderr = (out.stderr + r.value.text).slice(-3000)
        continue
      }
      buf += r.value.text
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trimStart().startsWith('{')) continue // dòng thông báo của cswap
        let j: {
          type?: string
          session_id?: string
          result?: string
          total_cost_usd?: number
          message?: { content?: { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean }[] }
        }
        try {
          j = JSON.parse(line)
        } catch {
          continue
        }
        if (j.session_id) out.sessionId = j.session_id
        if (j.type === 'user') {
          for (const c of j.message?.content ?? []) if (c.type === 'tool_result' && c.tool_use_id) await steps.end(c.tool_use_id, !!c.is_error)
        }
        if (j.type === 'assistant') {
          for (const c of j.message?.content ?? []) {
            if (c.type !== 'tool_use') continue
            out.steps++
            await steps.start(c.id ?? `s${out.steps}`, c.name ?? '?', stepLabel(c.input ?? {}))
          }
          const mins = Math.round(((await $.clock.now()) - startedAt) / 60_000)
          await refreshStatus($, ` · ${label}: ${out.steps} bước, ${mins} phút`)
        }
        if (j.type === 'result') {
          out.result = j.result
          out.cost = j.total_cost_usd
        }
      }
    }
  } catch (err) {
    out.how = 'loi'
    out.stderr = `${out.stderr}\n${String(err)}`.slice(-3000)
  } finally {
    idle.cancel()
    hard.cancel()
  }
  if (out.how === 'xong' && out.code !== 0) out.how = 'loi'
  return out
}

/** File đã đổi trong thư mục làm việc: để điều phối biết việc dở tới đâu. */
async function changedFiles($: Api): Promise<string> {
  try {
    const r = await $.process.run(['git', 'status', '--porcelain'], { timeoutMs: 30_000 })
    const lines = r.stdout.split(/\r?\n/).filter(Boolean)
    if (!lines.length) return '(không có file nào đổi)'
    return lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n… và ${lines.length - 40} file khác` : '')
  } catch {
    return '(không đọc được git status)'
  }
}

/**
 * Phiên worker do giao_viec mở (cswap run … claude -p) cũng nạp plugin này:
 * ở đó không ẩn Edit, không chặn kết thúc, không có giao_viec (tránh lồng vô hạn);
 * chỉ nhận quy tắc tự đánh giá.
 */
/** Ghi cây chỉ để hiển thị: lỗi ở đây không được làm hỏng chốt chặn hay việc đang chạy. */
function quiet(p: Promise<unknown>): Promise<void> {
  return p.then(
    () => undefined,
    () => undefined,
  )
}
let stepSeq = 0
/** Hẹn giờ của phiên hiện tại (huỷ và đăng ký lại ở mỗi session.start). */
const timers: { cancel: () => void }[] = []

async function isWorker($: Api): Promise<boolean> {
  return (await $.env.get('CONDUCTOR_WORKER')) === '1'
}

export const register: Register = (on, options) => {
  CFG = readCfg(options)

  on('session.start', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    await $.command.register({ name: P, description: 'Điều phối: /conductor panel | status | on | off | clear' })
    await $.tool.register({
      name: TOOL,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          viec: { type: 'string', description: 'Brief đầy đủ cho worker (mục tiêu, file, ràng buộc, cách kiểm tra); khi tiep_phien: chỉ dẫn làm tiếp.' },
          muc: { type: 'string', enum: ['nhe', 'thuong', 'kho'], description: 'nhe=haiku, thuong=sonnet, kho=opus' },
          cho_sua: { type: 'boolean', description: 'true: worker được sửa file (acceptEdits); false: chỉ đọc.' },
          tai_khoan: { type: 'number', description: 'Số tài khoản cswap; bỏ trống để plugin tự chọn. Làm tiếp phiên cũ thì truyền đúng tài khoản cũ.' },
          tiep_phien: { type: 'string', description: 'session_id của lượt worker bị ngắt, để làm tiếp thay vì bắt đầu lại.' },
        },
        required: ['viec', 'muc', 'cho_sua'],
      },
      isDeferred: false,
    })
    await quiet(ensureMain($))
    await refreshStatus($)
    void refreshAccounts($, true)
    if (CFG.openPanel) void $.ui.open({ id: PANE, title: 'Conductor' }).catch(() => undefined)
    // Mỗi session.start đăng ký lại: huỷ hẹn giờ cũ trước để không chồng.
    for (const h of timers.splice(0)) {
      try {
        h.cancel()
      } catch {
        /* hẹn giờ đã dừng */
      }
    }
    // Mỗi phút gọi đọc không ép: chỉ thật sự chạy cswap khi quá TTL; vẽ lại để "X' trước" tăng dần.
    timers.push(
      $.clock.every(60_000, () => {
        void (async () => {
          await refreshAccounts($)
          await update($, tick, n => n + 1)
        })().catch(() => undefined)
      }),
    )
    // Vẽ lại mỗi 5 giây khi có việc đang chạy (thời gian chạy tăng dần).
    timers.push(
      $.clock.every(5_000, () => {
        void (async () => {
          const t = await read($, tree)
          if (Object.values(t).some(n => n.id !== 'main' && n.state === 'run')) await update($, tick, n => n + 1)
        })().catch(() => undefined)
      }),
    )
    return next(e)
  })

  // ---- Cây điều phối: ghi nhận ai giao việc cho ai, model gì, từng bước ----

  // Subagent bắt đầu: thêm nút con dưới phiên/agent cha.
  on('agent.spawn', async ($, e, next) => {
    const res = await next(e)
    if (res.deny !== undefined || !res.agentId || (await isWorker($))) return res
    if (!e.parentAgentId) await quiet(ensureMain($, e.parentModel))
    await quiet(addNode($, {
      id: res.agentId,
      parent: e.parentAgentId ?? 'main',
      kind: 'subagent',
      title: e.description || e.subagentType,
      model: res.model,
      agentType: e.subagentType,
      toolUseId: e.tool_use_id,
    }))
    return res
  })

  // Subagent xong / lỗi / bị dừng.
  on('agent.report', async ($, e, next) => {
    const res = await next(e)
    if (!(await isWorker($))) await quiet(endNode($, e.agentId, e.status === 'completed' ? 'ok' : 'err'))
    return res
  })

  // Mỗi lần gọi tool: một bước của nút đang chạy nó (phiên chính hoặc subagent);
  // đồng thời theo dõi review: có sửa file → chưa review; reviewer chạy xong → đã review.
  on('tool.call', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    if (e.tool === 'Agent' || e.tool === TOOL_FULL) {
      const res = await next(e)
      const failed = res.deny !== undefined || !!res.isError
      if (e.tool === 'Agent') {
        // Agent xong mà không có agent.report (vd bị từ chối): đóng nút theo lời gọi.
        const n = e.tool_use_id ? await nodeByToolUse($, e.tool_use_id).catch(() => undefined) : undefined
        if (n && n.state === 'run') await quiet(endNode($, n.id, failed ? 'err' : 'ok'))
        if (!failed && /reviewer$/.test(String((e as { subagent_type?: unknown }).subagent_type ?? ''))) {
          nudges = 0
          await update($, dirty, () => false)
          await refreshStatus($)
        }
      }
      return res
    }
    const nodeId = e.agentId ?? 'main'
    const stepId = e.tool_use_id || `${e.tool}-${++stepSeq}`
    await quiet(addStep($, nodeId, { id: stepId, tool: e.tool, label: stepLabel(e as unknown as Record<string, unknown>), state: 'run' }))
    try {
      const res = await next(e)
      const failed = res.deny !== undefined || !!res.isError
      await quiet(endStep($, nodeId, stepId, failed ? 'err' : 'ok'))
      if (!failed && EDIT_TOOLS.has(e.tool)) {
        nudges = 0
        await update($, dirty, () => true)
        await refreshStatus($)
      }
      return res
    } catch (err) {
      await quiet(endStep($, nodeId, stepId, 'err'))
      throw err
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => renderPane($, e, { onRefresh: () => void refreshAccounts($, true), max5h: CFG.max5h, max7d: CFG.max7d }))

  // Quy tắc luôn có trong system prompt. Phiên chính (đã bị ẩn Edit): điều phối.
  // Subagent có cả Agent lẫn Edit: tự đánh giá, việc còn lớn thì chia tiếp.
  on('prompt.compose', async ($, e, next) => {
    const res = await next(e)
    if (!(await read($, enabled)) || !e.tools.includes('Agent')) return res
    const isMain = !e.tools.some(t => EDIT_TOOLS.has(t))
    const section = isMain
      ? { id: `${P}:quy-tac`, text: MAIN_RULES, scope: 'session' as const }
      : { id: `${P}:tu-danh-gia`, text: SUB_RULES, scope: 'session' as const }
    return { sections: [...res.sections, section] }
  })

  // Ẩn Edit/Write khỏi phiên chính; subagent vẫn có.
  on('tool.offer', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    if (e.agentId || !EDIT_TOOLS.has(e.tool)) return next(e)
    if (!(await read($, enabled))) return next(e)
    return { isOffered: false }
  })

  // Phiên chính không được lách bằng Bash để ghi / sửa file: giao bằng giao_viec.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId || !BASH_WRITE.test(e.command) || (await isWorker($)) || !(await read($, enabled))) return next(e)
    return { deny: `[${P}] Phiên điều phối không tự ghi/sửa file (kể cả qua Bash). Giao việc bằng tool ${TOOL} (cho_sua=true). Người dùng có thể tắt bằng /conductor off.` }
  })

  // Hết lượt của phiên chính mà còn code chưa review: tự xếp một lượt nhắc (tối đa MAX_NUDGES lần mỗi lần sửa).
  on('turn.complete', async ($, e, next) => {
    const res = await next(e)
    if (e.agentId || e.reason !== 'answer' || (await isWorker($))) return res
    if (!(await read($, enabled)) || !(await read($, dirty))) {
      nudges = 0
      return res
    }
    if (nudges >= MAX_NUDGES) return res
    nudges++
    void $.prompt.submit({ text: REVIEW_NUDGE }).catch(() => undefined)
    return res
  })

  // Không cho kết thúc khi còn code chưa review (nơi chính sách tổ chức không bỏ qua classic.*).
  on('classic.Stop', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    if (e.stop_hook_active || !(await read($, enabled)) || !(await read($, dirty))) return next(e)
    return {
      block: `[${P}] Có code đã sửa nhưng chưa review. Giao subagent conductor:reviewer kiểm diff trước khi kết thúc (hoặc người dùng gõ /conductor off).`,
    }
  })

  // Tool giao việc qua cswap.
  on('tool.run', { tool: TOOL_FULL }, async ($, e) => {
    const input = e as unknown as { viec: string; muc: string; cho_sua: boolean; tai_khoan?: number; tiep_phien?: string }
    const model = CFG.model[input.muc] ?? 'sonnet'
    const text = (t: string) => ({ result: t })

    const err = await refreshAccounts($, true)
    if (err) return text(`Không đọc được quota từ cswap: ${err}`)
    const { account, why } = pickAccount(await read($, accounts), input.tai_khoan, await readPrio($))
    if (!account) return text(`Không giao được: ${why}. Tự làm bằng subagent, hạ mức, hoặc chờ quota.`)

    const argv = ['cswap', 'run', String(account.number), '--', '-p', '--model', model, '--output-format', 'stream-json', '--verbose']
    if (input.cho_sua) argv.push('--permission-mode', 'acceptEdits')
    if (input.tiep_phien) argv.push('--resume', input.tiep_phien)

    const nodeId = `cli-${e.tool_use_id || ++stepSeq}`
    await quiet(addNode($, {
      id: nodeId,
      parent: e.agentId ?? 'main',
      kind: 'cli',
      title: input.viec.split(/\r?\n/)[0]?.slice(0, 80) ?? '',
      model,
      account: account.number,
      toolUseId: e.tool_use_id,
    }))
    await update($, running, n => n + 1)
    await refreshStatus($)
    try {
      const w = await runWorker($, argv, input.viec, `${model}@${account.number}`, {
        start: (id, tool, label) => quiet(addStep($, nodeId, { id, tool, label, state: 'run' })),
        end: (id, isError) => quiet(endStep($, nodeId, id, isError ? 'err' : 'ok')),
      })
      await quiet(endNode($, nodeId, w.how === 'xong' ? 'ok' : w.how === 'loi' ? 'err' : 'hang', w.cost))
      if (input.cho_sua) await update($, dirty, () => true)
      const state = {
        xong: 'xong',
        treo: `bị ngắt vì không có hoạt động ${CFG.idleMs / 60_000} phút (treo)`,
        tran: `bị ngắt vì vượt trần ${CFG.hardMs / 60_000} phút`,
        loi: `lỗi (exit ${w.code ?? '?'})`,
      }[w.how]
      const lines = [
        `[${P}] ${model} · ${why} · ${state} · ${w.steps} bước${w.cost !== undefined ? ` · ước tính ${w.cost.toFixed(2)} USD` : ''}`,
        `session_id: ${w.sessionId ?? '(không có)'} · tai_khoan: ${account.number}`,
      ]
      if (w.how !== 'xong') {
        lines.push(
          '',
          'VIỆC CÓ THỂ ĐANG DỞ. File đã đổi trong thư mục làm việc (có thể gồm thay đổi trước đó):',
          await changedFiles($),
          '',
          w.sessionId
            ? `Làm tiếp: gọi lại ${TOOL} với tiep_phien="${w.sessionId}", tai_khoan=${account.number}. Hoặc rà file dở rồi giao lại.`
            : 'Không có session_id để làm tiếp: rà file dở rồi giao lại.',
        )
        if (w.stderr.trim()) lines.push('', `stderr: ${w.stderr.trim().slice(-1500)}`)
      }
      lines.push('', w.result ?? '(worker không trả kết quả cuối)')
      return { result: lines.join('\n') }
    } finally {
      await update($, running, n => Math.max(0, n - 1))
      await refreshStatus($)
      void refreshAccounts($, true) // quota đã đổi sau việc vừa xong; không chờ
    }
  })

  on('command.run', { command: P }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'panel' || arg === '') {
      const r = await $.ui.open({ id: PANE, title: 'Conductor' })
      if (arg === 'panel') return { text: r.isPlaced ? 'Đã mở pane Conductor.' : 'Giao diện này không hiển thị pane; dùng /conductor status.' }
    }
    if (arg === 'clear') {
      await update($, tree, (t): Record<string, ConductorNode> => {
        const m = t['main']
        return m ? { main: { ...m, steps: [], stepCount: 0 } } : {}
      })
      return { text: 'Đã xoá cây điều phối.' }
    }
    if (arg === 'on' || arg === 'off') {
      await update($, enabled, () => arg === 'on')
      if (arg === 'off') await update($, dirty, () => false)
      $.ui.invalidate('tool.offer')
      await refreshStatus($)
      return { text: `Điều phối: ${arg === 'on' ? 'BẬT' : 'TẮT'}. Danh sách tool của phiên chính đổi từ phiên/nén context kế tiếp.` }
    }
    const [en, d, n] = [await read($, enabled), await read($, dirty), await read($, running)]
    const err = await refreshAccounts($, true)
    const prio = await readPrio($)
    const levelText = (num: number) => (prio[num] === 'uu-tien' ? ' · ưu tiên' : prio[num] === 'khong-dung' ? ' · không dùng' : '')
    let quota = (await read($, accounts))
      .map(
        a =>
          `- ${named(a.number, a.email).replace(/^t/, 'T')}${a.active ? ' · đang đăng nhập' : ''}${levelText(a.number)}: ${
            a.status === 'ok' && a.hasUsage
              ? `5 giờ ${a.h5 ?? '?'}%, 7 ngày ${a.d7 ?? '?'}%`
              : `không dùng được (${a.status})`
          }`,
      )
      .join('\n')
    if (err) quota = `Không đọc được cswap: ${err}${quota ? `\n(số liệu cũ)\n${quota}` : ''}`
    return { text: `Điều phối: ${en ? 'BẬT' : 'TẮT'} · chưa review: ${d ? 'có' : 'không'} · việc cswap đang chạy: ${n}\n${quota}` }
  })
}
