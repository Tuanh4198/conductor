/** Một bước (một lần gọi tool) của một nút trong cây. */
export type ConductorStep = {
  id: string
  tool: string
  label: string
  state: 'run' | 'ok' | 'err'
}

/** Mức rủi ro của code đã sửa mà chưa review: '' chưa có, 'nhe' không cần review, 'thuong' / 'cao' phải review. */
export type RiskLevel = '' | 'nhe' | 'thuong' | 'cao'

/** Rủi ro cộng dồn của một loạt thay đổi (mức chỉ tăng). */
export type RiskState = {
  level: RiskLevel
  /** Tổng số dòng đổi biết được. */
  lines: number
  /** File code đã đổi (giữ có giới hạn, đủ để biết đã quá số file của mức nhẹ). */
  files: string[]
  /** Lý do của mức hiện tại (file nhạy cảm, số dòng…). */
  reason: string
}

/**
 * Sổ rủi ro chưa review. `seq` tăng mỗi lần ghi nhận; `mark` là `seq` lúc review gần nhất bắt đầu.
 * Mỗi phần giữ `seq` của lần ghi cuối; review xong chỉ xoá các phần có `seq` không quá mốc của nó.
 */
export type RiskLog = { seq: number; mark: number; parts: { seq: number; risk: RiskState }[] }

/** Loại việc của `giao_viec`: lam (mặc định, có thể sửa file), review / tra-cuu / y-kien (luôn chỉ đọc). */
export type JobKind = 'lam' | 'review' | 'tra-cuu' | 'y-kien'

/** Một nút của cây điều phối: phiên chính, subagent, hoặc worker CLI qua cswap. */
export type ConductorNode = {
  id: string
  /** id nút cha; nút gốc là 'main' với parent 'main'. */
  parent: string
  kind: 'main' | 'subagent' | 'cli'
  title: string
  model: string
  /** Tài khoản cswap (worker CLI). */
  account?: number
  /** Loại subagent (conductor:coder, Explore…). */
  agentType?: string
  /** Lời gọi Agent / giao_viec sinh ra nút này. */
  toolUseId?: string
  /** Loại việc của worker CLI; chỉ ghi khi khác 'lam'. */
  loai?: JobKind
  state: 'run' | 'ok' | 'err' | 'hang'
  startedAt: number
  endedAt?: number
  /** Các bước gần nhất (giữ có giới hạn). */
  steps: ConductorStep[]
  /** Tổng số bước đã chạy. */
  stepCount: number
  cost?: number
}

/** Một mục trong todo list của phiên điều phối (chép từ input TodoWrite). */
export type ConductorTodo = {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm: string
}

/** Một câu hỏi đang chờ người dùng trả lời (tool `cho_tra_loi`). */
export type ConductorQuestion = {
  /** Mã ngắn: q1, q2… */
  id: string
  text: string
  askedAt: number
}

/** Một tài khoản cswap với quota còn lại (đọc từ `cswap list --json`). */
export type QuotaAccount = {
  number: number
  active: boolean
  /** Email đăng nhập của tài khoản (chỉ để hiển thị trong pane và /conductor status). */
  email?: string
  /** Tên tổ chức (organizationName) nếu có. */
  org?: string
  /** usageStatus của cswap: 'ok', 'relogin_required', … */
  status: string
  /** cswap có trả đối tượng usage (kể cả khi thiếu % từng cửa sổ). */
  hasUsage: boolean
  /** % đã dùng trong cửa sổ 5 giờ / 7 ngày. */
  h5?: number
  d7?: number
  /** Thời điểm đặt lại (ISO). */
  h5Reset?: string
  d7Reset?: string
  /** cswap không làm mới được usage của tài khoản này: lỗi ('http-429', 'timeout'…) hoặc 'stale' (số liệu quá cũ). */
  err?: string
  /** Tài khoản đặt `cswap disable`. */
  disabled?: boolean
  /** Mốc (ms) lúc số liệu h5 / d7 được cswap đo; số cũ giữ lại khi cswap không đọc được chỉ dùng tới 2 giờ. */
  usageAt?: number
  /** Mốc (ms) số đo TRỰC TIẾP của cửa sổ 5 giờ / 7 ngày (rate_limit_event của worker, session.measure); mới hơn số cswap thì giữ. */
  h5At?: number
  d7At?: number
  /** Tuổi (giây) số liệu lúc đọc (chỉ dùng nội bộ khi đọc, không lưu). */
  ageS?: number
  /** Thời điểm (ms) cswap cho thử lại (Retry-After), nếu có. */
  retryAt?: number
}

/**
 * Chế độ AFK của một phiên điều phối (atom theo phiên, không lưu bền sang phiên khác; reload plugin vẫn giữ).
 * Người dùng vắng mặt: điều phối và worker làm liên tục, plugin tự gửi lời nhắc tiếp khi lượt kết thúc.
 */
export type AfkState = {
  on: boolean
  /** Lúc bật (ms). */
  startedAt: number
  /** Số lượt tự tiếp đã gửi. */
  turns: number
  /** Số lượt liền nhau kết thúc mà không gọi tool nào (2 thì phanh). */
  idleTurns: number
  /** Đang chờ (hết quota / thử lại sau lỗi) tới mốc ms này; 0 = không chờ. */
  waitUntil: number
  /** Đã đưa AFK_RULES cho điều phối chưa (qua tin nhắn người dùng hoặc lời nhắc tự tiếp đầu tiên). */
  rulesSent?: boolean
  /** Số lần gọi tool ở phiên chính từ lần tự tiếp gần nhất. */
  calls?: number
  /** Số lần lượt kết thúc vì lỗi liên tiếp (thử lại sau 1, 5, 15 phút rồi tắt). */
  errCount?: number
  /** Lý do tắt gần nhất (hiện mờ trên pane). */
  reason?: string
  /** Phiên chính đang trong một lượt (bật ở prompt.submit, tắt ở turn.complete; session.start đặt về false): nhịp phút không tự tiếp. */
  inTurn?: boolean
  /** Mốc hoạt động gần nhất của phiên chính (ms): đặt inTurn, gọi tool, giao việc. inTurn mà im quá 60 phút và không còn nút chạy thì coi cờ là kẹt. */
  activeAt?: number
  /** Mốc dự phòng (ms) khi lượt kết thúc mà còn nút đang chạy: tới mốc mà phiên rảnh, không có lượt mới thì tự tiếp; 0 = không đặt. */
  fallbackAt?: number
  /** Lúc đặt mốc dự phòng đầu tiên (ms): subagent còn chạy thì gia hạn tối đa 60 phút từ đây. */
  fallbackFrom?: number
  /** Số lượt tự tiếp liền nhau có gọi giao_viec / Agent mà không cái nào thành công (3 thì tắt). */
  burnTurns?: number
  /** Lượt hiện tại: số lần gọi giao_viec / Agent, và đã có cái nào thành công chưa. */
  delegCalls?: number
  delegOk?: boolean
  /** afk_xong đã bị từ chối một lần vì TodoWrite còn mục dở (lần gọi sau thì cho qua); người dùng gửi tin mới thì đặt lại. */
  finishRefused?: boolean
}

/**
 * Mức ưu tiên giao việc của một tài khoản cswap (người dùng bấm trong pane):
 * 'uu-tien' được chọn trước, 'thuong' mặc định, 'khong-dung' không bao giờ tự giao.
 */
export type PrioLevel = 'uu-tien' | 'thuong' | 'khong-dung'

/**
 * Bản đồ số tài khoản → mức ưu tiên, lưu bền qua các phiên bằng `$.store` (khoá `priority`).
 * Chỉ giữ mức khác 'thuong'; thiếu = 'thuong'. (JSON lưu khoá là chuỗi.)
 */
export type PrioMap = Record<number, PrioLevel>

/**
 * Trạng thái một việc đã giao: 'run' đang chạy, 'ok' xong, 'err' lỗi, 'hang' bị ngắt (treo / quá trần),
 * 'gian-doan' bị cắt ngang khi đóng / tải lại cửa sổ, 'bo-qua' người dùng bấm bỏ qua.
 */
export type JobState = 'run' | 'ok' | 'err' | 'hang' | 'gian-doan' | 'bo-qua'

/**
 * Nhật ký một việc `giao_viec`, lưu bền bằng `$.store` (khoá `jobs`, mảng ≤ 60 việc mới nhất, bỏ việc quá 30 ngày)
 * để mở lại hội thoại cũ vẫn biết việc nào đã làm / dở và còn `workerSession` để làm tiếp.
 */
export type ConductorJob = {
  id: string
  /** `$.session.id()` của hội thoại giao việc. */
  convId: string
  /** Thư mục làm việc lúc giao. */
  cwd: string
  title: string
  /** 600 ký tự đầu của brief (`viec`). */
  brief: string
  muc: string
  /** Loại việc; chỉ ghi khi khác 'lam'. */
  loai?: JobKind
  model: string
  /** Số tài khoản cswap. */
  account: number
  email?: string
  choSua: boolean
  /** session_id của worker (có từ dòng system/init); dùng cho `tiep_phien`. */
  workerSession?: string
  state: JobState
  startedAt: number
  /** Lần cuối module còn sống và ghi nhận việc này (nhịp 30 giây). */
  beatAt: number
  endedAt?: number
  /** Lúc người dùng bấm "▶ làm tiếp" (cờ chống mở trùng worker); giao_viec làm tiếp thì xoá. */
  resumeSentAt?: number
  /** Người dùng bấm × ở pane: ẩn khỏi pane nhưng vẫn giữ trong nhật ký (viec_da_giao) để làm tiếp bằng session_id. */
  hidden?: boolean
  stepCount: number
  /** ≤ 5 nhãn bước gần nhất. */
  lastSteps: string[]
  /** ≤ 600 ký tự kết quả cuối của worker. */
  result?: string
  /** ≤ 20 file đã đổi lúc kết thúc. */
  changed?: string[]
  cost?: number
}

declare module 'claude-code' {
  interface PluginState {
    conductor: {
      /** Cơ chế điều phối đang bật. */
      enabled: boolean
      /** Sổ rủi ro của code đã sửa mà chưa review; "chưa review" = rủi ro gộp từ mức thường trở lên. */
      risk: Shaped<RiskLog>
      /** Số việc đang giao qua cswap. */
      running: number
      /** Cây điều phối, theo id nút. */
      tree: Shaped<Record<string, ConductorNode>>
      /** Các thẻ đang mở (mặc định rỗng: mọi thẻ thu gọn). */
      expanded: Shaped<string[]>
      /** Todo list của phiên điều phối (TodoWrite, chỉ phiên chính). */
      todos: Shaped<ConductorTodo[]>
      /** Câu hỏi đang chờ người dùng trả lời (tool cho_tra_loi). */
      questions: Shaped<ConductorQuestion[]>
      /** Số thứ tự câu hỏi đã cấp (id q{n} không dùng lại). */
      questionSeq: Shaped<number>
      /** Khối VIỆC CHỜ đang thu gọn (mặc định false = mở). */
      pendingClosed: Shaped<boolean>
      /** Phiên bản plugin đang cài (từ plugin.json); rỗng = chưa đọc. */
      curVersion: string
      /** Phiên bản mới nhất trên GitHub; rỗng = chưa biết. */
      latestVersion: string
      /** Cập nhật plugin: '' rảnh, 'busy' đang chạy, 'done' xong (cần Reload Window). */
      updatePhase: string
      /** Quota các tài khoản cswap, lần đọc thành công gần nhất. */
      accounts: Shaped<QuotaAccount[]>
      /** Lần đọc quota thành công gần nhất (ms, `$.clock.now()`); 0 = chưa đọc. */
      quotaAt: number
      /** Lỗi của lần đọc quota gần nhất; rỗng nếu không lỗi. */
      quotaErr: string
      /** Đang chạy `cswap list`. */
      quotaBusy: boolean
      /** Quota đang lùi vì cswap lỗi / 429: mốc (ms) được thử lại; 0 = không lùi. */
      quotaRetryAt: number
      /** Chế độ AFK của phiên (mặc định tắt). */
      afk: Shaped<AfkState>
      /** Nhịp vẽ lại để thời gian chạy tăng dần. */
      tick: number
    }
  }
}
