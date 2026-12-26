// ---- Tự chạy kiểm tra (build, tsc…) sau khi worker sửa code. Lệnh chỉ lấy từ file cấu hình ở máy người dùng, không bao giờ từ repo ----

import type { EngineInterface } from 'claude-code'

import type { GitDelta } from './gitsnap.tsx'
import { isDocFile } from './guard.tsx'
import { type RiskChange, pathKey } from './risk.tsx'

type Api = EngineInterface

/** Một kiểm tra đã kiểm dữ liệu. `when` / `ext` rỗng = mọi file. */
export type Check = { name: string; when: string[]; ext: string[]; cwd: string; run: string[]; timeoutMs: number }
export type RepoChecks = { path: string; checks: Check[] }
/** Kết quả một kiểm tra: đạt, lỗi thật (trả worker sửa), hoặc không chạy được (môi trường: không có lệnh, quá hạn). */
export type CheckResult = { check: Check; how: 'dat' | 'loi' | 'moi-truong'; code?: number; tail: string }

export const CHECKS_FILE = '~/.claude/conductor-checks.json'
const DEFAULT_TIMEOUT_MIN = 5
/** $.process.run cho tối đa 10 phút. */
const MAX_TIMEOUT_MIN = 10
/** Phần cuối output gửi lại worker / hiện trong kết quả. */
export const TAIL_CHARS = 4000

const strs = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every(x => typeof x === 'string') ? (v as string[]) : undefined)

/** Đọc nội dung file cấu hình; sai chỗ nào thì trả câu lỗi dễ hiểu (cả file không dùng). */
export function parseChecks(text: string): { repos: RepoChecks[] } | { error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { error: `${CHECKS_FILE} không phải JSON hợp lệ` }
  }
  const repos = (raw as { repos?: unknown } | null)?.repos
  if (!Array.isArray(repos)) return { error: `${CHECKS_FILE} thiếu mảng "repos"` }
  const out: RepoChecks[] = []
  for (const [i, r] of repos.entries()) {
    const at = `repos[${i}]`
    const o = (r ?? {}) as Record<string, unknown>
    if (typeof o.path !== 'string' || !o.path.trim()) return { error: `${at}.path phải là đường dẫn repo` }
    if (!Array.isArray(o.checks)) return { error: `${at}.checks phải là mảng` }
    const checks: Check[] = []
    for (const [k, c] of o.checks.entries()) {
      const cat = `${at}.checks[${k}]`
      const x = (c ?? {}) as Record<string, unknown>
      const run = strs(x.run)
      if (typeof x.name !== 'string' || !x.name.trim()) return { error: `${cat}.name phải là chuỗi` }
      if (!run?.length || run.some(a => !a)) return { error: `${cat}.run phải là mảng chuỗi (argv), vd ["go","build","./..."]` }
      const when = typeof x.when === 'string' ? [x.when] : x.when === undefined ? [] : strs(x.when)
      if (!when) return { error: `${cat}.when phải là chuỗi hoặc mảng chuỗi` }
      const ext = x.ext === undefined ? [] : strs(x.ext)
      if (!ext) return { error: `${cat}.ext phải là mảng chuỗi, vd [".go"]` }
      if (x.cwd !== undefined && typeof x.cwd !== 'string') return { error: `${cat}.cwd phải là chuỗi` }
      if (typeof x.cwd === 'string' && (/^([a-z]:|[\\/])/i.test(x.cwd) || x.cwd.split(/[\\/]/).includes('..')))
        return { error: `${cat}.cwd phải là thư mục con tính từ gốc repo (không tuyệt đối, không có "..")` }
      const mins = x.timeoutMinutes === undefined ? DEFAULT_TIMEOUT_MIN : x.timeoutMinutes
      if (typeof mins !== 'number' || !(mins > 0)) return { error: `${cat}.timeoutMinutes phải là số phút > 0` }
      checks.push({
        name: x.name.trim(),
        when: when.map(w => w.replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase()).filter(Boolean),
        ext: ext.map(e => (e.startsWith('.') ? e : `.${e}`).toLowerCase()),
        cwd: typeof x.cwd === 'string' ? x.cwd.replace(/\\/g, '/').replace(/^\.\//, '') : '',
        run,
        timeoutMs: Math.min(mins, MAX_TIMEOUT_MIN) * 60_000,
      })
    }
    out.push({ path: o.path.trim(), checks })
  }
  return { repos: out }
}

/** Kiểm tra khớp các file đổi (đường dẫn tính từ gốc repo). `files` undefined = không biết file nào → mọi kiểm tra. */
export function pickChecks(checks: readonly Check[], files: readonly string[] | undefined): Check[] {
  if (!files) return [...checks]
  const low = files.map(f => f.replace(/\\/g, '/').toLowerCase())
  return checks.filter(c => low.some(f => (!c.when.length || c.when.some(w => f.startsWith(w))) && (!c.ext.length || c.ext.some(e => f.endsWith(e)))))
}

/** Một repo có file code đổi: gốc, file (tính từ gốc; undefined = không biết file nào). */
export type ChangedRepo = { root: string; files?: string[] }

/**
 * Repo có file code đổi, theo git (`delta`). Không xác định được (delta undefined, hoặc repo con chụp lỗi) thì lấy các repo trong cấu hình
 * mà lời gọi Edit / Write chạm tới, file = undefined. Chỉ đổi tài liệu thì không có repo nào.
 */
export function changedRepos(delta: GitDelta | undefined, edits: readonly RiskChange[], repos: readonly RepoChecks[], cwd?: string): ChangedRepo[] {
  const out = new Map<string, ChangedRepo>()
  const add = (root: string, file?: string) => {
    const key = pathKey(root)
    const cur = out.get(key)
    if (file === undefined) out.set(key, { root: cur?.root ?? root })
    else if (!cur) out.set(key, { root, files: [file] })
    else if (cur.files) cur.files.push(file)
  }
  const unknown: string[] = [] // khoá các vùng không xác định được
  for (const c of delta?.changes ?? []) {
    if (c.isUnknown) unknown.push(pathKey(c.path))
    else if (!isDocFile(c.path)) add(c.root ?? delta?.root ?? '', c.path)
  }
  const isUnknownAt = (key: string) => !delta || unknown.some(u => key === u || key.startsWith(`${u}/`))
  for (const e of edits) {
    if (!e.path || isDocFile(e.path)) continue
    const key = pathKey(e.path, cwd)
    if (!isUnknownAt(key)) continue
    const repo = repos.find(r => key.startsWith(`${pathKey(r.path)}/`))
    if (repo) add(repo.path)
  }
  return [...out.values()]
}

/** Cấu hình của repo `root` (so đường dẫn đã chuẩn hoá). */
export const repoConfig = (repos: readonly RepoChecks[], root: string): RepoChecks | undefined => repos.find(r => pathKey(r.path) === pathKey(root))

/** Tên ngắn của repo để hiện. */
export const repoName = (root: string): string => root.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || root

/** Hai thư mục lồng nhau (hoặc trùng). */
export function isNested(a: string, b: string): boolean {
  const [x, y] = [pathKey(a), pathKey(b)]
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)
}

const cmdText = (c: Check) => c.run.join(' ')

/** Lời nhắn trả worker sửa lỗi kiểm tra. */
export function fixPrompt(fails: readonly CheckResult[]): string {
  const parts = fails.map(f => `## ${f.check.name}\nLệnh: ${cmdText(f.check)}${f.check.cwd ? ` (trong ${f.check.cwd})` : ''}\nMã thoát: ${f.code ?? '?'}\nPhần cuối output:\n${f.tail}`)
  return [
    '[conductor] Kiểm tra tự động sau khi bạn sửa code CHƯA ĐẠT:',
    ...parts,
    '',
    'Sửa đúng các lỗi trên rồi báo lại ngắn gọn. KHÔNG tắt, bỏ qua hay nới lỏng kiểm tra (không sửa cấu hình lint / tsconfig / build để lỗi biến mất). Lỗi có sẵn từ trước hoặc không do phần bạn sửa gây ra thì nói rõ, không sửa lan sang chỗ khác.',
  ].join('\n')
}

/** Dòng "Kiểm tra: …" ở kết quả giao_viec. */
export function checkLine(results: readonly CheckResult[], rounds: number, note = ''): string {
  const fails = results.filter(r => r.how === 'loi')
  const envs = results.filter(r => r.how === 'moi-truong')
  const lines: string[] = []
  if (!fails.length && !envs.length) return `Kiểm tra: đạt (${results.map(r => r.check.name).join(', ')})${rounds ? ` sau ${rounds} lần sửa` : ''}.`
  if (fails.length) {
    lines.push(
      `Kiểm tra: CHƯA ĐẠT${rounds ? ` sau ${rounds} lần sửa` : ''}: ${fails.map(f => `${f.check.name} (exit ${f.code ?? '?'})`).join(', ')}${note ? ` — ${note}` : ''} → việc CHƯA được báo xong: sửa tiếp rồi chạy lại kiểm tra.`,
    )
    for (const f of fails) lines.push(`--- ${f.check.name}: ${cmdText(f.check)}`, f.tail.slice(-1500))
  }
  for (const e of envs) lines.push(`Kiểm tra: không chạy được ${e.check.name} (${cmdText(e.check)}): ${e.tail.slice(0, 300)} — CHƯA KIỂM CHỨNG, báo người dùng (không trả worker sửa).`)
  const ok = results.filter(r => r.how === 'dat')
  if (ok.length) lines.push(`Kiểm tra đạt: ${ok.map(r => r.check.name).join(', ')}.`)
  return lines.join('\n')
}

// ---- Phần gọi engine ----

/** Đọc cấu hình ở máy người dùng. Không có file = không có repo nào; file hỏng = câu lỗi. Không throw. */
export async function readChecks($: Api): Promise<{ repos: RepoChecks[]; error?: string }> {
  try {
    const home = String((await $.env.get('USERPROFILE')) ?? '') || String((await $.env.get('HOME')) ?? '')
    if (!home) return { repos: [] }
    const file = `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.claude/conductor-checks.json`
    if (!(await $.fs.exists(file))) return { repos: [] }
    const parsed = parseChecks(String(await $.fs.read(file)))
    return 'error' in parsed ? { repos: [], error: parsed.error } : parsed
  } catch (err) {
    return { repos: [], error: `không đọc được ${CHECKS_FILE} (${String(err).slice(0, 200)})` }
  }
}

/** Hàng đợi theo repo: kiểm tra của cùng một repo không chạy chồng nhau. */
const repoLocks = new Map<string, Promise<unknown>>()

/** Chạy lần lượt các kiểm tra của một repo (giữ khoá repo). `onStart` / `onEnd` để hiện tiến độ. */
export async function runChecks(
  $: Api,
  root: string,
  checks: readonly Check[],
  until: number,
  onStart: (c: Check) => Promise<void>,
  onEnd: (r: CheckResult) => Promise<void>,
): Promise<CheckResult[]> {
  const key = pathKey(root)
  const prev = repoLocks.get(key) ?? Promise.resolve()
  const job = prev.then(async () => {
    const results: CheckResult[] = []
    for (const check of checks) {
      await onStart(check)
      const r = await runOne($, root, check, until)
      results.push(r)
      await onEnd(r)
      if (r.tail === OUT_OF_TIME) {
        // Hết trần thời gian của việc: dừng, các kiểm tra sau không chạy nhưng vẫn được liệt kê.
        results.push(...checks.slice(results.length).map((c): CheckResult => ({ check: c, how: 'moi-truong', tail: OUT_OF_TIME })))
        break
      }
    }
    return results
  })
  const tail = job.catch(() => undefined)
  repoLocks.set(key, tail)
  try {
    return await job
  } finally {
    if (repoLocks.get(key) === tail) repoLocks.delete(key)
  }
}

/** Lý do khi kiểm tra bị dừng vì hết trần thời gian (hardMs) của việc. */
export const OUT_OF_TIME = 'hết trần thời gian của việc'

/**
 * Chạy một kiểm tra, tối đa min(timeout của nó, thời gian còn tới `until`). $.process.run ném lỗi khi không khởi động được lệnh hoặc quá hạn
 * (tài liệu engine); phòng thêm: exitCode không phải số, hoặc chạy hết thời hạn mới thoát, cũng là quá hạn. Quá hạn luôn là "không chạy được".
 */
async function runOne($: Api, root: string, check: Check, until: number): Promise<CheckResult> {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const cwd = check.cwd ? `${base}/${check.cwd}` : base
  const startAt = await $.clock.now()
  const left = until - startAt
  if (left <= 0) return { check, how: 'moi-truong', tail: OUT_OF_TIME }
  const timeoutMs = Math.min(check.timeoutMs, left)
  const late = () => (timeoutMs < check.timeoutMs ? OUT_OF_TIME : `quá hạn ${timeoutMs < 60_000 ? `${Math.round(timeoutMs / 1000)} giây` : `${Math.round(timeoutMs / 60_000)} phút`}`)
  try {
    const r = await $.process.run(check.run, { cwd, timeoutMs })
    if (r.exitCode === 0) return { check, how: 'dat', code: 0, tail: '' }
    if (typeof r.exitCode !== 'number' || (await $.clock.now()) - startAt >= timeoutMs) return { check, how: 'moi-truong', tail: late() }
    return { check, how: 'loi', code: r.exitCode, tail: `${r.stdout}\n${r.stderr}`.trim().slice(-TAIL_CHARS) }
  } catch (err) {
    // Không khởi động được lệnh (không tìm thấy) hoặc quá hạn: lỗi môi trường, không phải lỗi code.
    const isLate = (await $.clock.now()) - startAt >= timeoutMs || /time ?out|timed out/i.test(String(err))
    return { check, how: 'moi-truong', tail: isLate ? late() : String(err).slice(0, 300) }
  }
}
