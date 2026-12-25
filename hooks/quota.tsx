import type { QuotaAccount } from '../types'

// ---- Quota trực tiếp (không gọi thêm API) và các hàm thuần dùng chung cho chọn tài khoản / pane / status ----

/** Một cửa sổ quota: % đã dùng (0..100) và giờ đặt lại (ISO). */
export type QuotaWindow = { pct: number; reset?: string }
/** Số đo trực tiếp của một tài khoản: cửa sổ 5 giờ và / hoặc 7 ngày. */
export type LiveQuota = { h5?: QuotaWindow; d7?: QuotaWindow }

const WIN_KEYS = { h5: { pct: 'h5', reset: 'h5Reset', at: 'h5At' }, d7: { pct: 'd7', reset: 'd7Reset', at: 'd7At' } } as const
type WinKey = keyof typeof WIN_KEYS

/** Hai số giờ đặt lại lệch nhau quá chừng này thì coi là đổi (server có thể làm tròn khác nhau vài giây). */
const RESET_SAME_MS = 60_000
/** Ghi lại số trực tiếp không đổi tối đa một lần mỗi chừng này. */
export const LIVE_MIN_GAP_MS = 60_000
/** Giờ đặt lại 7 ngày của số đo khớp một tài khoản khi lệch không quá chừng này. */
const MATCH_RESET_MS = 5 * 60_000

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const asObj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)

/** Tên cửa sổ → khoá; cửa sổ riêng theo model (seven_day_opus, seven_day_sonnet…) và tên lạ thì bỏ qua. */
function winKey(name: unknown): WinKey | undefined {
  if (typeof name !== 'string') return undefined
  const n = name.trim().toLowerCase()
  if (/^(five[_-]?hour|5h)$/.test(n)) return 'h5'
  if (/^(seven[_-]?day|7d)$/.test(n)) return 'd7'
  return undefined
}

/** Giờ đặt lại: giây unix (hoặc ms nếu số quá lớn) hay chuỗi ISO → ISO; không hợp lệ thì undefined. */
function resetIso(v: unknown): string | undefined {
  if (isNum(v) && v > 0) return new Date(v > 1e12 ? v : v * 1000).toISOString()
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  return undefined
}

/** Phân số 0..1 (có thể vượt 1 khi đã quá hạn mức) → % một chữ số thập phân; không hợp lệ thì undefined. */
function fracPct(v: unknown): number | undefined {
  if (!isNum(v) || v < 0 || v > 10) return undefined
  return Math.round(v * 1000) / 10
}

/** Một cửa sổ từ đối tượng có utilization / resetsAt / status. Đã bị từ chối ('rejected') mà thiếu utilization thì coi là 100%. */
function windowOf(o: Record<string, unknown>): QuotaWindow | undefined {
  let pct = fracPct(o.utilization)
  if (pct === undefined && o.status === 'rejected') pct = 100
  if (pct === undefined) return undefined
  const reset = resetIso(o.resetsAt)
  return reset ? { pct, reset } : { pct }
}

/**
 * Dòng stream-json `rate_limit_event` của worker → số đo trực tiếp. `rate_limit_info.unifiedWindows` có thể là object theo tên cửa sổ
 * hoặc mảng (mỗi phần tử tự mang tên); bản CLI cũ chỉ có `rateLimitType` + `utilization` ở mức trên. Không có gì hợp lệ thì undefined.
 */
export function parseRateLimitEvent(line: unknown): LiveQuota | undefined {
  const info = asObj(asObj(line)?.rate_limit_info)
  if (!info) return undefined
  const out: LiveQuota = {}
  const put = (name: unknown, raw: unknown) => {
    const k = winKey(name)
    const o = asObj(raw)
    if (!k || !o || out[k]) return
    const w = windowOf(o)
    if (w) out[k] = w
  }
  const uw = info.unifiedWindows
  if (Array.isArray(uw)) {
    for (const x of uw) {
      const o = asObj(x)
      if (o) put(o.window ?? o.name ?? o.type ?? o.rateLimitType ?? o.kind ?? o.id, o)
    }
  } else if (asObj(uw)) {
    for (const [name, v] of Object.entries(asObj(uw) ?? {})) put(asObj(v)?.window ?? name, v)
  }
  put(info.rateLimitType, info) // trường đơn ở mức trên (bản CLI cũ); cửa sổ đã có từ unifiedWindows thì giữ
  return out.h5 || out.d7 ? out : undefined
}

/** `session.measure` (e.rateLimits: {kind, percentUsed 0..100, resetsAt ISO}[]) → số đo trực tiếp. */
export function parseMeasure(list: unknown): LiveQuota | undefined {
  if (!Array.isArray(list)) return undefined
  const out: LiveQuota = {}
  for (const x of list) {
    const o = asObj(x)
    const k = winKey(o?.kind)
    if (!o || !k || out[k] || !isNum(o.percentUsed) || o.percentUsed < 0) continue
    const reset = resetIso(o.resetsAt)
    out[k] = reset ? { pct: o.percentUsed, reset } : { pct: o.percentUsed }
  }
  return out.h5 || out.d7 ? out : undefined
}

/** Số trực tiếp 100% không kèm giờ đặt lại chỉ có hiệu lực chừng này kể từ lúc đo. */
export const LIVE_FULL_TTL_MS = 15 * 60_000

/** Số trực tiếp (có mốc `at`) 100% mà không biết giờ đặt lại: hết hiệu lực sau LIVE_FULL_TTL_MS. */
const staleFull = (pct: number | undefined, reset: string | undefined, at: number | undefined, now: number): boolean =>
  pct !== undefined && pct >= 100 && !reset && at !== undefined && now - at > LIVE_FULL_TTL_MS

/** % đã dùng thực tế: cửa sổ đã qua giờ đặt lại (<= now) thì coi là 0; số trực tiếp 100% không giờ đặt lại quá 15 phút thì bỏ (undefined). */
export function effPct(pct: number | undefined, reset: string | undefined, now: number, at?: number): number | undefined {
  if (pct === undefined || staleFull(pct, reset, at, now)) return undefined
  const ms = reset ? Date.parse(reset) : NaN
  return Number.isFinite(ms) && ms <= now ? 0 : pct
}

/** Bản sao tài khoản với % đã tính lại theo giờ đặt lại (dùng ở mọi nơi đọc % : chọn tài khoản, pane, /conductor status). */
export function effective(a: QuotaAccount, now: number): QuotaAccount {
  const h5 = effPct(a.h5, a.h5Reset, now, a.h5At)
  const d7 = effPct(a.d7, a.d7Reset, now, a.d7At)
  if (h5 === a.h5 && d7 === a.d7) return a
  const { h5: _h5, d7: _d7, ...rest } = a
  return { ...rest, ...(h5 !== undefined ? { h5 } : {}), ...(d7 !== undefined ? { d7 } : {}) }
}

const sameReset = (a: string | undefined, b: string | undefined): boolean => {
  if (!a || !b) return a === b
  return Math.abs(Date.parse(a) - Date.parse(b)) <= RESET_SAME_MS
}

/** Mốc số đo mới nhất của một tài khoản (cswap hoặc trực tiếp). */
export const measuredAt = (a: QuotaAccount): number => Math.max(a.usageAt ?? 0, a.h5At ?? 0, a.d7At ?? 0)

/**
 * Ghi số đo trực tiếp vào hàng của tài khoản `number`. Trả danh sách mới, hoặc undefined khi không cần ghi:
 * không có hàng đó, hoặc % và giờ đặt lại không đổi mà lần ghi trực tiếp trước chưa quá LIVE_MIN_GAP_MS.
 */
export function applyLive(accounts: QuotaAccount[], number: number, live: LiveQuota, now: number): QuotaAccount[] | undefined {
  const cur = accounts.find(a => a.number === number)
  if (!cur) return undefined
  let next: QuotaAccount = { ...cur, hasUsage: true }
  let changed = !cur.hasUsage
  for (const k of ['h5', 'd7'] as const) {
    const w = live[k]
    if (!w) continue
    const K = WIN_KEYS[k]
    if (cur[K.pct] !== w.pct || (w.reset !== undefined && !sameReset(cur[K.reset], w.reset))) changed = true
    next = { ...next, [K.pct]: w.pct, [K.at]: now, ...(w.reset ? { [K.reset]: w.reset } : {}) }
  }
  const lastLive = Math.max(cur.h5At ?? 0, cur.d7At ?? 0)
  if (!changed && now - lastLive < LIVE_MIN_GAP_MS) return undefined
  // Không đẩy usageAt: số của cửa sổ không có trong lần đo này giữ nguyên tuổi (mốc riêng h5At / d7At đã ghi ở trên).
  return accounts.map(a => (a.number === number ? next : a))
}

/**
 * Gộp hàng cswap mới (`row`, đã có usageAt) với hàng cũ: cửa sổ nào có số trực tiếp đo SAU số cswap thì giữ số trực tiếp
 * (%, giờ đặt lại, mốc). Status / email / active… luôn lấy từ cswap.
 */
export function keepNewerLive(row: QuotaAccount, old: QuotaAccount | undefined): QuotaAccount {
  if (!old) return row
  let out = row
  for (const k of ['h5', 'd7'] as const) {
    const K = WIN_KEYS[k]
    const at = old[K.at]
    if (at === undefined || old[K.pct] === undefined || !(at > (row.usageAt ?? 0))) continue
    // 100% không giờ đặt lại chỉ là dấu hiệu tạm (hạn 15 phút): có số cswap mới đọc cho cửa sổ này thì lấy số cswap.
    if ((old[K.pct] ?? 0) >= 100 && !old[K.reset] && row[K.pct] !== undefined) continue
    out = { ...out, hasUsage: true, [K.pct]: old[K.pct], [K.at]: at, ...(old[K.reset] ? { [K.reset]: old[K.reset] } : {}) }
  }
  return out
}

/**
 * Tài khoản nhận số đo của phiên đang đăng nhập (session.measure). cswap có thể vừa đổi tài khoản mà cờ active chưa kịp đổi:
 * giờ đặt lại 7 ngày của số đo khớp (lệch ≤ 5 phút) đúng một tài khoản KHÁC mà không khớp tài khoản active thì ghi cho tài khoản đó;
 * còn lại ghi cho active. Chỉ chuyển khi active CÓ giờ đặt lại 7 ngày còn ở tương lai (active thiếu / đã qua thì ghi cho active).
 * Không có active thì undefined.
 */
export function measureTarget(accounts: QuotaAccount[], live: LiveQuota, now: number): number | undefined {
  const active = accounts.find(a => a.active)
  const t = live.d7?.reset ? Date.parse(live.d7.reset) : NaN
  const activeReset = active?.d7Reset ? Date.parse(active.d7Reset) : NaN
  if (active && Number.isFinite(t) && Number.isFinite(activeReset) && activeReset > now) {
    const near = (a: QuotaAccount) => !!a.d7Reset && Math.abs(Date.parse(a.d7Reset) - t) <= MATCH_RESET_MS
    const others = accounts.filter(a => !a.active && near(a))
    if (others.length === 1 && !near(active)) return others[0]?.number
  }
  return active?.number
}

/** Giờ Việt Nam (UTC+7) của mốc ms: HH:mm, thêm DD/MM khi khác ngày (theo giờ Việt Nam) với `now`. */
export function fmtWhen(ms: number, now: number): string {
  const d = new Date(ms + 7 * 3_600_000)
  const n = new Date(now + 7 * 3_600_000)
  const p = (x: number) => String(x).padStart(2, '0')
  const hm = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
  const sameDay = d.getUTCFullYear() === n.getUTCFullYear() && d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate()
  return sameDay ? hm : `${hm} ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`
}

/** Như fmtWhen nhưng nhận ISO; không hợp lệ thì ''. */
export function fmtIso(iso: string | undefined, now: number): string {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? fmtWhen(ms, now) : ''
}

/**
 * % hai cửa sổ để so ngưỡng (đã qua effective): thiếu cả hai → 100 / 100 (không dùng được, như cũ);
 * thiếu một → cửa sổ đó tính 0 (không coi là hết, chỉ hết khi có số >= 100) và `partial` để xếp sau tài khoản đủ số.
 */
export function cmpPcts(a: QuotaAccount): { h5: number; d7: number; partial: boolean } {
  if (a.h5 === undefined && a.d7 === undefined) return { h5: 100, d7: 100, partial: false }
  return { h5: a.h5 ?? 0, d7: a.d7 ?? 0, partial: a.h5 === undefined || a.d7 === undefined }
}

/** % còn lại (làm tròn, không âm); thiếu số thì '?'. */
export const leftPct = (pct: number | undefined): string => (pct == null ? '?' : String(Math.max(0, Math.round(100 - pct))))
