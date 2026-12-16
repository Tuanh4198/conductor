import { atom, read, update } from 'claude-code'
import type { EngineInterface, Hook } from 'claude-code'

import type { ConductorJob, ConductorNode, ConductorStep, PrioLevel, PrioMap, QuotaAccount } from '../types'
import { fmtAgo, jobEnd, readJobs, sameDir } from './journal.tsx'

type RenderEvent = Parameters<Hook<'ui.render'>>[1]

export const PANE = 'conductor-tree'

export const tree = atom({ plugin: 'conductor', key: 'tree' } as const, {} as Record<string, ConductorNode>, { shape: 'tree-1' })
export const collapsed = atom({ plugin: 'conductor', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
export const accounts = atom({ plugin: 'conductor', key: 'accounts' } as const, [] as QuotaAccount[], { shape: 'accounts-1' })
export const quotaAt = atom({ plugin: 'conductor', key: 'quotaAt' } as const, 0)
export const quotaErr = atom({ plugin: 'conductor', key: 'quotaErr' } as const, '')
export const quotaBusy = atom({ plugin: 'conductor', key: 'quotaBusy' } as const, false)
export const tick = atom({ plugin: 'conductor', key: 'tick' } as const, 0)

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
 * Ghi có điều kiện theo version (hai cú bấm nhanh, hay hai phiên chung store, không đè mất nhau): ghi trượt thì đọc lại và thử lại, tối đa 5 lần.
 * Pane của các phiên khác cập nhật ở nhịp tick kế tiếp (~1 phút).
 */
export async function cyclePrio($: EngineInterface, n: number): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const held = await $.store.get(PRIO_KEY, { isVersioned: true })
    const map = parsePrio(held?.value)
    const next = PRIO_NEXT[map[n] ?? 'thuong']
    if (next === 'thuong') delete map[n]
    else map[n] = next
    if (typeof held?.version !== 'number') {
      await $.store.set(PRIO_KEY, map) // không có version: ghi thường
      break
    }
    const res = await $.store.set(PRIO_KEY, map, { ifVersion: held.version })
    if (!res || res.isSet !== false) break // ghi trượt (isSet false) mới đọc lại thử tiếp
  }
  await update($, tick, c => c + 1)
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
  n: Pick<ConductorNode, 'id' | 'parent' | 'kind' | 'title' | 'model'> & Partial<Pick<ConductorNode, 'account' | 'agentType' | 'toolUseId'>>,
): Promise<void> {
  await ensureMain($)
  const now = await $.clock.now()
  await update($, tree, t => {
    const parent = t[n.parent] ? n.parent : 'main'
    const node: ConductorNode = { ...n, parent, state: 'run', startedAt: now, steps: [], stepCount: 0 }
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
  const now = await $.clock.now()
  await patchNode($, id, cost === undefined ? { state, endedAt: now } : { state, endedAt: now, cost })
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

/** Giờ Việt Nam (UTC+7): HH:mm, thêm DD/MM khi cách `now` hơn 24 giờ. */
function fmtReset(iso: string | undefined, now: number): string {
  const ms = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms + 7 * 3_600_000)
  const p = (n: number) => String(n).padStart(2, '0')
  const hm = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
  return ms - now > 24 * 3_600_000 ? `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${hm}` : hm
}

const left = (pct: number | undefined) => (pct == null ? '?' : String(Math.max(0, Math.round(100 - pct))))

const ICON: Record<string, string> = { run: '●', ok: '✓', err: '✗', hang: '⚠' }
const COLOR: Record<string, string> = { run: 'claude', ok: 'success', err: 'error', hang: 'warning' }

/** Vẽ pane: cây ngang trái → phải, mỗi nút là một thẻ có các bước bên trong. */
/** Mã trong atom `collapsed` cho biết danh sách việc đã xong ở khối VIỆC TRƯỚC ĐÓ đang mở (mặc định thu gọn). */
const HISTORY_OPEN = '~history'
const MAX_HISTORY = 5

export async function renderPane(
  $: EngineInterface,
  e: RenderEvent,
  quotaOpts: { onRefresh: () => void; max5h: number; max7d: number; onResume: (j: ConductorJob) => void; onDismiss: (id: string) => void },
) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const t = await read($, tree)
  const closed = new Set(await read($, collapsed))
  const accs = await read($, accounts)
  const at = await read($, quotaAt)
  const qErr = await read($, quotaErr)
  const busy = await read($, quotaBusy)
  const prio = await readPrio($)
  await read($, tick) // đăng ký vẽ lại theo nhịp (việc đang chạy, mỗi phút để "X' trước" tăng)
  const now = await $.clock.now()
  // Việc trước đó của thư mục hiện tại (nhật ký ở $.store, không tự báo vẽ lại: ghi xong thì tăng `tick`).
  const cwd = await $.session.cwd().catch(() => '')
  const mine = (await readJobs($)).filter(j => sameDir(j.cwd, cwd))
  const broken = mine.filter(j => j.state === 'gian-doan').sort((a, b) => b.startedAt - a.startedAt)
  const history = mine
    .filter(j => j.state === 'ok' || j.state === 'err' || j.state === 'hang')
    .sort((a, b) => jobEnd(b) - jobEnd(a))
    .slice(0, MAX_HISTORY)
  const historyOpen = closed.has(HISTORY_OPEN)

  const children = (id: string) =>
    Object.values(t)
      .filter(n => n.parent === id && n.id !== id)
      .sort((a, b) => a.startedAt - b.startedAt)

  const toggle = (id: string) => update($, collapsed, c => (c.includes(id) ? c.filter(x => x !== id) : [...c, id]), { lasts: 'transcript' })

  /** Email của tài khoản worker CLI, nếu có trong dữ liệu quota. */
  const cliEmail = (n: ConductorNode) => (n.kind === 'cli' && n.account !== undefined ? accs.find(a => a.number === n.account)?.email : undefined)

  const card = (n: ConductorNode) => {
    const open = !closed.has(n.id)
    // Có email (hiện ở dòng mờ bên dưới) thì bỏ "@TK{n}" khỏi tiêu đề; không có email thì giữ.
    const tk = n.account !== undefined && !cliEmail(n) ? `@TK${n.account}` : ''
    const who =
      n.kind === 'main'
        ? `Điều phối${n.model ? ` · ${n.model}` : ''}`
        : `${n.kind === 'cli' ? 'CLI' : (n.agentType ?? 'subagent')} · ${n.model || '?'}${tk}`
    const meta = `${open ? '▾' : '▸'} ${n.stepCount} bước · ${fmtDuration((n.endedAt ?? now) - n.startedAt)}${n.cost !== undefined ? ` · ~${n.cost.toFixed(2)} USD` : ''}`
    return (
      <Box key={`card-${n.id}`} flexDirection="column" borderStyle="round" borderColor={COLOR[n.state]} paddingX={1} width={38} flexShrink={0}>
        <Text bold color={COLOR[n.state]} wrap="truncate-end">
          {ICON[n.state]} {who}
        </Text>
        {n.kind !== 'main' && <Text wrap="truncate-end">{n.title}</Text>}
        {cliEmail(n) && <Text dimColor wrap="truncate-end">{cliEmail(n)}</Text>}
        <Button key={`toggle-${n.id}`} plain onPress={() => toggle(n.id)}>
          <Text dimColor>{meta}</Text>
        </Button>
        {open &&
          n.steps.slice(-SHOWN_STEPS).map(s => (
            <Text key={`step-${n.id}-${s.id}`} color={s.state === 'err' ? 'error' : s.state === 'run' ? 'claude' : undefined} dimColor={s.state === 'ok'} wrap="truncate-end">
              {ICON[s.state]} {s.tool} {s.label}
            </Text>
          ))}
        {open && n.stepCount > SHOWN_STEPS && <Text dimColor>… {n.stepCount - SHOWN_STEPS} bước trước</Text>}
        {n.kind === 'subagent' && (
          <Button key={`view-${n.id}`} plain onPress={() => $.ui.view({ agentId: n.id })}>
            <Text color="suggestion">↗ xem transcript</Text>
          </Button>
        )}
      </Box>
    )
  }

  const branch = (n: ConductorNode, depth: number): ReturnType<typeof card> => {
    const kids = depth >= MAX_DEPTH ? [] : children(n.id)
    return (
      <Box key={`branch-${n.id}`} flexDirection="row" alignItems="flex-start" flexShrink={0}>
        {card(n)}
        {kids.length > 0 && (
          <Box key={`kids-${n.id}`} flexDirection="column" flexShrink={0}>
            {kids.map((c, i) => (
              <Box key={`edge-${c.id}`} flexDirection="row" alignItems="flex-start" flexShrink={0}>
                <Box marginTop={1} flexShrink={0}>
                  <Text color="subtle">{kids.length === 1 ? '────▶ ' : i === 0 ? '──┬─▶ ' : i === kids.length - 1 ? '  └─▶ ' : '  ├─▶ '}</Text>
                </Box>
                {branch(c, depth + 1)}
              </Box>
            ))}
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
      <Text bold>
        CONDUCTOR <Text dimColor>· {runningCount} đang chạy · {counts.length} việc</Text>
      </Text>
      <Box flexDirection="row" flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {`TÀI KHOẢN · ${busy ? 'đang đọc…' : at > 0 ? `cập nhật ${Math.max(0, Math.floor((now - at) / 60_000))}' trước` : 'chưa đọc'} `}
        </Text>
        <Button key="quota-refresh" plain onPress={quotaOpts.onRefresh}>
          <Text color="suggestion">↻</Text>
        </Button>
      </Box>
      {accs.map(a => {
        // Khớp pickAccount: thiếu usage hoặc thiếu pct coi như đã dùng 100%.
        const over = !a.hasUsage || (a.h5 ?? 100) >= quotaOpts.max5h || (a.d7 ?? 100) >= quotaOpts.max7d
        const level = prio[a.number] ?? 'thuong'
        const body =
          a.status === 'ok'
            ? `5h còn ${left(a.h5)}% · 7d còn ${left(a.d7)}%${a.h5Reset ? `  ↻${fmtReset(a.h5Reset, now)}` : ''}`
            : a.status === 'relogin_required'
              ? 'cần đăng nhập lại'
              : a.status
        const color = a.status !== 'ok' ? 'error' : over ? 'warning' : undefined
        // Dòng 1: email (không có thì TK{n}; đậm nếu đang đăng nhập) + nút mức ưu tiên; dòng 2: quota, thụt vào.
        return (
          <Box key={`acc-${a.number}`} flexDirection="column" flexShrink={0}>
            <Box flexDirection="row" flexShrink={0}>
              <Box flexShrink={1}>
                <Text bold={a.active} wrap="truncate-end">
                  {a.email ?? `TK${a.number}`}
                </Text>
              </Box>
              {a.active && (
                <Box flexShrink={0}>
                  <Text dimColor>{' · đang đăng nhập'}</Text>
                </Box>
              )}
              <Box flexShrink={0}>
                <Text>{'  '}</Text>
              </Box>
              <Box flexShrink={0}>
                <Button key={`prio-${a.number}`} plain onPress={() => void cyclePrio($, a.number).catch(() => undefined)}>
                  <Text color={level === 'uu-tien' ? 'claude' : undefined} dimColor={level === 'khong-dung'}>
                    {PRIO_LABEL[level]}
                  </Text>
                </Button>
              </Box>
            </Box>
            <Text color={color} wrap="truncate-end">
              {`  ${body}`}
            </Text>
          </Box>
        )
      })}
      {qErr && <Text dimColor wrap="truncate-end">{`Lỗi đọc quota: ${qErr}`}</Text>}
      {(broken.length > 0 || history.length > 0) && (
        <Box flexDirection="column" flexShrink={0} marginTop={1}>
          <Text bold>VIỆC TRƯỚC ĐÓ</Text>
          {broken.map(j => (
            <Box key={`broken-${j.id}`} flexDirection="column" flexShrink={0}>
              <Text color="warning" wrap="truncate-end">{`⚠ ${j.title}`}</Text>
              <Text dimColor wrap="truncate-end">
                {`  ${j.model} · ${j.email ?? accs.find(a => a.number === j.account)?.email ?? `TK${j.account}`} · ${j.stepCount} bước · ${fmtAgo(now - jobEnd(j))}`}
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
              <Text key={`history-${j.id}`} dimColor wrap="truncate-end">
                {`${j.state === 'ok' ? '✓' : '✗'} ${j.title} · ${j.model} · ${fmtAgo(now - jobEnd(j))}`}
              </Text>
            ))}
        </Box>
      )}
      {main ? (
        <Box overflowX="scroll" flexDirection="column">
          {branch(main, 0)}
        </Box>
      ) : (
        <Text dimColor>Chưa có việc nào được giao.</Text>
      )}
    </Box>
  )
}
