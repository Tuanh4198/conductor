/** Một bước (một lần gọi tool) của một nút trong cây. */
export type ConductorStep = {
  id: string
  tool: string
  label: string
  state: 'run' | 'ok' | 'err'
}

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
  state: 'run' | 'ok' | 'err' | 'hang'
  startedAt: number
  endedAt?: number
  /** Các bước gần nhất (giữ có giới hạn). */
  steps: ConductorStep[]
  /** Tổng số bước đã chạy. */
  stepCount: number
  cost?: number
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

declare module 'claude-code' {
  interface PluginState {
    conductor: {
      /** Cơ chế điều phối đang bật. */
      enabled: boolean
      /** Có code đã sửa mà reviewer chưa kiểm. */
      dirty: boolean
      /** Số việc đang giao qua cswap. */
      running: number
      /** Cây điều phối, theo id nút. */
      tree: Shaped<Record<string, ConductorNode>>
      /** Các nút đang thu gọn. */
      collapsed: Shaped<string[]>
      /** Quota các tài khoản cswap, lần đọc thành công gần nhất. */
      accounts: Shaped<QuotaAccount[]>
      /** Lần đọc quota thành công gần nhất (ms, `$.clock.now()`); 0 = chưa đọc. */
      quotaAt: number
      /** Lỗi của lần đọc quota gần nhất; rỗng nếu không lỗi. */
      quotaErr: string
      /** Đang chạy `cswap list`. */
      quotaBusy: boolean
      /** Nhịp vẽ lại để thời gian chạy tăng dần. */
      tick: number
    }
  }
}
