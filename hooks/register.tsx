import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { ConductorJob, ConductorNode, ConductorQuestion, ConductorTodo, JobKind, PrioLevel, PrioMap, QuotaAccount } from '../types'
import { BEAT_MS, KIND_LABEL, STALE_MS, THROTTLE_MS, jobsReport, mutateJobs, patchJobs, patchLive, readJobs, resumeText, reviveJob, sameDir, upsertJob, withTimeout } from './journal.tsx'
import { PANE, addNode, addStep, clearDone, endNode, endStep, ensureMain, failIfRunning, fmtHm, isNewer, markStaleNodes, nodeByToolUse, readPrio, renderPane, stepLabel } from './tree.tsx'

type Api = EngineInterface

const P = 'conductor'
const TOOL = 'giao_viec'
const TOOL_FULL = `mcp__${P}__${TOOL}`
const TOOL_LIST = 'viec_da_giao'
const TOOL_LIST_FULL = `mcp__${P}__${TOOL_LIST}`
const TOOL_ASK = 'cho_tra_loi'
const TOOL_ASK_FULL = `mcp__${P}__${TOOL_ASK}`
/** Tool todo của phiên (build 2.1.347 chỉ có TodoWrite; không có kiểu input cho TaskCreate / TaskUpdate). */
const TODO_TOOL = 'TodoWrite'
/** Số câu hỏi chờ tối đa; quá thì bỏ câu cũ nhất (và báo trong kết quả tool). */
const MAX_QUESTIONS = 20

const enabled = atom({ plugin: 'conductor', key: 'enabled' } as const, true)
const dirty = atom({ plugin: 'conductor', key: 'dirty' } as const, false)
const lastEditMuc = atom({ plugin: 'conductor', key: 'lastEditMuc' } as const, '')
const running = atom({ plugin: 'conductor', key: 'running' } as const, 0)
// Cùng địa chỉ với atom trong tree.tsx (trình kiểm tra cần atom khai báo trong chính file dùng nó).
const tree = atom({ plugin: 'conductor', key: 'tree' } as const, {} as Record<string, ConductorNode>, { shape: 'tree-1' })
const accounts = atom({ plugin: 'conductor', key: 'accounts' } as const, [] as QuotaAccount[], { shape: 'accounts-1' })
// Cùng địa chỉ với atom trong tree.tsx (đọc ở pane); ở đây là nơi ghi.
const todos = atom({ plugin: 'conductor', key: 'todos' } as const, [] as ConductorTodo[], { shape: 'todos-1' })
const questions = atom({ plugin: 'conductor', key: 'questions' } as const, [] as ConductorQuestion[], { shape: 'questions-1' })
/** Số thứ tự câu hỏi đã cấp (không lùi: id q{n} không dùng lại dù câu đã đóng hay bị cắt). */
const questionSeq = atom({ plugin: 'conductor', key: 'questionSeq' } as const, 0, { shape: 'question-seq-1' })
const quotaAt = atom({ plugin: 'conductor', key: 'quotaAt' } as const, 0)
const quotaErr = atom({ plugin: 'conductor', key: 'quotaErr' } as const, '')
const quotaBusy = atom({ plugin: 'conductor', key: 'quotaBusy' } as const, false)
/** Quota đang bị cswap giới hạn / lỗi: thời điểm (ms) được thử lại; 0 = không. Pane hiện "dữ liệu cũ · thử lại HH:mm". */
const quotaRetryAt = atom({ plugin: 'conductor', key: 'quotaRetryAt' } as const, 0)
const tick = atom({ plugin: 'conductor', key: 'tick' } as const, 0)
const curVersion = atom({ plugin: 'conductor', key: 'curVersion' } as const, '')
const latestVersion = atom({ plugin: 'conductor', key: 'latestVersion' } as const, '')
const updatePhase = atom({ plugin: 'conductor', key: 'updatePhase' } as const, '')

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
  quotaTtlMs: 15 * 60_000,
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
    quotaTtlMs: Math.max(0, num('quotaRefreshMinutes', 15)) * 60_000,
  }
}

/** Quy tắc khi không giao được qua cswap: hỏi người dùng thay vì lặng lẽ dùng subagent (tốn quota tài khoản điều phối). */
const ASK_USER = `Khi ${TOOL} báo không giao được (mọi tài khoản quá ngưỡng / đặt không dùng / cswap lỗi): HỎI NGƯỜI DÙNG bằng một câu ngắn nêu lý do và các lựa chọn (chờ đặt lại lúc HH:mm giờ Việt Nam, dùng subagent trên tài khoản điều phối, hạ mức), KHÔNG lặng lẽ chuyển sang subagent (conductor:coder / batch / reviewer / search / advisor). Ngoại lệ: người dùng đã đồng ý dùng subagent trong hội thoại này.`

/** Quy tắc câu hỏi chờ người dùng (pane hiện trong khối VIỆC CHỜ để người dùng tự đánh dấu xong). */
const QUESTION_RULE = `Khi kết thúc lượt mà còn câu hỏi chờ người dùng trả lời: gọi ${TOOL_ASK} them=[...] (mỗi câu ngắn). Khi người dùng đã trả lời / câu hỏi hết hiệu lực: gọi ${TOOL_ASK} xong=[id].`

const MAIN_RULES = `# Điều phối – thực thi (plugin conductor)
Bạn là phiên ĐIỀU PHỐI. Không tự sửa file (Edit/Write đã bị ẩn); việc của bạn: hiểu yêu cầu, chia việc, giao, kiểm tra, báo kết quả.
- Mọi việc nặng giao bằng tool \`${TOOL}\` (Claude CLI qua cswap, chạy trên tài khoản khác nên không tốn quota tài khoản điều phối). Không tự gõ \`cswap\` / \`claude -p\` bằng Bash. Không cần người dùng nhắc. Tham số \`loai\`:
  · lam (mặc định): sửa code, việc hàng loạt, phân tích dài; muc nhe=haiku / thuong=sonnet / kho=opus.
  · review: kiểm git diff sau khi có code sửa (chỉ đọc, tự ép; mặc định cùng mức với worker vừa sửa). Subagent \`conductor:reviewer\` chỉ dùng khi \`${TOOL}\` không giao được.
  · tra-cuu: tìm code, đọc tài liệu, khảo sát repo (chỉ đọc, mặc định haiku). Subagent \`conductor:search\` chỉ cho tra cứu rất nhỏ (1–2 lệnh grep / đọc) hoặc khi không giao được.
  · y-kien: ý kiến thứ hai cho quyết định khó / kiến trúc (chỉ đọc, mặc định opus), thay cho \`conductor:advisor\`.
- Việc độc lập thì gọi \`${TOOL}\` song song. Worker bị ngắt vì treo thì kết quả có session_id + file đã đổi: gọi lại \`${TOOL}\` với \`tiep_phien\` và cùng \`tai_khoan\` để làm tiếp.
- ${ASK_USER}
- ${QUESTION_RULE}
- Giữ phiên điều phối gọn: không tự đọc file dài, không dán nguyên báo cáo dài của worker; giao đi rồi chỉ tóm tắt kết quả cho người dùng.
- Đã có code bị sửa thì PHẢI review bằng \`${TOOL}\` loai='review' trước khi kết thúc; phiên không kết thúc được khi chưa review.
- Brief cho worker đầy đủ: mục tiêu, file liên quan, ràng buộc, cách kiểm tra. Worker không thấy hội thoại này.`

const TOOL_DESCRIPTION = `Giao việc cho Claude CLI chạy qua cswap (plugin conductor tự chọn model theo mức và tài khoản còn quota; chỉ ngắt khi worker treo). Trả về kết quả cuối, session_id, file đã đổi.
QUY TẮC (không cần người dùng nhắc):
- Phiên chính (không có Edit/Write) là ĐIỀU PHỐI: giao việc nặng bằng tool này để tiết kiệm quota tài khoản điều phối. loai: 'lam' (mặc định; sửa code, việc hàng loạt, phân tích dài) | 'review' (kiểm git diff, chỉ đọc, mặc định cùng mức worker vừa sửa; conductor:reviewer chỉ khi tool không giao được) | 'tra-cuu' (tìm code, đọc tài liệu; chỉ đọc, mặc định haiku; conductor:search chỉ cho tra cứu 1–2 lệnh hoặc khi không giao được) | 'y-kien' (ý kiến thứ hai; chỉ đọc, mặc định opus). Mức nhe=haiku / thuong=sonnet / kho=opus; việc độc lập gọi song song.
- Không tự gõ lệnh cswap / claude -p bằng Bash; luôn qua tool này.
- Brief đầy đủ (mục tiêu, file, ràng buộc, cách kiểm tra): worker không thấy hội thoại.
- Worker bị ngắt vì treo: gọi lại với tiep_phien = session_id và cùng tai_khoan.
- Sau khi mở lại / reload, hoặc khi người dùng hỏi đã làm gì: gọi viec_da_giao; việc gián đoạn có session_id thì làm tiếp bằng tiep_phien.
- ${ASK_USER}
- ${QUESTION_RULE}
- Giữ phiên điều phối gọn: không tự đọc file dài, chỉ tóm tắt kết quả worker.
- Có code bị sửa thì phải review bằng tool này (loai='review') trước khi kết thúc.`

const REVIEW_NUDGE = `[conductor] Có code đã sửa nhưng chưa review. Giao ${TOOL} loai='review' (cùng mức với worker đã sửa) kiểm diff, xử lý kết quả rồi mới báo xong; chỉ khi ${TOOL} không giao được mới hỏi người dùng (hoặc dùng subagent conductor:reviewer nếu họ đồng ý). (Người dùng có thể tắt bằng /conductor off.)`

/** Lời dặn đầu brief của review (sao tinh thần từ agents/reviewer.md); loai='review' luôn chỉ đọc. */
const REVIEW_PREFIX = `[REVIEW – CHỈ ĐỌC] Review độc lập thay đổi chưa commit của thư mục làm việc: chạy git diff, git diff --cached và đọc các file mới chưa theo dõi (git status --porcelain), đọc code xung quanh khi cần. Tìm lỗi đúng/sai, hồi quy dữ liệu, vi phạm quy tắc repo (CLAUDE.md, skill bắt buộc), lỗ hổng bảo mật trong phần đổi; chạy test nếu được phép. KHÔNG sửa file nào. Trả về danh sách theo mức (nghiêm trọng / nên sửa / nhỏ), mỗi mục có file:dòng, mô tả, kịch bản gây lỗi; không có lỗi thì trả đúng "Không thấy lỗi". Ngắn gọn, không dán lại đoạn code dài.`
const LOOKUP_PREFIX = `[TRA CỨU – CHỈ ĐỌC] Không sửa file nào. Trả lời ngắn gọn, trọng tâm: kết luận trước, kèm file:dòng hoặc nguồn; không dán lại đoạn dài.`
const OPINION_PREFIX = `[Ý KIẾN THỨ HAI – CHỈ ĐỌC] Không sửa file nào. Nêu khuyến nghị rõ ràng kèm các đánh đổi chính, ngắn gọn; chỉ ra điều bạn không chắc.`

/** Mức mặc định khi không truyền `muc`: review lấy mức của lần sửa gần nhất (`lastEditMuc`), tra-cuu nhẹ, y-kien khó. */
const DEFAULT_MUC: Record<Exclude<JobKind, 'lam'>, string> = { review: 'thuong', 'tra-cuu': 'nhe', 'y-kien': 'kho' }
const MUC_LEVELS = new Set(['nhe', 'thuong', 'kho'])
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
  disabled?: boolean
  /** cswap: lỗi lần tải usage gần nhất ('http-429', 'timeout'…) và thời điểm được thử lại (chỉ có khi usage null). */
  usageError?: string
  usageRetryAt?: string
  /** cswap: tuổi (giây) của số liệu usage đang phục vụ (chỉ khi usage khác null). */
  usageAgeSeconds?: number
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
  const usable = accounts.filter(a => (a.status === 'ok' || (a.status === 'unavailable' && !!a.err)) && a.hasUsage)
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
      return { a, h5, d7, level: prio[a.number] ?? 'thuong', score: Math.max(h5, d7) + (a.active ? CFG.activePenalty : 0) + (a.err ? ERR_PENALTY : 0) }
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

async function readAccounts($: Api, fresh = false): Promise<Account[]> {
  // Nút ↻: chạy `cswap list` (dạng bảng, lệnh người dùng vẫn chạy tay để làm mới) trước, kết quả bỏ; `--json` đọc ngay sau đó lấy số liệu vừa làm mới.
  if (fresh) await $.process.run(['cswap', 'list'], { timeoutMs: 60_000 }).catch(() => undefined)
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
    // Dấu hiệu cswap không làm mới được usage: chỉ hàng 'unavailable' có usageError (429 / timeout…), hoặc có usage nhưng quá cũ.
    // Hàng cần đăng nhập lại / api_key… (usage null) không tính: lastGoodAgeSeconds của chúng luôn lớn.
    if (a.disabled) out.disabled = true
    else {
      if (out.status === 'unavailable' && typeof a.usageError === 'string' && a.usageError) out.err = a.usageError
      else if (a.usage && typeof a.usageAgeSeconds === 'number' && a.usageAgeSeconds > STALE_AGE_S) out.err = 'stale'
      if (a.usage && typeof a.usageAgeSeconds === 'number') out.ageS = a.usageAgeSeconds
      const retry = a.usageRetryAt ? Date.parse(a.usageRetryAt) : NaN
      if (out.err && Number.isFinite(retry)) out.retryAt = retry
    }
    return out
  })
}

// ---- Quota dùng chung giữa các phiên ($.store 'quotaCache') ----
// Mỗi cửa sổ Claude Code nạp module riêng; nếu mỗi nơi tự gọi `cswap list --json` thì endpoint usage trả 429.
// cswap tự có bộ nhớ đệm (cache/usage.json, phục vụ lại 180 giây, tự lùi khi 429) nhưng vẫn gọi API cho mọi tài khoản đã cũ,
// nên plugin thêm một lớp: một bản đọc chung, một khoá chung (mỗi lúc chỉ một phiên gọi), lùi theo cấp số nhân khi lỗi / 429.

const QUOTA_KEY = 'quotaCache'
/** Khoá đọc: quá hạn này (phiên chết giữa chừng) thì phiên khác được đọc. Lớn hơn hai lần chạy `cswap list` của nút ↻ (2 × 60 giây). */
const LOCK_MS = 130_000
/** Nút ↻ chỉ ép đọc tối đa một lần mỗi chừng này (tính từ lần thử gần nhất của bất kỳ phiên nào). */
const FORCE_GAP_MS = 60_000
const BACKOFF_BASE_MS = 5 * 60_000
const BACKOFF_CAP_MS = 60 * 60_000
/** Số liệu usage cũ hơn mức này sau khi vừa gọi cswap = cswap không làm mới được (429 / backoff): tính là lỗi. (cswap tự giãn lịch tới ~10 phút.) */
const STALE_AGE_S = 900
/** Số liệu cũ giữ lại khi cswap không đọc được usage chỉ dùng tới mức này (2 giờ). */
const USAGE_KEEP_MS = 2 * 3_600_000
/** Điểm phạt khi chọn tài khoản có số liệu cũ / đang lỗi usage. */
const ERR_PENALTY = 20
/** Lệch ngẫu nhiên 0–20% theo từng module: các cửa sổ mở cùng lúc không đọc cùng lúc. */
const JITTER = 1 + Math.random() * 0.2

type QuotaCache = {
  /** Lần cswap trả danh sách gần nhất (ms). */
  at: number
  accounts: Account[]
  /** Chưa tới mốc này thì không gọi cswap (kể cả bấm ↻). */
  backoffUntil: number
  failCount: number
  /** Đang có phiên đọc, tới mốc này thì hết hiệu lực. */
  lockUntil: number
  /** Lần thử gần nhất (thành công hay không), để giới hạn ↻. */
  tryAt: number
  err: string
}
const EMPTY_QUOTA: QuotaCache = { at: 0, accounts: [], backoffUntil: 0, failCount: 0, lockUntil: 0, tryAt: 0, err: '' }

function parseQuota(raw: unknown): QuotaCache {
  if (!raw || typeof raw !== 'object') return EMPTY_QUOTA
  const o = raw as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    at: n(o.at),
    accounts: Array.isArray(o.accounts) ? (o.accounts as Account[]) : [],
    backoffUntil: n(o.backoffUntil),
    failCount: n(o.failCount),
    lockUntil: n(o.lockUntil),
    tryAt: n(o.tryAt),
    err: typeof o.err === 'string' ? o.err : '',
  }
}

/** Dự phòng khi `$.store` không dùng được: chỉ chia sẻ trong module này (không có khoá giữa các phiên). */
let memQuota: QuotaCache = EMPTY_QUOTA

async function loadQuota($: Api): Promise<{ cache: QuotaCache }> {
  try {
    return { cache: parseQuota(await $.store.get(QUOTA_KEY)) }
  } catch {
    return { cache: memQuota }
  }
}

/**
 * Đọc – sửa – ghi. `$.store` của 2.1.325 chỉ có get/set thường (không còn version / ifVersion), nên khoá đọc giữa các phiên
 * là best-effort: hai phiên cùng giành trong khoảng hở get→set có thể cùng đọc cswap một lần.
 * `change` trả undefined = không ghi. Trả bản đã ghi, hoặc undefined.
 */
function mutateQuota($: Api, change: (c: QuotaCache) => QuotaCache | undefined): Promise<QuotaCache | undefined> {
  // Xếp hàng trong module: hai lần đọc – sửa – ghi của cùng module không xen nhau (thay cho ifVersion đã bỏ).
  const run = quotaQueue.then(() => withTimeout(mutateQuotaNow($, change)))
  quotaQueue = run.catch(() => undefined)
  return run
}

let quotaQueue: Promise<unknown> = Promise.resolve()

async function mutateQuotaNow($: Api, change: (c: QuotaCache) => QuotaCache | undefined): Promise<QuotaCache | undefined> {
  const next = change((await loadQuota($)).cache)
  if (!next) return undefined
  try {
    await $.store.set(QUOTA_KEY, next)
  } catch {
    memQuota = next
  }
  return next
}

/** Đưa bản đọc chung vào atom để pane vẽ (pane các phiên khác theo kịp ở nhịp mỗi phút). Chưa đọc lần nào thì không đè. */
async function applyQuota($: Api, c: QuotaCache, now: number): Promise<void> {
  if (c.at > 0 || c.accounts.length) {
    const same = (cur: Account[]) => JSON.stringify(cur) === JSON.stringify(c.accounts)
    await update($, accounts, cur => (same(cur) ? cur : c.accounts))
    await update($, quotaAt, () => c.at)
  }
  await update($, quotaErr, () => c.err)
  await update($, quotaRetryAt, () => (c.backoffUntil > now ? c.backoffUntil : 0))
}

/** Có nên đọc cswap lúc này không (kiểm lại trong khoá ghi, nên là hàm thuần). */
function wantRead(c: QuotaCache, now: number, force: boolean): boolean {
  if (c.lockUntil > now || c.backoffUntil > now) return false
  if (force) return !(c.tryAt <= now && now - c.tryAt < FORCE_GAP_MS) // đồng hồ lùi (tryAt > now) thì cho đọc
  if (c.failCount > 0) return true // lần đọc trước lỗi: hết thời gian lùi là thử lại ngay, không đợi thêm TTL
  return !(c.at > 0 && now >= c.at && now - c.at < CFG.quotaTtlMs * JITTER)
}

function notify($: Api, text: string): void {
  try {
    void Promise.resolve($.ui.toast(text)).catch(() => undefined)
  } catch {
    /* không có giao diện */
  }
}

const QUOTA_VER_KEY = 'quotaCacheVersion'

/**
 * Lần đầu một bản plugin MỚI nạp (so bản đang cài với khoá `quotaCacheVersion`): bỏ backoff / failCount / lỗi của bản trước và đặt at=0 (giữ danh sách tài khoản)
 * rồi ghi phiên bản (chỉ khi bản đang cài MỚI HƠN bản đã ghi). Phiên thắng lần ghi có version là phiên duy nhất xoá; ngay sau đó `refreshAccounts` đọc một lần qua khoá chung.
 * Không bao giờ throw; không đọc được bản đang cài hoặc store thì bỏ qua.
 */
async function resetQuotaOnNewVersion($: Api): Promise<void> {
  try {
    const cur = versionOf(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`))
    if (!cur) return
    const held = await $.store.get(QUOTA_VER_KEY)
    const stored = typeof held === 'string' ? semverOf(held) : ''
    if (stored && !isNewer(cur, stored)) return // cùng bản hoặc cũ hơn bản đã ghi: hai bản chạy song song không xoá qua lại
    await $.store.set(QUOTA_VER_KEY, cur)
    // Giữ accounts (giao_viec vẫn có số để dùng khi cswap đang 429 / phiên khác giữ khoá); chỉ bỏ lùi / lỗi và đặt at=0 để đọc lại.
    // Gắn usageAt (từ `at` cũ) cho hàng chưa có, vì at về 0 thì không còn mốc để tính tuổi số liệu.
    await mutateQuota($, c => ({ ...c, accounts: c.accounts.map(a => (a.usageAt === undefined && a.hasUsage ? { ...a, usageAt: c.at } : a)), at: 0, backoffUntil: 0, failCount: 0, tryAt: 0, err: '' }))
  } catch {
    /* giữ bản quota hiện có */
  }
}

/** Lần chạy cswap đang diễn ra trong module này: hai lần đọc không bao giờ chạy cswap cùng lúc. Giá trị: lỗi ('' nếu không lỗi). */
let reading: Promise<string> | undefined

async function doRead($: Api, now: number, fresh = false): Promise<string> {
  await update($, quotaBusy, () => true)
  try {
    let list: Account[] | undefined
    let err = ''
    try {
      list = await readAccounts($, fresh)
    } catch (e) {
      err = String(e).slice(0, 200)
    }
    const end = (await $.clock.now().catch(() => 0)) || now
    // Chỉ lùi khi lệnh lỗi, hoặc MỌI tài khoản dùng được (không tắt, không cần đăng nhập lại) đều lỗi usage; một tài khoản lỗi lẻ vẫn tính là đọc thành công.
    const usable = (list ?? []).filter(a => !a.disabled && (a.status === 'ok' || a.status === 'unavailable'))
    const failed = !!err || (usable.length > 0 && usable.every(a => a.err))
    const retryAt = Math.max(0, ...(list ?? []).map(a => a.retryAt ?? 0))
    const written = await mutateQuota($, c => {
      const failCount = failed ? c.failCount + 1 : 0
      let wait = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(failCount - 1, 10)) // 5 → 10 → 20 → 40 → 60 phút
      if (retryAt > end) wait = Math.min(BACKOFF_CAP_MS, Math.max(wait, retryAt - end)) // tôn trọng Retry-After của cswap
      // Hàng không đọc được usage (429…) mà bản trước còn số liệu thì giữ RIÊNG phần số liệu cũ (h5, d7, mốc đặt lại, usageAt); active / status / disabled / err / retryAt lấy từ hàng mới.
      // Số liệu cũ hơn 2 giờ thì bỏ (hasUsage=false): không giao việc theo số của nhiều giờ trước.
      const merged = list?.map(a => {
        const { ageS, ...row } = a
        if (row.hasUsage) return { ...row, usageAt: end - (ageS ?? 0) * 1000 }
        const old = row.err ? c.accounts.find(x => x.number === row.number) : undefined
        const oldAt = old?.usageAt ?? c.at
        if (!old?.hasUsage || !(end - oldAt <= USAGE_KEEP_MS)) return row
        const keep: Partial<Account> = { hasUsage: true, usageAt: oldAt }
        for (const k of ['h5', 'd7', 'h5Reset', 'd7Reset'] as const) if (old[k] !== undefined) Object.assign(keep, { [k]: old[k] })
        return { ...row, ...keep }
      })
      return {
        ...c,
        accounts: merged ?? c.accounts,
        at: list && (!failed || c.at === 0) ? end : c.at, // lần lỗi không làm mới mốc "cập nhật" (số liệu vẫn là bản cũ)
        failCount,
        backoffUntil: failed ? end + wait : 0,
        lockUntil: 0,
        err,
      }
    })
    if (written) await applyQuota($, written, end)
    else if (err) await update($, quotaErr, () => err)
    return err
  } finally {
    await update($, quotaBusy, () => false)
  }
}

/**
 * Cập nhật quota vào atom, dùng chung giữa các phiên: còn mới (TTL + lệch ngẫu nhiên), đang lùi vì lỗi / 429, hoặc phiên khác đang đọc thì dùng bản chung, không gọi cswap.
 * Chỉ `force` (nút ↻) mới đọc sớm hơn TTL: tối đa một lần mỗi 60 giây và không khi đang lùi (toast giờ thử lại).
 * Lỗi / 429 thì lùi 5 → 10 → 20 … tối đa 60 phút (hoặc Retry-After của cswap nếu dài hơn), dữ liệu cũ giữ nguyên.
 * Không bao giờ throw; trả lỗi ('' nếu không lỗi; còn dữ liệu cũ dùng được thì cũng ''), chỉ trả lỗi khi chưa có số liệu nào.
 */
async function refreshAccounts($: Api, force = false): Promise<string> {
  try {
    const now = await $.clock.now().catch(() => 0)
    const held = await loadQuota($)
    const c = held.cache
    await applyQuota($, c, now)
    const noData = c.accounts.length === 0
    if (reading) return await reading
    if (now > 0 && c.backoffUntil > now) {
      if (force) notify($, `Quota đang bị giới hạn, thử lại sau ${fmtHm(c.backoffUntil)}.`)
      return noData ? `cswap đang bị giới hạn, thử lại sau ${fmtHm(c.backoffUntil)}${c.err ? ` (${c.err})` : ''}` : ''
    }
    if (now > 0 && !wantRead(c, now, force)) {
      if (force && c.lockUntil <= now) notify($, 'Vừa đọc quota cách đây chưa tới 60 giây, thử lại sau.')
      if (noData && c.lockUntil > now) return 'phiên khác đang đọc quota, thử lại sau ít giây'
      return ''
    }
    // Giành khoá đọc (một lần ghi có version): thua thì phiên khác đang đọc, dùng bản chung.
    const won = now > 0 ? await mutateQuota($, cur => (wantRead(cur, now, force) ? { ...cur, lockUntil: now + LOCK_MS, tryAt: now } : undefined)) : EMPTY_QUOTA
    if (!won) {
      await applyQuota($, (await loadQuota($)).cache, now)
      return noData ? 'phiên khác đang đọc quota, thử lại sau ít giây' : ''
    }
    const run = (async () => {
      try {
        return await doRead($, now, force)
      } finally {
        reading = undefined
      }
    })()
    reading = run
    const err = await run
    // Có số liệu cũ dùng được thì lỗi chỉ hiện ở pane, không chặn giao việc.
    return err && (await read($, accounts)).length ? '' : err
  } catch (err) {
    return String(err).slice(0, 200)
  }
}

// ---- Cập nhật plugin: so bản đang cài với bản trên GitHub ----

const REMOTE_MANIFEST = 'https://raw.githubusercontent.com/Tuanh4198/conductor/main/.claude-plugin/plugin.json'
/** Khoá `$.store`: bản mới nhất đã biết (dự phòng khi mạng lỗi). */
const UPDATE_VER_KEY = 'latestVersion'

/** Chỉ phần x.y.z đầu chuỗi; không khớp thì '' (coi như không biết, không có bản mới). */
const semverOf = (s: string): string => /^\d+\.\d+\.\d+/.exec(s.trim())?.[0] ?? ''

const versionOf = (text: string): string => {
  try {
    const v = (JSON.parse(text) as { version?: unknown }).version
    return typeof v === 'string' ? semverOf(v) : ''
  } catch {
    return ''
  }
}

/**
 * Đọc bản đang cài (plugin.json) và bản mới nhất trên GitHub, ghi vào atom. Mỗi lần gọi là một lần hỏi mạng;
 * mạng lỗi thì dùng giá trị đã lưu trong `$.store`. Không bao giờ throw: lỗi (offline, store hỏng…) thì giữ những gì đã biết.
 */
async function checkUpdate($: Api): Promise<void> {
  try {
    const cur = versionOf(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`))
    if (cur) await update($, curVersion, () => cur)
  } catch {
    /* không đọc được bản đang cài: không có gì để so */
  }
  let latest = ''
  try {
    latest = semverOf(String((await $.store.get(UPDATE_VER_KEY)) ?? ''))
    const r = await $.http.fetch(REMOTE_MANIFEST, { timeoutMs: 15_000 })
    const v = r.ok ? versionOf(r.text) : ''
    if (v) {
      latest = v
      await $.store.set(UPDATE_VER_KEY, v)
    }
  } catch {
    /* offline hay bị chặn: dùng bản đã lưu (nếu có) */
  }
  if (latest) await update($, latestVersion, () => latest).catch(() => undefined)
}

const RELOAD_FAIL = 'Không tự nạp lại được — Reload Window (Ctrl+Shift+P → Developer: Reload Window) hoặc mở phiên mới'

/**
 * Nạp lại plugin bằng lệnh built-in `/reload-plugins` (`$.command.run({ command: 'reload-plugins' })`, tên không có dấu `/`).
 * Không throw. Trả true khi lệnh chạy xong, false khi bị từ chối / lỗi (toast báo). Sau lệnh này module có thể bị nạp lại giữa chừng:
 * không làm gì quan trọng sau khi nó trả về, mọi thứ sau đều bọc try.
 * Lệnh được xếp hàng chạy khi phiên rảnh: trong hook `command.run` của chính mình thì KHÔNG await (sẽ đợi chính lệnh đang chạy).
 */
async function reloadPlugins($: Api, failText: string): Promise<boolean> {
  try {
    await $.command.run({ command: 'reload-plugins' })
    return true
  } catch {
    try {
      $.ui.toast(failText)
    } catch {
      /* module đã bị gỡ giữa chừng */
    }
    return false
  }
}

const RELOAD_CONFIRM_MS = 10_000
/** Mốc (ms) của lần bấm reload bị chặn vì còn worker chạy; bấm lại trong RELOAD_CONFIRM_MS thì reload thật. 0 = chưa có. */
let reloadWarnAt = 0
/** Đang chạy `runUpdate` trong module này (đặt true khi chuyển sang 'busy', false khi kết thúc). Module mới sau reload thì false. */
let updating = false

/**
 * Nạp lại có kiểm tra worker: còn việc đang chạy (atom `running` > 0) thì reload sẽ giết chúng, nên lần bấm đầu chỉ cảnh báo
 * (toast), lần hai trong 10 giây (hoặc `force`) mới reload. Trả số việc đang chạy nếu đã chặn (không reload), 0 nếu đã reload.
 * `viaHook`: gọi từ trong hook `command.run` thì đặt lịch sau khi hook trả về, không await.
 */
async function guardedReload($: Api, failText: string, opts: { force?: boolean; viaHook?: boolean } = {}): Promise<number> {
  const n = await read($, running)
  if (n > 0 && !opts.force) {
    const now = await $.clock.now()
    if (reloadWarnAt === 0 || now - reloadWarnAt > RELOAD_CONFIRM_MS) {
      reloadWarnAt = now
      $.ui.toast(`Còn ${n} việc đang chạy, reload sẽ dừng chúng. Bấm lại trong 10 giây để vẫn reload.`)
      return n
    }
  }
  reloadWarnAt = 0
  if (opts.viaHook) reloadAfterHook($, failText)
  else await reloadPlugins($, failText)
  return 0
}

/** Đặt lịch nạp lại SAU khi hook lệnh hiện tại trả về (`$.clock.after(0)`): trong hook không await được `$.command.run` (xếp hàng chờ chính lệnh đang chạy). */
function reloadAfterHook($: Api, failText: string): void {
  try {
    $.clock.after(0, () => reloadPlugins($, failText))
  } catch {
    /* module đã bị gỡ giữa chừng */
  }
}

/**
 * Kết quả `runUpdate`: 'loi' (cập nhật lỗi), 'dang-chay' (đang có một lần cập nhật khác), 'khong' (đã cập nhật rồi, không còn bản mới để áp dụng),
 * 'nap-lai' (đã gọi nạp lại plugin), 'cho' (còn worker chạy nên chưa nạp lại: người dùng bấm ↻ Reload khi xong).
 */
type UpdateResult = 'loi' | 'dang-chay' | 'khong' | 'nap-lai' | 'cho'

/** Sau khi bản mới đã cài: còn worker thì chờ (toast), không thì nạp lại. Đọc `running` đúng một lần cho cả toast lẫn nhánh. */
async function applyInstalled($: Api, latest: string, waitReload: boolean): Promise<UpdateResult> {
  try {
    const n = await read($, running)
    if (n > 0) {
      // Reload giết worker đang chạy: không tự nạp lại, để người dùng bấm ↻ Reload khi xong.
      $.ui.toast(`Đã cập nhật lên ${latest}. Còn ${n} việc đang chạy — bấm ↻ Reload khi xong (reload sẽ dừng worker)`)
      return 'cho'
    }
    $.ui.toast(`Đã cập nhật lên ${latest}, đang nạp lại plugin…`)
    const failText = 'Chưa tự nạp lại được — bấm "↻ Reload để áp dụng" trên pane'
    if (waitReload) await reloadPlugins($, failText)
    else reloadAfterHook($, failText)
    return 'nap-lai'
  } catch (err) {
    // Không throw ra ngoài: `void runUpdate($)` từ nút bấm không được có unhandled rejection.
    try {
      $.ui.toast(`Cập nhật lỗi: ${String(err).replace(/^Error: /, '').slice(0, 140)}`)
    } catch {
      /* module đã bị gỡ giữa chừng */
    }
    return 'loi'
  }
}

/**
 * Chạy hai lệnh cập nhật; hiện "đang cập nhật…" trên pane; xong thì tự nạp lại plugin (nếu không còn worker chạy).
 * Đã cập nhật xong từ trước (phase 'done', chưa reload) mà vẫn còn bản mới: bỏ qua bước cài, chỉ nạp lại (hoặc chờ worker).
 * `waitReload`: chờ nạp lại xong (đường nút bấm); đường lệnh `/conductor update` không chờ. Không throw.
 */
async function runUpdate($: Api, waitReload = true): Promise<UpdateResult> {
  if (updating) return 'dang-chay'
  updating = true
  try {
    const phase = await read($, updatePhase)
    if (phase === 'busy') return 'dang-chay'
    if (phase === 'done') {
      const [cur, latest] = [await read($, curVersion), await read($, latestVersion)]
      return isNewer(latest, cur) ? await applyInstalled($, latest, waitReload) : 'khong'
    }
    await update($, updatePhase, () => 'busy')
    const latest = await read($, latestVersion)
    try {
      for (const argv of [
        ['claude', 'plugin', 'marketplace', 'update', 'conductor'],
        ['claude', 'plugin', 'update', 'conductor@conductor'],
      ]) {
        const r = await $.process.run(argv, { timeoutMs: 120_000 })
        if (r.exitCode !== 0) {
          const se = r.stderr.trim().replace(/\s+/g, ' ').slice(0, 120)
          throw new Error(`${argv.slice(1, 4).join(' ')} thoát mã ${r.exitCode}${se ? `: ${se}` : ''}`)
        }
      }
      await update($, updatePhase, () => 'done')
    } catch (err) {
      await update($, updatePhase, () => '')
      $.ui.toast(`Cập nhật lỗi: ${String(err).replace(/^Error: /, '').slice(0, 140)}`)
      return 'loi'
    }
    return await applyInstalled($, latest, waitReload)
  } finally {
    updating = false
  }
}

/** Đã review xong (subagent conductor:reviewer hoặc giao_viec loai='review' thành công): hết "chưa review", reset số lần nhắc. */
async function markReviewed($: Api): Promise<void> {
  nudges = 0
  await update($, dirty, () => false)
  await refreshStatus($)
}

async function refreshStatus($: Api, extra = '') {
  if (!(await read($, enabled))) return $.ui.status('Điều phối: tắt')
  const n = await read($, running)
  const d = await read($, dirty)
  $.ui.status(`Điều phối${n ? ` · ${n} việc cswap` : ''}${d ? ' · chưa review' : ''}${interruptedHere ? ` · ${interruptedHere} việc gián đoạn` : ''}${extra}`)
}

// ---- Nhật ký việc đã giao ($.store 'jobs'): xem journal.tsx ----

/** Việc (id nhật ký) và nút cây do module này đang chạy: không đánh dấu gián đoạn, nhịp 30 giây làm mới beatAt. */
const liveJobs = new Set<string>()
/** Việc đã được tính vào atom `running` (vào set ngay trước khi ghi atom, ra khỏi set trong `finally`); `running` luôn bằng kích thước set này. */
const countedJobs = new Set<string>()
const liveNodes = new Set<string>()
/** Số việc gián đoạn của thư mục hiện tại (hiện trên dòng trạng thái). */
let interruptedHere = 0

/**
 * Đồng bộ nhật ký: làm mới nhịp các việc đang chạy ở đây; việc 'run' mất chủ (beatAt cũ hơn STALE_MS, không phải của module này) → 'gian-doan'.
 * Rồi đếm việc gián đoạn của thư mục `cwd`, cập nhật dòng trạng thái; `notify` thì báo toast. Không bao giờ throw.
 */
async function syncJobs($: Api, opts: { cwd?: string; notify?: boolean } = {}): Promise<void> {
  try {
    // Nút worker CLI còn 'run' mà module này không chạy tiến trình nào cho nó (mồ côi sau reload / tiến trình chết) → bị ngắt.
    await quiet(markStaleNodes($, liveNodes))
    const wrote = await mutateJobs($, (jobs, now) => {
      let changed = false
      const out = jobs.map((j): ConductorJob => {
        // Việc module này còn chạy thì luôn là 'run' (kể cả khi phiên khác hay session.end đã đánh dấu 'gian-doan' nhầm): không để mở trùng worker.
        if (liveJobs.has(j.id) && (j.state === 'run' || j.state === 'gian-doan')) {
          changed = true
          return reviveJob(j, now)
        }
        if (j.state !== 'run') return j
        if (now - j.beatAt > STALE_MS) {
          changed = true
          return { ...j, state: 'gian-doan', endedAt: j.beatAt }
        }
        return j
      })
      return changed ? out : undefined
    })
    const cwd = opts.cwd ?? (await $.session.cwd().catch(() => ''))
    const n = (await readJobs($)).filter(j => j.state === 'gian-doan' && sameDir(j.cwd, cwd)).length
    const moved = n !== interruptedHere
    interruptedHere = n
    if (moved) await refreshStatus($)
    if (opts.notify && n) $.ui.toast(`${n} việc giao trước đó bị gián đoạn — xem pane Conductor`)
    if (wrote || moved) await update($, tick, c => c + 1)
  } catch {
    /* nhật ký chỉ để hiển thị / làm tiếp: lỗi ở đây không được làm hỏng việc đang chạy */
  }
}

/** Ghi nhật ký có bắt lỗi (store hỏng không được chặn việc giao). */
function journal($: Api, change: (jobs: ConductorJob[], now: number) => ConductorJob[] | undefined): Promise<boolean> {
  return mutateJobs($, change).then(
    wrote => wrote,
    () => false,
  )
}

/**
 * Giữ chỗ việc cũ khi làm tiếp (tiep_phien), nguyên tử theo version: đọc lại bản ghi HIỆN TẠI trong chính lần ghi rồi mới quyết định.
 * Từ chối khi module này đang chạy việc đó (bất kể trạng thái), hoặc việc đang 'run' với nhịp còn mới mà không phải do cú bấm "▶ làm tiếp" giữ chỗ
 * (beatAt <= resumeSentAt). Cho phép thì ghi luôn 'run' + beatAt mới, xoá resumeSentAt / endedAt: lần gọi song song kế tiếp sẽ thấy việc đang chạy.
 * `prior` là bản ghi TRƯỚC khi giữ chỗ; `at` là mốc giữ chỗ (để nhả đúng lần giữ của mình).
 */
async function claimPrior($: Api, session: string): Promise<{ prior?: ConductorJob; at?: number; refusal?: string }> {
  const out: { prior?: ConductorJob; at?: number; refusal?: string } = {}
  try {
    const wrote = await mutateJobs($, (jobs, now) => {
      delete out.prior // mỗi lần thử lại (ghi trượt version) quyết định lại từ đầu
      delete out.at
      delete out.refusal
      const cur = jobs.find(j => j.workerSession === session)
      if (!cur) return undefined
      const isHeld = cur.resumeSentAt !== undefined && cur.beatAt <= cur.resumeSentAt
      if (liveJobs.has(cur.id) || (cur.state === 'run' && now - cur.beatAt < STALE_MS && !isHeld)) {
        out.refusal = `Việc này đang có worker khác chạy (session ${session}), không mở trùng.`
        return undefined
      }
      out.prior = cur
      out.at = now
      const { resumeSentAt, ...rest } = cur
      void resumeSentAt
      return jobs.map(j => (j.id === cur.id ? reviveJob(rest, now) : j))
    })
    if (out.prior && !wrote) return { refusal: `Không giữ chỗ được việc này (nhật ký đang bận), thử lại sau (session ${session}).` }
  } catch {
    return {} // store hỏng: không có gì để bảo vệ, giao như việc không có nhật ký cũ
  }
  return out
}

/** Nhả chỗ đã giữ khi giao_viec thoát sớm (không có tài khoản, lỗi quota): việc về lại trạng thái cũ ('run' cũ → 'gian-doan'), không phải đợi 90 giây. */
function releasePrior($: Api, prior: ConductorJob, at: number): Promise<boolean> {
  return journal($, jobs =>
    jobs.map((x): ConductorJob => {
      if (x.id !== prior.id || x.state !== 'run' || x.beatAt !== at) return x
      return { ...x, state: prior.state === 'run' ? 'gian-doan' : prior.state, beatAt: prior.beatAt, endedAt: prior.endedAt ?? prior.beatAt }
    }),
  )
}

/** Lý do `session.end` có nghĩa tiến trình thoát (hoặc plugin bị gỡ) nên worker chết theo; 'clear' / 'resume' thì tiến trình sống tiếp. */
const EXIT_REASONS: ReadonlySet<string> = new Set(['prompt_input_exit', 'logout', 'other', 'unload'])

/** Việc đang trong lúc xử lý cú bấm "▶ làm tiếp" ở cửa sổ này (chặn bấm đúp trước khi store kịp ghi). */
const resuming = new Set<string>()

/**
 * Bấm "▶ làm tiếp": giữ chỗ trong nhật ký trước (state 'run' + beatAt mới + resumeSentAt, ghi có version) rồi mới gửi lời nhắc vào phiên.
 * Việc đã 'run' với nhịp còn mới (đang có worker, hoặc cửa sổ khác vừa bấm) thì chỉ báo toast, không gửi lần hai.
 * Giữ chỗ mà quá 90 giây không ai gọi giao_viec thì nhịp cũ đi và việc tự trở lại 'gian-doan'.
 */
async function resumeJob($: Api, j: ConductorJob): Promise<void> {
  if (resuming.has(j.id)) return
  resuming.add(j.id)
  try {
    // `cur` là bản ghi HIỆN TẠI đọc trong chính lần ghi (không dùng ảnh chụp lúc vẽ pane `j`, có thể đã cũ): lời nhắc và quyết định bỏ qua dựa vào nó.
    const claim: { at?: number; cur?: ConductorJob } = {}
    const wrote = await mutateJobs($, (jobs, now) => {
      delete claim.at // mỗi lần thử lại (ghi trượt version) quyết định lại từ đầu
      delete claim.cur
      const cur = jobs.find(x => x.id === j.id)
      if (!cur || (cur.state !== 'gian-doan' && cur.state !== 'run') || (cur.state === 'run' && now - cur.beatAt < STALE_MS) || liveJobs.has(cur.id)) return undefined
      claim.at = now
      claim.cur = cur
      return jobs.map(x => (x.id === j.id ? reviveJob(x, now, { resumeSentAt: now }) : x))
    })
    const mark = wrote ? claim.at : undefined
    const cur = claim.cur
    if (mark === undefined || !cur) {
      $.ui.toast('Việc đang được làm tiếp')
      return
    }
    let isSent = true
    try {
      await $.prompt.submit({ text: resumeText(cur), consent: 'Bấm "▶ làm tiếp" trong pane Conductor' })
    } catch {
      isSent = false
      // Không gửi được: trả việc về 'gian-doan' (chỉ khi chưa ai làm tiếp, tức nhịp vẫn là của lần giữ chỗ này).
      await journal($, jobs => jobs.map((x): ConductorJob => (x.id === j.id && x.resumeSentAt === mark && x.beatAt === mark ? { ...x, state: 'gian-doan', endedAt: mark } : x)))
    }
    // Chưa có session_id thì điều phối giao lại từ đầu bằng một việc mới: việc cũ coi như đã xử lý.
    if (isSent && !cur.workerSession) await dismissJob($, j.id)
    else await update($, tick, c => c + 1)
  } catch {
    /* nhật ký lỗi: không làm hỏng cú bấm */
  } finally {
    resuming.delete(j.id)
  }
}

async function dismissJob($: Api, id: string): Promise<void> {
  await journal($, jobs => patchJobs(jobs, id, { state: 'bo-qua' }))
  await syncJobs($)
  await update($, tick, c => c + 1) // pane đọc nhật ký từ store (không tự báo vẽ lại)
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
type StepHooks = {
  start: (id: string, tool: string, label: string) => Promise<void>
  end: (id: string, isError: boolean) => Promise<void>
  /** Gọi ngay khi biết (hoặc đổi) session_id của worker: để ghi nhật ký trước khi worker xong. */
  session: (id: string) => Promise<void>
}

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
        if (j.session_id && j.session_id !== out.sessionId) {
          out.sessionId = j.session_id
          await steps.session(j.session_id) // dòng system/init: quan trọng nhất để còn làm tiếp được
        }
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

/** Các dòng `git status --porcelain` của thư mục làm việc; undefined khi không đọc được. */
async function gitLines($: Api): Promise<string[] | undefined> {
  try {
    const r = await $.process.run(['git', 'status', '--porcelain'], { timeoutMs: 10_000 })
    if (r.exitCode !== 0) return undefined // không phải repo git / git lỗi
    return r.stdout.split(/\r?\n/).filter(Boolean)
  } catch {
    return undefined
  }
}

/** File đã đổi trong thư mục làm việc: để điều phối biết việc dở tới đâu. */
function changedFiles(lines: string[] | undefined): string {
  if (!lines) return '(không đọc được git status)'
  if (!lines.length) return '(không có file nào đổi)'
  return lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n… và ${lines.length - 40} file khác` : '')
}

const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc'])
const DOC_NAMES = new Set(['readme', 'changelog', 'license', 'notice'])
const BEHAVIOR_DIRS = new Set(['agents', 'commands', 'skills', 'hooks', '.claude'])
/** Tên file (đã hạ chữ thường) đổi hành vi dù đuôi .md/.txt. */
const BEHAVIOR_FILES = /^(cmakelists\.txt|requirements[^/]*\.txt|constraints[^/]*\.txt|claude\.md|agents\.md)$/
/** File chỉ là tài liệu (không cần review): đuôi .md/.mdx/.txt/.rst/.adoc, hoặc README/CHANGELOG/LICENSE/NOTICE không đuôi. Còn lại là code. */
function isDocFile(path: string): boolean {
  const parts = path.replace(/\\/g, '/').toLowerCase().split('/')
  const base = parts.pop() ?? ''
  if (!base) return false // thư mục (untracked "dir/"): không rõ → coi là code
  // File nằm trong thư mục agents/commands/skills/hooks (hoặc requirements.txt) đổi hành vi → là code dù đuôi .md/.txt.
  if (BEHAVIOR_FILES.test(base) || parts.some(s => BEHAVIOR_DIRS.has(s))) return false
  const dot = base.lastIndexOf('.')
  return dot === -1 ? DOC_NAMES.has(base) : DOC_EXT.has(base.slice(dot))
}

/** Đường dẫn từ một dòng porcelain: bỏ 2 ký tự trạng thái, lấy tên mới của đổi tên (`a -> b`), bỏ dấu nháy. */
function porcelainPath(line: string): string {
  const p = line.slice(3).trim()
  const to = p.includes(' -> ') ? (p.split(' -> ').pop() ?? p) : p
  return to.replace(/^"(.*)"$/, '$1')
}

/** Danh sách file đổi có ít nhất một file code không? Không đọc được (undefined) hoặc rỗng (worker có thể đã commit / stash) → true (mặc định an toàn). */
const hasCodeChange = (lines: string[] | undefined): boolean => !lines?.length || lines.some(l => !isDocFile(porcelainPath(l)))

/** Đường dẫn file đã đổi cho nhật ký (≤ 20): bỏ hai ký tự trạng thái đầu dòng porcelain. */
const changedPaths = (lines: string[] | undefined): string[] => (lines ?? []).slice(0, 20).map(l => l.slice(3).trim())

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

/** Đầu prompt của mọi subagent: quy tắc tự đánh giá, thay cho quy tắc điều phối mà system prompt có thể mang theo. */
const SUB_PREFIX = `${SUB_RULES}\n(Bạn là subagent: bỏ qua quy tắc "Điều phối – thực thi" nếu có trong system prompt; được tự sửa file.)\n\n---\n\n`

/** Lời gọi Agent với SUB_RULES ở đầu `prompt`; đã có thì giữ nguyên. */
function withSubRules<T extends { tool: string }>(e: T): T {
  const prompt = (e as { prompt?: unknown }).prompt
  if (typeof prompt !== 'string' || prompt.startsWith(SUB_PREFIX)) return e
  return { ...e, prompt: SUB_PREFIX + prompt }
}

const EDIT_DENY =`[${P}] Phiên điều phối không tự sửa file. Giao việc bằng tool ${TOOL} (cho_sua=true). Người dùng có thể tắt bằng /conductor off.`

/** Phiên chính (không agentId, không phải worker, conductor đang bật) gọi tool sửa file → chặn. */
async function blocksEdit($: Api, tool: string, agentId?: string): Promise<boolean> {
  if (agentId || !EDIT_TOOLS.has(tool) || (await isWorker($))) return false
  return await read($, enabled)
}

export const register: Register = (on, options) => {
  CFG = readCfg(options)

  on('session.start', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    await $.command.register({ name: P, description: 'Điều phối: /conductor panel | status | on | off | clear | don | update | reload' })
    await $.tool.register({
      name: TOOL,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          viec: { type: 'string', description: 'Brief đầy đủ cho worker (mục tiêu, file, ràng buộc, cách kiểm tra); khi tiep_phien: chỉ dẫn làm tiếp.' },
          loai: {
            type: 'string',
            enum: ['lam', 'review', 'tra-cuu', 'y-kien'],
            description:
              "lam (mặc định): làm việc, cho_sua quyết định có sửa file. review: kiểm git diff, luôn chỉ đọc, mặc định cùng mức với lần sửa gần nhất. tra-cuu: tìm code / đọc tài liệu, chỉ đọc, mặc định nhe. y-kien: ý kiến thứ hai, chỉ đọc, mặc định kho.",
          },
          muc: { type: 'string', enum: ['nhe', 'thuong', 'kho'], description: 'nhe=haiku, thuong=sonnet, kho=opus. Bỏ trống: lam → thuong; review → mức lần sửa gần nhất (không có thì thuong); tra-cuu → nhe; y-kien → kho.' },
          cho_sua: { type: 'boolean', description: "Chỉ với loai='lam': true cho worker sửa file (acceptEdits); mặc định false (chỉ đọc). Bị bỏ qua với review / tra-cuu / y-kien." },
          tai_khoan: { type: 'number', description: 'Số tài khoản cswap; bỏ trống để plugin tự chọn. Làm tiếp phiên cũ thì truyền đúng tài khoản cũ.' },
          tiep_phien: { type: 'string', description: 'session_id của lượt worker bị ngắt, để làm tiếp thay vì bắt đầu lại.' },
        },
        required: ['viec'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: TOOL_LIST,
      description:
        'Liệt kê việc đã giao bằng giao_viec (kể cả của các phiên trước, đã đóng / reload): trạng thái, model, tài khoản, session_id, file đã đổi, kết quả ngắn. Mặc định chỉ thư mục hiện tại, mới nhất trước, tối đa 20 việc. Việc gián đoạn có session_id thì làm tiếp bằng giao_viec với tiep_phien.',
      inputSchema: {
        type: 'object',
        properties: {
          chi_gian_doan: { type: 'boolean', description: 'true: chỉ liệt kê việc bị gián đoạn.' },
          tat_ca_thu_muc: { type: 'boolean', description: 'true: gồm cả việc giao từ thư mục khác.' },
        },
        required: [],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: TOOL_ASK,
      description: `Ghi / cập nhật danh sách câu hỏi đang chờ người dùng trả lời (hiện trong khối VIỆC CHỜ của pane; người dùng cũng tự bấm ✓ để đánh dấu xong). ${QUESTION_RULE} Trả về các câu còn mở kèm id.`,
      inputSchema: {
        type: 'object',
        properties: {
          them: { type: 'array', items: { type: 'string' }, description: 'Câu hỏi mới chờ người dùng trả lời (mỗi câu một câu ngắn).' },
          xong: { type: 'array', items: { type: 'string' }, description: 'id (q1, q2…) hoặc nguyên văn các câu đã được trả lời / không còn liên quan.' },
          xoa_het: { type: 'boolean', description: 'true: xoá mọi câu hỏi đang chờ (làm trước them / xong).' },
        },
        required: [],
      },
      isDeferred: false,
    })
    await quiet(ensureMain($, (await $.session.model().catch(() => '')) || undefined))
    await quiet(markStaleNodes($, liveNodes)) // cây khôi phục từ hội thoại cũ: nút còn 'run' mà không có tiến trình thì đã chết
    await syncJobs($, { cwd: e.cwd, notify: true })
    await refreshStatus($)
    await resetQuotaOnNewVersion($)
    void refreshAccounts($)
    reloadWarnAt = 0
    // `running` có thể kẹt > 0 (đóng / reload cửa sổ khi worker chạy thì `finally` không chạy): module mới chỉ tin vào các việc thật sự đang chạy ở đây.
    await quiet(update($, running, () => countedJobs.size))
    // Sau reload / mở lại: bản đã áp dụng, bỏ trạng thái "đã cập nhật, chờ reload" cũ. Giữ 'busy' chỉ khi module này đang thật sự cập nhật; 'busy' còn lại là kẹt từ cửa sổ đã đóng.
    await quiet(update($, updatePhase, p => (p === 'done' || (p === 'busy' && !updating) ? '' : p)))
    void checkUpdate($) // đã là phiên chính (worker thoát sớm ở đầu hook); mỗi phiên mở hỏi mạng một lần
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
    // Nhịp 30 giây: làm mới beatAt của việc đang chạy ở đây, đánh dấu việc mất chủ là gián đoạn.
    timers.push($.clock.every(BEAT_MS, () => void syncJobs($)))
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


  // Mỗi lần gọi tool: một bước của nút đang chạy nó (phiên chính hoặc subagent);
  // đồng thời theo dõi review: có sửa file → chưa review; reviewer chạy xong → đã review.
  on('tool.call', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    if (e.tool === 'Agent' || e.tool === TOOL_FULL) {
      // Subagent: chèn SUB_RULES vào đầu prompt (system prompt không phân biệt được phiên chính / subagent).
      const sent = e.tool === 'Agent' && (await read($, enabled)) ? withSubRules(e) : e
      const res = await next(sent)
      const failed = res.deny !== undefined || !!res.isError
      if (e.tool === 'Agent') {
        // Agent xong mà subagent chưa có turn.complete (vd bị từ chối): đóng nút theo lời gọi.
        const n = e.tool_use_id ? await nodeByToolUse($, e.tool_use_id).catch(() => undefined) : undefined
        if (n && n.state === 'run') await quiet(endNode($, n.id, failed ? 'err' : 'ok'))
        if (!failed && /reviewer$/.test(String((e as { subagent_type?: unknown }).subagent_type ?? ''))) await markReviewed($)
      } else if (!failed) {
        // giao_viec loai='review' xong thật: dòng đầu kết quả là "[conductor] review · … · xong · …". Nhận biết bằng chính dòng này
        // (không dựa vào việc hook thấy trường `loai`), và đọc cả `text` lẫn `result` (kết quả có thể bọc thành đối tượng).
        // Câu "Không giao được" / lỗi quota không có dòng này nên không xoá.
        const r = res as { result?: unknown; text?: unknown }
        // `text` (bản lõi dựng cho mô hình) có thể khác `result`: thử cả hai và dạng JSON của `result`.
        const bodies = [r.text, r.result, JSON.stringify(r.result ?? '')].filter((x): x is string => typeof x === 'string')
        if (bodies.some(b => /\[conductor\] review · [^\n]* · xong · /.test(b))) await markReviewed($)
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
        const inp = e as unknown as { file_path?: unknown; notebook_path?: unknown }
        const path = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.notebook_path === 'string' ? inp.notebook_path : ''
        // Chỉ sửa tài liệu thì không cần review; không rõ đường dẫn → coi là code.
        if (!path || !isDocFile(path)) {
          nudges = 0
          await update($, dirty, () => true)
          await refreshStatus($)
        }
      }
      return res
    } catch (err) {
      await quiet(endStep($, nodeId, stepId, 'err'))
      throw err
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) =>
    renderPane($, e, {
      onRefresh: () => void refreshAccounts($, true),
      max5h: CFG.max5h,
      max7d: CFG.max7d,
      onResume: j => void resumeJob($, j),
      onDismiss: id => void dismissJob($, id),
      onUpdate: () => void runUpdate($).catch(() => undefined),
      onReload: () => void guardedReload($, RELOAD_FAIL),
    }),
  )

  // Đóng / reload cửa sổ: các việc đang chạy ở đây sắp bị cắt (tiến trình con chết theo module): ghi 'gian-doan' để lần mở lại làm tiếp được.
  // Ngân sách chỉ 1,5 giây: một lần đọc + một lần ghi, không chờ gì thêm.
  on('session.end', async ($, e, next) => {
    // Chỉ khi tiến trình thật sự thoát / plugin bị gỡ. 'clear' và 'resume' thì tiến trình sống tiếp (worker vẫn chạy), không đánh dấu.
    // Nếu vẫn đánh dấu nhầm, nhịp 30 giây (syncJobs) đưa việc đang chạy ở đây về 'run'.
    if (EXIT_REASONS.has(e.reason) && liveJobs.size && !(await isWorker($))) {
      await journal($, (jobs, now) => {
        let changed = false
        const out = jobs.map((j): ConductorJob => {
          if (j.state !== 'run' || !liveJobs.has(j.id)) return j
          changed = true
          return { ...j, state: 'gian-doan', beatAt: now, endedAt: now }
        })
        return changed ? out : undefined
      })
    }
    return next(e)
  })

  // Quy tắc trong system prompt. PromptComposeInput của 2.1.325 không có agentId hay trait nào phân biệt subagent,
  // và Edit không còn bị ẩn, nên không nhận ra phiên chính qua danh sách tool được nữa:
  // - worker (CONDUCTOR_WORKER=1): tự đánh giá (SUB_RULES);
  // - còn lại, có Agent: điều phối (MAIN_RULES). Subagent nhận SUB_RULES ở đầu prompt qua lời gọi Agent (hook tool.call ở trên).
  on('prompt.compose', async ($, e, next) => {
    const res = await next(e)
    if (!(await read($, enabled)) || !e.tools.includes('Agent')) return res
    // Nhận diện subagent: agentId nếu event có; không thì trait/scope 'subagent'; bất đắc dĩ: worker CLI.
    const ev = e as { agentId?: unknown; traits?: unknown; scope?: unknown }
    const traits = Array.isArray(ev.traits) ? ev.traits.map(String) : []
    const isSub = !!ev.agentId || traits.some(t => /subagent/i.test(t)) || ev.scope === 'subagent' || (await isWorker($))
    const section = isSub
      ? { id: `${P}:tu-danh-gia`, text: SUB_RULES, scope: 'session' as const }
      : { id: `${P}:quy-tac`, text: MAIN_RULES, scope: 'session' as const }
    return { sections: [...res.sections, section] }
  })

  // Chặn Edit/Write/NotebookEdit ở phiên chính (API 2.1.325 không còn cách ẩn tool khỏi danh sách); subagent vẫn dùng được.
  on('tool.check', async ($, e, next) => {
    if (!(await blocksEdit($, e.tool, e.agentId))) return next(e)
    return { decision: 'deny' as const, reason: EDIT_DENY }
  })
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId)) ? { deny: EDIT_DENY } : next(e)))
  on('tool.call', { tool: 'Write' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId)) ? { deny: EDIT_DENY } : next(e)))
  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId)) ? { deny: EDIT_DENY } : next(e)))

  // Phiên chính không được lách bằng Bash để ghi / sửa file: giao bằng giao_viec.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId || !BASH_WRITE.test(e.command) || (await isWorker($)) || !(await read($, enabled))) return next(e)
    return { deny: `[${P}] Phiên điều phối không tự ghi/sửa file (kể cả qua Bash). Giao việc bằng tool ${TOOL} (cho_sua=true). Người dùng có thể tắt bằng /conductor off.` }
  })

  // Todo list của phiên điều phối: chép input TodoWrite vào atom `todos` khi lời gọi thành công (chỉ phiên chính, không subagent / worker).
  on('tool.call', { tool: TODO_TOOL }, async ($, e, next) => {
    const res = await next(e)
    if (e.agentId || res.deny !== undefined || res.isError || (await isWorker($))) return res
    const raw = (e as unknown as { todos?: unknown }).todos
    if (!Array.isArray(raw)) return res
    const list = raw
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).content === 'string')
      .map((x): ConductorTodo => {
        const content = String(x.content).replace(/\s+/g, ' ').trim().slice(0, 200)
        const activeForm = typeof x.activeForm === 'string' ? x.activeForm.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
        return { content, status: x.status === 'in_progress' || x.status === 'completed' ? x.status : 'pending', activeForm: activeForm || content }
      })
    // Xong hết thì xoá danh sách (như Claude Code gốc): khối VIỆC CHỜ không treo mãi; dòng "đã xong" chỉ hiện khi còn việc dở.
    const allDone = list.length > 0 && list.every(x => x.status === 'completed')
    await quiet(update($, todos, () => (allDone ? [] : list), { lasts: 'transcript' }))
    return res
  })

  // Một hook turn.complete duy nhất (engine không cho đăng ký hai lần không matcher):
  // - có agentId: subagent xong / lỗi / bị dừng (thay agent.report đã bỏ ở 2.1.325) → đóng nút theo lý do kết thúc lượt;
  // - không có: hết lượt của phiên chính mà còn code chưa review → tự xếp một lượt nhắc (tối đa MAX_NUDGES lần mỗi lần sửa).
  on('turn.complete', async ($, e, next) => {
    const res = await next(e)
    if (await isWorker($)) return res
    if (e.agentId) {
      // Chỉ lượt cuối mới đóng nút: answer → ok, aborted → hang, error → err; reason khác (lượt giữa) thì giữ.
      const ev = e as { reason?: unknown; isAborted?: unknown }
      const end = ev.isAborted === true || ev.reason === 'aborted' ? 'hang' : ev.reason === 'answer' ? 'ok' : ev.reason === 'error' ? 'err' : undefined
      if (end) await quiet(endNode($, e.agentId, end))
      return res
    }
    if (e.reason !== 'answer') return res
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
      block: `[${P}] Có code đã sửa nhưng chưa review. Giao ${TOOL} loai='review' kiểm diff trước khi kết thúc; không giao được thì hỏi người dùng (hoặc dùng subagent conductor:reviewer nếu họ đồng ý), hay người dùng gõ /conductor off.`,
    }
  })

  // Tool giao việc qua cswap.
  on('tool.call', { tool: TOOL_FULL }, async ($, e) => {
    const input = e as unknown as { viec: string; loai?: string; muc?: string; cho_sua?: boolean; tai_khoan?: number; tiep_phien?: string }
    const text = (t: string) => ({ result: t })

    // Làm tiếp (tiep_phien): giữ chỗ việc cũ NGAY (trước cả lúc đọc quota) bằng một lần ghi có version, để hai lời gọi song song không cùng mở worker.
    const claimed: Awaited<ReturnType<typeof claimPrior>> = input.tiep_phien ? await claimPrior($, input.tiep_phien) : {}
    if (claimed.refusal) return text(claimed.refusal)
    const prior = claimed.prior
    // Thoát sớm sau khi đã giữ chỗ (không có tài khoản, lỗi quota): nhả chỗ để việc về 'gian-doan' ngay, không phải chờ 90 giây.
    const release = async () => {
      if (prior && claimed.at !== undefined) await releasePrior($, prior, claimed.at)
    }

    // review / tra-cuu / y-kien luôn chỉ đọc (bỏ qua cho_sua); muc bỏ trống thì mặc định theo loai (review: mức lần sửa gần nhất).
    // Làm tiếp mà không truyền loai thì giữ loai của việc cũ (làm tiếp một review vẫn chỉ đọc). Phải tính sau khi giữ chỗ.
    const asKind = (v: unknown): JobKind | undefined => (v === 'review' || v === 'tra-cuu' || v === 'y-kien' || v === 'lam' ? v : undefined)
    const loai: JobKind = asKind(input.loai) ?? asKind(prior?.loai) ?? 'lam'
    const canEdit = loai === 'lam' && !!input.cho_sua
    const muc =
      input.muc && MUC_LEVELS.has(input.muc)
        ? input.muc
        : loai === 'lam'
          ? 'thuong'
          : loai === 'review'
            ? (await read($, lastEditMuc)) || DEFAULT_MUC.review
            : DEFAULT_MUC[loai]
    const model = CFG.model[muc] ?? 'sonnet'
    const prefix = loai === 'review' ? REVIEW_PREFIX : loai === 'tra-cuu' ? LOOKUP_PREFIX : loai === 'y-kien' ? OPINION_PREFIX : ''
    // Làm tiếp phiên cũ thì phiên đó đã có lời dặn gốc: chỉ gửi chỉ dẫn làm tiếp.
    const prompt = prefix && !input.tiep_phien ? `${prefix}\n\n${loai === 'review' ? 'Ghi chú của điều phối:\n' : ''}${input.viec}` : input.viec

    const err = await refreshAccounts($) // dùng bản quota chung; chỉ đọc khi quá TTL và không đang lùi
    if (err) {
      await release()
      return text(`Không giao được: không đọc được quota từ cswap (${err}). KHÔNG tự chuyển sang subagent: hỏi người dùng (lý do, thử lại sau, hoặc dùng subagent trên tài khoản điều phối) trừ khi họ đã đồng ý trong hội thoại này.`)
    }
    const { account, why } = pickAccount(await read($, accounts), input.tai_khoan, await readPrio($))
    if (!account) {
      await release()
      return text(
        `Không giao được: ${why}. KHÔNG tự chuyển sang subagent: hỏi người dùng một câu ngắn nêu lý do và các lựa chọn (chờ đặt lại lúc HH:mm giờ Việt Nam, dùng subagent trên tài khoản điều phối, hạ mức), trừ khi họ đã đồng ý dùng subagent trong hội thoại này.`,
      )
    }
    if (canEdit) await update($, lastEditMuc, () => muc) // mức mặc định của review kế tiếp

    const argv = ['cswap', 'run', String(account.number), '--', '-p', '--model', model, '--output-format', 'stream-json', '--verbose']
    if (canEdit) argv.push('--permission-mode', 'acceptEdits')
    if (input.tiep_phien) argv.push('--resume', input.tiep_phien)

    const nodeId = `cli-${e.tool_use_id || ++stepSeq}`
    // Nhật ký: làm tiếp thì cập nhật việc cũ (`prior`), không thì tạo việc mới.
    const startedAt = await $.clock.now()
    const jobId = prior?.id ?? `j${startedAt.toString(36)}-${++stepSeq}`
    let isJobDone = false // đã ghi trạng thái cuối của việc
    let failure = ''
    let pendingFinal: Partial<ConductorJob> | undefined // trạng thái cuối đã tính xong, chờ ghi
    try {
      // Mọi bước có thể throw (store, clock, spawn…) nằm trong try: `finally` luôn dọn và không để việc kẹt ở 'run'.
      liveNodes.add(nodeId)
      liveJobs.add(jobId)
      await quiet(addNode($, {
        id: nodeId,
        parent: e.agentId ?? 'main',
        kind: 'cli',
        title: input.viec.split(/\r?\n/)[0]?.slice(0, 80) ?? '',
        model,
        account: account.number,
        toolUseId: e.tool_use_id,
        ...(loai !== 'lam' ? { loai } : {}),
      }))
      const convId = String((await $.session.id().catch(() => '')) ?? '')
      const cwd = String((await $.session.cwd().catch(() => '')) ?? '')
      let jobSteps = prior?.stepCount ?? 0
      let jobRecent = prior?.lastSteps ?? []
      let lastBeat = startedAt
      const base = (): ConductorJob => {
        const j: ConductorJob = {
          id: jobId,
          convId,
          cwd,
          title: prior?.title ?? input.viec.split(/\r?\n/)[0]?.slice(0, 80) ?? '',
          brief: prior?.brief ?? input.viec.slice(0, 600),
          muc,
          model,
          account: account.number,
          choSua: canEdit,
          state: 'run',
          startedAt: prior?.startedAt ?? startedAt,
          beatAt: startedAt,
          stepCount: jobSteps,
          lastSteps: jobRecent,
        }
        if (loai !== 'lam') j.loai = loai
        if (account.email) j.email = account.email
        if (input.tiep_phien) j.workerSession = input.tiep_phien
        return j
      }
      await journal($, jobs => upsertJob(jobs, base()))

      // `running` luôn được ghi = countedJobs.size (không cộng / trừ dần): không lệch dù session.start chen vào giữa, hay một lần ghi trượt.
      countedJobs.add(jobId)
      await update($, running, () => countedJobs.size)
      await refreshStatus($)
      const w = await runWorker($, argv, prompt, `${model}@${account.number}`, {
        start: async (id, tool, label) => {
          await quiet(addStep($, nodeId, { id, tool, label, state: 'run' }))
          jobSteps++
          jobRecent = [...jobRecent, `${tool} ${label}`.trim().slice(0, 80)].slice(-5)
          const now = await $.clock.now()
          if (now - lastBeat < THROTTLE_MS) return // ghi tiến độ cách nhau ≥ 15 giây
          lastBeat = now
          const patch = { beatAt: now, stepCount: jobSteps, lastSteps: jobRecent }
          await journal($, jobs => patchLive(jobs, jobId, patch))
        },
        end: (id, isError) => quiet(endStep($, nodeId, id, isError ? 'err' : 'ok')),
        // Có session_id là ghi NGAY (không đợi worker xong, không theo nhịp 15 giây): mất cái này là không làm tiếp được.
        session: async id => {
          const now = await $.clock.now()
          lastBeat = now
          await journal($, jobs => patchLive(jobs, jobId, { workerSession: id, beatAt: now }))
        },
      })
      await quiet(endNode($, nodeId, w.how === 'xong' ? 'ok' : w.how === 'loi' ? 'err' : 'hang', w.cost))
      const gitStatus = await gitLines($)
      const endedAt = await $.clock.now()
      const fin: Partial<ConductorJob> = {
        state: w.how === 'xong' ? 'ok' : w.how === 'loi' ? 'err' : 'hang',
        beatAt: endedAt,
        endedAt,
        stepCount: (prior?.stepCount ?? 0) + w.steps,
        lastSteps: jobRecent,
        changed: changedPaths(gitStatus),
      }
      if (w.sessionId) fin.workerSession = w.sessionId
      if (w.result) fin.result = w.result.slice(0, 600)
      if (w.cost !== undefined) fin.cost = w.cost
      pendingFinal = fin
      isJobDone = await journal($, jobs => patchJobs(jobs, jobId, fin)) // chỉ true khi thật sự đã ghi; false thì `finally` ghi lại một lần
      if (canEdit && hasCodeChange(gitStatus)) await update($, dirty, () => true)
      else if (loai === 'review' && w.how === 'xong') await markReviewed($) // review thành công: hết "chưa review"
      const state = {
        xong: 'xong',
        treo: `bị ngắt vì không có hoạt động ${CFG.idleMs / 60_000} phút (treo)`,
        tran: `bị ngắt vì vượt trần ${CFG.hardMs / 60_000} phút`,
        loi: `lỗi (exit ${w.code ?? '?'})`,
      }[w.how]
      const lines = [
        `[${P}] ${loai !== 'lam' ? `${loai} · ` : ''}${model} · ${why} · ${state} · ${w.steps} bước${w.cost !== undefined ? ` · ước tính ${w.cost.toFixed(2)} USD` : ''}`,
        `session_id: ${w.sessionId ?? '(không có)'} · tai_khoan: ${account.number}`,
      ]
      if (w.how !== 'xong') {
        lines.push(
          '',
          'VIỆC CÓ THỂ ĐANG DỞ. File đã đổi trong thư mục làm việc (có thể gồm thay đổi trước đó):',
          changedFiles(gitStatus),
          '',
          w.sessionId
            ? `Làm tiếp: gọi lại ${TOOL} với tiep_phien="${w.sessionId}", tai_khoan=${account.number}. Hoặc rà file dở rồi giao lại.`
            : 'Không có session_id để làm tiếp: rà file dở rồi giao lại.',
        )
        if (w.stderr.trim()) lines.push('', `stderr: ${w.stderr.trim().slice(-1500)}`)
      }
      lines.push('', w.result ?? '(worker không trả kết quả cuối)')
      return { result: lines.join('\n') }
    } catch (error) {
      failure = String(error).slice(0, 300)
      throw error
    } finally {
      // Gỡ khỏi `running` trước mọi await: nếu journal bên dưới ném lỗi thì `running` vẫn không bị kẹt.
      if (countedJobs.delete(jobId)) await quiet(update($, running, () => countedJobs.size))
      // Đánh "lỗi" khi nút còn trong liveNodes, để markStaleNodes không đổi nó thành "bị ngắt".
      await quiet(failIfRunning($, nodeId)) // ném lỗi giữa chừng (spawn, store…): nút cây không được kẹt ở "đang chạy"
      liveNodes.delete(nodeId)
      liveJobs.delete(jobId)
      // Ném lỗi trước khi ghi trạng thái cuối (spawn, clock, store…): đóng việc là 'err' thay vì để kẹt ở 'run'.
      // Đã có kết quả cuối mà lần ghi trượt thì ghi lại đúng kết quả đó; chưa có thì đóng là lỗi.
      if (!isJobDone) {
        const final = pendingFinal
        await journal($, (jobs, now) =>
          patchJobs(jobs, jobId, final ?? { state: 'err', beatAt: now, endedAt: now, result: `Lỗi nội bộ của plugin: ${failure || 'không rõ'}`.slice(0, 600) }),
        )
      }
      await refreshStatus($)
      void refreshAccounts($) // dùng bản chung (chỉ đọc khi quá TTL); không ép, không chờ
      await update($, tick, n => n + 1) // pane đọc nhật ký từ store (không tự báo vẽ lại)
    }
  })

  // Tool liệt kê việc đã giao (nhật ký $.store 'jobs'): sau khi mở lại / reload, hoặc khi người dùng hỏi đã làm gì.
  on('tool.call', { tool: TOOL_LIST_FULL }, async ($, e) => {
    const input = e as unknown as { chi_gian_doan?: boolean; tat_ca_thu_muc?: boolean }
    const cwd = String((await $.session.cwd().catch(() => '')) ?? '')
    const now = await $.clock.now()
    const jobs = (await readJobs($))
      .filter(j => j.state !== 'bo-qua' && (input.tat_ca_thu_muc || sameDir(j.cwd, cwd)) && (!input.chi_gian_doan || j.state === 'gian-doan'))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 20)
    const scope = `${input.chi_gian_doan ? ' bị gián đoạn' : ''}${input.tat_ca_thu_muc ? ' (mọi thư mục)' : ` (thư mục ${cwd || 'hiện tại'})`}`
    return { result: jobsReport(jobs, now, scope) }
  })

  // Câu hỏi chờ người dùng: thêm / đóng / xoá hết; trả danh sách câu còn mở kèm id.
  on('tool.call', { tool: TOOL_ASK_FULL }, async ($, e) => {
    if (e.agentId) return { result: `Chỉ phiên điều phối dùng ${TOOL_ASK}.` }
    const input = e as unknown as { them?: unknown; xong?: unknown; xoa_het?: unknown }
    // Cùng một cách chuẩn hoá cho `them` và `xong`: gộp khoảng trắng, cắt 200 ký tự, bỏ khoảng trắng đầu / cuối.
    const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, 200).trim()
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(norm).filter(Boolean) : [])
    const key = (s: string) => s.toLowerCase()
    const add = strings(input.them)
    const close = new Set(strings(input.xong).map(key))
    const now = await $.clock.now()
    const seq0 = await read($, questionSeq)
    let open: ConductorQuestion[] = []
    let dropped = 0
    let seq = seq0
    await update($, questions, (cur): ConductorQuestion[] => {
      let list = input.xoa_het === true ? [] : cur.filter(q => !close.has(key(q.id)) && !close.has(key(q.text)))
      // Bộ đếm không lùi; nếu còn câu cũ có id lớn hơn (atom ghi từ nơi khác) thì đếm tiếp từ đó.
      let next = cur.reduce((m, q) => Math.max(m, Number(/^q(\d+)$/.exec(q.id)?.[1] ?? 0)), seq0)
      for (const text of add) {
        if (list.some(q => key(q.text) === key(text))) continue // đã có câu y hệt
        list = [...list, { id: `q${++next}`, text, askedAt: now }]
      }
      seq = next
      dropped = Math.max(0, list.length - MAX_QUESTIONS)
      open = list.slice(dropped)
      return open
    }, { lasts: 'transcript' })
    if (seq !== seq0) await update($, questionSeq, c => Math.max(c, seq), { lasts: 'transcript' })
    const note = dropped ? [`Đã bỏ ${dropped} câu cũ nhất vì quá ${MAX_QUESTIONS} câu.`] : []
    if (!open.length) return { result: [...note, 'Không còn câu hỏi nào chờ người dùng trả lời.'].join('\n') }
    return { result: [...note, `Câu hỏi còn chờ người dùng (${open.length}):`, ...open.map(q => `- ${q.id}: ${q.text}`)].join('\n') }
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
      }, { lasts: 'transcript' })
      return { text: 'Đã xoá cây điều phối.' }
    }
    if (arg === 'don') {
      const r = await clearDone($)
      const errText = r.storeErr ? ` Không ẩn được việc trong VIỆC TRƯỚC ĐÓ (lỗi store: ${r.storeErr}).` : ''
      if (!r.removed && !r.hidden) return { text: `Không có việc đã kết thúc nào để dọn.${errText}` }
      return { text: `Đã dọn ${r.removed} nút khỏi cây, ẩn ${r.hidden} việc khỏi VIỆC TRƯỚC ĐÓ (xong / lỗi / bị ngắt); giữ việc đang chạy và nhánh cha của chúng. Nhật ký viec_da_giao vẫn giữ để làm tiếp.${errText}` }
    }
    if (arg === 'update') {
      await checkUpdate($)
      const [cur, latest] = [await read($, curVersion), await read($, latestVersion)]
      if (!isNewer(latest, cur)) return { text: `Đang dùng bản ${cur || '?'}${latest ? `, bản mới nhất ${latest}` : ' (không kiểm được bản mới nhất)'}: không có bản mới.` }
      const res = await runUpdate($, false).catch(() => 'loi' as const)
      if (res === 'loi') return { text: 'Cập nhật không thành công (xem thông báo lỗi).' }
      if (res === 'dang-chay') return { text: 'Đang cập nhật, chờ xong rồi gõ lại nếu cần.' }
      if (res === 'khong') return { text: `Đang dùng bản ${cur || '?'}, bản mới nhất ${latest}: không còn bản mới để áp dụng.` }
      if (res === 'cho') return { text: `Đã cập nhật lên ${latest}. Còn việc đang chạy nên chưa nạp lại: xong việc thì /conductor reload ngay (sẽ dừng worker; /conductor reload thường sẽ cảnh báo trước).` }
      return { text: `Đã cập nhật lên ${latest}, đang nạp lại plugin…` }
    }
    const reloadArg = /^reload(\s+(ngay|now))?$/.exec(arg)
    if (reloadArg) {
      // viaHook: chạy sau khi hook trả về (lệnh xếp hàng đợi phiên rảnh, mà lệnh này đang chạy)
      const n = await guardedReload($, RELOAD_FAIL, { force: !!reloadArg[1], viaHook: true })
      return { text: n > 0 ? `Còn ${n} việc đang chạy, reload sẽ dừng chúng. Gõ /conductor reload ngay để vẫn reload.` : 'Đang nạp lại plugin…' }
    }
    if (arg === 'on' || arg === 'off') {
      await update($, enabled, () => arg === 'on')
      if (arg === 'off') await update($, dirty, () => false)
      $.ui.invalidate('tool.offer')
      await refreshStatus($)
      return { text: `Điều phối: ${arg === 'on' ? 'BẬT' : 'TẮT'}. Danh sách tool của phiên chính đổi từ phiên/nén context kế tiếp.` }
    }
    const [en, d, n] = [await read($, enabled), await read($, dirty), await read($, running)]
    const err = await refreshAccounts($)
    const prio = await readPrio($)
    const levelText = (num: number) => (prio[num] === 'uu-tien' ? ' · ưu tiên' : prio[num] === 'khong-dung' ? ' · không dùng' : '')
    let quota = (await read($, accounts))
      .map(
        a =>
          `- ${named(a.number, a.email).replace(/^t/, 'T')}${a.active ? ' · đang đăng nhập' : ''}${levelText(a.number)}: ${
            (a.status === 'ok' || a.status === 'unavailable') && a.hasUsage
              ? `5 giờ ${a.h5 ?? '?'}%, 7 ngày ${a.d7 ?? '?'}%`
              : `không dùng được (${a.status})`
          }`,
      )
      .join('\n')
    if (err) quota = `Không đọc được cswap: ${err}${quota ? `\n(số liệu cũ)\n${quota}` : ''}`
    const retryAt = await read($, quotaRetryAt)
    if (retryAt > (await $.clock.now().catch(() => 0))) quota += `${quota ? '\n' : ''}(dữ liệu cũ · thử lại ${fmtHm(retryAt)})`
    return { text: `Điều phối: ${en ? 'BẬT' : 'TẮT'} · chưa review: ${d ? 'có' : 'không'} · việc cswap đang chạy: ${n}\n${quota}` }
  })
}
