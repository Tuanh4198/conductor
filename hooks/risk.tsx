// ---- Mức rủi ro của code vừa sửa: hàm thuần (không đụng engine), quyết định có phải review không và review mức nào ----

import type { RiskLevel, RiskLog, RiskState } from '../types'
import type { GitDelta } from './gitsnap.tsx'
import { type PathCtx, isDocFile, isScratchPath } from './guard.tsx'

/** Một thay đổi file. `lines` = số dòng đổi thật; undefined = không xác định được (ghi cả file, replace_all, sửa bằng Bash…). */
export type RiskChange = { path: string; lines?: number; repo?: string }

export const RISK_NONE: RiskState = { level: '', lines: 0, files: [], reason: '' }
export const RISK_LOG: RiskLog = { seq: 0, mark: 0, parts: [] }
/** Quá chừng này file thì không còn là mức nhẹ. */
const LIGHT_MAX_FILES = 2
/** Trần ô bảng so dòng; hai đoạn dài hơn thì lấy số dòng của đoạn dài (tính dư, an toàn). */
const DIFF_CELLS_MAX = 250_000
const RANK: Record<RiskLevel, number> = { '': 0, nhe: 1, thuong: 2, cao: 3 }

/** Từ (đã tách khỏi tên thư mục / file) cho biết đường dẫn nhạy cảm. 'author', 'important' không khớp. */
const HIGH_WORD =
  /^(migrat(e|ions?)|alembic|prisma|terraform|sql|o?auth(?!or(?!i[sz]|ity))\w*|\w+auth|login\w*|signin|signon|session\w*|\w*middleware\w*|iam|polic(y|ies)|rbac|acl|oidc|sso|jwt|accesscontrol\w*|securit(y|ies)|crypto\w*|(en|de)crypt\w*|secrets?|credentials?|passwords?|api_?keys?|upload(s|er|ers|ing)?|import(s|er|ers|ing)?|payments?|billing|checkout|mcp)$/
/** Hai từ liền nhau ghép lại mới có nghĩa: "access-control", "apiKey", "sign-in". */
const HIGH_PAIR = /^(accesscontrols?|apikeys?|signin|signon)$/
/** Khớp cả khi viết liền trong tên package Go: rolebinding, userrole. */
const HIGH_PART = /role|permission|keycloak/
/** Từ thường chứa các chuỗi trên: bỏ đi trước khi dò. */
const PLAIN_WORD = /tokeni[sz]\w*|petroleum|casserole|parole|enrole/g
/** Design token (màu, cỡ chữ…): file style, tên chỉ gồm từ giao diện ("design-tokens"), hoặc file "tokens" trong thư mục style. */
const STYLE_EXT = /\.(css|scss|sass|less|styl)$/
const STYLE_WORD = /^(design|themes?|colou?rs?|styles?|spacing|typography|palette|designtokens?)$/
const STYLE_DIR = /^(themes?|styles?|css|design-(tokens?|system))$/
/** CI, Docker, cấu hình môi trường: so trên tên file (đã hạ chữ thường). */
const HIGH_FILE =
  /^(\.gitlab-ci.*|jenkinsfile.*|azure-pipelines.*|bitbucket-pipelines.*|.*\.tf(vars)?|dockerfile.*|.*\.dockerfile|docker-compose.*|compose\.ya?ml|\.env.*|.*\.env|environments?([.-]\w+)*\.[cm]?[jt]s|application([.-].*)?\.(ya?ml|properties)|appsettings.*\.json|schema\.\w+|.*_schema\.go|(.*[.-])?config[.-](prod|production|staging|dev|development)\.[cm]?[jt]s|.*\.prisma|(?![jt]sconfig)(.*[.-])?(prod|production|staging|dev|development)\.(ya?ml|json|toml|ini|conf|properties))$/
/** CI, hạ tầng, AI: so trên cả đường dẫn (đã hạ chữ thường). */
const HIGH_DIR = /(^|\/)(\.github\/(workflows|actions)|\.gitlab\/ci|\.circleci|internal\/ai)([/.]|$)|(^|[/._-])(helm|k8s|kubernetes)([/._-]|$)/

/** Tách tên thành từ thường: "useAuthToken" → use, auth, token; "order_import.go" → order, import, go. */
const wordsOf = (segment: string): string[] =>
  segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)

/** Bỏ phần thư mục làm việc ở đầu, để tên repo / thư mục cha ("auth-service") không làm mọi file thành nhạy cảm. */
export function relativeTo(path: string, cwd = ''): string {
  const p = path.replace(/\\/g, '/')
  const base = `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/`
  return base.length > 1 && p.toLowerCase().startsWith(base.toLowerCase()) ? p.slice(base.length) : p
}

/** Đường dẫn thuộc vùng rủi ro cao: migration / SQL, phân quyền, đăng nhập, bí mật, upload / import, thanh toán, CI, Docker, cấu hình môi trường, AI, MCP. */
export function isHighRiskPath(path: string, cwd?: string): boolean {
  const segs = relativeTo(path, cwd).split('/').filter(Boolean)
  const low = segs.map(s => s.toLowerCase())
  const base = low[low.length - 1] ?? ''
  if (HIGH_FILE.test(base) || HIGH_DIR.test(low.join('/'))) return true
  const isInStyleDir = low.slice(0, -1).some(s => STYLE_DIR.test(s))
  return segs.some((s, i) => {
    const words = wordsOf(s)
    const isWordHigh = (w: string, k: number) => {
      const next = words[k + 1] ?? ''
      if (w === 'import' && /^maps?$/.test(next)) return false // import map của trình duyệt
      return HIGH_WORD.test(w) || HIGH_PAIR.test(w + next) || HIGH_PART.test(w.replace(PLAIN_WORD, ''))
    }
    if (words.some(isWordHigh)) return true
    const isFile = i === segs.length - 1
    const name = isFile ? wordsOf(s.replace(/\.[^.]+$/, '')) : words
    if (!name.some(w => w.replace(PLAIN_WORD, '').includes('token'))) return false
    const others = name.filter(w => !/^tokens?$/.test(w))
    const isDesign = (isFile && STYLE_EXT.test(base)) || (others.length ? others.every(w => STYLE_WORD.test(w)) : isInStyleDir)
    return !isDesign
  })
}

/** Số dòng khác nhau thật giữa hai đoạn (thêm, bớt hay thay một dòng đều tính 1). */
export function changedLineCount(before: string, after: string): number {
  if (before === after) return 0
  const split = (s: string) => (s ? s.split(/\r?\n/) : [])
  let [a, b] = [split(before), split(after)]
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  a = a.slice(head, a.length - tail)
  b = b.slice(head, b.length - tail)
  if (!a.length || !b.length || a.length * b.length > DIFF_CELLS_MAX) return Math.max(a.length, b.length, 1)
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (const [i, line] of a.entries()) {
    const next = [i + 1]
    for (const [k, other] of b.entries()) next.push(Math.min((row[k + 1] ?? 0) + 1, (next[k] ?? 0) + 1, (row[k] ?? 0) + (line === other ? 0 : 1)))
    row = next
  }
  return row[b.length] ?? 1
}

/** Thay đổi của một lời gọi Edit / Write / NotebookEdit. Chỉ Edit thường (không replace_all, không tạo file) mới biết số dòng. */
export function changeOf(tool: string, input: unknown): RiskChange {
  const o = (input ?? {}) as Record<string, unknown>
  const path = typeof o.file_path === 'string' ? o.file_path : typeof o.notebook_path === 'string' ? o.notebook_path : ''
  const isCounted = tool === 'Edit' && typeof o.old_string === 'string' && !!o.old_string && typeof o.new_string === 'string' && !o.replace_all
  return isCounted ? { path, lines: changedLineCount(o.old_string as string, o.new_string as string) } : { path }
}

/** Cộng dồn các thay đổi vào trạng thái; mức chỉ tăng. `maxLines` = 0: mọi thay đổi code đều từ mức thường. File tài liệu không tính. */
export function addRisk(state: RiskState, changes: readonly RiskChange[], maxLines: number, cwd?: string): RiskState {
  return changes.reduce((s, c): RiskState => {
    if (c.path && isDocFile(c.path)) return s
    const rel = relativeTo(c.path, cwd)
    // File trong repo con: so vùng nhạy cảm theo đường dẫn tính từ gốc repo con (tên repo không tính), lý do vẫn giữ tên repo.
    const inRepo = c.repo && rel.toLowerCase().startsWith(`${c.repo.toLowerCase()}/`) ? rel.slice(c.repo.length + 1) : undefined
    const files = s.files.some(f => f.toLowerCase() === rel.toLowerCase()) ? s.files : [...s.files, rel].slice(0, LIGHT_MAX_FILES + 1)
    const lines = s.lines + (c.lines ?? 0)
    const [level, reason]: [RiskLevel, string] =
      c.path && (inRepo !== undefined ? isHighRiskPath(inRepo) : isHighRiskPath(c.path, cwd))
        ? ['cao', rel]
        : !c.path
          ? ['thuong', 'không xác định được file đổi']
          : c.lines === undefined
            ? ['thuong', `không rõ số dòng đổi ở ${rel}`]
            : files.length > LIGHT_MAX_FILES
              ? ['thuong', `hơn ${LIGHT_MAX_FILES} file`]
              : maxLines <= 0 || lines > maxLines
                ? ['thuong', `${lines} dòng đổi`]
                : ['nhe', `${lines} dòng, ${files.length} file`]
    const isKept = RANK[s.level] > RANK[level] || (s.level === level && level !== 'nhe')
    return { level: isKept ? s.level : level, lines, files, reason: isKept ? s.reason : reason }
  }, state)
}

/** Dạng so sánh của đường dẫn: tuyệt đối (ghép `base`), bỏ '.' / '..', gạch xuôi, NFC; ổ đĩa Windows thì không phân biệt hoa thường. */
export function pathKey(path: string, base = ''): string {
  const p = path.replace(/\\/g, '/')
  const full = (/^([a-z]:)?\//i.test(p) ? p : `${base.replace(/\\/g, '/')}/${p}`).normalize('NFC')
  const out: string[] = []
  for (const seg of full.split('/')) {
    if (seg === '..') out.pop()
    else if (seg && seg !== '.') out.push(seg)
  }
  const key = out.join('/')
  return /^[a-z]:/i.test(key) ? key.toLowerCase() : key
}

/**
 * Thay đổi code của một worker CLI, ghép ba nguồn: lời gọi Edit / Write thành công (`edits`), đích ghi của lệnh Bash / PowerShell (`commands`)
 * và file đổi nội dung theo git (`git`, undefined = không xác định được → luôn từ mức thường). File git báo đổi mà không lời gọi Edit / Write nào
 * chạm tới, hoặc bị xoá, thì không rõ số dòng. Ngược lại, file đã Edit / Write mà git không thấy đổi (repo con trong thư mục cha, file bị ignore)
 * thì git không kiểm chứng được: không tin số dòng, kể cả file tài liệu. Không có gì cả thì trả một thay đổi không rõ file (an toàn).
 */
export function workerChanges(edits: readonly RiskChange[], commands: readonly RiskChange[], git: GitDelta | undefined, ctx: PathCtx = {}): RiskChange[] {
  const inRepo = edits.filter(e => !isScratchPath(e.path, ctx))
  if (!git) return tagRepos([...inRepo, ...commands, { path: '' }], undefined, ctx.cwd)
  if (!inRepo.length && !commands.length && !git.changes.length) return [{ path: '' }]
  const edited = inRepo.map(e => ({ ...e, key: pathKey(e.path, ctx.cwd) }))
  // Repo con: đường dẫn tính từ gốc repo con; mục không xác định được không dùng để kiểm chứng Edit nào.
  const seen = git.changes.map(c => ({ ...c, key: pathKey(c.path, c.root ?? git.root), isDir: c.path.endsWith('/') }))
  const known = seen.filter(c => !c.isUnknown)
  const isSame = (e: { key: string }, c: { key: string; isDir: boolean }) => (c.isDir ? e.key.startsWith(`${c.key}/`) : e.key === c.key)
  const own = edited.map(({ key, ...e }): RiskChange => (known.some(c => isSame({ key }, c)) ? e : { path: isDocFile(e.path) ? '' : e.path }))
  const others = seen.filter(c => c.isUnknown || (!isDocFile(c.path) && (c.isDeleted || !edited.some(e => isSame(e, c)))))
  return tagRepos([...own, ...commands, ...others.map((c): RiskChange => ({ path: c.root ? `${c.root}/${c.path}` : c.path }))], git.subs, ctx.cwd)
}

/** Gắn tên repo con cho thay đổi nằm trong nó (theo đường dẫn tính từ thư mục làm việc). */
function tagRepos(changes: RiskChange[], subs: readonly string[] | undefined, cwd?: string): RiskChange[] {
  if (!subs?.length) return changes
  return changes.map(c => {
    const rel = relativeTo(c.path, cwd).toLowerCase()
    const repo = subs.find(n => rel.startsWith(`${n.toLowerCase()}/`))
    return repo ? { ...c, repo } : c
  })
}

// ---- Sổ rủi ro theo phần: review bắt đầu thì chốt phần đang ghi; xong thì chỉ xoá các phần trước mốc đó ----

/** Ghi nhận thay đổi: cộng vào phần đang mở, hoặc mở phần mới nếu đã có review bắt đầu sau phần cuối. */
export function logChanges(log: RiskLog, changes: readonly RiskChange[], maxLines: number, cwd?: string): RiskLog {
  const last = log.parts[log.parts.length - 1]
  const open = last && last.seq > log.mark ? last : undefined
  const risk = addRisk(open?.risk ?? RISK_NONE, changes, maxLines, cwd)
  if (!risk.level) return log // chỉ có tài liệu
  const seq = log.seq + 1
  return { ...log, seq, parts: [...(open ? log.parts.slice(0, -1) : log.parts), { seq, risk }] }
}

/** Một review bắt đầu: mốc = số thứ tự của lần ghi nhận gần nhất. */
export const markReview = (log: RiskLog): RiskLog => ({ ...log, mark: log.seq })

/** Review bắt đầu ở `mark` đã xong: bỏ các phần tới mốc đó, phần ghi sau giữ nguyên. */
export const clearReviewed = (log: RiskLog, mark: number): RiskLog => ({ ...log, parts: log.parts.filter(p => p.seq > mark) })

/** Rủi ro gộp của mọi phần chưa review. */
export function totalRisk(log: RiskLog, maxLines: number): RiskState {
  return log.parts.reduce((s, { risk: r }): RiskState => {
    const lines = s.lines + r.lines
    const files = [...new Set([...s.files, ...r.files])].slice(0, LIGHT_MAX_FILES + 1)
    const top = RANK[r.level] > RANK[s.level] ? r : s
    if (top.level !== 'nhe') return { ...top, lines, files }
    const isLight = lines <= maxLines && files.length <= LIGHT_MAX_FILES
    return { level: isLight ? 'nhe' : 'thuong', lines, files, reason: `${lines} dòng, ${files.length} file` }
  }, RISK_NONE)
}

/** Mức phải review. */
export const needsReview = (s: RiskState): boolean => RANK[s.level] >= RANK.thuong

/** Mức review mặc định theo rủi ro đã cộng dồn. */
export const reviewMuc = (s: RiskState): string => (s.level === 'cao' ? 'kho' : 'thuong')

/** Dòng tóm tắt rủi ro ở kết quả giao_viec cho_sua; việc bị ngắt / lỗi (`isDone` = false) thì không nói được báo xong. */
export function riskLine(s: RiskState, isDone = true): string {
  if (needsReview(s)) return `Rủi ro: ${s.level === 'cao' ? 'cao' : 'thường'} (${s.reason}) → cần review mức ${reviewMuc(s)}.`
  const why = s.level ? s.reason : 'không đổi file code'
  if (!isDone) return `Rủi ro: nhẹ (${why}) → việc CHƯA XONG: làm tiếp hoặc rà phần dở trước.`
  return `Rủi ro: nhẹ (${why}) → không cần review${s.level ? ', chạy build + test liên quan rồi báo xong' : ''}.`
}
