// ---- Chốt ghi file ở phiên điều phối: hàm thuần (không đụng engine) để test bằng bảng lệnh ----
// Chỉ chặn GHI NỘI DUNG vào file ngoài vùng cho phép (thư mục tạm, memory, tài liệu). Xoá / chuyển / tạo thư mục, git commit…
// không chặn ở đây: hệ thống quyền bình thường của Claude Code đã xét các lệnh đó.

const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc'])
const DOC_NAMES = new Set(['readme', 'changelog', 'license', 'notice'])
const BEHAVIOR_DIRS = new Set(['agents', 'commands', 'skills', 'hooks', '.claude'])
/** Tên file (đã hạ chữ thường) đổi hành vi dù đuôi .md/.txt. */
const BEHAVIOR_FILES = /^(cmakelists\.txt|requirements[^/]*\.txt|constraints[^/]*\.txt|claude\.md|agents\.md)$/

/** File chỉ là tài liệu (không cần review): đuôi .md/.mdx/.txt/.rst/.adoc, hoặc README/CHANGELOG/LICENSE/NOTICE không đuôi. Còn lại là code. */
export function isDocFile(path: string): boolean {
  const parts = path.replace(/\\/g, '/').toLowerCase().split('/')
  const base = parts.pop() ?? ''
  if (!base) return false // thư mục (untracked "dir/"): không rõ → coi là code
  // File nằm trong thư mục agents/commands/skills/hooks (hoặc requirements.txt) đổi hành vi → là code dù đuôi .md/.txt.
  if (BEHAVIOR_FILES.test(base) || parts.some(s => BEHAVIOR_DIRS.has(s))) return false
  const dot = base.lastIndexOf('.')
  return dot === -1 ? DOC_NAMES.has(base) : DOC_EXT.has(base.slice(dot))
}

/** Bối cảnh xét đường dẫn: thư mục làm việc, thư mục nhà, các thư mục tạm thật ($TEMP / $TMP / $TMPDIR). */
export type PathCtx = { cwd?: string; home?: string; temps?: string[] }

const TEMP_VARS = new Set(['TEMP', 'TMP', 'TMPDIR'])
/** Đích là thiết bị rỗng / luồng chuẩn: không phải file. */
const NULL_TARGETS = /^(\/dev\/(null|stdout|stderr|tty)|nul:?|\$null)$/i

/** Chuẩn hoá: \ → /, hạ chữ thường (kiểu Windows), gộp '.' và '..'. Tương đối thì ghép với cwd (nếu biết). */
function normalize(p: string, cwd?: string): string {
  let s = p.replace(/\\/g, '/').toLowerCase()
  const isAbs = (x: string) => x.startsWith('/') || /^[a-z]:\//.test(x)
  if (!isAbs(s) && cwd) s = `${cwd.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')}/${s}`
  const m = /^([a-z]:)?(\/?)(.*)$/.exec(s)
  const drive = m?.[1] ?? ''
  const root = m?.[2] ?? ''
  const out: string[] = []
  for (const seg of (m?.[3] ?? s).split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop()
      else if (!root) out.push('..') // tương đối mà lùi quá gốc: giữ lại (không thuộc vùng nào)
      continue
    }
    out.push(seg)
  }
  return `${drive}${root}${out.join('/')}`
}

const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir.replace(/\/+$/, '')}/`)

/** Đường dẫn (đã chuẩn hoá) nằm trong thư mục tạm hoặc thư mục memory của Claude Code. */
function inScratch(n: string, ctx: PathCtx): boolean {
  if (/^(?:[a-z]:)?(?:\/[a-z])?\/tmp(\/|$)/.test(n)) return true // /tmp, C:/tmp, /c/tmp (Git Bash)
  if (/\/appdata\/local\/temp(\/|$)/.test(n)) return true
  if (/\/\.claude\/projects\/[^/]+\/memory(\/|$)/.test(n)) return true
  return (ctx.temps ?? []).some(t => !!t && under(n, normalize(t)))
}

/** Đường dẫn (thô) thuộc thư mục tạm / memory: không bao giờ tính là sửa repo. */
export const isScratchPath = (path: string, ctx: PathCtx = {}): boolean => !!path && inScratch(normalize(path, ctx.cwd), ctx)

/**
 * Đích ghi có thuộc vùng cho phép không: thư mục tạm, memory (~/.claude/projects/x/memory/), hoặc file tài liệu (isDocFile).
 * Biến đầu đường dẫn: $TEMP / $TMP / $TMPDIR (cả ${X}, $env:X, %X%) là thư mục tạm; biến gán ngay trong lệnh (`vars`) thì thay vào;
 * biến khác hay còn `$` / backtick (không rõ giá trị) → không cho.
 */
export function isAllowedPath(raw: string, ctx: PathCtx = {}, vars: Record<string, string> = {}, depth = 0): boolean {
  let s = raw.trim()
  if (!s) return false
  const v = /^(?:\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|%(\w+)%)/i.exec(s)
  if (v) {
    const name = (v[1] ?? v[2] ?? v[3] ?? v[4] ?? '').toUpperCase()
    const rest = s.slice(v[0].length)
    const known = Object.entries(vars).find(([k]) => k.toUpperCase() === name)?.[1]
    if (known !== undefined && depth < 3) return isAllowedPath(known + rest, ctx, vars, depth + 1)
    if (!TEMP_VARS.has(name)) return false
    const tempRoot = ctx.temps?.find(Boolean) ?? '/tmp'
    const n = normalize(tempRoot + rest)
    return under(n, normalize(tempRoot)) || isDocFile(n)
  }
  if (/[$`]/.test(s)) return false
  if (s.startsWith('~')) s = (ctx.home ?? '/~') + s.slice(1)
  const n = normalize(s, ctx.cwd)
  return inScratch(n, ctx) || isDocFile(n)
}

/** Bỏ thân heredoc (<<EOF … EOF, <<-'EOF' …) và here-string PowerShell (@' … '@): nội dung bên trong không phải lệnh. */
export function stripHeredocs(cmd: string): string {
  const lines = cmd.split(/\r?\n/)
  const out: string[] = []
  const pending: string[] = []
  let psEnd = ''
  for (const line of lines) {
    if (psEnd) {
      if (line.trimStart().startsWith(psEnd)) {
        out.push(line.trimStart().slice(psEnd.length))
        psEnd = ''
      }
      continue
    }
    if (pending.length) {
      if (line.trim() === pending[0]) pending.shift()
      continue
    }
    out.push(line)
    for (const m of line.matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g)) if (m[2]) pending.push(m[2])
    const ps = /@(['"])\s*$/.exec(line)
    if (ps && !pending.length) psEnd = `${ps[1]}@`
  }
  return out.join('\n')
}

/** `q`: từ có phần nằm trong nháy (chuỗi viết thẳng). */
type Tok = { w: string; q?: boolean } | { op: string }

const SEPS = new Set([';', '|', '||', '&&', '&', '|&', '(', ')'])

/** Cú pháp shell của lệnh: 'bash' (\ là ký tự thoát) hay 'powershell' (backtick là ký tự thoát, \ là chữ thường, { } tách lệnh). */
export type Shell = 'bash' | 'powershell'

/** Tách lệnh thành từ và toán tử như shell: nội dung trong nháy đơn / nháy kép là chữ (không còn toán tử), bỏ dấu nháy. */
function lex(src: string, shell: Shell = 'bash'): Tok[] {
  const ps = shell === 'powershell'
  const toks: Tok[] = []
  let buf = ''
  let has = false // đang có một từ (kể cả từ rỗng '' trong nháy)
  let quoted = false
  const flush = () => {
    if (has) toks.push({ w: buf, q: quoted })
    buf = ''
    has = false
    quoted = false
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i] ?? ''
    if (c === '\n') {
      flush()
      toks.push({ op: ';' })
    } else if (c === ' ' || c === '\t' || c === '\r') flush()
    else if (c === "'") {
      // Nháy đơn: không có ký tự thoát.
      const end = src.indexOf("'", i + 1)
      const stop = end < 0 ? src.length : end
      buf += src.slice(i + 1, stop)
      has = true
      quoted = true
      i = stop
    } else if (c === '"') {
      // Nháy kép: \" \\ \$ \` là ký tự thoát, không đóng nháy.
      let j = i + 1
      while (j < src.length && src[j] !== '"') {
        if (ps ? src[j] === '`' && j + 1 < src.length : src[j] === '\\' && /["\\$`]/.test(src[j + 1] ?? '')) {
          buf += src[j + 1] ?? ''
          j += 2
        } else {
          buf += src[j] ?? ''
          j++
        }
      }
      has = true
      quoted = true
      i = j
    } else if (ps && c === '`' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      // Backtick rồi xuống dòng: nối dòng, bỏ cả hai, không thêm ký tự.
      i += src[i + 1] === '\r' ? 2 : 1
    } else if (ps ? c === '`' && i + 1 < src.length : c === '\\' && /[\s'"<>|;&()\\]/.test(src[i + 1] ?? '')) {
      buf += src[i + 1] ?? ''
      has = true
      i++
    } else if (ps && (c === '{' || c === '}') && !/\$\{[^}]*$/.test(c === '{' ? `${buf}{` : buf)) {
      // Khối { } của PowerShell tách lệnh; ${env:X} / ${x} là tên biến, giữ trong từ.
      flush()
      toks.push({ op: ';' })
    } else if (c === '#' && !has) {
      const nl = src.indexOf('\n', i)
      i = (nl < 0 ? src.length : nl) - 1
    } else if (c === '>') {
      // 2>, 1>> …: số đứng sát ngay trước là số fd.
      const fd = has && !quoted && /^\d+$/.test(buf) ? buf : ''
      if (fd) {
        buf = ''
        has = false
      } else flush()
      let op = '>'
      if (src[i + 1] === '>') op = '>>'
      i += op.length - 1
      if (src[i + 1] === '|') i++
      if (src[i + 1] === '&') {
        op += '&'
        i++
      }
      toks.push({ op: fd + op })
    } else if (c === '<') {
      flush()
      let op = '<'
      while (src[i + 1] === '<' && op.length < 3) {
        op += '<'
        i++
      }
      toks.push({ op })
    } else if (c === '&' && src[i + 1] === '>') {
      flush()
      const op = src[i + 2] === '>' ? '&>>' : '&>'
      i += op.length - 1
      toks.push({ op })
    } else if (c === '|' || c === '&' || c === ';' || c === '(' || c === ')') {
      flush()
      const two = c + (src[i + 1] ?? '')
      if (two === '||' || two === '&&' || two === '|&') {
        toks.push({ op: two })
        i++
      } else toks.push({ op: c })
    } else {
      buf += c
      has = true
    }
  }
  flush()
  return toks
}

/** Tên lệnh: bỏ đường dẫn và đuôi .exe, hạ chữ thường. */
const cmdName = (w: string) => (w.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase().replace(/\.exe$/, '')

/** Cờ có tham số của Set-Content / Add-Content / Out-File: giá trị theo sau không phải đích. */
const PS_VALUE_FLAGS = /^-(encoding|value|delimiter|width|inputobject|filter|include|exclude|stream|erroraction|ea|errorvariable|outvariable|warningaction)$/i
// -WhatIf, -Confirm, -Force, -NoNewline, -Append là cờ bật/tắt: không có trong danh sách trên nên không nuốt giá trị.
/** [IO.File]::WriteAllText('đích', …) và họ hàng: chỉ bắt khi đích là chuỗi viết thẳng. */
const PS_IO_WRITE = /\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText)\(\s*(?:'([^']*)'|"([^"]*)")/gi

/** Đích ghi của một lệnh đơn (không kể chuyển hướng): tee, sed -i, Set-Content / Add-Content / Out-File, git apply, patch. */
function commandTargets(words: string[]): string[] {
  const [first, ...args] = words
  if (first === undefined) return []
  const name = cmdName(first)
  const positional = args.filter(a => !a.startsWith('-'))
  if (name === 'sudo' || name === 'command') return commandTargets(args)
  if (name === 'tee') return positional
  if (name === 'sed' && args.some(a => a === '--in-place' || a.startsWith('--in-place=') || /^-[a-zA-Z]*i/.test(a))) {
    const hasScript = args.some(a => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'))
    const files = hasScript ? positional : positional.slice(1)
    return files.length ? files : ['']
  }
  if (name === 'set-content' || name === 'add-content' || name === 'out-file') {
    // Đích: sau -Path / -FilePath / -LiteralPath, không thì tham số vị trí đầu tiên (bỏ giá trị của các cờ có tham số).
    const pos: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? ''
      if (/^-(path|filepath|literalpath)$/i.test(a)) return [args[i + 1] ?? '']
      if (PS_VALUE_FLAGS.test(a)) i++
      else if (!a.startsWith('-')) pos.push(a)
    }
    return [pos[0] ?? '']
  }
  if (name === 'git') {
    let i = 0
    while (i < args.length && (args[i] ?? '').startsWith('-')) i += /^-(C|c)$/.test(args[i] ?? '') ? 2 : 1
    if (args[i] !== 'apply') return []
    // --check / --stat / --numstat chỉ xem bản vá, không ghi (trừ khi kèm --apply).
    const rest = args.slice(i + 1)
    return rest.some(a => /^--(check|stat|numstat)$/.test(a)) && !rest.includes('--apply') ? [] : ['git apply']
  }
  if (name === 'patch') return ['patch']
  return []
}

/** Vế phải gán biến PowerShell là giá trị (chuỗi có nháy, biến, hoặc trông như đường dẫn), không phải tên lệnh. */
const psLiteral = (w: string, q?: boolean) => !!q || w.startsWith('$') || /[\\/]|^[a-z]:|^~|\.\w+$/i.test(w)

type PsAssign = { name: string; value?: string; push?: string; used: number }

/**
 * `$x = …` đầu lệnh PowerShell. value: chỉ khi vế phải là chuỗi viết thẳng / biến / Join-Path đơn giản (vế đầu chuỗi hoặc biến, vế sau chuỗi).
 * Vế phải là lệnh thì không nuốt tên lệnh: tên lệnh ở lại làm lệnh (push khi dính liền `$x=Cmd`). used: số từ phải bỏ qua thêm sau từ hiện tại.
 */
function psAssign(toks: Tok[], i: number): PsAssign | undefined {
  const t = toks[i]
  const m = t && 'w' in t ? /^\$(?:env:)?(\w+)(=.*)?$/is.exec(t.w) : null
  if (!t || !('w' in t) || !m?.[1]) return undefined
  const name = m[1]
  const wordAt = (k: number) => {
    const x = toks[k]
    return x && 'w' in x ? x : undefined
  }
  const inline = (rhs: string, used: number): PsAssign => (psLiteral(rhs, t.q) ? { name, value: rhs, used } : { name, push: rhs, used })
  if (m[2] !== undefined && m[2] !== '=') return inline(m[2].slice(1), 0)
  const w1 = wordAt(i + 1)
  if (!w1) return undefined
  if (m[2] === undefined && w1.w.startsWith('=') && w1.w.length > 1) return inline(w1.w.slice(1), 1) // `$x =Cmd`
  const r = m[2] === '=' ? i + 1 : w1.w === '=' ? i + 2 : -1 // chỉ số từ vế phải
  const rhs = r < 0 ? undefined : wordAt(r)
  if (!rhs) return undefined
  if (!rhs.q && cmdName(rhs.w) === 'join-path') {
    const a = wordAt(r + 1)
    const b = wordAt(r + 2)
    if (a && b && !a.w.startsWith('-') && psLiteral(a.w, a.q) && b.q) return { name, value: `${a.w}/${b.w}`, used: r + 2 - i }
  }
  if (!psLiteral(rhs.w, rhs.q)) return { name, used: r - 1 - i } // vế phải là lệnh: chỉ bỏ tới dấu `=`
  return { name, value: rhs.w, used: r - i }
}

/**
 * Các đích ghi ngoài vùng cho phép của một lệnh Bash / PowerShell ([] = cho chạy). Bỏ thân heredoc, nội dung trong nháy
 * trước khi dò toán tử; vẫn lấy được đích có nháy của chuyển hướng thật (> "C:/x/a.ts"). Fd (2>&1, >&2), /dev/null, NUL không tính.
 */
export function bashWriteTargets(command: string, ctx: PathCtx = {}, shell: Shell = 'bash'): string[] {
  const src = stripHeredocs(command)
  const toks = lex(src, shell)
  const vars: Record<string, string> = {}
  const targets: string[] = shell === 'powershell' ? [...src.matchAll(PS_IO_WRITE)].map(m => m[1] ?? m[2] ?? '') : []
  let words: string[] = []
  const finish = () => {
    targets.push(...commandTargets(words))
    words = []
  }
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (!t) continue
    if ('op' in t) {
      if (SEPS.has(t.op)) {
        finish()
        continue
      }
      const next = toks[i + 1]
      const target = next && 'w' in next ? next.w : undefined
      if (target !== undefined) i++
      if (t.op.startsWith('<')) continue // đọc vào / heredoc: không ghi
      // >&2, 2>&1, >&-: nhân bản fd, không phải file.
      if (/>&$/.test(t.op) && !t.op.startsWith('&') && target !== undefined && /^(\d+|-)$/.test(target)) continue
      if (target === undefined) targets.push('')
      else if (!NULL_TARGETS.test(target)) targets.push(target)
      continue
    }
    // Gán biến đầu lệnh (OUT=/tmp/x cmd): nhớ để thay khi đích là $OUT.
    const assign = !words.length ? /^([A-Za-z_]\w*)=(.*)$/s.exec(t.w) : null
    if (assign?.[1]) {
      vars[assign[1]] = assign[2] ?? ''
      continue
    }
    // PowerShell: $out = 'x' / $out='x' / $env:OUT = 'x' / $t = Join-Path $env:TEMP 'a' đầu lệnh → nhớ như biến Bash.
    const psa = shell === 'powershell' && !words.length ? psAssign(toks, i) : undefined
    if (psa) {
      if (psa.value !== undefined) vars[psa.name] = psa.value
      if (psa.push !== undefined) words.push(psa.push)
      i += psa.used
      continue
    }
    words.push(t.w)
  }
  finish()
  return targets.filter(p => !isAllowedPath(p, ctx, vars))
}
