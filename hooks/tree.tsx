import { atom, read, update } from 'claude-code'
import type { EngineInterface, Hook, RenderSurface } from 'claude-code'

import type { AfkState, ConductorJob, ConductorNode, ConductorQuestion, ConductorStep, ConductorTodo, PrioLevel, PrioMap, QuotaAccount } from '../types'
import { KIND_LABEL, fmtAgo, jobEnd, mutateJobs, readJobs, sameDir, withTimeout } from './journal.tsx'
import { cmpPcts, effective, fmtIso, measuredAt } from './quota.tsx'

type RenderEvent = Parameters<Hook<'ui.render'>>[1]

export const PANE = 'conductor-tree'

export const tree = atom({ plugin: 'conductor', key: 'tree' } as const, {} as Record<string, ConductorNode>, { shape: 'tree-1' })
/** Các thẻ đang MỞ (hiện bước). Mặc định rỗng = mọi thẻ thu gọn; '~history' = khối việc gần đây đang mở. */
export const expanded = atom({ plugin: 'conductor', key: 'expanded' } as const, [] as string[], { shape: 'expanded-1' })
/** Todo list của phiên điều phối và câu hỏi chờ người dùng (cùng địa chỉ với atom ghi ở register.tsx). */
export const todos = atom({ plugin: 'conductor', key: 'todos' } as const, [] as ConductorTodo[], { shape: 'todos-1' })
export const questions = atom({ plugin: 'conductor', key: 'questions' } as const, [] as ConductorQuestion[], { shape: 'questions-1' })
/** Khối VIỆC CHỜ đang thu gọn: mặc định false = MỞ (khác `expanded`, mặc định thu gọn). */
export const pendingClosed = atom({ plugin: 'conductor', key: 'pendingClosed' } as const, false, { shape: 'pending-closed-1' })
/** Phiên bản đang cài / mới nhất trên GitHub ('' = chưa biết) và giai đoạn cập nhật: '' | 'busy' | 'done'. */
export const curVersion = atom({ plugin: 'conductor', key: 'curVersion' } as const, '')
export const latestVersion = atom({ plugin: 'conductor', key: 'latestVersion' } as const, '')
export const updatePhase = atom({ plugin: 'conductor', key: 'updatePhase' } as const, '')

/** So semver dạng x.y.z (bỏ hậu tố -beta…): true khi `a` mới hơn `b`. Chuỗi không đọc được thì false. */
export function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())?.slice(1, 4).map(Number)
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}
export const accounts = atom({ plugin: 'conductor', key: 'accounts' } as const, [] as QuotaAccount[], { shape: 'accounts-1' })
export const quotaAt = atom({ plugin: 'conductor', key: 'quotaAt' } as const, 0)
export const quotaErr = atom({ plugin: 'conductor', key: 'quotaErr' } as const, '')
export const quotaBusy = atom({ plugin: 'conductor', key: 'quotaBusy' } as const, false)
export const quotaRetryAt = atom({ plugin: 'conductor', key: 'quotaRetryAt' } as const, 0)
export const tick = atom({ plugin: 'conductor', key: 'tick' } as const, 0)
// Cùng địa chỉ với atom trong register.tsx (nơi ghi); ở đây chỉ đọc để vẽ nút và dòng trạng thái AFK.
const afk = atom({ plugin: 'conductor', key: 'afk' } as const, { on: false, startedAt: 0, turns: 0, idleTurns: 0, waitUntil: 0 } as AfkState, { shape: 'afk-1' })

/** Dòng mờ dưới hàng nút: AFK bật → đã chạy bao lâu, số lượt tự tiếp, hoặc "chờ quota tới HH:mm"; tắt có lý do → lý do dừng. */
export function afkText(s: AfkState, now: number): string {
  if (!s.on) return s.reason ? `AFK đã dừng: ${s.reason}` : ''
  if (s.waitUntil > now) return `AFK · chờ quota tới ${fmtHm(s.waitUntil)}`
  const mins = Math.max(0, Math.floor((now - s.startedAt) / 60_000))
  const ran = mins < 60 ? `${mins}'` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}`
  return `AFK · đã chạy ${ran} · ${s.turns} lượt tự tiếp`
}

/** Khoá `$.store` giữ mức ưu tiên tài khoản (bền qua các phiên). */
export const PRIO_KEY = 'priority'
const PRIO_NEXT: Record<PrioLevel, PrioLevel> = { thuong: 'uu-tien', 'uu-tien': 'khong-dung', 'khong-dung': 'thuong' }
const PRIO_LABEL: Record<PrioLevel, string> = { 'uu-tien': '★ ưu tiên', thuong: '· thường', 'khong-dung': '⊘ không dùng' }

/** Đọc mức ưu tiên từ store; lỗi hay dữ liệu lạ thì coi như mọi tài khoản 'thuong'. */
function parsePrio(raw: unknown): PrioMap {
  const out: PrioMap = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = Number(k)
      if (Number.isFinite(n) && (v === 'uu-tien' || v === 'khong-dung')) out[n] = v
    }
  }
  return out
}

export async function readPrio($: EngineInterface): Promise<PrioMap> {
  try {
    return parsePrio(await $.store.get(PRIO_KEY))
  } catch {
    return {} /* store không đọc được: dùng mặc định */
  }
}

/**
 * Bấm nút: thường → ưu tiên → không dùng → thường. Ghi store rồi vẽ lại pane (store không tự báo vẽ lại).
 * Đọc – sửa – ghi thường (`$.store` 2.1.325 không còn ghi có điều kiện theo version).
 * Pane của các phiên khác cập nhật ở nhịp tick kế tiếp (~1 phút).
 */
export function cyclePrio($: EngineInterface, n: number): Promise<void> {
  return inStoreQueue(() => cyclePrioNow($, n))
}

async function cyclePrioNow($: EngineInterface, n: number): Promise<void> {
  const map = parsePrio(await $.store.get(PRIO_KEY))
  const next = PRIO_NEXT[map[n] ?? 'thuong']
  const { [n]: _old, ...rest } = map
  await $.store.set(PRIO_KEY, next === 'thuong' ? rest : { ...rest, [n]: next })
  await update($, tick, c => c + 1)
}

/** Hàng đợi tuần tự cho đọc – sửa – ghi `$.store` của pane: hai cú bấm liên tiếp không xen nhau (thay cho ifVersion đã bỏ). */
let storeQueue: Promise<unknown> = Promise.resolve()

function inStoreQueue<T>(work: () => Promise<T>): Promise<T> {
  const run = storeQueue.then(() => withTimeout(work()))
  storeQueue = run.catch(() => undefined)
  return run
}

/**
 * Giới hạn để cây không phình mãi trong phiên dài. Cây ghi với `lasts: "transcript"`: một giá trị tối đa 100.000 ký tự,
 * nên số nút / bước giữ ít và `prune` còn kiểm theo kích thước thật (MAX_CHARS).
 */
const MAX_NODES = 30
const MAX_STEPS = 12
const MAX_CHARS = 90_000
/** Số bước hiện trong một thẻ đang mở. */
const SHOWN_STEPS = 6
/** Độ sâu tối đa vẽ ra (phòng vòng lặp cha – con). */
const MAX_DEPTH = 8

/** Bỏ các nút đã xong cũ nhất khi vượt MAX_NODES hoặc MAX_CHARS (giữ nút gốc và nút đang chạy). */
function prune(t: Record<string, ConductorNode>): Record<string, ConductorNode> {
  const out = { ...t }
  const old = Object.values(t)
    .filter(n => n.id !== 'main' && n.state !== 'run')
    .sort((a, b) => a.startedAt - b.startedAt)
  let size = JSON.stringify(out).length
  for (const n of old) {
    if (Object.keys(out).length <= MAX_NODES && size <= MAX_CHARS) break
    size -= JSON.stringify(n).length + n.id.length + 4
    delete out[n.id]
  }
  return out
}

/**
 * Đánh dấu 'hang' các nút worker CLI còn 'run' mà không có tiến trình nào của phiên này chạy (cây khôi phục từ hội thoại cũ).
 * Nút subagent giữ nguyên: nó có thể vẫn chạy trong tiến trình này và tự kết thúc qua agent.report.
 */
export async function markStaleNodes($: EngineInterface, alive: ReadonlySet<string>): Promise<void> {
  const now = await $.clock.now()
  await update($, tree, t => {
    const stale = Object.values(t).filter(n => n.kind === 'cli' && n.state === 'run' && !alive.has(n.id))
    if (!stale.length) return t
    const out = { ...t }
    for (const n of stale) out[n.id] = { ...n, state: 'hang', endedAt: now, steps: n.steps.map(s => (s.state === 'run' ? { ...s, state: 'err' as const } : s)) }
    return out
  }, { lasts: 'transcript' })
}

/** Nút CLI còn 'run' mà module này không chạy tiến trình nào cho nó (lỗi ném giữa chừng) → 'err'. Đã kết thúc thì giữ nguyên. */
export async function failIfRunning($: EngineInterface, id: string): Promise<void> {
  const now = await $.clock.now()
  await update($, tree, t => {
    const n = t[id]
    if (!n || n.state !== 'run') return t
    return { ...t, [id]: { ...n, state: 'err' as const, endedAt: now, steps: n.steps.map(s => (s.state === 'run' ? { ...s, state: 'err' as const } : s)) } }
  }, { lasts: 'transcript' })
}

/** Xoá riêng một nút đã kết thúc (bấm ×). Nút đang chạy và nút gốc không xoá; con của nó được nối lên cha. Nhật ký việc không đụng. */
export async function removeNode($: EngineInterface, id: string): Promise<void> {
  await update($, tree, t => {
    const n = t[id]
    if (!n || n.id === 'main' || n.state === 'run') return t
    const out: Record<string, ConductorNode> = {}
    for (const [k, v] of Object.entries(t)) if (k !== id) out[k] = v.parent === id ? { ...v, parent: n.parent } : v
    return out
  }, { lasts: 'transcript' })
  await update($, expanded, c => c.filter(x => x !== id), { lasts: 'transcript' })
}

/**
 * Ẩn việc đã kết thúc (xong / lỗi / bị ngắt) của thư mục hiện tại khỏi pane; vẫn còn trong nhật ký (viec_da_giao) để làm tiếp.
 * Trả số việc đã ẩn. Lỗi store thì ném (nơi gọi báo người dùng), pane vẫn được vẽ lại.
 */
export async function hideJobs($: EngineInterface, only?: string): Promise<number> {
  const cwd = await $.session.cwd().catch(() => '')
  let hidden = 0
  try {
    await mutateJobs($, jobs => {
      hidden = 0
      const out = jobs.map(j => {
        if (j.hidden || !(j.state === 'ok' || j.state === 'err' || j.state === 'hang') || (only ? j.id !== only : !sameDir(j.cwd, cwd))) return j
        hidden++
        return { ...j, hidden: true }
      })
      return hidden ? out : undefined
    })
  } finally {
    await update($, tick, c => c + 1)
  }
  return hidden
}

/** Kết quả dọn: số nút cây đã bỏ, số việc đã ẩn, và lỗi store nếu không ẩn được việc. */
export interface ClearResult {
  removed: number
  hidden: number
  storeErr?: string
}

/**
 * Dọn các nút đã kết thúc (xong / lỗi / bị ngắt) khỏi cây. Giữ nút gốc, nút đang chạy và mọi tổ tiên của nút giữ lại (không mồ côi).
 * Việc kết thúc trong VIỆC TRƯỚC ĐÓ chỉ bị ẩn khỏi pane (nhật ký giữ nguyên). Store lỗi thì cây vẫn dọn, lỗi trả trong `storeErr`.
 */
export async function clearDone($: EngineInterface): Promise<ClearResult> {
  let removed = 0
  let removedIds: string[] = []
  let hidden = 0
  let storeErr: string | undefined
  try {
    hidden = await hideJobs($)
  } catch (err) {
    storeErr = String(err).slice(0, 200)
  }
  await update($, tree, t => {
    const keep = new Set<string>(['main'])
    for (const n of Object.values(t)) {
      if (n.state !== 'run') continue
      // Giữ nút và cả chuỗi cha (chặn vòng lặp cha – con bằng tập đã thấy).
      for (let cur: ConductorNode | undefined = n; cur && !keep.has(cur.id); cur = t[cur.parent]) keep.add(cur.id)
    }
    const out: Record<string, ConductorNode> = {}
    for (const [id, n] of Object.entries(t)) if (keep.has(id)) out[id] = n
    removedIds = Object.keys(t).filter(id => !keep.has(id))
    removed = removedIds.length
    return removed ? out : t
  }, { lasts: 'transcript' })
  // Nút đã bỏ không còn để mở / đóng: dọn khỏi danh sách thẻ đang mở.
  if (removedIds.length) await update($, expanded, c => c.filter(id => !removedIds.includes(id)), { lasts: 'transcript' })
  return storeErr === undefined ? { removed, hidden } : { removed, hidden, storeErr }
}

/** Bảo đảm có nút gốc (phiên điều phối). */
export async function ensureMain($: EngineInterface, model?: string): Promise<void> {
  const now = await $.clock.now()
  await update($, tree, t => {
    const m = t['main']
    if (m) return model && !m.model ? { ...t, main: { ...m, model } } : t
    const main: ConductorNode = { id: 'main', parent: 'main', kind: 'main', title: 'Điều phối', model: model ?? '', state: 'run', startedAt: now, steps: [], stepCount: 0 }
    return { ...t, main }
  }, { lasts: 'transcript' })
}

export async function addNode(
  $: EngineInterface,
  n: Pick<ConductorNode, 'id' | 'parent' | 'kind' | 'title' | 'model'> & Partial<Pick<ConductorNode, 'account' | 'agentType' | 'toolUseId' | 'loai'>>,
): Promise<void> {
  await ensureMain($)
  const now = await $.clock.now()
  await update($, tree, t => {
    const parent = t[n.parent] ? n.parent : 'main'
    // Tiêu đề một dòng (mô tả subagent có thể nhiều dòng): thẻ gọn, tên việc một dòng.
    const node: ConductorNode = { ...n, title: n.title.replace(/\s+/g, ' ').trim(), parent, state: 'run', startedAt: now, steps: [], stepCount: 0 }
    return prune({ ...t, [n.id]: node })
  }, { lasts: 'transcript' })
}

export async function patchNode($: EngineInterface, id: string, p: Partial<ConductorNode>): Promise<void> {
  await update($, tree, t => {
    const n = t[id]
    return n ? { ...t, [id]: { ...n, ...p } } : t
  }, { lasts: 'transcript' })
}

export async function endNode($: EngineInterface, id: string, state: ConductorNode['state'], cost?: number): Promise<void> {
  // Chỉ nút còn 'run' mới đổi trạng thái: nút đã kết thúc không bị lần báo sau ghi đè.
  const now = await $.clock.now()
  const p = cost === undefined ? { state, endedAt: now } : { state, endedAt: now, cost }
  await update($, tree, t => {
    const n = t[id]
    return n && n.state === 'run' ? { ...t, [id]: { ...n, ...p } } : t
  }, { lasts: 'transcript' })
}

/** Tìm nút sinh ra từ một lời gọi tool (Agent / giao_viec). */
export async function nodeByToolUse($: EngineInterface, toolUseId: string): Promise<ConductorNode | undefined> {
  const t = await read($, tree)
  return Object.values(t).find(n => n.toolUseId === toolUseId)
}

export async function addStep($: EngineInterface, nodeId: string, step: ConductorStep): Promise<void> {
  if (nodeId === 'main') await ensureMain($)
  await update($, tree, t => {
    const n = t[nodeId]
    if (!n) return t
    return prune({ ...t, [nodeId]: { ...n, steps: [...n.steps, step].slice(-MAX_STEPS), stepCount: n.stepCount + 1 } })
  }, { lasts: 'transcript' })
}

export async function endStep($: EngineInterface, nodeId: string, stepId: string, state: ConductorStep['state']): Promise<void> {
  await update($, tree, t => {
    const n = t[nodeId]
    if (!n) return t
    return prune({ ...t, [nodeId]: { ...n, steps: n.steps.map(s => (s.id === stepId ? { ...s, state } : s)) } })
  }, { lasts: 'transcript' })
}

/** Nhãn ngắn của một bước: file, lệnh, mẫu tìm, mô tả. */
export function stepLabel(input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  const file = pick('file_path') || pick('notebook_path') || pick('path')
  if (file) return file.split(/[\\/]/).slice(-2).join('/')
  const raw = pick('command') || pick('pattern') || pick('description') || pick('url') || pick('query') || pick('prompt')
  return raw.replace(/\s+/g, ' ').slice(0, 60)
}

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}'${String(s % 60).padStart(2, '0')}` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

/** Giờ Việt Nam (UTC+7) của một mốc ms: HH:mm. */
export function fmtHm(ms: number): string {
  const d = new Date(ms + 7 * 3_600_000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

const left = (pct: number | undefined) => (pct == null ? '?' : String(Math.max(0, Math.round(100 - pct))))

/**
 * Cột nối trước một thẻ con: `head` ở dòng đầu (rẽ vào thẻ), `body` lặp xuống dưới (đường dọc đi tiếp tới thẻ kế), rỗng = không kẻ tiếp.
 * `v-*`: con trực tiếp của Điều phối, xếp dọc dưới thẻ Điều phối. `h-*`: cháu trở xuống, xếp ngang bên phải thẻ cha.
 */
type RailKind = 'v-mid' | 'v-last' | 'h-only' | 'h-first' | 'h-mid' | 'h-last'
const RAIL: Record<RailKind, { head: string; body: string }> = {
  'v-mid': { head: '├─▶', body: '│  ' },
  'v-last': { head: '└─▶', body: '' },
  'h-only': { head: '───▶', body: '' },
  'h-first': { head: '─┬─▶', body: ' │  ' },
  'h-mid': { head: ' ├─▶', body: ' │  ' },
  'h-last': { head: ' └─▶', body: '' },
}

/** Khoá `$.store` giữ lựa chọn ẩn email (bền qua các phiên; mặc định hiện). */
export const HIDE_EMAIL_KEY = 'hideEmail'

export async function readHideEmail($: EngineInterface): Promise<boolean> {
  try {
    return (await $.store.get(HIDE_EMAIL_KEY)) === true
  } catch {
    return false /* store không đọc được: hiện email như mặc định */
  }
}

/**
 * Bấm 👁: đảo ẩn / hiện email (đọc rồi ghi thường; `$.store` 2.1.325 không còn ghi theo version).
 * Xong tăng `tick` để pane vẽ lại ngay (store không tự báo vẽ lại).
 */
export function toggleHideEmail($: EngineInterface): Promise<void> {
  return inStoreQueue(() => toggleHideEmailNow($))
}

async function toggleHideEmailNow($: EngineInterface): Promise<void> {
  try {
    await $.store.set(HIDE_EMAIL_KEY, (await $.store.get(HIDE_EMAIL_KEY)) !== true)
  } catch {
    /* store lỗi: giữ nguyên lựa chọn cũ */
  }
  await update($, tick, c => c + 1)
}

const ICON: Record<string, string> = { run: '●', ok: '✓', err: '✗', hang: '⚠' }
const COLOR: Record<string, string> = { run: 'claude', ok: 'success', err: 'error', hang: 'error' }
/** Nhãn trạng thái kết thúc không phải 'xong' (hiện cạnh tiêu đề thẻ). */
const END_LABEL: Record<string, string> = { err: 'lỗi', hang: 'bị ngắt' }

/** Vẽ pane: cây ngang trái → phải, mỗi nút là một thẻ có các bước bên trong. */
/** Mã trong atom `expanded` cho biết danh sách việc đã xong ở khối VIỆC TRƯỚC ĐÓ đang mở (mặc định thu gọn). */
const HISTORY_OPEN = '~history'
const MAX_HISTORY = 5
/** Số dòng việc (đang làm + chờ) tối đa hiện trong khối VIỆC CHỜ. */
const MAX_TODO_LINES = 8

export async function renderPane(
  $: EngineInterface,
  e: RenderEvent,
  quotaOpts: { onRefresh: () => void; max5h: number; max7d: number; onResume: (j: ConductorJob) => void; onDismiss: (id: string) => void; onUpdate: () => void; onReload: () => void; onAfk: () => void; onTemplate: (surface: RenderSurface) => void },
) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const t = await read($, tree)
  const opened = new Set(await read($, expanded))
  const cur = await read($, curVersion)
  const latest = await read($, latestVersion)
  const phase = await read($, updatePhase)
  const accs = await read($, accounts)
  const at = await read($, quotaAt)
  const qErr = await read($, quotaErr)
  const busy = await read($, quotaBusy)
  const retryAt = await read($, quotaRetryAt)
  const prio = await readPrio($)
  const hideEmail = await readHideEmail($)
  /** Surface cắt được lớp `absolute` theo `overflow="hidden"` (đã thấy đúng trên terminal, desktop). */
  const clipsRail = e.surface === 'terminal' || e.surface === 'desktop'
  await read($, tick) // đăng ký vẽ lại theo nhịp (việc đang chạy, mỗi phút để "X' trước" tăng)
  const now = await $.clock.now()
  // "cập nhật X' trước" theo số đo mới nhất (cswap hoặc trực tiếp).
  const newest = Math.max(at, ...accs.map(measuredAt))
  const afkState = await read($, afk)
  const afkLine = afkText(afkState, now)
  // Việc trước đó của thư mục hiện tại (nhật ký ở $.store, không tự báo vẽ lại: ghi xong thì tăng `tick`).
  const cwd = await $.session.cwd().catch(() => '')
  const mine = (await readJobs($)).filter(j => sameDir(j.cwd, cwd) && !j.hidden)
  const broken = mine.filter(j => j.state === 'gian-doan').sort((a, b) => b.startedAt - a.startedAt)
  const history = mine
    .filter(j => j.state === 'ok' || j.state === 'err' || j.state === 'hang')
    .sort((a, b) => jobEnd(b) - jobEnd(a))
    .slice(0, MAX_HISTORY)
  const historyOpen = opened.has(HISTORY_OPEN)

  // Khối VIỆC CHỜ: todo của điều phối + câu hỏi chờ người dùng + việc gián đoạn (chi tiết, nút làm tiếp ở VIỆC TRƯỚC ĐÓ: không hiện lặp).
  const todoList = await read($, todos)
  const questionList = await read($, questions)
  const pendingShut = await read($, pendingClosed)
  const todoActive = todoList.filter(x => x.status === 'in_progress')
  const todoWaiting = todoList.filter(x => x.status === 'pending')
  const todoDone = todoList.length - todoActive.length - todoWaiting.length
  const todoLines = [...todoActive.map(x => ({ active: true, text: x.activeForm || x.content })), ...todoWaiting.map(x => ({ active: false, text: x.content }))]
  const pendingCount = todoActive.length + todoWaiting.length + questionList.length + broken.length
  const showPending = todoList.length > 0 || questionList.length > 0 || broken.length > 0

  // Mới nhất lên đầu ở mọi tầng; cùng thời điểm bắt đầu thì nút thêm sau (đứng sau trong cây) lên trước.
  const order = new Map(Object.keys(t).map((id, i) => [id, i]))
  const children = (id: string) =>
    Object.values(t)
      .filter(n => n.parent === id && n.id !== id)
      .sort((a, b) => b.startedAt - a.startedAt || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))

  const toggle = (id: string) => update($, expanded, c => (c.includes(id) ? c.filter(x => x !== id) : [...c, id]), { lasts: 'transcript' })
  // Mở hết các thẻ; khối "việc gần đây" đang mở thì giữ nguyên.
  const expandAll = () => update($, expanded, c => [...Object.keys(t), ...(c.includes(HISTORY_OPEN) ? [HISTORY_OPEN] : [])], { lasts: 'transcript' })
  const collapseAll = () => update($, expanded, () => [], { lasts: 'transcript' })
  const togglePending = () => update($, pendingClosed, c => !c, { lasts: 'transcript' })
  const doneQuestion = (id: string) => update($, questions, q => q.filter(x => x.id !== id), { lasts: 'transcript' })
  /** Chép nguyên văn câu hỏi vào clipboard của surface vừa bấm; báo nhỏ bằng toast. */
  const copyQuestion = async (text: string, surface: typeof e.surface) => {
    const r = await $.ui.copy({ text, surface }).catch(() => ({ isCopied: false as const }))
    await $.ui.toast(r.isCopied ? 'đã copy' : 'không copy được')
  }

  /** Email của tài khoản worker CLI, nếu có trong dữ liệu quota. */
  const cliEmail = (n: ConductorNode) => (n.kind === 'cli' && n.account !== undefined ? accs.find(a => a.number === n.account)?.email : undefined)
  /** Tên hiện của một tài khoản cswap: email, hoặc TK{n} khi không có email / đang ẩn email. */
  const accName = (num: number, email?: string) => (hideEmail || !email ? `TK${num}` : email)

  // Phiên điều phối: model đọc sống từ phiên (như /model; không có thì dùng model đã ghi trong nút), tài khoản = tài khoản cswap đang đăng nhập.
  const mainModel = await $.session.model().catch(() => '')
  const activeAcc = accs.find(a => a.active)
  const mainAccount = activeAcc ? activeAcc.email ?? `TK${activeAcc.number}` : ''
  /** Dòng mờ dưới tiêu đề thẻ: email tài khoản worker (thẻ CLI) hoặc tài khoản điều phối (thẻ main); ẩn email thì TK{n} / "tài khoản app Claude". */
  const subLine = (n: ConductorNode) => {
    if (n.kind === 'main') return mainAccount ? (hideEmail ? 'tài khoản app Claude' : `${mainAccount} · tài khoản điều phối`) : undefined
    const email = cliEmail(n)
    return email && n.account !== undefined ? accName(n.account, email) : undefined
  }

  const card = (n: ConductorNode, depth: number) => {
    const open = opened.has(n.id)
    // Có email (hiện ở dòng mờ bên dưới) thì bỏ "@TK{n}" khỏi tiêu đề; không có email thì giữ.
    const tk = n.account !== undefined && !cliEmail(n) ? `@TK${n.account}` : ''
    const who =
      n.kind === 'main'
        ? `Điều phối${mainModel || n.model ? ` · ${mainModel || n.model}` : ''}`
        : `${n.kind === 'cli' ? `CLI${n.loai && n.loai !== 'lam' ? ` ${KIND_LABEL[n.loai]}` : ''}` : (n.agentType ?? 'subagent')} · ${n.model || '?'}${tk}`
    const meta = `${open ? '▾' : '▸'} ${n.stepCount} bước · ${fmtDuration((n.endedAt ?? now) - n.startedAt)}${n.cost !== undefined ? ` · ~${n.cost.toFixed(2)} USD` : ''}`
    return (
      <Box key={`card-${n.id}`} flexDirection="column" borderStyle="round" borderColor={COLOR[n.state]} paddingX={1} width={depth >= 2 ? 30 : 36} flexShrink={0}>
        <Text bold color={COLOR[n.state]} wrap="truncate-end">
          {ICON[n.state]} {who}
          {END_LABEL[n.state] ? ` · ${END_LABEL[n.state]}` : ''}
        </Text>
        {n.kind !== 'main' && <Text wrap="truncate-end">{n.title}</Text>}
        {subLine(n) && <Text dimColor wrap="truncate-end">{subLine(n)}</Text>}
        <Button key={`toggle-${n.id}`} plain onPress={() => toggle(n.id)}>
          <Text dimColor wrap="truncate-end">{meta}</Text>
        </Button>
        {open &&
          n.steps.slice(-SHOWN_STEPS).map(s => (
            <Text key={`step-${n.id}-${s.id}`} color={s.state === 'err' ? 'error' : s.state === 'run' ? 'claude' : undefined} dimColor={s.state === 'ok'} wrap="truncate-end">
              {ICON[s.state]} {s.tool} {s.label}
            </Text>
          ))}
        {open && n.stepCount > SHOWN_STEPS && <Text dimColor>… {n.stepCount - SHOWN_STEPS} bước trước</Text>}
        {n.kind !== 'main' && n.state !== 'run' && (
          <Button key={`remove-${n.id}`} plain onPress={() => void removeNode($, n.id)}>
            <Text dimColor>× xoá</Text>
          </Button>
        )}
        {n.kind === 'subagent' && (
          <Button key={`view-${n.id}`} plain onPress={() => $.ui.view({ agentId: n.id })}>
            <Text color="suggestion">↗ xem transcript</Text>
          </Button>
        )}
      </Box>
    )
  }

  /** Ước lượng THỪA số dòng của thẻ / cây con: chỉ để biết vẽ sẵn bao nhiêu dòng `│` — phần thừa bị cột nối cắt đi, nên không cần khớp. */
  const cardRows = (n: ConductorNode) => 6 + (opened.has(n.id) ? SHOWN_STEPS + 1 : 0)
  const treeRows = (n: ConductorNode, depth: number): number => {
    const kids = depth >= MAX_DEPTH ? [] : children(n.id)
    return Math.max(cardRows(n), kids.reduce((s, c) => s + treeRows(c, depth + 1), 0))
  }

  /**
   * Cột nối trước một thẻ con. Không đếm dòng: hàng chứa nó (`alignItems="stretch"`) kéo cột cao đúng bằng hàng thật (thẻ + cây con),
   * các dòng `│` nằm ở lớp `absolute` (không góp vào chiều cao) và `overflow="hidden"` cắt phần thừa. Nên trên mọi surface,
   * dòng chữ cao bao nhiêu thì đường dọc vẫn liền tới đúng đáy hàng, không lệch.
   */
  const rail = (id: string, kind: RailKind, rows: number) => {
    const g = RAIL[kind]
    // VS Code (và mobile) không cắt lớp `absolute` theo `overflow="hidden"`: dải │ làm hàng cao vọt. Ở đó chỉ vẽ đầu nhánh,
    // trong cột đủ rộng (+1 ô) và không bọc dòng, để ├─▶ không bị tách hai dòng; thụt lề của hàng vẫn giữ.
    if (!clipsRail) {
      return (
        <Box key={`rail-${id}`} width={g.head.length + 1} flexShrink={0}>
          <Text key={`rail-${id}-head`} mono color="subtle" wrap="truncate-end">
            {g.head}
          </Text>
        </Box>
      )
    }
    return (
      <Box key={`rail-${id}`} width={g.head.length} flexShrink={0} position="relative" overflow="hidden">
        <Box position="absolute" top={0} left={0} flexDirection="column">
          <Text key={`rail-${id}-head`} mono color="subtle">
            {g.head}
          </Text>
          {g.body
            ? Array.from({ length: rows }, (_, r) => (
                <Text key={`rail-${id}-${r}`} mono color="subtle">
                  {g.body}
                </Text>
              ))
            : null}
        </Box>
      </Box>
    )
  }

  /** Một hàng: cột nối + nhánh của thẻ con; cột kéo giãn theo chiều cao hàng. */
  const edge = (c: ConductorNode, kind: RailKind, depth: number): ReturnType<typeof card> => (
    <Box key={`edge-${c.id}`} flexDirection="row" alignItems="stretch" flexShrink={0}>
      {rail(c.id, kind, treeRows(c, depth) * 2 + 4)}
      {branch(c, depth)}
    </Box>
  )

  /** Nhánh ngang (tầng cháu trở xuống): thẻ, bên phải là cột các thẻ con. */
  const branch = (n: ConductorNode, depth: number): ReturnType<typeof card> => {
    const kids = depth >= MAX_DEPTH ? [] : children(n.id)
    return (
      <Box key={`branch-${n.id}`} flexDirection="row" alignItems="flex-start" flexShrink={0}>
        {card(n, depth)}
        {kids.length > 0 && (
          <Box key={`kids-${n.id}`} flexDirection="column" flexShrink={0}>
            {kids.map((c, i) => edge(c, kids.length === 1 ? 'h-only' : i === 0 ? 'h-first' : i === kids.length - 1 ? 'h-last' : 'h-mid', depth + 1))}
          </Box>
        )}
      </Box>
    )
  }

  /** Gốc: thẻ Điều phối, các việc con trực tiếp xếp DỌC ngay bên dưới (thụt 2), mỗi việc con mang nhánh ngang của nó. */
  const rootTree = (m: ConductorNode) => {
    const kids = children(m.id)
    return (
      <Box key="root" flexDirection="column" flexShrink={0}>
        {card(m, 0)}
        {kids.length > 0 && (
          <Box key="root-kids" flexDirection="column" marginLeft={2} flexShrink={0}>
            {kids.map((c, i) => edge(c, i === kids.length - 1 ? 'v-last' : 'v-mid', 1))}
          </Box>
        )}
      </Box>
    )
  }

  const main = t['main']
  const counts = Object.values(t).filter(n => n.id !== 'main')
  const runningCount = counts.filter(n => n.state === 'run').length
  return (
    <Box flexDirection="column">
      {/* Header: dòng 1 tên + số liệu gọn; dòng 2 hàng nút nhỏ cách đều, tự xuống dòng khi pane hẹp. */}
      <Box key="header" flexDirection="column" flexShrink={0}>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} flexShrink={0}>
          <Text bold>CONDUCTOR</Text>
          <Text dimColor>{`${runningCount} chạy · ${counts.length} việc${cur ? ` · v${cur}` : ''}`}</Text>
        </Box>
        <Box key="toolbar" flexDirection="row" flexWrap="wrap" columnGap={2} flexShrink={0}>
          <Button key="afk-toggle" plain onPress={quotaOpts.onAfk}>
            <Text color={afkState.on ? 'claude' : undefined} dimColor={!afkState.on} bold={afkState.on}>
              {afkState.on ? '🌙 AFK: bật' : '🌙 AFK: tắt'}
            </Text>
          </Button>
          <Button key="brief-template" plain onPress={press => quotaOpts.onTemplate(press.surface)}>
            <Text dimColor>📝 Mẫu việc</Text>
          </Button>
          <Button key="expand-all" plain onPress={() => void expandAll()}>
            <Text dimColor>▾ Mở hết</Text>
          </Button>
          <Button key="collapse-all" plain onPress={() => void collapseAll()}>
            <Text dimColor>▸ Thu hết</Text>
          </Button>
          <Button key="clear-done" plain onPress={() => void clearDone($).then(r => (r.storeErr ? $.ui.toast('đã dọn cây, nhưng không ẩn được việc: lỗi store') : undefined))}>
            <Text dimColor>🧹 Dọn</Text>
          </Button>
          <Button key="toggle-email" plain onPress={() => void toggleHideEmail($)}>
            <Text dimColor>{hideEmail ? '👁 Hiện mail' : '👁 Ẩn mail'}</Text>
          </Button>
          {phase === 'busy' ? (
            <Text dimColor>⏳ đang cập nhật…</Text>
          ) : phase === 'done' && isNewer(latest, cur) ? (
            <Button key="reload" plain onPress={quotaOpts.onReload}>
              <Text color="success">↻ Reload để áp dụng</Text>
            </Button>
          ) : (
            isNewer(latest, cur) && (
              <Button key="update" plain onPress={quotaOpts.onUpdate}>
                <Text color="claude">{`⟳ Cập nhật ${latest}`}</Text>
              </Button>
            )
          )}
        </Box>
        {afkLine && (
          <Text key="afk-line" dimColor wrap="truncate-end">
            {afkLine}
          </Text>
        )}
      </Box>
      <Box flexDirection="row" flexShrink={0} marginTop={1}>
        <Text dimColor wrap="truncate-end">
          {`TÀI KHOẢN · ${busy ? 'đang đọc…' : newest > 0 ? `cập nhật ${Math.max(0, Math.floor((now - newest) / 60_000))}' trước` : 'chưa đọc'}${retryAt > now ? ` · dữ liệu cũ · thử lại ${fmtHm(retryAt)}` : ''} `}
        </Text>
        <Button key="quota-refresh" plain onPress={quotaOpts.onRefresh}>
          <Text color="suggestion">↻</Text>
        </Button>
      </Box>
      {/* Bảng tài khoản trên ô chữ đều (Text mono; Box không có prop mono): cột tên / huy hiệu / mức ưu tiên và số % thẳng hàng giữa các tài khoản. */}
      <Box key="accounts" flexDirection="column" flexShrink={0}>
        {accs.map(raw => {
          // Khớp pickAccount: cửa sổ đã qua giờ đặt lại tính 0%; thiếu usage / thiếu cả hai pct coi như đã dùng 100%.
          const a = effective(raw, now)
          const { h5, d7 } = cmpPcts(a) // thiếu một cửa sổ: hiện "?", không coi là hết
          const over = !a.hasUsage || h5 >= quotaOpts.max5h || d7 >= quotaOpts.max7d
          const out = a.hasUsage && (h5 >= 100 || d7 >= 100)
          const level = prio[a.number] ?? 'thuong'
          const pct = (v: number | undefined) => `${left(v).padStart(3)}%`
          // Giờ đặt lại của cửa sổ căng nhất (ghi rõ 5h / 7d để không đọc nhầm giờ 5 giờ cạnh số 7 ngày).
          const tight = d7 >= h5 ? { name: '7d', iso: a.d7Reset } : { name: '5h', iso: a.h5Reset }
          const resetText = tight.iso ? `  ↻${tight.name} ${fmtIso(tight.iso, now)}` : ''
          const body =
            a.status === 'ok' || (a.status === 'unavailable' && a.hasUsage)
              ? `5h còn ${pct(a.h5)} · 7d còn ${pct(a.d7)}${resetText}`
              : a.status === 'relogin_required'
                ? 'cần đăng nhập lại'
                : a.status
          const color = (a.status !== 'ok' && !(a.status === 'unavailable' && a.hasUsage)) || out ? 'error' : over || a.err ? 'warning' : undefined
          // Dòng 1: tên (email / TK{n}; đậm nếu đang đăng nhập) | huy hiệu | nút mức ưu tiên; dòng 2: quota, thụt 2.
          return (
            <Box key={`acc-${a.number}`} flexDirection="column" flexShrink={0}>
              <Box flexDirection="row" columnGap={1} flexShrink={0}>
                <Text mono bold={a.active} wrap="truncate-end">
                  {accName(a.number, a.email)}
                </Text>
                {a.active && <Text mono dimColor>đang đăng nhập</Text>}
                <Button key={`prio-${a.number}`} plain onPress={() => void cyclePrio($, a.number).catch(() => undefined)}>
                  <Text mono color={level === 'uu-tien' ? 'claude' : undefined} dimColor={level === 'khong-dung'}>
                    {PRIO_LABEL[level]}
                  </Text>
                </Button>
              </Box>
              <Text mono color={color} wrap="truncate-end">
                {`  ${body}`}
              </Text>
            </Box>
          )
        })}
      </Box>
      {qErr && <Text dimColor wrap="truncate-end">{`Lỗi đọc quota: ${qErr}`}</Text>}
      {(broken.length > 0 || history.length > 0) && (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Text bold>VIỆC TRƯỚC ĐÓ</Text>
          {broken.map(j => (
            <Box key={`broken-${j.id}`} flexDirection="column" flexShrink={0}>
              <Text color="warning" wrap="truncate-end">{`⚠ ${j.title}`}</Text>
              <Text dimColor wrap="truncate-end">
                {`  ${j.model} · ${accName(j.account, j.email ?? accs.find(a => a.number === j.account)?.email)} · ${j.stepCount} bước · ${fmtAgo(now - jobEnd(j))}`}
              </Text>
              <Box flexDirection="row" flexShrink={0}>
                <Box flexShrink={0}>
                  <Text>{'  '}</Text>
                </Box>
                <Button key={`resume-${j.id}`} plain onPress={() => quotaOpts.onResume(j)}>
                  <Text color="suggestion">▶ làm tiếp</Text>
                </Button>
                <Box flexShrink={0}>
                  <Text>{'  '}</Text>
                </Box>
                <Button key={`dismiss-${j.id}`} plain onPress={() => quotaOpts.onDismiss(j.id)}>
                  <Text dimColor>✕ bỏ qua</Text>
                </Button>
              </Box>
            </Box>
          ))}
          {history.length > 0 && (
            <Button key="history-toggle" plain onPress={() => toggle(HISTORY_OPEN)}>
              <Text dimColor>{`${historyOpen ? '▾' : '▸'} ${history.length} việc gần đây`}</Text>
            </Button>
          )}
          {historyOpen &&
            history.map(j => (
              <Box key={`history-${j.id}`} flexDirection="row" columnGap={1} flexShrink={0}>
                <Button key={`history-hide-${j.id}`} plain onPress={() => void hideJobs($, j.id).catch(() => $.ui.toast('không ẩn được: lỗi store'))}>
                  <Text dimColor>×</Text>
                </Button>
                <Text color={j.state === 'ok' ? undefined : 'error'} dimColor={j.state === 'ok'} wrap="truncate-end">
                  {`${j.state === 'ok' ? '✓' : j.state === 'hang' ? '⚠' : '✗'} ${j.title} · ${j.model}${j.state === 'ok' ? '' : ` · ${j.state === 'hang' ? 'bị ngắt' : 'lỗi'}`} · ${fmtAgo(now - jobEnd(j))}`}
                </Text>
              </Box>
            ))}
        </Box>
      )}
      {showPending && (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Button key="pending-toggle" plain onPress={() => void togglePending()}>
            <Text bold>{`${pendingShut ? '▸' : '▾'} VIỆC CHỜ · ${pendingCount}`}</Text>
          </Button>
          {!pendingShut && (
            <Box flexDirection="column" flexShrink={0}>
              {todoLines.slice(0, MAX_TODO_LINES).map((x, i) => (
                <Text key={`todo-${i}`} color={x.active ? 'claude' : undefined} wrap="truncate-end">
                  {`${x.active ? '▶' : '○'} ${x.text}`}
                </Text>
              ))}
              {todoLines.length > MAX_TODO_LINES && <Text dimColor>{`… ${todoLines.length - MAX_TODO_LINES} việc nữa`}</Text>}
              {todoDone > 0 && <Text dimColor>{`✓ ${todoDone} việc đã xong`}</Text>}
              {broken.length > 0 && <Text color="warning" wrap="truncate-end">{`⚠ ${broken.length} việc gián đoạn — xem bên trên`}</Text>}
              {questionList.map(q => (
                <Box key={`question-${q.id}`} flexDirection="row" flexWrap="nowrap" flexShrink={0} alignItems="flex-start" columnGap={1}>
                  <Box flexShrink={0}>
                    <Button key={`q-done-${q.id}`} plain onPress={() => void doneQuestion(q.id)}>
                      <Text color="suggestion">✓</Text>
                    </Button>
                  </Box>
                  <Box flexShrink={0}>
                    <Button key={`q-copy-${q.id}`} plain onPress={press => void copyQuestion(q.text, press.surface)}>
                      <Text dimColor>copy</Text>
                    </Button>
                  </Box>
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text color="warning" wrap="wrap">{`? ${q.text}`}</Text>
                  </Box>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}
      {main ? (
        <Box flexDirection="column" marginTop={1}>
          {rootTree(main)}
        </Box>
      ) : (
        <Text dimColor>Chưa có việc nào được giao.</Text>
      )}
    </Box>
  )
}
