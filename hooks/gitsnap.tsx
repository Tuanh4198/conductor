// ---- Ảnh chụp git của thư mục làm việc trước / sau khi worker chạy: biết file nào thật sự đổi nội dung, kể cả file đã bẩn từ trước ----

import type { EngineInterface } from 'claude-code'

type Api = EngineInterface

/** `files`: đường dẫn theo gốc repo → vân tay nội dung (file đã xoá: DELETED; repo con chưa theo dõi "dir/": OPAQUE). */
type GitSnap = { root: string; head: string; files: Map<string, string> }
export type GitChange = { path: string; isDeleted: boolean }
export type GitDelta = { root: string; changes: GitChange[] }

const DELETED = 'xoá'
const OPAQUE = 'dir'
/** Nhiều file bẩn hơn chừng này thì không chụp (coi như không xác định được). */
const MAX_FILES = 400
/** Hạn chung cho cả một lần chụp (mọi lệnh git cộng lại); quá hạn thì coi như không xác định được. */
const SNAP_MS = 10_000

/** stdout của một lệnh git, phải xong trước mốc `until` (ms); lỗi / quá hạn / bị cắt thì undefined. */
async function git($: Api, until: number, args: string[], stdin?: string): Promise<string | undefined> {
  try {
    const left = until - (await $.clock.now())
    if (left <= 0) return undefined
    const r = await $.process.run(['git', '--no-optional-locks', '-c', 'core.quotepath=false', ...args], { timeoutMs: left, ...(stdin !== undefined ? { stdin } : {}) })
    return r.exitCode === 0 && !r.isStdoutTruncated ? r.stdout : undefined
  } catch {
    return undefined
  }
}

/** Đọc `git status --porcelain -z`: các đường dẫn đang bẩn, cái nào đã bị xoá (tên cũ của file đổi tên cũng là đã xoá). */
export function parseStatus(out: string): GitChange[] {
  const tokens = out.split('\0')
  const list: GitChange[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? ''
    if (t.length < 4) continue
    const xy = t.slice(0, 2)
    list.push({ path: t.slice(3), isDeleted: xy.includes('D') && !xy.includes('U') })
    if (!/[RC]/.test(xy)) continue
    const from = tokens[++i]
    if (from && xy.includes('R')) list.push({ path: from, isDeleted: true })
  }
  return list
}

/** Chụp HEAD và vân tay mọi file đang bẩn; undefined khi không phải repo git, lệnh lỗi hay quá nhiều file. */
export async function takeSnapshot($: Api, deadline?: number): Promise<GitSnap | undefined> {
  const until = deadline ?? (await $.clock.now()) + SNAP_MS
  const root = (await git($, until, ['rev-parse', '--show-toplevel']))?.replace(/\r?\n$/, '')
  if (!root) return undefined
  const head = ((await git($, until, ['rev-parse', '--verify', '-q', 'HEAD'])) ?? '').trim()
  const out = await git($, until, ['status', '--porcelain', '-z', '--untracked-files=all'])
  if (out === undefined) return undefined
  const dirty = parseStatus(out)
  if (dirty.length > MAX_FILES) return undefined
  const files = new Map(dirty.map(c => [c.path, c.isDeleted ? DELETED : OPAQUE]))
  const toHash = dirty.filter(c => !c.isDeleted && !c.path.endsWith('/')).map(c => c.path)
  if (!toHash.length) return { root, head, files }
  if (toHash.some(p => p.includes('\n'))) return undefined // --stdin-paths mỗi dòng một đường dẫn
  const hashes = (await git($, until, ['hash-object', '--no-filters', '--stdin-paths'], toHash.map(p => `${root}/${p}\n`).join('')))?.trim().split(/\r?\n/)
  if (hashes?.length !== toHash.length) return undefined
  toHash.forEach((p, i) => files.set(p, hashes[i] ?? ''))
  return { root, head, files }
}

/**
 * File đổi từ lần chụp `before` tới giờ: vân tay khác, mới bẩn, biến khỏi status (đã commit / trả lại), và file trong các commit mới.
 * undefined = không xác định được (thiếu một trong hai ảnh chụp, repo khác, không so được commit).
 */
export async function changesSince($: Api, before: GitSnap | undefined): Promise<GitDelta | undefined> {
  if (!before) return undefined
  const until = (await $.clock.now()) + SNAP_MS
  const after = await takeSnapshot($, until)
  if (!after || after.root !== before.root) return undefined
  const paths = [...new Set([...before.files.keys(), ...after.files.keys()])].filter(p => before.files.get(p) !== after.files.get(p))
  const changes = paths.map((path): GitChange => ({ path, isDeleted: after.files.get(path) === DELETED }))
  if (after.head === before.head) return { root: after.root, changes }
  if (!after.head || !before.head) return undefined
  const out = await git($, until, ['diff', '--name-status', '-z', '--no-renames', '--no-relative', before.head, after.head])
  if (out === undefined) return undefined
  const tokens = out.split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) changes.push({ path: tokens[i + 1] ?? '', isDeleted: tokens[i] === 'D' })
  return { root: after.root, changes }
}
