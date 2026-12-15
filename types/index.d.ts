declare module 'claude-code' {
  interface PluginState {
    'conductor': {
      /** Cơ chế điều phối đang bật. */
      enabled: boolean
      /** Có code đã sửa mà reviewer chưa kiểm. */
      dirty: boolean
      /** Số việc đang giao qua cswap. */
      running: number
    }
  }
}

export type ConductorFlag = boolean
