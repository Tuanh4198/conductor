import { atom, read, update } from 'claude-code'
import type { EngineInterface, Hook } from 'claude-code'

import type { ConductorNode, ConductorStep, QuotaAccount } from '../types'

type RenderEvent = Parameters<Hook<'ui.render'>>[1]

export const PANE = 'conductor-tree'

export const tree = atom({ plugin: 'conductor', key: 'tree' } as const, {} as Record<string, ConductorNode>, { shape: 'tree-1' })
export const collapsed = atom({ plugin: 'conductor', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
export const accounts = atom({ plugin: 'conductor', key: 'accounts' } as const, [] as QuotaAccount[], { shape: 'accounts-1' })
export const quotaAt = atom({ plugin: 'conductor', key: 'quotaAt' } as const, 0)
export const quotaErr = atom({ plugin: 'conductor', key: 'quotaErr' } as const, '')
export const quotaBusy = atom({ plugin: 'conductor', key: 'quotaBusy' } as const, false)
export const tick = atom({ plugin: 'conductor', key: 'tick' } as const, 0)

/** Giới hạn để cây không phình mãi trong phiên dài. */
const MAX_NODES = 80
const MAX_STEPS = 40
/** Số bước hiện trong một thẻ đang mở. */
const SHOWN_STEPS = 6
/** Độ sâu tối đa vẽ ra (phòng vòng lặp cha – con). */
const MAX_DEPTH = 8

/** Bỏ các nút đã xong cũ nhất khi vượt MAX_NODES (giữ nút gốc và nút đang chạy). */
function prune(t: Record<string, ConductorNode>): Record<string, ConductorNode> {
  const ids = Object.keys(t)
  if (ids.length <= MAX_NODES) return t
  const drop = Object.values(t)
    .filter(n => n.id !== 'main' && n.state !== 'run')
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, ids.length - MAX_NODES)
    .map(n => n.id)
  const out = { ...t }
  for (const id of drop) delete out[id]
  return out
}

/** Bảo đảm có nút gốc (phiên điều phối). */
export async function ensureMain($: EngineInterface, model?: string): Promise<void> {
  const now = await $.clock.now()
  await update($, tree, t => {
    const m = t['main']
    if (m) return model && !m.model ? { ...t, main: { ...m, model } } : t
    const main: ConductorNode = { id: 'main', parent: 'main', kind: 'main', title: 'Điều phối', model: model ?? '', state: 'run', startedAt: now, steps: [], stepCount: 0 }
    return { ...t, main }
  })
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
  })
}

export async function patchNode($: EngineInterface, id: string, p: Partial<ConductorNode>): Promise<void> {
  await update($, tree, t => {
    const n = t[id]
    return n ? { ...t, [id]: { ...n, ...p } } : t
  })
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
    return { ...t, [nodeId]: { ...n, steps: [...n.steps, step].slice(-MAX_STEPS), stepCount: n.stepCount + 1 } }
  })
}

export async function endStep($: EngineInterface, nodeId: string, stepId: string, state: ConductorStep['state']): Promise<void> {
  await update($, tree, t => {
    const n = t[nodeId]
    if (!n) return t
    return { ...t, [nodeId]: { ...n, steps: n.steps.map(s => (s.id === stepId ? { ...s, state } : s)) } }
  })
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
export async function renderPane($: EngineInterface, e: RenderEvent, quotaOpts: { onRefresh: () => void; max5h: number; max7d: number }) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const t = await read($, tree)
  const closed = new Set(await read($, collapsed))
  const accs = await read($, accounts)
  const at = await read($, quotaAt)
  const qErr = await read($, quotaErr)
  const busy = await read($, quotaBusy)
  await read($, tick) // đăng ký vẽ lại theo nhịp (việc đang chạy, mỗi phút để "X' trước" tăng)
  const now = await $.clock.now()

  const children = (id: string) =>
    Object.values(t)
      .filter(n => n.parent === id && n.id !== id)
      .sort((a, b) => a.startedAt - b.startedAt)

  const toggle = (id: string) => update($, collapsed, c => (c.includes(id) ? c.filter(x => x !== id) : [...c, id]))

  /** Email của tài khoản worker CLI, nếu có trong dữ liệu quota. */
  const cliEmail = (n: ConductorNode) => (n.kind === 'cli' && n.account !== undefined ? accs.find(a => a.number === n.account)?.email : undefined)

  const card = (n: ConductorNode) => {
    const open = !closed.has(n.id)
    const who =
      n.kind === 'main'
        ? `Điều phối${n.model ? ` · ${n.model}` : ''}`
        : `${n.kind === 'cli' ? 'CLI' : (n.agentType ?? 'subagent')} · ${n.model || '?'}${n.account !== undefined ? `@TK${n.account}` : ''}`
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
        const head = `TK${a.number}${a.active ? '*' : ''}`
        const body =
          a.status === 'ok'
            ? `5h còn ${left(a.h5)}% · 7d còn ${left(a.d7)}%${a.h5Reset ? `  ↻${fmtReset(a.h5Reset, now)}` : ''}`
            : a.status === 'relogin_required'
              ? 'cần đăng nhập lại'
              : a.status
        const color = a.status !== 'ok' ? 'error' : over ? 'warning' : undefined
        if (!a.email) {
          return (
            <Text key={`acc-${a.number}`} bold={a.active} color={color} wrap="truncate-end">
              {`${head}  ${body}`}
            </Text>
          )
        }
        // Có email: dòng 1 là tài khoản (đậm nếu đang đăng nhập), dòng 2 là quota, thụt vào.
        return (
          <Box key={`acc-${a.number}`} flexDirection="column" flexShrink={0}>
            <Text bold={a.active} wrap="truncate-end">
              {`${head} ${a.email}`}
            </Text>
            <Text color={color} wrap="truncate-end">
              {`  ${body}`}
            </Text>
          </Box>
        )
      })}
      {qErr && <Text dimColor wrap="truncate-end">{`Lỗi đọc quota: ${qErr}`}</Text>}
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
