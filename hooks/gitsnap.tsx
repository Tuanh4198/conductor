// ---- Ảnh chụp git của thư mục làm việc trước / sau khi worker chạy: biết file nào thật sự đổi nội dung, kể cả file đã bẩn từ trước ----

import type { EngineInterface } from 'claude-code'

type Api = EngineInterface

/** `files`: đường dẫn theo gốc repo → vân tay nội dung (file đã xoá: DELETED; repo con chưa theo dõi "dir/": OPAQUE). */
type GitSnap = { root: string; head: string; files: Map<string, string> }
/**
 * `root`: gốc repo con chứa file (đường dẫn tính từ đó); không có = repo của thư mục làm việc.
 * `isUnknown`: phần không xác định được (repo con chụp lỗi / quá MAX_SUBS, đường dẫn tuyệt đối "…/repo/").
 */
export type GitChange = { path: string; isDeleted: boolean; root?: string; isUnknown?: boolean }
/** `subs`: tên các repo con (thư mục cấp 1 có `.git`) của thư mục làm việc. */
export type GitDelta = { root: string; changes: GitChange[]; subs?: string[] }
/** Ảnh chụp thư mục làm việc: repo của chính nó (nếu có) và từng repo con (undefined = chụp lỗi; quá MAX_SUBS thì không chụp). */
export type WorkSnap = { cwd: string; main?: GitSnap; subs: { name: string; snap?: GitSnap }[] }

const DELETED = 'xoá'
const OPAQUE = 'dir'
/** Nhiều file bẩn hơn chừng này thì không chụp (coi như không xác định được). */
const MAX_FILES = 400
/** Hạn chung cho cả một lần chụp (mọi lệnh git cộng lại); quá hạn thì coi như không xác định được. */
const SNAP_MS = 10_000
/** Chụp tối đa chừng này repo con; thừa thì phần đó không xác định được. */
const MAX_SUBS = 12

/** stdout của một lệnh git, phải xong trước mốc `until` (ms); lỗi / quá hạn / bị cắt thì undefined. */
async function git($: Api, until: number, args: string[], stdin?: string, cwd?: string): Promise<string | undefined> {
  try {
    const left = until - (await $.clock.now())
    if (left <= 0) return undefined
    const r = await $.process.run(['git', '--no-optional-locks', '-c', 'core.quotepath=false', ...args], { timeoutMs: left, ...(stdin !== undefined ? { stdin } : {}), ...(cwd ? { cwd } : {}) })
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
async function snapRepo($: Api, until: number, cwd?: string): Promise<GitSnap | undefined> {
  const root = (await git($, until, ['rev-parse', '--show-toplevel'], undefined, cwd))?.replace(/\r?\n$/, '')
  if (!root) return undefined
  const head = ((await git($, until, ['rev-parse', '--verify', '-q', 'HEAD'], undefined, cwd)) ?? '').trim()
  const out = await git($, until, ['status', '--porcelain', '-z', '--untracked-files=all'], undefined, cwd)
  if (out === undefined) return undefined
  const dirty = parseStatus(out)
  if (dirty.length > MAX_FILES) return undefined
  const files = new Map(dirty.map(c => [c.path, c.isDeleted ? DELETED : OPAQUE]))
  const toHash = dirty.filter(c => !c.isDeleted && !c.path.endsWith('/')).map(c => c.path)
  if (!toHash.length) return { root, head, files }
  if (toHash.some(p => p.includes('\n'))) return undefined // --stdin-paths mỗi dòng một đường dẫn
  const hashes = (await git($, until, ['hash-object', '--no-filters', '--stdin-paths'], toHash.map(p => `${root}/${p}\n`).join(''), cwd))?.trim().split(/\r?\n/)
  if (hashes?.length !== toHash.length) return undefined
  toHash.forEach((p, i) => files.set(p, hashes[i] ?? ''))
  return { root, head, files }
}

/** Tên các thư mục cấp 1 có `.git` (thư mục hoặc file); lỗi thì coi như không có. */
async function subRepos($: Api, cwd: string): Promise<string[]> {
  try {
    const dirs = (await $.fs.list(cwd)).filter(d => d.kind === 'dir' && d.name !== '.git').map(d => d.name)
    const has = await Promise.all(dirs.map(d => $.fs.exists(`${cwd}/${d}/.git`).catch(() => false)))
    return dirs.filter((_, i) => has[i]).sort()
  } catch {
    return []
  }
}

/**
 * Chụp thư mục làm việc: repo của nó và các repo con (song song, chung một hạn SNAP_MS). undefined = không chụp được gì
 * (không phải repo và không có repo con, hoặc repo của chính thư mục chụp lỗi).
 */
export async function takeSnapshot($: Api, deadline?: number): Promise<WorkSnap | undefined> {
  const until = deadline ?? (await $.clock.now()) + SNAP_MS
  const cwd = String((await $.session.cwd().catch(() => '')) ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  const names = cwd ? await subRepos($, cwd) : []
  const [main, ...snaps] = await Promise.all([snapRepo($, until), ...names.slice(0, MAX_SUBS).map(n => snapRepo($, until, `${cwd}/${n}`))])
  if (!main && (!names.length || (await $.fs.exists(`${cwd}/.git`).catch(() => true)))) return undefined
  return { cwd, ...(main ? { main } : {}), subs: names.map((name, i) => ({ name, ...(snaps[i] ? { snap: snaps[i] } : {}) })) }
}

/** File đổi của một repo giữa hai ảnh chụp; undefined = không so được commit. */
async function repoChanges($: Api, until: number, before: GitSnap, after: GitSnap, cwd?: string): Promise<GitChange[] | undefined> {
  const paths = [...new Set([...before.files.keys(), ...after.files.keys()])].filter(p => before.files.get(p) !== after.files.get(p))
  const changes = paths.map((path): GitChange => ({ path, isDeleted: after.files.get(path) === DELETED }))
  if (after.head === before.head) return changes
  if (!after.head || !before.head) return undefined
  const out = await git($, until, ['diff', '--name-status', '-z', '--no-renames', '--no-relative', before.head, after.head], undefined, cwd)
  if (out === undefined) return undefined
  const tokens = out.split('\0')
  for (let i = 0; i + 1 < tokens.length; i += 2) changes.push({ path: tokens[i + 1] ?? '', isDeleted: tokens[i] === 'D' })
  return changes
}

/**
 * File đổi từ lần chụp `before` tới giờ: vân tay khác, mới bẩn, biến khỏi status (đã commit / trả lại), và file trong các commit mới;
 * gồm cả từng repo con (repo con chụp lỗi / quá MAX_SUBS: một mục isUnknown, không bỏ qua). Mục "repo-con/" của repo cha không tính trùng.
 * undefined = không xác định được (thiếu một trong hai ảnh chụp, repo khác, không so được commit).
 */
export async function changesSince($: Api, before: WorkSnap | undefined): Promise<GitDelta | undefined> {
  if (!before) return undefined
  const until = (await $.clock.now()) + SNAP_MS
  const after = await takeSnapshot($, until)
  if (!after || after.cwd !== before.cwd || !before.main !== !after.main || (before.main && after.main?.root !== before.main.root)) return undefined
  const cwd = after.cwd
  const names = [...new Set([...before.subs, ...after.subs].map(s => s.name))].sort()
  const subResults = await Promise.all(
    names.map(async (name): Promise<{ name: string; changes?: GitChange[] }> => {
      const [b, a] = [before.subs.find(s => s.name === name)?.snap, after.subs.find(s => s.name === name)?.snap]
      if (!b || !a || a.root !== b.root) return { name }
      const changes = await repoChanges($, until, b, a, `${cwd}/${name}`)
      return { name, ...(changes ? { changes: changes.map(c => ({ ...c, root: a.root })) } : {}) }
    }),
  )
  const own = new Set(subResults.filter(r => r.changes).map(r => `${r.name}/`))
  const main = before.main && after.main ? await repoChanges($, until, before.main, after.main) : []
  if (!main) return undefined
  const changes = [
    ...main.filter(c => !own.has(c.path)),
    ...subResults.flatMap(r => r.changes ?? [{ path: `${cwd}/${r.name}/`, isDeleted: false, isUnknown: true }]),
  ]
  return { root: after.main?.root ?? cwd, changes, subs: names }
}
