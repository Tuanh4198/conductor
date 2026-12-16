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
      /** Dòng quota cswap gần nhất. */
      quota: string
      /** Nhịp vẽ lại để thời gian chạy tăng dần. */
      tick: number
    }
  }
}
