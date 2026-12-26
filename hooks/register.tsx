import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, RenderSurface } from 'claude-code'

import type { AfkState, ConductorJob, ConductorNode, ConductorQuestion, ConductorTodo, JobKind, PrioLevel, PrioMap, QuotaAccount, RiskState } from '../types'
import { BEAT_MS, KIND_LABEL, STALE_MS, THROTTLE_MS, jobsReport, mutateJobs, patchJobs, patchLive, readJobs, resumeText, reviveJob, sameDir, upsertJob, withTimeout } from './journal.tsx'
import { PANE, addNode, addStep, clearDone, endNode, endStep, ensureMain, failIfRunning, fmtHm, isNewer, markStaleNodes, nodeByToolUse, readPrio, renderPane, stepLabel } from './tree.tsx'
import { type PathCtx, bashWriteTargets, isAllowedPath } from './guard.tsx'
import { type GitDelta, changesSince, takeSnapshot } from './gitsnap.tsx'
import { CHECKS_FILE, type CheckResult, changedRepos, checkLine, fixPrompt, isNested, pickChecks, readChecks, repoConfig, repoName, runChecks } from './checks.tsx'
import { RISK_LOG, type RiskChange, changeOf, clearReviewed, logChanges, markReview, needsReview, reviewMuc, riskLine, totalRisk, workerChanges } from './risk.tsx'
import { type LiveQuota, applyLive, cmpPcts, effective, fmtIso, fmtWhen, keepNewerLive, leftPct, measureTarget, measuredAt, parseMeasure, parseRateLimitEvent } from './quota.tsx'

type Api = EngineInterface

const P = 'conductor'
const TOOL = 'giao_viec'
const TOOL_FULL = `mcp__${P}__${TOOL}`
const TOOL_LIST = 'viec_da_giao'
const TOOL_LIST_FULL = `mcp__${P}__${TOOL_LIST}`
const TOOL_ASK = 'cho_tra_loi'
const TOOL_ASK_FULL = `mcp__${P}__${TOOL_ASK}`
const TOOL_AFK = 'afk_xong'
const TOOL_AFK_FULL = `mcp__${P}__${TOOL_AFK}`
const ASK_TOOL = 'AskUserQuestion'

/**
 * Quy tắc AFK: KHÔNG đặt vào system prompt (đổi giữa phiên làm mất prompt cache); nối vào cuối tin nhắn người dùng
 * (prompt.submit, dạng context) hoặc vào lời nhắc tự tiếp đầu tiên khi bật giữa chừng.
 */
const AFK_RULES = `[conductor · AFK đang bật] Người dùng đang VẮNG MẶT:
- Lập TodoWrite cho toàn bộ việc, chia phần độc lập, giao worker song song (${TOOL}), làm liên tục tới hết.
- Câu hỏi không được làm dừng việc: chỗ cần chốt mà dễ đảo ngược thì chọn giả định hợp lý nhất, đúng quy ước repo, làm luôn và ghi lại giả định. Chỉ bỏ qua đúng phần mà đoán sai thì gây hại hoặc khó đảo ngược, rồi làm phần khác.
- Việc cần chốt gom vào ${TOOL_ASK} (kèm giả định đã chọn, các đáp án đề xuất), tới cuối mới hỏi.
- KHÔNG tự làm khi vắng mặt, dù thuận tiện: commit / push / merge / deploy (chỉ sửa file, để nguyên thay đổi cho người dùng xem), sửa cấu hình hoặc dữ liệu production, xoá dữ liệu không do mình tạo, gửi tin / email ra ngoài, chi tiền, nới quyền, đăng nhập / đổi tài khoản; ghi các việc này vào ${TOOL_ASK}. Trừ khi chính yêu cầu của người dùng đã cho phép rõ ràng đúng việc đó. Quy tắc của repo và tổ chức vẫn áp dụng nguyên vẹn. Brief cho worker cũng phải ghi: không commit, không push.
- Mỗi phần xong phải chạy build / test, và review nếu rủi ro thường / cao, trước khi sang phần sau; lỗi cùng một chỗ thử tối đa 3 cách rồi ghi lại và chuyển việc.
- Không mở rộng phạm vi ngoài việc được giao.
- Trước khi gọi ${TOOL_AFK} phải rà TodoWrite: còn phần nào làm được thì làm tiếp; hết thật mới gọi.`

/** Lời nhắc tự tiếp khi AFK bật (plugin gửi khi lượt phiên chính kết thúc). */
const AFK_CONTINUE = `[conductor · AFK] Người dùng vẫn vắng. Tiếp tục phần còn lại (theo TodoWrite); rà lại TodoWrite, hết việc làm được mới gọi ${TOOL_AFK}.`
const AFK_ASK_DENY = `[${P} · AFK] Người dùng đang vắng mặt, không hỏi được. Ghi câu hỏi kèm các đáp án đề xuất bằng ${TOOL_ASK} them=[...], rồi chọn giả định hợp lý, dễ đảo ngược và làm tiếp; chỉ bỏ qua phần mà đoán sai thì gây hại, làm phần khác.`
/** Thử lại sau lỗi: 1, 5, 15 phút rồi tắt AFK. */
const AFK_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000]
/** Lượt kết thúc mà còn nút chạy: mốc dự phòng tự tiếp; subagent thật còn chạy thì gia hạn tối đa AFK_FALLBACK_MAX_MS. */
const AFK_FALLBACK_MS = 10 * 60_000
const AFK_FALLBACK_MAX_MS = 60 * 60_000
/** inTurn mà không có hoạt động quá chừng này (và không còn nút chạy) thì coi cờ là kẹt. */
const AFK_STUCK_MS = 60 * 60_000
/** Số lượt tự tiếp liền giao việc mà không việc nào thành công thì tắt AFK. */
const AFK_BURN_MAX = 3
/** Chưa biết giờ đặt lại quota thì chờ chừng này. */
const AFK_QUOTA_WAIT_MS = 30 * 60_000
/** Tool todo của phiên (build 2.1.347 chỉ có TodoWrite; không có kiểu input cho TaskCreate / TaskUpdate). */
const TODO_TOOL = 'TodoWrite'
/** Số vòng tối đa trả worker sửa lỗi kiểm tra tự động. */
const MAX_FIX_ROUNDS = 2
/** Còn dưới chừng này của trần thời gian thì không mở vòng sửa mới. */
const MIN_FIX_MS = 60_000
/** Số câu hỏi chờ tối đa; quá thì bỏ câu cũ nhất (và báo trong kết quả tool). */
const MAX_QUESTIONS = 20

const enabled = atom({ plugin: 'conductor', key: 'enabled' } as const, true)
/** Rủi ro cộng dồn của code đã sửa từ lần review gần nhất (risk.tsx). "Chưa review" tính thẳng từ đây (isDirty), không giữ cờ riêng. */
const risk = atom({ plugin: 'conductor', key: 'risk' } as const, RISK_LOG, { shape: 'risk-2' })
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
const AFK_OFF: AfkState = { on: false, startedAt: 0, turns: 0, idleTurns: 0, waitUntil: 0 }
/** Chế độ AFK theo phiên (cùng địa chỉ với atom trong tree.tsx, nơi pane đọc). Không lưu bền: phiên mới luôn tắt. */
const afk = atom({ plugin: 'conductor', key: 'afk' } as const, AFK_OFF, { shape: 'afk-1' })

/** Tool phiên chính không được dùng: buộc giao cho worker. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

/**
 * Cấu hình (userConfig trong plugin.json; sửa trong /config hoặc settings `pluginConfigs.conductor`).
 * Tài khoản và subagent tự phát hiện: tài khoản từ `cswap list --json` (loại bỏ bằng `cswap disable`),
 * subagent qua sự kiện spawn; cấu hình chỉ chỉnh ngưỡng mềm, model, thời gian treo, tự mở pane, chế độ quyền của worker.
 */
type WorkerPermission = 'auto' | 'acceptEdits'
type Cfg = { model: Record<string, string>; max5h: number; max7d: number; activePenalty: number; idleMs: number; hardMs: number; openPanel: boolean; quotaTtlMs: number; workerPermission: WorkerPermission; afkMaxMs: number; lightMaxLines: number; autoCheck: boolean }
const DEFAULT_CFG: Cfg = {
  model: { nhe: 'haiku', thuong: 'sonnet', kho: 'opus' },
  max5h: 85,
  max7d: 90,
  activePenalty: 15,
  idleMs: 5 * 60_000,
  hardMs: 90 * 60_000,
  openPanel: true,
  quotaTtlMs: 15 * 60_000,
  workerPermission: 'auto',
  afkMaxMs: 8 * 3_600_000,
  lightMaxLines: 10,
  autoCheck: true,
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
    // Chỉ nhận 'auto' | 'acceptEdits'; giá trị khác về 'auto'. Không bao giờ bypassPermissions.
    workerPermission: str('workerPermission', 'auto') === 'acceptEdits' ? 'acceptEdits' : 'auto',
    afkMaxMs: Math.max(0, num('afkMaxHours', 8)) * 3_600_000,
    lightMaxLines: Math.max(0, num('reviewNheMaxDong', DEFAULT_CFG.lightMaxLines)),
    autoCheck: typeof o.autoCheck === 'boolean' ? o.autoCheck : DEFAULT_CFG.autoCheck,
  }
}

/** Cách hỏi người dùng: luôn bằng hộp chọn đáp án (AskUserQuestion), không viết câu hỏi trơn. */
const ASK_HOW = `hỏi bằng tool AskUserQuestion: mỗi câu 2–4 đáp án cụ thể bấm được, đáp án khuyên dùng đứng đầu và ghi "(Khuyên dùng)", gom tối đa 4 câu một lần; KHÔNG viết câu hỏi trơn ở cuối câu trả lời. Điều có mặc định hợp lý thì tự chọn và làm, không hỏi`

/** Quy tắc khi không giao được qua cswap: hỏi người dùng thay vì lặng lẽ dùng subagent (tốn quota tài khoản điều phối). */
const ASK_USER = `Khi ${TOOL} báo không giao được (mọi tài khoản đã hết quota / đặt không dùng / cswap lỗi): ${ASK_HOW}; đáp án gồm "Chờ tới HH:mm" (giờ đặt lại sớm nhất trong kết quả tool), "Dùng subagent trên tài khoản điều phối", "Đổi tài khoản". KHÔNG lặng lẽ chuyển sang subagent (conductor:coder / batch / reviewer / search / advisor). Ngoại lệ: người dùng đã đồng ý dùng subagent trong hội thoại này.`

/** Quy tắc câu hỏi chờ người dùng (pane hiện trong khối VIỆC CHỜ để người dùng tự đánh dấu xong). */
const QUESTION_RULE = `Cần người dùng quyết định thì ${ASK_HOW}. Worker (chạy -p) không hỏi được: nó trả câu hỏi kèm đáp án đề xuất trong kết quả, bạn đưa lên AskUserQuestion. Chỉ dùng ${TOOL_ASK} them=[...] khi AskUserQuestion không dùng được hoặc người dùng bỏ qua / hoãn câu hỏi (để ghi nhớ câu đó); người dùng đã trả lời / câu hỏi hết hiệu lực thì gọi ${TOOL_ASK} xong=[id].`

/** Mẫu giao việc: nút "📝 Mẫu việc" và /conductor mau điền vào ô nhập (không gửi). */
const BRIEF_FIRST = 'Mục tiêu: '
const BRIEF_TEMPLATE = `${BRIEF_FIRST}\nXong khi: \nKhông được đụng: \nCách kiểm tra: `
const BRIEF_RULE = `Brief cho worker luôn đủ 4 mục: Mục tiêu / Xong khi / Không được đụng / Cách kiểm tra (kèm file liên quan; worker không thấy hội thoại này). Người dùng thiếu mục nào thì tự suy từ yêu cầu và quy ước repo rồi ghi ra trong brief; chỉ hỏi khi đoán sai sẽ tốn công làm lại.`

/** Review theo mức rủi ro (risk.tsx tính; kết quả giao_viec cho_sua có dòng "Rủi ro: …"). */
const REVIEW_RULE = `Code bị sửa thì review theo rủi ro plugin tự tính, cộng dồn tới lần review gần nhất (dòng "Rủi ro: …" trong kết quả ${TOOL}): cao (migration, SQL, quyền, đăng nhập, upload, import, CI, Docker, AI, MCP…) và thường thì PHẢI review bằng ${TOOL} loai='review' trước khi kết thúc (bỏ trống muc: cao → kho, thường → thuong); nhẹ (vài dòng, không chạm vùng nhạy cảm) thì không cần review, chỉ chạy build / test liên quan rồi báo xong.`

/** Worker ngang năng lực điều phối: phải thử làm thật, không tự từ chối; lệnh bị từ chối quyền thì báo, không lách. */
const CAPABILITY_RULE = `Worker ngang năng lực điều phối (cùng bộ tool, chạy --permission-mode auto: build, test, lint, git, python… đều chạy được): việc gì điều phối làm được thì giao được. Không tự từ chối thay worker khi chưa giao thử; worker báo "không làm được" phải kèm lệnh đã thử và nguyên văn lỗi.`

const MAIN_RULES = `# Điều phối – thực thi (plugin conductor)
Bạn là phiên ĐIỀU PHỐI: hiểu yêu cầu, chia việc, giao, kiểm tra, báo kết quả. Sửa code trong repo thì giao worker (Edit/Write và Bash ghi vào file code của phiên này bị chặn). Bạn vẫn tự làm được: đọc, chạy lệnh, dọn file tạm, commit, ghi file tạm / tài liệu (.md…) / memory.
- Mọi việc nặng giao bằng tool \`${TOOL}\` (Claude CLI qua cswap, chạy trên tài khoản khác nên không tốn quota tài khoản điều phối). Không tự gõ \`cswap\` / \`claude -p\` bằng Bash. Không cần người dùng nhắc. ${CAPABILITY_RULE} Tham số \`loai\`:
  · lam (mặc định): sửa code, việc hàng loạt, phân tích dài; muc nhe=haiku / thuong=sonnet / kho=opus.
  · review: kiểm git diff sau khi có code sửa (chỉ đọc, tự ép; mức mặc định theo rủi ro). Subagent \`conductor:reviewer\` chỉ dùng khi \`${TOOL}\` không giao được.
  · tra-cuu: tìm code, đọc tài liệu, khảo sát repo (chỉ đọc, mặc định haiku). Subagent \`conductor:search\` chỉ cho tra cứu rất nhỏ (1–2 lệnh grep / đọc) hoặc khi không giao được.
  · y-kien: ý kiến thứ hai cho quyết định khó / kiến trúc (chỉ đọc, mặc định opus), thay cho \`conductor:advisor\`.
- Việc độc lập thì gọi \`${TOOL}\` song song. Worker bị ngắt vì treo thì kết quả có session_id + file đã đổi: gọi lại \`${TOOL}\` với \`tiep_phien\` và cùng \`tai_khoan\` để làm tiếp.
- ${ASK_USER}
- ${QUESTION_RULE}
- Giữ phiên điều phối gọn: không tự đọc file dài, không dán nguyên báo cáo dài của worker; giao đi rồi chỉ tóm tắt kết quả cho người dùng.
- ${REVIEW_RULE} Rủi ro thường / cao mà chưa review thì phiên không kết thúc được.
- ${BRIEF_RULE}
- Chế độ AFK (người dùng bật trên pane / /conductor afk): người dùng vắng mặt, plugin tự gửi lời nhắc tiếp khi lượt kết thúc; khi bật, quy tắc AFK đi kèm tin nhắn và phải theo đúng.`

const TOOL_DESCRIPTION = `Giao việc cho Claude CLI chạy qua cswap (plugin conductor tự chọn model theo mức và tài khoản còn quota; chỉ ngắt khi worker treo). Trả về kết quả cuối, session_id, file đã đổi.
QUY TẮC (không cần người dùng nhắc):
- Phiên chính là ĐIỀU PHỐI: sửa code trong repo thì giao bằng tool này (cho_sua=true); điều phối tự làm được việc đọc, chạy lệnh, dọn file tạm, commit, ghi file tạm / tài liệu / memory. Giao việc nặng bằng tool này để tiết kiệm quota tài khoản điều phối.
- ${CAPABILITY_RULE}
- loai: 'lam' (mặc định; sửa code, việc hàng loạt, phân tích dài) | 'review' (kiểm git diff, chỉ đọc, mức mặc định theo rủi ro; conductor:reviewer chỉ khi tool không giao được) | 'tra-cuu' (tìm code, đọc tài liệu; chỉ đọc, mặc định haiku; conductor:search chỉ cho tra cứu 1–2 lệnh hoặc khi không giao được) | 'y-kien' (ý kiến thứ hai; chỉ đọc, mặc định opus). Mức nhe=haiku / thuong=sonnet / kho=opus; việc độc lập gọi song song.
- Không tự gõ lệnh cswap / claude -p bằng Bash; luôn qua tool này.
- ${BRIEF_RULE}
- Worker bị ngắt vì treo: gọi lại với tiep_phien = session_id và cùng tai_khoan.
- Dòng "Kiểm tra: CHƯA ĐẠT" thì việc chưa xong, không báo xong.
- Sau khi mở lại / reload, hoặc khi người dùng hỏi đã làm gì: gọi viec_da_giao; việc gián đoạn có session_id thì làm tiếp bằng tiep_phien.
- ${ASK_USER}
- ${QUESTION_RULE}
- Giữ phiên điều phối gọn: không tự đọc file dài, chỉ tóm tắt kết quả worker.
- ${REVIEW_RULE}`

const REVIEW_NUDGE = `[conductor] Có code đã sửa (rủi ro thường / cao) nhưng chưa review. Giao ${TOOL} loai='review' (bỏ trống muc: mức tự theo rủi ro) kiểm diff, xử lý kết quả rồi mới báo xong; chỉ khi ${TOOL} không giao được mới hỏi người dùng bằng AskUserQuestion (đáp án: chờ tới giờ đặt lại, dùng subagent conductor:reviewer, đổi tài khoản). (Người dùng có thể tắt bằng /conductor off.)`

/** Câu dặn chung của mọi việc chỉ đọc (review / tra cứu / ý kiến / lam không cho_sua). */
const READONLY_RULE = `Không sửa file nào, kể cả qua Bash / PowerShell; KHÔNG git stash / checkout / restore / reset / clean / commit (sẽ làm mất thay đổi chưa commit). Được chạy lệnh đọc, build, test; file tạm chỉ đặt trong thư mục tạm.`
/** Mẫu lệnh git làm mất thay đổi chưa commit: chặn cứng ở worker chỉ đọc (mỗi mẫu một phần tử argv). */
const READONLY_DENY_BASH = ['Bash(git stash *)', 'Bash(git checkout *)', 'Bash(git restore *)', 'Bash(git reset *)', 'Bash(git clean *)']

/** Lời dặn đầu brief của review (sao tinh thần từ agents/reviewer.md); loai='review' luôn chỉ đọc. */
const REVIEW_PREFIX = `[REVIEW – CHỈ ĐỌC] ${READONLY_RULE} Review độc lập thay đổi chưa commit của thư mục làm việc: chạy git diff, git diff --cached và đọc các file mới chưa theo dõi (git status --porcelain), đọc code xung quanh khi cần. Tìm lỗi đúng/sai, hồi quy dữ liệu, vi phạm quy tắc repo (CLAUDE.md, skill bắt buộc), lỗ hổng bảo mật trong phần đổi; chạy test nếu được phép. Trả về danh sách theo mức (nghiêm trọng / nên sửa / nhỏ), mỗi mục có file:dòng, mô tả, kịch bản gây lỗi; không có lỗi thì trả đúng "Không thấy lỗi". Ngắn gọn, không dán lại đoạn code dài.`
const LOOKUP_PREFIX = `[TRA CỨU – CHỈ ĐỌC] ${READONLY_RULE} Trả lời ngắn gọn, trọng tâm: kết luận trước, kèm file:dòng hoặc nguồn; không dán lại đoạn dài.`
const OPINION_PREFIX = `[Ý KIẾN THỨ HAI – CHỈ ĐỌC] ${READONLY_RULE} Nêu khuyến nghị rõ ràng kèm các đánh đổi chính, ngắn gọn; chỉ ra điều bạn không chắc.`
const READONLY_PREFIX = `[CHỈ ĐỌC] Việc này không cho sửa file (Edit/Write/NotebookEdit bị tắt). ${READONLY_RULE}`

/** Mức mặc định khi không truyền `muc`: tra-cuu nhẹ, y-kien khó; review theo rủi ro (`reviewMuc`). */
const DEFAULT_MUC: Record<Exclude<JobKind, 'review'>, string> = { lam: 'thuong', 'tra-cuu': 'nhe', 'y-kien': 'kho' }
const MUC_LEVELS = new Set(['nhe', 'thuong', 'kho'])
/** Số lần đã nhắc review cho lần sửa hiện tại (tránh lặp vô hạn). */
let nudges = 0
const MAX_NUDGES = 2

const SUB_RULES = `# Tự đánh giá cỡ việc (plugin conductor)
Bạn là worker được giao việc. Trước khi làm, tự đánh giá:
- Việc vừa sức (một mục tiêu rõ, ít file, làm liền một mạch được): TỰ LÀM, không chia.
- Việc còn lớn (nhiều phần độc lập, nhiều module, hoặc cần tra cứu rộng trước): chia nhỏ, giao subagent \`conductor:search\` / \`conductor:coder\` / \`conductor:batch\` (gọi song song phần độc lập), rồi tự ghép và kiểm kết quả.
- Không chia chỉ để chuyển lời; mỗi phần giao đi phải có brief đầy đủ. Trả về cho cấp trên kết quả đã ghép, không dán nguyên báo cáo con.
- Bạn ngang năng lực phiên điều phối: PHẢI thử làm thật (chạy build, test, lint, git, script…) trước khi kết luận. Chỉ báo "không làm được" sau khi đã thử, kèm lệnh đã thử và nguyên văn lỗi, và vẫn làm hết phần còn lại.
- Lệnh bị từ chối quyền thì KHÔNG lách bằng đường khác (lệnh khác, script, tool khác): ghi lại nguyên văn và báo lên.
- Không hỏi được người dùng (chạy -p): cần quyết định thì chọn mặc định hợp lý và làm; điều thật sự phải hỏi thì ghi cuối kết quả dạng "CÂU HỎI: … | Đáp án: A (Khuyên dùng) / B / C" để điều phối hỏi.`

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

/** Tài khoản có số liệu quota dùng được (cswap đọc được, hoặc đang lỗi usage mà còn số cũ). */
const isUsable = (a: Account) => (a.status === 'ok' || (a.status === 'unavailable' && !!a.err)) && a.hasUsage

/** Kết quả chọn: `quota` = từ chối vì mọi tài khoản được phép đã hết thật (đáng đọc lại quota một lần); `waitUntil` = giờ sớm nhất có tài khoản dùng lại được. */
type PickResult = { account?: Account; why: string; quota?: boolean; waitUntil?: number }

/** Các cửa sổ đã hết (>= 100%) của một tài khoản (đã tính lại theo giờ đặt lại), kèm giờ đặt lại (ms) nếu biết. */
function exhausted(a: Account): { name: string; reset?: number }[] {
  const out: { name: string; reset?: number }[] = []
  const at = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : undefined)
  const p = cmpPcts(a)
  if (p.h5 >= 100) out.push({ name: '5 giờ', reset: at(a.h5Reset) })
  if (p.d7 >= 100) out.push({ name: '7 ngày', reset: at(a.d7Reset) })
  return out
}

/** Giờ tài khoản dùng lại được: khi MỌI cửa sổ đang hết đã đặt lại; thiếu giờ đặt lại thì undefined. */
function readyAt(a: Account): number | undefined {
  const ex = exhausted(a)
  if (!ex.length || ex.some(x => x.reset === undefined)) return undefined
  return Math.max(...ex.map(x => x.reset ?? 0))
}

/** Một dòng mô tả quota của tài khoản cho câu từ chối: cửa sổ nào hết (giờ đặt lại đúng cửa sổ đó), % còn lại mỗi cửa sổ, số đo cách đây bao lâu. */
function accountLine(raw: Account, prio: PrioMap, now: number): string {
  const name = `- ${named(raw.number, raw.email)}`
  if (raw.disabled) return `${name}: đã tắt (cswap disable)`
  if (raw.status === 'relogin_required') return `${name}: cần đăng nhập lại (cswap)`
  if (!isUsable(raw)) return `${name}: không dùng được (${raw.status}${raw.hasUsage ? '' : ', thiếu số liệu quota'})`
  const a = effective(raw, now)
  const ex = exhausted(a)
  const exText = ex.length ? `HẾT ${ex.map(x => `${x.name}${x.reset !== undefined ? ` (đặt lại ${fmtWhen(x.reset, now)})` : ''}`).join(', ')} · ` : ''
  const at = measuredAt(a)
  const age = at > 0 ? ` · số đo ${Math.max(0, Math.round((now - at) / 60_000))}' trước` : ''
  const level = prio[a.number] === 'khong-dung' ? ' · đặt "không dùng"' : ''
  return `${name}: ${exText}5 giờ còn ${leftPct(a.h5)}%, 7 ngày còn ${leftPct(a.d7)}%${age}${level}`
}

/**
 * Chọn tài khoản (% đã tính lại theo giờ đặt lại). Bỏ 'khong-dung'; nhóm 'uu-tien' trước 'thuong', trong nhóm lấy tài khoản ít dùng nhất
 * (điểm = max(5 giờ, 7 ngày) + phạt nếu đang đăng nhập / số liệu lỗi). max5h / max7d là ngưỡng MỀM: ưu tiên tài khoản dưới ngưỡng;
 * không còn ai dưới ngưỡng thì vẫn giao cho tài khoản còn thật (5 giờ < 100 và 7 ngày < 100). Chỉ từ chối khi mọi tài khoản được phép đã hết.
 * Chỉ định `forced` thì bỏ qua mức ưu tiên (vẫn phải dùng được). Trả lý do khi không có.
 */
function pickAccount(all: Account[], forced?: number, prio: PrioMap = {}, now = Date.now()): PickResult {
  const accounts = all.map(a => effective(a, now))
  const usable = accounts.filter(isUsable)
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
      const { h5, d7, partial } = cmpPcts(a)
      return { a, h5, d7, partial, level: prio[a.number] ?? 'thuong', score: Math.max(h5, d7) + (a.active ? CFG.activePenalty : 0) + (a.err ? ERR_PENALTY : 0) }
    })
    .sort((x, y) => TIER[x.level] - TIER[y.level] || Number(x.partial) - Number(y.partial) || x.score - y.score)
  const best = scored.find(x => x.h5 < CFG.max5h && x.d7 < CFG.max7d)
  if (best) {
    const quota = `5 giờ ${best.a.h5 ?? '?'}%, 7 ngày ${best.a.d7 ?? '?'}%`
    const reason = best.level === 'uu-tien' ? `ưu tiên · ${quota}` : `thường · ít dùng nhất · ${quota}`
    const penalty = best.a.active ? ` (đang đăng nhập bị cộng ${CFG.activePenalty})` : ''
    // Người được chọn là 'thuong' mà trong nhóm có tài khoản ưu tiên: các tài khoản đó chắc chắn đã quá ngưỡng.
    const prioOver = best.level === 'thuong' && allowed.some(a => prio[a.number] === 'uu-tien') ? ' (tài khoản ưu tiên đã quá ngưỡng)' : ''
    return { account: best.a, why: `${named(best.a.number, best.a.email)}: ${reason}${penalty}${prioOver}` }
  }
  // Ngưỡng mềm: không ai dưới ngưỡng thì vẫn giao cho tài khoản còn thật, theo mức ưu tiên rồi điểm thấp nhất.
  const near = scored.find(x => x.h5 < 100 && x.d7 < 100)
  if (near) {
    const left = `5 giờ còn ${leftPct(near.a.h5)}%, 7 ngày còn ${leftPct(near.a.d7)}%`
    return { account: near.a, why: `${named(near.a.number, near.a.email)}: sắp hết: ${left} (mọi tài khoản đã qua ngưỡng mềm 5 giờ ${CFG.max5h}% / 7 ngày ${CFG.max7d}%)` }
  }
  const ready = allowed.map(readyAt).filter((x): x is number => x !== undefined)
  const waitUntil = ready.length ? Math.min(...ready) : undefined
  return {
    quota: true,
    ...(waitUntil !== undefined ? { waitUntil } : {}),
    why: `mọi tài khoản được phép đã hết quota${skipped ? `; ${skipped} tài khoản đặt "không dùng"` : ''}${waitUntil !== undefined ? `; dùng lại được sớm nhất lúc ${fmtWhen(waitUntil, now)} (giờ Việt Nam)` : ''}`,
  }
}

/** Câu từ chối vì quota: lý do chung + từng tài khoản (cửa sổ hết, % còn lại, giờ đặt lại đúng cửa sổ chặn, tuổi số đo) + cách hỏi người dùng. */
function refusalText(p: PickResult, all: Account[], prio: PrioMap, now: number): string {
  const lines = all.map(a => accountLine(a, prio, now))
  const wait = p.waitUntil !== undefined ? `"Chờ tới ${fmtWhen(p.waitUntil, now)}"` : '"Chờ tới giờ đặt lại"'
  return [
    `Không giao được: ${p.why}.`,
    ...(lines.length ? ['Tài khoản:', ...lines] : []),
    '',
    `KHÔNG tự chuyển sang subagent. Hỏi người dùng bằng AskUserQuestion (trừ khi họ đã đồng ý dùng subagent trong hội thoại này), đáp án: ${wait} (Khuyên dùng), "Dùng subagent trên tài khoản điều phối", "Đổi tài khoản" (đăng nhập / bật lại tài khoản khác trong cswap).`,
  ].join('\n')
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
      // Cửa sổ có số trực tiếp (rate_limit_event / session.measure) đo SAU số cswap thì giữ số trực tiếp (keepNewerLive).
      const merged = list?.map(a => {
        const { ageS, ...row } = a
        const prev = c.accounts.find(x => x.number === row.number)
        if (row.hasUsage) return keepNewerLive({ ...row, usageAt: end - (ageS ?? 0) * 1000 }, prev)
        const old = row.err ? prev : undefined
        const oldAt = old?.usageAt ?? c.at
        if (!old?.hasUsage || !(end - oldAt <= USAGE_KEEP_MS)) return row
        const keep: Partial<Account> = { hasUsage: true, usageAt: oldAt }
        for (const k of ['h5', 'd7', 'h5Reset', 'd7Reset', 'h5At', 'd7At'] as const) if (old[k] !== undefined) Object.assign(keep, { [k]: old[k] })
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
async function refreshAccounts($: Api, force = false, opts: { silent?: boolean; fresh?: boolean } = {}): Promise<string> {
  const fresh = opts.fresh ?? force
  try {
    const now = await $.clock.now().catch(() => 0)
    const held = await loadQuota($)
    const c = held.cache
    await applyQuota($, c, now)
    const noData = c.accounts.length === 0
    if (reading) return await reading
    if (now > 0 && c.backoffUntil > now) {
      if (force && !opts.silent) notify($, `Quota đang bị giới hạn, thử lại sau ${fmtHm(c.backoffUntil)}.`)
      return noData ? `cswap đang bị giới hạn, thử lại sau ${fmtHm(c.backoffUntil)}${c.err ? ` (${c.err})` : ''}` : ''
    }
    if (now > 0 && !wantRead(c, now, force)) {
      if (force && !opts.silent && c.lockUntil <= now) notify($, 'Vừa đọc quota cách đây chưa tới 60 giây, thử lại sau.')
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
        return await doRead($, now, fresh)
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

/**
 * Ghi số đo trực tiếp (rate_limit_event của worker / session.measure của phiên đang đăng nhập) vào quota chung rồi đưa lên atom.
 * `target` chọn số tài khoản từ danh sách hiện có. Chỉ ghi khi % / giờ đặt lại đổi hoặc đã quá 60 giây (applyLive). Không bao giờ throw.
 */
async function recordLive($: Api, live: LiveQuota, target: (accounts: Account[], now: number) => number | undefined): Promise<void> {
  try {
    const now = await $.clock.now()
    const written = await mutateQuota($, c => {
      const n = target(c.accounts, now)
      const next = n === undefined ? undefined : applyLive(c.accounts, n, live, now)
      return next ? { ...c, accounts: next } : undefined
    })
    if (written) await applyQuota($, written, now)
  } catch {
    /* số trực tiếp chỉ là bổ sung: lỗi store không được làm hỏng worker / phiên */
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

/** Review bắt đầu: trả mốc để lúc xong chỉ xoá phần sửa có trước mốc. */
async function startReview($: Api): Promise<number> {
  let mark = 0
  await update($, risk, s => {
    const next = markReview(s)
    mark = next.mark
    return next
  })
  return mark
}

/** Review bắt đầu ở `mark` đã xong (nơi DUY NHẤT xoá "chưa review" sau review): phần sửa phát sinh sau mốc vẫn chờ review. */
async function finishReview($: Api, mark: number): Promise<void> {
  nudges = 0
  await update($, risk, s => clearReviewed(s, mark))
  await refreshStatus($)
}

/** Còn code đã sửa ở mức thường / cao mà chưa review. */
const isDirty = async ($: Api): Promise<boolean> => needsReview(totalRisk(await read($, risk), CFG.lightMaxLines))

/** Mốc của review bằng worker CLI chưa xong (theo session_id, để làm tiếp) và của subagent reviewer chạy nền (theo agentId). */
const reviewMarks = new Map<string, number>()

/** Cộng dồn rủi ro của các thay đổi code. Trả rủi ro gộp hiện tại. */
async function recordChanges($: Api, changes: RiskChange[], cwd?: string): Promise<RiskState> {
  if (changes.length) await update($, risk, s => logChanges(s, changes, CFG.lightMaxLines, cwd))
  const now = totalRisk(await read($, risk), CFG.lightMaxLines)
  if (changes.length) {
    nudges = 0
    await refreshStatus($)
  }
  return now
}

async function refreshStatus($: Api, extra = '') {
  if (!(await read($, enabled))) return $.ui.status('Điều phối: tắt')
  const n = await read($, running)
  const d = await isDirty($)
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
  start: (id: string, tool: string, label: string, input: Record<string, unknown>) => Promise<void>
  end: (id: string, isError: boolean) => Promise<void>
  /** Gọi ngay khi biết (hoặc đổi) session_id của worker: để ghi nhật ký trước khi worker xong. */
  session: (id: string) => Promise<void>
  /** Dòng `rate_limit_event`: số quota trực tiếp của tài khoản worker đang chạy. */
  rateLimit?: (live: LiveQuota) => Promise<void>
}

async function runWorker($: Api, argv: string[], input: string, label: string, steps: StepHooks, hardMs = CFG.hardMs): Promise<WorkerOutcome> {
  const out: WorkerOutcome = { how: 'xong', code: null, steps: 0, stderr: '' }
  const stream = $.process.spawn({ argv, input, env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1', CONDUCTOR_WORKER: '1' } })
  const startedAt = await $.clock.now()
  let stop: ((how: 'treo' | 'tran') => void) | undefined
  const stopped = new Promise<'treo' | 'tran'>(res => (stop = res))
  let idle = $.clock.after(CFG.idleMs, () => stop?.('treo'))
  const hard = $.clock.after(hardMs, () => stop?.('tran'))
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
        if (j.type === 'rate_limit_event') {
          const live = parseRateLimitEvent(j)
          if (live && steps.rateLimit) await steps.rateLimit(live)
          continue
        }
        if (j.type === 'user') {
          for (const c of j.message?.content ?? []) if (c.type === 'tool_result' && c.tool_use_id) await steps.end(c.tool_use_id, !!c.is_error)
        }
        if (j.type === 'assistant') {
          for (const c of j.message?.content ?? []) {
            if (c.type !== 'tool_use') continue
            out.steps++
            await steps.start(c.id ?? `s${out.steps}`, c.name ?? '?', stepLabel(c.input ?? {}), c.input ?? {})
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
    const r = await $.process.run(['git', '-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], { timeoutMs: 10_000 })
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

const EDIT_DENY = `[${P}] Phiên điều phối không tự sửa code trong repo. Giao việc bằng tool ${TOOL} (cho_sua=true). Được ghi thẳng: thư mục tạm, memory (~/.claude/projects/*/memory/), file tài liệu (.md…). Người dùng có thể tắt bằng /conductor off.`

/** Bối cảnh xét đường dẫn ghi: cwd, thư mục nhà, thư mục tạm thật từ biến môi trường. Không throw. */
async function pathCtx($: Api): Promise<PathCtx> {
  // `$.env.get` phải nhận tên viết thẳng (engine liệt kê biến module đọc), nên mỗi biến một lời gọi.
  const safe = async (p: PromiseLike<unknown>) => {
    try {
      return String((await p) ?? '')
    } catch {
      return ''
    }
  }
  const cwd = String((await $.session.cwd().catch(() => '')) ?? '')
  const home = (await safe($.env.get('USERPROFILE'))) || (await safe($.env.get('HOME')))
  const temps = [await safe($.env.get('TEMP')), await safe($.env.get('TMP')), await safe($.env.get('TMPDIR'))].filter(Boolean)
  return { ...(cwd ? { cwd } : {}), ...(home ? { home } : {}), temps }
}

/** Đường dẫn file của lời gọi Edit / Write / NotebookEdit ('' nếu không có). */
function editPath(input: unknown): string {
  const o = (input ?? {}) as { file_path?: unknown; notebook_path?: unknown }
  return typeof o.file_path === 'string' ? o.file_path : typeof o.notebook_path === 'string' ? o.notebook_path : ''
}

/** Câu từ chối khi lệnh Bash / PowerShell của phiên chính ghi vào file code; không có đích xấu thì ''. */
function shellWriteDeny(bad: string[]): string {
  if (!bad.length) return ''
  const shown = bad.map(x => x || '(đích không rõ)').slice(0, 3).join(', ')
  return `[${P}] Phiên điều phối không tự ghi vào file code (kể cả qua Bash): ${shown}. Giao việc bằng tool ${TOOL} (cho_sua=true). Được ghi thẳng vào thư mục tạm, memory, file tài liệu; rm / mv / mkdir / git commit không bị chặn. Người dùng có thể tắt bằng /conductor off.`
}

/** Phiên chính (không agentId, không phải worker, conductor đang bật) gọi tool sửa file ngoài vùng cho phép (tạm / memory / tài liệu) → chặn. */
async function blocksEdit($: Api, tool: string, agentId: string | undefined, path: string): Promise<boolean> {
  if (agentId || !EDIT_TOOLS.has(tool) || (await isWorker($))) return false
  if (!(await read($, enabled))) return false
  return !path || !isAllowedPath(path, await pathCtx($))
}

// ---- Chế độ AFK: người dùng vắng, điều phối làm liên tục; plugin tự gửi lời nhắc tiếp ----

const AFK_REVIEW = `Có code đã sửa (rủi ro thường / cao) nhưng chưa review: giao ${TOOL} loai='review' (bỏ trống muc) kiểm diff và xử lý kết quả trước khi sang phần sau.`

/**
 * Điền mẫu giao việc vào ô nhập (KHÔNG gửi). Luôn nối sau chữ đang gõ dở (mode append), con trỏ đứng ở mục đầu.
 * Trả 'dien' (đã điền), 'co-roi' (ô nhập đã có mẫu), 'khong' (không có ô nhập / đang mở hộp thoại / giao diện không trả lời).
 */
async function fillTemplate($: Api): Promise<'dien' | 'co-roi' | 'khong'> {
  try {
    const { text: draft } = await $.prompt.read()
    if (draft.includes(BRIEF_FIRST.trim())) return 'co-roi'
    const sep = draft && !draft.endsWith('\n') ? '\n' : ''
    const r = await $.prompt.fill({ text: sep + BRIEF_TEMPLATE, mode: 'append', cursor: draft.length + sep.length + BRIEF_FIRST.length })
    return r.isFilled ? 'dien' : 'khong'
  } catch {
    return 'khong'
  }
}

/** Nút "📝 Mẫu việc": điền ô nhập; không được thì chép clipboard; vẫn không được thì chỉ cách gõ lệnh. */
async function templateButton($: Api, surface: RenderSurface): Promise<void> {
  const how = await fillTemplate($)
  if (how === 'dien') return
  if (how === 'co-roi') return notify($, 'Ô nhập đã có mẫu việc.')
  const isCopied = await $.ui.copy({ text: BRIEF_TEMPLATE, surface }).then(r => r.isCopied, () => false)
  notify($, isCopied ? 'Không điền được ô nhập: đã chép mẫu việc vào clipboard, dán vào ô nhập.' : 'Không điền được ô nhập: gõ /conductor mau để lấy mẫu việc.')
}

/** Bật / tắt AFK. Tắt có lý do thì ghi lý do (pane hiện mờ) và toast. */
async function setAfk($: Api, isOn: boolean, reason = ''): Promise<void> {
  const cur = await read($, afk)
  if (cur.on === isOn) return
  if (isOn) {
    const now = await $.clock.now()
    await update($, afk, () => ({ ...AFK_OFF, on: true, startedAt: now, rulesSent: false, calls: 0, errCount: 0, finishRefused: false }))
  } else {
    await update($, afk, s => ({ ...s, on: false, waitUntil: 0, reason }))
    if (reason) notify($, `AFK đã tắt: ${reason}`)
  }
  await update($, tick, n => n + 1)
}

/** Gửi một lời nhắc tự tiếp (gộp nhắc review khi còn code chưa review; lần đầu kèm AFK_RULES). Xoá waitUntil, đặt lại số tool. */
async function afkContinue($: Api): Promise<void> {
  const s = await read($, afk)
  if (!s.on) return
  const parts = [AFK_CONTINUE]
  if (await isDirty($)) parts.push(AFK_REVIEW)
  if (!s.rulesSent) parts.push(AFK_RULES)
  const now = await $.clock.now()
  await update($, afk, c => ({ ...c, turns: c.turns + 1, calls: 0, delegCalls: 0, delegOk: false, waitUntil: 0, fallbackAt: 0, fallbackFrom: 0, rulesSent: true, inTurn: true, activeAt: now }))
  void $.prompt.submit({ text: parts.join('\n\n') }).catch(() => afkSubmitFailed($).catch(() => undefined))
}

/** Gửi lời nhắc tự tiếp lỗi: thử lại sau 1 / 5 / 15 phút (dùng chung errCount với lượt lỗi), hết lượt thử thì tắt AFK. */
async function afkSubmitFailed($: Api): Promise<void> {
  const s = await read($, afk)
  if (!s.on) return
  const n = s.errCount ?? 0
  const delay = AFK_RETRY_MS[n]
  if (delay === undefined) return setAfk($, false, `gửi lời nhắc tự tiếp lỗi ${n + 1} lần liền`)
  const now = await $.clock.now()
  await update($, afk, c => ({ ...c, errCount: n + 1, waitUntil: now + delay, inTurn: false }))
}

/** Tài khoản đang đăng nhập đã hết quota (một cửa sổ 100%): giờ dùng lại được + 1 phút (chưa biết giờ thì 30 phút); còn quota thì undefined. */
function activeQuotaWait(list: Account[], now: number): number | undefined {
  const raw = list.find(a => a.active)
  if (!raw || !raw.hasUsage) return undefined
  const a = effective(raw, now)
  if ((a.h5 ?? 0) < 100 && (a.d7 ?? 0) < 100) return undefined
  const at = readyAt(a)
  return at !== undefined ? at + 60_000 : now + AFK_QUOTA_WAIT_MS
}

/** Còn subagent / việc nền đang chạy (nút 'run' khác main): engine sẽ gọi lại khi chúng xong, không nhắc. */
async function hasRunningNodes($: Api): Promise<boolean> {
  const t = await read($, tree)
  return Object.values(t).some(n => n.id !== 'main' && n.state === 'run')
}

/**
 * Lượt phiên chính kết thúc khi AFK bật. Trả true nếu AFK đã xử lý (khi đó không gửi nhắc review riêng).
 * aborted → tắt; quá afkMaxHours → tắt; error → chờ quota hoặc thử lại sau 1 / 5 / 15 phút rồi tắt;
 * answer → (đang chờ thì thôi) đếm lượt không gọi tool (2 lượt tự tiếp liền thì tắt), còn việc nền thì thôi, không thì tự tiếp.
 */
async function afkOnTurn($: Api, reason: unknown, aborted: boolean): Promise<boolean> {
  const s = await read($, afk)
  if (!s.on) return false
  const now = await $.clock.now()
  if (aborted) {
    await setAfk($, false, 'người dùng bấm Stop')
    return true
  }
  if (CFG.afkMaxMs > 0 && now - s.startedAt > CFG.afkMaxMs) {
    await setAfk($, false, `quá ${CFG.afkMaxMs / 3_600_000} giờ (afkMaxHours)`)
    return true
  }
  if (reason === 'error') {
    const wait = activeQuotaWait(await read($, accounts), now)
    if (wait !== undefined) {
      await update($, afk, c => ({ ...c, waitUntil: wait }))
      return true
    }
    const n = s.errCount ?? 0
    const delay = AFK_RETRY_MS[n]
    if (delay === undefined) {
      await setAfk($, false, `lượt lỗi ${n + 1} lần liền`)
      return true
    }
    await update($, afk, c => ({ ...c, errCount: n + 1, waitUntil: now + delay }))
    return true
  }
  if (reason !== 'answer') {
    // Lý do lạ: không rõ lượt có xong thật không → không gửi ngay, để mốc dự phòng (afkTick) quyết.
    await update($, afk, c => ({ ...c, fallbackAt: now + AFK_FALLBACK_MS, fallbackFrom: now }))
    return true
  }
  if (s.waitUntil > now) return true // đang chờ quota / thử lại: không tự tiếp, không tính lượt rỗi / lượt đốt quota
  const idle = s.turns > 0 && (s.calls ?? 0) === 0 ? s.idleTurns + 1 : 0
  if (idle >= 2) {
    await setAfk($, false, 'hai lượt tự tiếp liền không gọi tool nào')
    return true
  }
  // Phanh đốt quota: lượt tự tiếp có giao việc mà không việc nào thành công thì đếm; có việc xong / làm bằng tool khác thì về 0.
  const burn = (s.delegCalls ?? 0) > 0 ? (s.delegOk ? 0 : s.turns > 0 ? (s.burnTurns ?? 0) + 1 : (s.burnTurns ?? 0)) : (s.calls ?? 0) > 0 ? 0 : (s.burnTurns ?? 0)
  if (burn >= AFK_BURN_MAX) {
    await setAfk($, false, `${AFK_BURN_MAX} lượt tự tiếp liền giao việc mà không việc nào thành công`)
    return true
  }
  await update($, afk, c => ({ ...c, idleTurns: idle, errCount: 0, burnTurns: burn, delegCalls: 0, delegOk: false }))
  if (await hasRunningNodes($)) {
    // Engine thường gọi lại khi nút xong; phòng khi không: mốc dự phòng 10 phút (afkTick).
    await update($, afk, c => ({ ...c, fallbackAt: now + AFK_FALLBACK_MS, fallbackFrom: now }))
    return true
  }
  await afkContinue($)
  return true
}

/**
 * Nhịp mỗi phút: quá afkMaxHours thì tắt; đang trong lượt thì thôi; hết thời gian chờ thì tự tiếp đúng một lần (afkContinue xoá waitUntil);
 * tới mốc dự phòng mà phiên rảnh: còn subagent thật chạy thì gia hạn (tối đa 60 phút từ lần đặt), không thì tự tiếp.
 */
async function afkTick($: Api): Promise<void> {
  const s = await read($, afk)
  if (!s.on) return
  const now = await $.clock.now()
  if (CFG.afkMaxMs > 0 && now - s.startedAt > CFG.afkMaxMs) return setAfk($, false, `quá ${CFG.afkMaxMs / 3_600_000} giờ (afkMaxHours)`)
  if (s.inTurn) {
    // Cờ kẹt: im quá AFK_STUCK_MS mà không còn nút chạy (worker dài còn chạy thì không đụng) → xoá cờ và tự tiếp.
    if (now - (s.activeAt ?? now) <= AFK_STUCK_MS || (await hasRunningNodes($))) return
    await update($, afk, c => ({ ...c, inTurn: false }))
    return afkContinue($)
  }
  if (s.waitUntil > 0 && now >= s.waitUntil) return afkContinue($)
  const at = s.fallbackAt ?? 0
  if (!(at > 0 && now >= at)) return
  const from = s.fallbackFrom || at - AFK_FALLBACK_MS
  if (now - from < AFK_FALLBACK_MAX_MS && (await hasRunningSubagent($))) {
    const until = Math.min(now + AFK_FALLBACK_MS, from + AFK_FALLBACK_MAX_MS)
    await update($, afk, c => ({ ...c, fallbackAt: until }))
    return
  }
  await afkContinue($)
}

/** Một lần giao việc (giao_viec / Agent) ở phiên chính khi AFK bật: thành công thì xoá đếm phanh đốt quota. */
async function afkCountDeleg($: Api, ok: boolean): Promise<void> {
  if (!(await read($, afk)).on) return
  const now = await $.clock.now()
  await update($, afk, c => ({ ...c, activeAt: now, delegCalls: (c.delegCalls ?? 0) + 1, ...(ok ? { delegOk: true, burnTurns: 0 } : {}) }))
}

/** Còn subagent thật (Agent) đang chạy: mốc dự phòng được gia hạn. */
async function hasRunningSubagent($: Api): Promise<boolean> {
  const t = await read($, tree)
  return Object.values(t).some(n => n.kind === 'subagent' && n.state === 'run')
}

/** Một lần gọi tool ở phiên chính khi AFK bật (để phanh hai lượt tự tiếp liền không làm gì). */
async function afkCountCall($: Api): Promise<void> {
  if (!(await read($, afk)).on) return
  const now = await $.clock.now()
  await update($, afk, c => ({ ...c, activeAt: now, calls: (c.calls ?? 0) + 1 }))
}

export const register: Register = (on, options) => {
  CFG = readCfg(options)

  on('session.start', async ($, e, next) => {
    if (await isWorker($)) return next(e)
    await $.command.register({ name: P, description: 'Điều phối: /conductor panel | status | on | off | afk [on|off] | mau | clear | don | update | reload' })
    await $.tool.register({
      name: TOOL,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          viec: { type: 'string', description: 'Brief đầy đủ cho worker, đủ 4 mục Mục tiêu / Xong khi / Không được đụng / Cách kiểm tra (kèm file liên quan); khi tiep_phien: chỉ dẫn làm tiếp.' },
          loai: {
            type: 'string',
            enum: ['lam', 'review', 'tra-cuu', 'y-kien'],
            description:
              "lam (mặc định): làm việc, cho_sua quyết định có sửa file. review: kiểm git diff, luôn chỉ đọc, mức mặc định theo rủi ro của code vừa sửa. tra-cuu: tìm code / đọc tài liệu, chỉ đọc, mặc định nhe. y-kien: ý kiến thứ hai, chỉ đọc, mặc định kho.",
          },
          muc: { type: 'string', enum: ['nhe', 'thuong', 'kho'], description: 'nhe=haiku, thuong=sonnet, kho=opus. Bỏ trống: lam → thuong; review → theo rủi ro (cao → kho, còn lại → thuong); tra-cuu → nhe; y-kien → kho.' },
          cho_sua: { type: 'boolean', description: "Chỉ với loai='lam': true cho worker sửa file; mặc định false (chỉ đọc: tắt Edit/Write, vẫn chạy được lệnh, build, test). Mọi worker chạy --permission-mode auto (cấu hình workerPermission). Bị bỏ qua với review / tra-cuu / y-kien." },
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
      description: `Ghi nhớ câu hỏi chờ người dùng (khối VIỆC CHỜ của pane; người dùng cũng tự bấm ✓ để đánh dấu xong). KHÔNG dùng thay AskUserQuestion: chỉ dùng khi AskUserQuestion không dùng được, hoặc người dùng bỏ qua / hoãn câu hỏi. ${QUESTION_RULE} Trả về các câu còn mở kèm id.`,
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
    await $.tool.register({
      name: TOOL_AFK,
      description: `Chỉ dùng khi chế độ AFK đang bật và đã hết việc làm được: tắt AFK, rồi nhận lời dặn viết báo cáo và đưa các câu hỏi còn chờ lên AskUserQuestion.`,
      inputSchema: {
        type: 'object',
        properties: { tom_tat: { type: 'string', description: 'Tóm tắt ngắn: đã xong gì, phần chưa làm.' } },
        required: ['tom_tat'],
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
    // Reload / mở lại: lượt cũ (nếu có) đã bị cắt, không còn turn.complete nào tắt cờ.
    await quiet(update($, afk, c => (c.inTurn ? { ...c, inTurn: false } : c)))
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
          await afkTick($) // AFK giữ qua reload: hẹn giờ đăng ký lại ở đây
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
    if (!e.agentId) {
      // AFK: người dùng vắng thì phiên chính không hỏi được; mọi lần gọi tool được đếm (phanh lượt rỗi).
      if (e.tool === ASK_TOOL && (await read($, afk)).on) return { deny: AFK_ASK_DENY }
      await quiet(afkCountCall($))
    }
    if (e.tool === 'Agent' || e.tool === TOOL_FULL) {
      // Subagent: chèn SUB_RULES vào đầu prompt (system prompt không phân biệt được phiên chính / subagent).
      const sent = e.tool === 'Agent' && (await read($, enabled)) ? withSubRules(e) : e
      const isReviewer = e.tool === 'Agent' && /reviewer$/.test(String((e as { subagent_type?: unknown }).subagent_type ?? ''))
      const mark = isReviewer ? await startReview($) : 0
      const res = await next(sent)
      const failed = res.deny !== undefined || !!res.isError
      if (e.tool === 'Agent') {
        // Agent xong mà subagent chưa có turn.complete (vd bị từ chối): đóng nút theo lời gọi.
        const n = e.tool_use_id ? await nodeByToolUse($, e.tool_use_id).catch(() => undefined) : undefined
        if (n && n.state === 'run') await quiet(endNode($, n.id, failed ? 'err' : 'ok'))
        if (isReviewer && !failed) {
          // Chỉ tính xong khi chắc: kết quả 'completed', hoặc lượt của subagent đã kết thúc. Chạy nền ('async_launched') hay dạng lạ
          // thì chờ turn.complete của nó; không biết là subagent nào (vd 'remote_launched') thì vẫn chưa review.
          const r = (res as { result?: unknown }).result as { status?: unknown; agentId?: unknown } | undefined
          const id = typeof r?.agentId === 'string' ? r.agentId : n?.id
          if (r?.status === 'completed' || n?.state === 'ok') await finishReview($, mark)
          else if (id) reviewMarks.set(id, mark)
        }
      }
      if (!e.agentId) {
        // Phanh đốt quota: giao_viec chỉ tính thành công khi dòng đầu báo "xong" (từ chối / lỗi / treo đều không).
        const r = res as { result?: unknown; text?: unknown }
        const done = e.tool === 'Agent' || [r.text, r.result].some(b => typeof b === 'string' && /\[conductor\] [^\n]* · xong · /.test(b)) || /\[conductor\] [^\n]* · xong · /.test(JSON.stringify(r.result ?? ''))
        await quiet(afkCountDeleg($, !failed && done))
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
        const change = changeOf(e.tool, e)
        const ctx = await pathCtx($)
        // Chỉ sửa tài liệu / file tạm / memory thì không cần review; không rõ đường dẫn → coi là code.
        if (!isAllowedPath(change.path, ctx)) await recordChanges($, [change], ctx.cwd)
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
      onTemplate: surface => void templateButton($, surface).catch(() => undefined),
      onAfk: () =>
        void (async () => {
          const willOn = !(await read($, afk)).on
          if (willOn && !(await read($, enabled))) return notify($, 'Điều phối đang tắt: /conductor on rồi mới bật AFK.')
          await setAfk($, willOn, willOn ? '' : 'người dùng tắt')
        })().catch(() => undefined),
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
    if (!EDIT_TOOLS.has(e.tool) || !(await blocksEdit($, e.tool, e.agentId, editPath((e as { input?: unknown }).input)))) return next(e)
    return { decision: 'deny' as const, reason: EDIT_DENY }
  })
  on('tool.call', { tool: 'Edit' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId, editPath(e))) ? { deny: EDIT_DENY } : next(e)))
  on('tool.call', { tool: 'Write' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId, editPath(e))) ? { deny: EDIT_DENY } : next(e)))
  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => ((await blocksEdit($, e.tool, e.agentId, editPath(e))) ? { deny: EDIT_DENY } : next(e)))

  // Phiên chính không được ghi nội dung vào file code qua Bash (chuyển hướng, tee, sed -i, Set-Content…, git apply, patch): giao bằng giao_viec.
  // rm / mv / cp / mkdir / git commit… không chặn ở đây (hệ thống quyền của Claude Code đã xét). Ghi vào thư mục tạm / memory / tài liệu được phép.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId || (await isWorker($)) || !(await read($, enabled))) return next(e)
    const deny = shellWriteDeny(bashWriteTargets(e.command, await pathCtx($)))
    return deny ? { deny } : next(e)
  })
  // Cùng chốt cho tool PowerShell (cú pháp PowerShell: backtick thoát, \ là chữ thường).
  on('tool.call', { tool: 'PowerShell' }, async ($, e, next) => {
    if (e.agentId || (await isWorker($)) || !(await read($, enabled))) return next(e)
    const command = String((e as { command?: unknown }).command ?? '')
    const deny = shellWriteDeny(bashWriteTargets(command, await pathCtx($), 'powershell'))
    return deny ? { deny } : next(e)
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

  // AFK bật: nối AFK_RULES (dạng context, sau tin nhắn) vào tin nhắn người dùng gõ ở phiên chính. Không đụng lệnh /,
  // lời nhắc của plugin (kể cả lời nhắc tự tiếp), thông báo việc nền; không đổi system prompt (giữ prompt cache).
  on('prompt.submit', async ($, e, next) => {
    const kind = (e.origin as { kind?: unknown } | undefined)?.kind
    if (await isWorker($)) return next(e)
    // Mọi nguồn (người gõ, lời nhắc plugin, việc nền) mở một lượt của phiên chính: nhịp phút không tự tiếp chồng lên.
    // Lệnh / chạy cục bộ, không mở lượt mô hình nên không bật (bật thì không có turn.complete để tắt).
    const s0 = e.command ? undefined : await read($, afk)
    const opened = s0?.on === true
    const wasInTurn = s0?.inTurn === true
    if (opened) {
      const now = await $.clock.now()
      await quiet(update($, afk, c => ({ ...c, inTurn: true, activeAt: now, fallbackAt: 0, fallbackFrom: 0 })))
    }
    // Lời nhắc không vào được (next ném lỗi / trả drop): không có lượt nào để turn.complete tắt cờ → trả về giá trị cũ.
    const rollback = async () => {
      if (!opened) return
      const now = await $.clock.now()
      await quiet(update($, afk, c => ({ ...c, inTurn: wasInTurn, ...(!wasInTurn && c.on ? { fallbackAt: now + AFK_FALLBACK_MS, fallbackFrom: now } : {}) })))
    }
    let arg = e
    if (!e.command && (kind === 'composer' || kind === 'bridge') && (await read($, afk)).on) {
      await quiet(update($, afk, c => ({ ...c, rulesSent: true, finishRefused: false }))) // yêu cầu mới: afk_xong lại phải rà TodoWrite
      arg = { ...e, context: [...(e.context ?? []), AFK_RULES] }
    }
    try {
      const res = await next(arg)
      if (res.drop !== undefined) await rollback()
      return res
    } catch (err) {
      await rollback()
      throw err
    }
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
      const mark = reviewMarks.get(e.agentId)
      if (end && mark !== undefined) {
        reviewMarks.delete(e.agentId)
        if (end === 'ok') await finishReview($, mark)
      }
      return res
    }
    // AFK bật: tự tiếp (gộp nhắc review vào cùng một lời nhắc), chờ quota / thử lại sau lỗi, hoặc phanh.
    const ev = e as { reason?: unknown; isAborted?: unknown }
    const aborted = ev.isAborted === true || ev.reason === 'aborted'
    await quiet(update($, afk, c => (c.inTurn ? { ...c, inTurn: false } : c)))
    if (await afkOnTurn($, ev.reason, aborted).catch(() => false)) return res
    if (e.reason !== 'answer') return res
    if (!(await read($, enabled)) || !(await isDirty($))) {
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
    // AFK bật: lời nhắc tự tiếp đã gộp nhắc review, không chặn thêm.
    if (e.stop_hook_active || !(await read($, enabled)) || !(await isDirty($)) || (await read($, afk)).on) return next(e)
    return {
      block: `[${P}] Có code đã sửa (rủi ro thường / cao) nhưng chưa review. Giao ${TOOL} loai='review' (bỏ trống muc: mức tự theo rủi ro) kiểm diff trước khi kết thúc; không giao được thì hỏi người dùng bằng AskUserQuestion (đáp án: chờ tới giờ đặt lại, dùng subagent conductor:reviewer, đổi tài khoản), hay người dùng gõ /conductor off.`,
    }
  })

  // Số quota Claude Code đang hiển thị (tài khoản đang đăng nhập): ghi vào quota chung, không gọi thêm API.
  // Worker và subagent không ghi (worker đã có rate_limit_event, ghi đúng tài khoản của nó).
  on('session.measure', { changed: 'rateLimits' }, async ($, e, next) => {
    const res = await next(e)
    if (!e.changed?.includes('rateLimits') || (e as { agentId?: unknown }).agentId || (await isWorker($))) return res
    const live = parseMeasure(e.rateLimits)
    if (live) await recordLive($, live, (list, now) => measureTarget(list, live, now))
    return res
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

    // review / tra-cuu / y-kien luôn chỉ đọc (bỏ qua cho_sua); muc bỏ trống thì mặc định theo loai (review: theo rủi ro đã cộng dồn).
    // Làm tiếp mà không truyền loai thì giữ loai của việc cũ (làm tiếp một review vẫn chỉ đọc). Phải tính sau khi giữ chỗ.
    const asKind = (v: unknown): JobKind | undefined => (v === 'review' || v === 'tra-cuu' || v === 'y-kien' || v === 'lam' ? v : undefined)
    const loai: JobKind = asKind(input.loai) ?? asKind(prior?.loai) ?? 'lam'
    const canEdit = loai === 'lam' && !!input.cho_sua
    const muc =
      input.muc && MUC_LEVELS.has(input.muc)
        ? input.muc
        : loai === 'review'
          ? reviewMuc(totalRisk(await read($, risk), CFG.lightMaxLines))
          : DEFAULT_MUC[loai]
    const model = CFG.model[muc] ?? 'sonnet'
    const prefix = loai === 'review' ? REVIEW_PREFIX : loai === 'tra-cuu' ? LOOKUP_PREFIX : loai === 'y-kien' ? OPINION_PREFIX : canEdit ? '' : READONLY_PREFIX
    // Làm tiếp phiên cũ thì phiên đó đã có lời dặn gốc: chỉ gửi chỉ dẫn làm tiếp.
    const prompt = prefix && !input.tiep_phien ? `${prefix}\n\n${loai === 'review' ? 'Ghi chú của điều phối:\n' : ''}${input.viec}` : input.viec

    const err = await refreshAccounts($) // dùng bản quota chung; chỉ đọc khi quá TTL và không đang lùi
    if (err) {
      await release()
      if ((await read($, afk)).on) {
        const until = (await $.clock.now()) + AFK_QUOTA_WAIT_MS
        await update($, afk, c => ({ ...c, waitUntil: until }))
        return text(`Không giao được: không đọc được quota từ cswap (${err}). [AFK] Người dùng đang vắng: KHÔNG hỏi. Tự làm phần làm được bằng subagent nếu tài khoản điều phối còn quota; không thì kết thúc lượt, plugin sẽ tự gọi tiếp lúc ${fmtHm(until)}.`)
      }
      return text(`Không giao được: không đọc được quota từ cswap (${err}). KHÔNG tự chuyển sang subagent: hỏi người dùng bằng AskUserQuestion (đáp án: "Thử lại sau ít phút" (Khuyên dùng), "Dùng subagent trên tài khoản điều phối", "Đổi tài khoản") trừ khi họ đã đồng ý trong hội thoại này.`)
    }
    const prio = await readPrio($)
    let picked = pickAccount(await read($, accounts), input.tai_khoan, prio, await $.clock.now())
    if (!picked.account && picked.quota) {
      // Trước khi từ chối vì quota: đọc lại cswap đúng một lần (bỏ TTL, vẫn tôn trọng lùi / khoá / 60 giây từ lần thử gần nhất), rồi chọn lại.
      await refreshAccounts($, true, { silent: true, fresh: false })
      picked = pickAccount(await read($, accounts), input.tai_khoan, prio, await $.clock.now())
    }
    const { account, why } = picked
    if (!account) {
      await release()
      const now = await $.clock.now()
      if ((await read($, afk)).on) {
        // AFK: không hỏi người dùng; đặt giờ tự tiếp = giờ dùng lại được sớm nhất + 1 phút (chưa biết thì 30 phút).
        const until = picked.waitUntil !== undefined ? picked.waitUntil + 60_000 : now + AFK_QUOTA_WAIT_MS
        await update($, afk, c => ({ ...c, waitUntil: until }))
        return text(
          [
            `Không giao được: ${why}.`,
            ...(await read($, accounts)).map(a => accountLine(a, prio, now)),
            '',
            `[AFK] Người dùng đang vắng: KHÔNG hỏi. Tài khoản điều phối còn quota thì tự làm phần làm được bằng subagent (conductor:coder / batch / reviewer / search); không thì kết thúc lượt, plugin sẽ tự gọi tiếp lúc ${fmtWhen(until, now)}.`,
          ].join('\n'),
        )
      }
      return text(refusalText(picked, await read($, accounts), prio, now))
    }

    const argv = ['cswap', 'run', String(account.number), '--', '-p', '--model', model, '--output-format', 'stream-json', '--verbose']
    if (CFG.workerPermission === 'auto') {
      // Mọi worker chạy auto (bộ kiểm an toàn và deny rule của người dùng vẫn hiệu lực). Chỉ đọc thì tắt tool sửa file;
      // --disallowedTools nhận nhiều giá trị nên đặt ngay trước một cờ khác (prompt đi qua stdin, không có tham số vị trí).
      if (!canEdit) argv.push('--disallowedTools', 'Edit,Write,NotebookEdit', ...READONLY_DENY_BASH)
      argv.push('--permission-mode', 'auto')
    } else if (canEdit) argv.push('--permission-mode', 'acceptEdits') // hành vi cũ
    const baseArgv = [...argv] // vòng sửa lỗi kiểm tra: cùng tài khoản, cùng model, --resume phiên của worker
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
      // Rủi ro của việc cho_sua: gom lời gọi sửa file và đích ghi của lệnh, cộng với file đổi nội dung theo git (chụp trước / sau).
      // Làm tiếp việc dở: phần đã sửa ở lượt trước có thể chưa được tính → không chụp mốc, tức là không xác định được.
      const ctx = canEdit ? await pathCtx($) : {}
      const gitBefore = canEdit && !input.tiep_phien ? await takeSnapshot($) : undefined
      const pending = new Map<string, RiskChange[]>()
      const edits: RiskChange[] = []
      const commands: RiskChange[] = []
      // Làm tiếp review bị ngắt: giữ mốc của lần bắt đầu; mất mốc (đã nạp lại plugin) thì 0 = không xoá gì. Review trước đã xong (`prior` là
      // trạng thái trước khi giữ chỗ) hoặc review mới: lấy mốc mới.
      const oldMark = loai === 'review' && input.tiep_phien && prior?.state !== 'ok' ? (reviewMarks.get(input.tiep_phien) ?? 0) : undefined
      const mark = oldMark ?? (loai === 'review' ? await startReview($) : 0)
      const isMarkLost = oldMark !== undefined && !reviewMarks.has(input.tiep_phien ?? '')
      const hooks: StepHooks = {
        start: async (id, tool, label, toolInput) => {
          if (EDIT_TOOLS.has(tool)) pending.set(id, [changeOf(tool, toolInput)])
          else if (tool === 'Bash' || tool === 'PowerShell') {
            const targets = bashWriteTargets(String(toolInput.command ?? ''), ctx, tool === 'PowerShell' ? 'powershell' : 'bash')
            commands.push(...targets.map(path => ({ path }))) // tính ngay cả khi lệnh báo lỗi: có thể đã ghi xong rồi mới lỗi
          }
          await quiet(addStep($, nodeId, { id, tool, label, state: 'run' }))
          jobSteps++
          jobRecent = [...jobRecent, `${tool} ${label}`.trim().slice(0, 80)].slice(-5)
          const now = await $.clock.now()
          if (now - lastBeat < THROTTLE_MS) return // ghi tiến độ cách nhau ≥ 15 giây
          lastBeat = now
          const patch = { beatAt: now, stepCount: jobSteps, lastSteps: jobRecent }
          await journal($, jobs => patchLive(jobs, jobId, patch))
        },
        end: (id, isError) => {
          if (!isError) edits.push(...(pending.get(id) ?? []))
          pending.delete(id)
          return quiet(endStep($, nodeId, id, isError ? 'err' : 'ok'))
        },
        // Có session_id là ghi NGAY (không đợi worker xong, không theo nhịp 15 giây): mất cái này là không làm tiếp được.
        session: async id => {
          const now = await $.clock.now()
          lastBeat = now
          await journal($, jobs => patchLive(jobs, jobId, { workerSession: id, beatAt: now }))
        },
        // Quota trực tiếp của đúng tài khoản worker đang chạy.
        rateLimit: live => recordLive($, live, () => account.number),
      }
      const label = `${model}@${account.number}`
      let w = await runWorker($, argv, prompt, label, hooks)
      let delta: GitDelta | undefined = canEdit ? await changesSince($, gitBefore) : undefined
      // Tự kiểm tra: chỉ việc cho_sua xong bình thường; lỗi thật thì trả đúng worker đó sửa, tối đa MAX_FIX_ROUNDS vòng.
      let checkText = ''
      let isCheckFailed = false
      if (canEdit && w.how === 'xong' && CFG.autoCheck) {
        const cfg = await readChecks($)
        const original = w.result // tóm tắt gốc của worker luôn đứng đầu; vòng sửa nối phía sau
        const fixNotes: string[] = []
        let rounds = 0
        let steps = w.steps
        let cost = w.cost
        const stepIds = new Map<CheckResult['check'], string>()
        for (;;) {
          const touched = changedRepos(delta, edits, cfg.repos, ctx.cwd)
          const missing = touched.filter(r => !repoConfig(cfg.repos, r.root)).map(r => repoName(r.root))
          const notes = cfg.error ? [`Kiểm tra: ${cfg.error} — không tự kiểm tra.`] : missing.length ? [`Kiểm tra: chưa khai cho repo ${missing.join(', ')} (${CHECKS_FILE}).`] : []
          const plan = touched.flatMap(r => {
            const rc = repoConfig(cfg.repos, r.root)
            const checks = rc ? pickChecks(rc.checks, r.files) : []
            return rc && checks.length ? [{ root: rc.path, checks }] : []
          })
          if (!plan.length) {
            checkText = notes.join('\n')
            break
          }
          const results = (
            await Promise.all(
              plan.map(p =>
                runChecks(
                  $,
                  p.root,
                  p.checks,
                  startedAt + CFG.hardMs,
                  async c => {
                    const id = `chk-${++stepSeq}`
                    stepIds.set(c, id)
                    await quiet(addStep($, nodeId, { id, tool: 'Kiểm tra', label: c.name, state: 'run' }))
                    await refreshStatus($, ` · ${label}: đang kiểm tra ${c.name}`)
                  },
                  r => quiet(endStep($, nodeId, stepIds.get(r.check) ?? '', r.how === 'dat' ? 'ok' : 'err')),
                ),
              ),
            )
          ).flat()
          const fails = results.filter(r => r.how === 'loi')
          const now = await $.clock.now()
          const left = CFG.hardMs - (now - startedAt)
          // Việc cho_sua khác đang chạy ở thư mục lồng với repo lỗi (hoặc không rõ thư mục): chỉ báo, không tự trả worker sửa.
          const isBusy =
            fails.length > 0 &&
            (await readJobs($).catch(() => [] as ConductorJob[])).some(
              j => j.id !== jobId && j.state === 'run' && j.choSua && now - j.beatAt < STALE_MS && (!j.cwd || plan.some(p => isNested(j.cwd, p.root))),
            )
          const stopWhy = isBusy
            ? 'có việc khác đang sửa cùng repo, không tự trả worker sửa'
            : !w.sessionId
              ? 'không có session_id để trả worker sửa'
              : left < MIN_FIX_MS
                ? 'hết trần thời gian của việc'
                : ''
          if (!fails.length || rounds >= MAX_FIX_ROUNDS || stopWhy) {
            isCheckFailed = fails.length > 0
            checkText = [checkLine(results, rounds, fails.length ? stopWhy : ''), ...notes].join('\n')
            break
          }
          rounds++
          const fixed = await runWorker($, [...baseArgv, '--resume', w.sessionId ?? ''], fixPrompt(fails), label, hooks, left)
          steps += fixed.steps
          if (fixed.cost !== undefined) cost = (cost ?? 0) + fixed.cost
          fixNotes.push(`Vòng sửa ${rounds}: ${fixed.result ?? '(worker không trả kết quả cuối)'}`)
          const result = [original ?? '(worker không trả kết quả cuối)', ...fixNotes].join('\n\n')
          w = { ...fixed, result, sessionId: fixed.sessionId ?? w.sessionId, steps, ...(cost !== undefined ? { cost } : {}) }
          delta = await changesSince($, gitBefore)
          if (w.how !== 'xong') {
            // Vòng sửa treo / lỗi: xử lý như worker treo / lỗi (phần dưới), kiểm tra coi là chưa đạt.
            isCheckFailed = true
            checkText = `Kiểm tra: CHƯA ĐẠT — vòng sửa ${rounds} không xong → việc CHƯA được báo xong.`
            break
          }
        }
        await refreshStatus($)
      }
      const ended = w.how === 'xong' && !isCheckFailed ? 'ok' : w.how === 'xong' || w.how === 'loi' ? 'err' : 'hang' // kiểm tra CHƯA ĐẠT: không hiện như xong sạch
      await quiet(endNode($, nodeId, ended, w.cost))
      const gitStatus = await gitLines($)
      const endedAt = await $.clock.now()
      const fin: Partial<ConductorJob> = {
        state: ended,
        beatAt: endedAt,
        endedAt,
        stepCount: (prior?.stepCount ?? 0) + w.steps,
        lastSteps: jobRecent,
        changed: changedPaths(gitStatus),
      }
      if (w.sessionId) fin.workerSession = w.sessionId
      // Kiểm tra CHƯA ĐẠT: dòng "Kiểm tra: …" rút gọn (không kèm đuôi output) đứng sau tóm tắt gốc, tóm tắt gốc cắt ngắn để chừa chỗ.
      const brief = isCheckFailed ? (checkText.split('\n')[0] ?? '').slice(0, 250) : ''
      if (w.result || brief) fin.result = brief ? `${(w.result ?? '').slice(0, 600 - brief.length - 1)}\n${brief}` : (w.result ?? '').slice(0, 600)
      if (w.cost !== undefined) fin.cost = w.cost
      pendingFinal = fin
      isJobDone = await journal($, jobs => patchJobs(jobs, jobId, fin)) // chỉ true khi thật sự đã ghi; false thì `finally` ghi lại một lần
      let riskNow: RiskState | undefined
      if (canEdit) {
        edits.push(...[...pending.values()].flat().map(c => ({ path: c.path }))) // bị ngắt giữa lời gọi: không biết đã ghi chưa
        const changes = workerChanges(edits, commands, delta, ctx)
        // Việc bị ngắt / lỗi thì phần sửa đang dở: không tin số dòng, từ mức thường trở lên.
        riskNow = await recordChanges($, w.how === 'xong' ? changes : changes.map(({ lines, ...c }) => (void lines, c)), ctx.cwd)
      }
      if (loai === 'review') {
        if (w.how === 'xong') {
          await finishReview($, mark)
          reviewMarks.delete(input.tiep_phien ?? w.sessionId ?? '')
        } else if (w.sessionId && !isMarkLost) reviewMarks.set(w.sessionId, mark)
      }
      const state = {
        xong: 'xong',
        treo: `bị ngắt vì không có hoạt động ${CFG.idleMs / 60_000} phút (treo)`,
        tran: `bị ngắt vì vượt trần ${CFG.hardMs / 60_000} phút`,
        loi: `lỗi (exit ${w.code ?? '?'})`,
      }[w.how]
      const lines = [
        `[${P}] ${loai !== 'lam' ? `${loai} · ` : ''}${model} · ${why} · ${state} · ${w.steps} bước${w.cost !== undefined ? ` · ước tính ${w.cost.toFixed(2)} USD` : ''}`,
        `session_id: ${w.sessionId ?? '(không có)'} · tai_khoan: ${account.number}`,
        ...(riskNow ? [riskLine(riskNow, w.how === 'xong' && !isCheckFailed)] : []),
        ...(checkText ? [checkText] : []),
        ...(isMarkLost ? ['Không tính là đã review (mất mốc bắt đầu của review cũ), hãy mở review mới (không truyền tiep_phien).'] : []),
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

  // AFK xong: tắt AFK, dặn viết báo cáo và đưa câu hỏi còn chờ lên AskUserQuestion.
  on('tool.call', { tool: TOOL_AFK_FULL }, async ($, e) => {
    if (e.agentId) return { result: `Chỉ phiên điều phối dùng ${TOOL_AFK}.` }
    if (!(await read($, afk)).on) return { result: `AFK đang không bật, không có gì để tắt. Báo kết quả cho người dùng như bình thường.` }
    const left = (await read($, todos)).filter(t => t.status !== 'completed')
    if (left.length && !(await read($, afk)).finishRefused) {
      await update($, afk, c => ({ ...c, finishRefused: true }))
      return {
        result: [
          `Chưa tắt AFK: TodoWrite còn ${left.length} mục chưa xong.`,
          ...left.map(t => `- ${t.content}`),
          `Phần nào làm được thì làm tiếp ngay (chỗ cần chốt mà dễ đảo ngược: chọn giả định hợp lý và ghi lại). Phần kẹt thật thì ghi lý do bằng ${TOOL_ASK} rồi gọi lại ${TOOL_AFK}.`,
        ].join('\n'),
      }
    }
    await setAfk($, false, 'đã xong việc làm được')
    const open = await read($, questions)
    const qs = open.length
      ? [`Câu hỏi còn chờ (${open.length}):`, ...open.map(q => `- ${q.id}: ${q.text}`)]
      : ['Không có câu hỏi nào còn chờ.']
    return {
      result: [
        'Đã tắt AFK (người dùng sắp quay lại).',
        'Viết báo cáo ngắn: đã xong gì; kiểm tra thế nào (lệnh, kết quả); các giả định đã tự chọn và lý do; phần chưa làm và lý do.',
        `Rồi đưa các câu hỏi còn chờ lên AskUserQuestion (tối đa 4 câu một lần, mỗi câu 2–4 đáp án, khuyên dùng đứng đầu); câu nào đã được trả lời thì đóng bằng ${TOOL_ASK} xong=[id].`,
        ...qs,
      ].join('\n'),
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
    if (arg === 'mau') {
      const how = await fillTemplate($)
      if (how === 'dien') return { text: 'Đã điền mẫu việc vào ô nhập (chưa gửi): điền nội dung rồi bấm Enter.' }
      if (how === 'co-roi') return { text: 'Ô nhập đã có mẫu việc.' }
      return { text: `Không điền được ô nhập ở giao diện này. Chép mẫu dưới đây:\n${BRIEF_TEMPLATE}` }
    }
    const reloadArg = /^reload(\s+(ngay|now))?$/.exec(arg)
    if (reloadArg) {
      // viaHook: chạy sau khi hook trả về (lệnh xếp hàng đợi phiên rảnh, mà lệnh này đang chạy)
      const n = await guardedReload($, RELOAD_FAIL, { force: !!reloadArg[1], viaHook: true })
      return { text: n > 0 ? `Còn ${n} việc đang chạy, reload sẽ dừng chúng. Gõ /conductor reload ngay để vẫn reload.` : 'Đang nạp lại plugin…' }
    }
    const afkArg = /^afk(?:\s+(on|off|bat|tat))?$/.exec(arg)
    if (afkArg) {
      const want = afkArg[1] ? afkArg[1] === 'on' || afkArg[1] === 'bat' : !(await read($, afk)).on
      if (want && !(await read($, enabled))) return { text: 'Điều phối đang tắt: bật lại bằng /conductor on rồi mới bật AFK.' }
      await setAfk($, want, want ? '' : 'người dùng tắt')
      return {
        text: want
          ? `AFK: BẬT. Giao việc rồi có thể rời máy (máy không được ngủ, cửa sổ phải mở). Tự dừng sau ${CFG.afkMaxMs / 3_600_000} giờ, khi bấm Stop, hoặc hai lượt liền không làm gì.`
          : 'AFK: TẮT.',
      }
    }
    if (arg === 'on' || arg === 'off') {
      await update($, enabled, () => arg === 'on')
      if (arg === 'off') {
        await update($, risk, s => ({ ...s, parts: [] }))
        await setAfk($, false, 'tắt điều phối (/conductor off)')
      }
      $.ui.invalidate('tool.offer')
      await refreshStatus($)
      return { text: `Điều phối: ${arg === 'on' ? 'BẬT' : 'TẮT'}. Danh sách tool của phiên chính đổi từ phiên/nén context kế tiếp.` }
    }
    const [en, d, n] = [await read($, enabled), await isDirty($), await read($, running)]
    const err = await refreshAccounts($)
    const prio = await readPrio($)
    const levelText = (num: number) => (prio[num] === 'uu-tien' ? ' · ưu tiên' : prio[num] === 'khong-dung' ? ' · không dùng' : '')
    const nowMs = await $.clock.now().catch(() => Date.now())
    let quota = (await read($, accounts))
      .map(raw => effective(raw, nowMs)) // cửa sổ đã qua giờ đặt lại tính 0%
      .map(a => {
        const resets = [a.h5Reset ? `5 giờ đặt lại ${fmtIso(a.h5Reset, nowMs)}` : '', a.d7Reset ? `7 ngày đặt lại ${fmtIso(a.d7Reset, nowMs)}` : ''].filter(Boolean).join(', ')
        return `- ${named(a.number, a.email).replace(/^t/, 'T')}${a.active ? ' · đang đăng nhập' : ''}${levelText(a.number)}: ${
          (a.status === 'ok' || a.status === 'unavailable') && a.hasUsage
            ? `5 giờ ${a.h5 ?? '?'}%, 7 ngày ${a.d7 ?? '?'}%${resets ? ` (${resets})` : ''}`
            : `không dùng được (${a.status})`
        }`
      })
      .join('\n')
    if (err) quota = `Không đọc được cswap: ${err}${quota ? `\n(số liệu cũ)\n${quota}` : ''}`
    const retryAt = await read($, quotaRetryAt)
    if (retryAt > (await $.clock.now().catch(() => 0))) quota += `${quota ? '\n' : ''}(dữ liệu cũ · thử lại ${fmtHm(retryAt)})`
    return { text: `Điều phối: ${en ? 'BẬT' : 'TẮT'} · chưa review: ${d ? 'có' : 'không'} · việc cswap đang chạy: ${n}\n${quota}` }
  })
}
