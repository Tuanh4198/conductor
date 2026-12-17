/** Một bước (một lần gọi tool) của một nút trong cây. */
export type ConductorStep = {
  id: string
  tool: string
  label: string
  state: 'run' | 'ok' | 'err'
}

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
  /** Tuổi (giây) số liệu lúc đọc (chỉ dùng nội bộ khi đọc, không lưu). */
  ageS?: number
  /** Thời điểm (ms) cswap cho thử lại (Retry-After), nếu có. */
  retryAt?: number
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
      /** Có code đã sửa mà reviewer chưa kiểm. */
      dirty: boolean
      /** Mức (muc) của lần giao_viec 'lam' có cho_sua gần nhất: mặc định mức của review. Rỗng = chưa có. */
      lastEditMuc: string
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
      /** Nhịp vẽ lại để thời gian chạy tăng dần. */
      tick: number
    }
  }
}
