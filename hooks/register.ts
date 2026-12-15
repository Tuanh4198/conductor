import { atom, read, update } from 'claude-code'
import type { Hook, Register } from 'claude-code'

type Api = Parameters<Hook<'session.start'>>[0]

const P = 'dieu-phoi'
const TOOL = 'giao_viec'
const TOOL_FULL = `mcp__${P}__${TOOL}`

const enabled = atom({ plugin: 'dieu-phoi', key: 'enabled' } as const, true)
const dirty = atom({ plugin: 'dieu-phoi', key: 'dirty' } as const, false)
const running = atom({ plugin: 'dieu-phoi', key: 'running' } as const, 0)

/** Tool phiên chính không được dùng: buộc giao cho worker. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

/** Mức việc → model. */
const MODEL: Record<string, string> = { nhe: 'haiku', thuong: 'sonnet', kho: 'opus' }

/** Ngưỡng quota (%) không giao thêm; tài khoản đang đăng nhập bị cộng phạt để dành cho phiên điều phối. */
const MAX_5H = 85
const MAX_7D = 90
const ACTIVE_PENALTY = 15

/** Worker im lặng quá lâu = treo → ngắt. Trần an toàn cho cả lượt chạy. */
const IDLE_MS = 5 * 60_000
const HARD_MS = 90 * 60_000

const MAIN_RULES = `# Điều phối – thực thi (plugin dieu-phoi)
Bạn là phiên ĐIỀU PHỐI. Không tự sửa file (Edit/Write đã bị ẩn); việc của bạn: hiểu yêu cầu, chia việc, giao, kiểm tra, báo kết quả.
- Tra cứu repo / tài liệu: subagent \`dieu-phoi:search\` (haiku), có thể gọi song song.
- Sửa code: subagent \`dieu-phoi:coder\` (sonnet); việc lặp hàng loạt: \`dieu-phoi:batch\` (haiku).
- Quyết định khó / kiến trúc: hỏi \`dieu-phoi:advisor\` (opus) trước khi chốt.
- Muốn dùng hạn mức tài khoản Claude khác (việc lớn, chạy dài, giảm tải tài khoản đang dùng): tool \`${TOOL}\` với mức nhe|thuong|kho; plugin tự chọn model và tài khoản còn quota qua cswap. Worker bị ngắt vì treo thì kết quả có session_id + file đã đổi: gọi lại \`${TOOL}\` với \`tiep_phien\` và cùng \`tai_khoan\` để làm tiếp.
- Đã có code bị sửa thì PHẢI giao \`dieu-phoi:reviewer\` kiểm trước khi kết thúc; phiên không kết thúc được khi chưa review.
- Brief cho worker đầy đủ: mục tiêu, file liên quan, ràng buộc, cách kiểm tra. Worker không thấy hội thoại này.`

const SUB_RULES = `# Tự đánh giá cỡ việc (plugin dieu-phoi)
Bạn là worker được giao việc. Trước khi làm, tự đánh giá:
- Việc vừa sức (một mục tiêu rõ, ít file, làm liền một mạch được): TỰ LÀM, không chia.
- Việc còn lớn (nhiều phần độc lập, nhiều module, hoặc cần tra cứu rộng trước): chia nhỏ, giao subagent \`dieu-phoi:search\` / \`dieu-phoi:coder\` / \`dieu-phoi:batch\` (gọi song song phần độc lập), rồi tự ghép và kiểm kết quả.
- Không chia chỉ để chuyển lời; mỗi phần giao đi phải có brief đầy đủ. Trả về cho cấp trên kết quả đã ghép, không dán nguyên báo cáo con.`

type Usage = { pct?: number; resetsAt?: string } | null | undefined
type Account = {
  number: number
  active?: boolean
  usageStatus?: string
  usage?: { fiveHour?: Usage; sevenDay?: Usage } | null
}

/** Chọn tài khoản còn nhiều quota nhất; trả lý do khi không có. */
function pickAccount(accounts: Account[], forced?: number): { account?: Account; why: string } {
  const usable = accounts.filter(a => a.usageStatus === 'ok' && a.usage)
  if (forced !== undefined) {
    const a = usable.find(x => x.number === forced)
    return a
      ? { account: a, why: `chỉ định tài khoản ${forced}` }
      : { why: `tài khoản ${forced} không dùng được (chưa đăng nhập hoặc thiếu số liệu quota)` }
  }
  const scored = usable
    .map(a => {
      const h5 = a.usage?.fiveHour?.pct ?? 100
      const d7 = a.usage?.sevenDay?.pct ?? 100
      return { a, h5, d7, score: Math.max(h5, d7) + (a.active ? ACTIVE_PENALTY : 0) }
    })
    .filter(x => x.h5 < MAX_5H && x.d7 < MAX_7D)
    .sort((x, y) => x.score - y.score)
  const best = scored[0]
  if (best) return { account: best.a, why: `tài khoản ${best.a.number}: 5 giờ ${best.h5}%, 7 ngày ${best.d7}%` }
  const resets = usable
    .map(a => a.usage?.fiveHour?.resetsAt)
    .filter((x): x is string => !!x)
    .sort()
  return {
    why: `mọi tài khoản đã quá ngưỡng (5 giờ ${MAX_5H}%, 7 ngày ${MAX_7D}%)${resets[0] ? `; đặt lại sớm nhất: ${resets[0]}` : ''}`,
  }
}

async function readAccounts($: Api): Promise<Account[]> {
  const list = await $.process.run(['cswap', 'list', '--json'], { timeoutMs: 60_000 })
  // cswap có thể in thêm dòng thông báo: chỉ đọc khối JSON.
  const start = list.stdout.indexOf('{')
  return (JSON.parse(list.stdout.slice(start)) as { accounts?: Account[] }).accounts ?? []
}

async function refreshStatus($: Api, extra = '') {
  if (!(await read($, enabled))) return $.ui.status('Điều phối: tắt')
  const n = await read($, running)
  const d = await read($, dirty)
  $.ui.status(`Điều phối${n ? ` · ${n} việc cswap` : ''}${d ? ' · chưa review' : ''}${extra}`)
}

type WorkerOutcome = {
  how: 'xong' | 'treo' | 'tran' | 'loi'
  code: number | null
  sessionId?: string
  result?: string
  cost?: number
  steps: number
  stderr: string
}

/**
 * Chạy worker qua cswap, đọc stream-json. Chỉ ngắt khi im lặng quá IDLE_MS (treo)
 * hoặc vượt trần HARD_MS; dùng hẹn giờ (không tính vào ngân sách thời gian của hook).
 */
async function runWorker($: Api, argv: string[], input: string, label: string): Promise<WorkerOutcome> {
  const out: WorkerOutcome = { how: 'xong', code: null, steps: 0, stderr: '' }
  const stream = $.process.spawn({ argv, input, env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: '1' } })
  const startedAt = await $.clock.now()
  let stop: ((how: 'treo' | 'tran') => void) | undefined
  const stopped = new Promise<'treo' | 'tran'>(res => (stop = res))
  let idle = $.clock.after(IDLE_MS, () => stop?.('treo'))
  const hard = $.clock.after(HARD_MS, () => stop?.('tran'))
  let buf = ''

  try {
    for (;;) {
      const r = await Promise.race([stream.next(), stopped])
      if (r === 'treo' || r === 'tran') {
        out.how = r
        void stream.return(undefined as never).catch(() => undefined) // ngắt tiến trình con
        break
      }
      if (r.done) {
        out.code = r.value.code
        break
      }
      idle.cancel()
      idle = $.clock.after(IDLE_MS, () => stop?.('treo'))
      if (r.value.stream === 'stderr') {
        out.stderr = (out.stderr + r.value.text).slice(-3000)
        continue
      }
      buf += r.value.text
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trimStart().startsWith('{')) continue // dòng thông báo của cswap
        let j: { type?: string; session_id?: string; result?: string; total_cost_usd?: number; message?: { content?: { type?: string }[] } }
        try {
          j = JSON.parse(line)
        } catch {
          continue
        }
        if (j.session_id) out.sessionId = j.session_id
        if (j.type === 'assistant') {
          out.steps += (j.message?.content ?? []).filter(c => c.type === 'tool_use').length
          const mins = Math.round(((await $.clock.now()) - startedAt) / 60_000)
          await refreshStatus($, ` · ${label}: ${out.steps} bước, ${mins} phút`)
        }
        if (j.type === 'result') {
          out.result = j.result
          out.cost = j.total_cost_usd
        }
      }
    }
  } catch (err) {
    out.how = 'loi'
    out.stderr = `${out.stderr}\n${String(err)}`.slice(-3000)
  } finally {
    idle.cancel()
    hard.cancel()
  }
  if (out.how === 'xong' && out.code !== 0) out.how = 'loi'
  return out
}

/** File đã đổi trong thư mục làm việc: để điều phối biết việc dở tới đâu. */
async function changedFiles($: Api): Promise<string> {
  try {
    const r = await $.process.run(['git', 'status', '--porcelain'], { timeoutMs: 30_000 })
    const lines = r.stdout.split(/\r?\n/).filter(Boolean)
    if (!lines.length) return '(không có file nào đổi)'
    return lines.slice(0, 40).join('\n') + (lines.length > 40 ? `\n… và ${lines.length - 40} file khác` : '')
  } catch {
    return '(không đọc được git status)'
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: P, description: 'Điều phối: /dieu-phoi on | off | status' })
    await $.tool.register({
      name: TOOL,
      description:
        'Giao một việc cho Claude CLI chạy bằng tài khoản khác (qua cswap), plugin tự chọn model theo mức và tài khoản còn quota. Chỉ ngắt khi worker treo. Trả về kết quả cuối, session_id, file đã đổi. Worker không thấy hội thoại: brief phải đầy đủ.',
      inputSchema: {
        type: 'object',
        properties: {
          viec: { type: 'string', description: 'Brief đầy đủ cho worker (mục tiêu, file, ràng buộc, cách kiểm tra); khi tiep_phien: chỉ dẫn làm tiếp.' },
          muc: { type: 'string', enum: ['nhe', 'thuong', 'kho'], description: 'nhe=haiku, thuong=sonnet, kho=opus' },
          cho_sua: { type: 'boolean', description: 'true: worker được sửa file (acceptEdits); false: chỉ đọc.' },
          tai_khoan: { type: 'number', description: 'Số tài khoản cswap; bỏ trống để plugin tự chọn. Làm tiếp phiên cũ thì truyền đúng tài khoản cũ.' },
          tiep_phien: { type: 'string', description: 'session_id của lượt worker bị ngắt, để làm tiếp thay vì bắt đầu lại.' },
        },
        required: ['viec', 'muc', 'cho_sua'],
      },
      isDeferred: false,
    })
    await refreshStatus($)
    return next(e)
  })

  // Quy tắc luôn có trong system prompt. Phiên chính (đã bị ẩn Edit): điều phối.
  // Subagent có cả Agent lẫn Edit: tự đánh giá, việc còn lớn thì chia tiếp.
  on('prompt.compose', async ($, e, next) => {
    const res = await next(e)
    if (!(await read($, enabled)) || !e.tools.includes('Agent')) return res
    const isMain = !e.tools.some(t => EDIT_TOOLS.has(t))
    const section = isMain
      ? { id: `${P}:quy-tac`, text: MAIN_RULES, scope: 'session' as const }
      : { id: `${P}:tu-danh-gia`, text: SUB_RULES, scope: 'session' as const }
    return { sections: [...res.sections, section] }
  })

  // Ẩn Edit/Write khỏi phiên chính; subagent vẫn có.
  on('tool.offer', async ($, e, next) => {
    if (e.agentId || !EDIT_TOOLS.has(e.tool)) return next(e)
    if (!(await read($, enabled))) return next(e)
    return { isOffered: false }
  })

  // Theo dõi: có sửa file → chưa review; reviewer chạy xong → đã review.
  on('tool.call', async ($, e, next) => {
    const res = await next(e)
    if (res.deny !== undefined || res.isError) return res
    if (EDIT_TOOLS.has(e.tool)) {
      await update($, dirty, () => true)
      await refreshStatus($)
    } else if (e.tool === 'Agent') {
      const type = String((e as { subagent_type?: unknown }).subagent_type ?? '')
      if (/reviewer$/.test(type)) {
        await update($, dirty, () => false)
        await refreshStatus($)
      }
    }
    return res
  })

  // Không cho kết thúc khi còn code chưa review.
  on('classic.Stop', async ($, e, next) => {
    if (e.stop_hook_active || !(await read($, enabled)) || !(await read($, dirty))) return next(e)
    return {
      block: `[${P}] Có code đã sửa nhưng chưa review. Giao subagent dieu-phoi:reviewer kiểm diff trước khi kết thúc (hoặc người dùng gõ /dieu-phoi off).`,
    }
  })

  // Tool giao việc qua cswap.
  on('tool.run', { tool: TOOL_FULL }, async ($, e) => {
    const input = e as unknown as { viec: string; muc: string; cho_sua: boolean; tai_khoan?: number; tiep_phien?: string }
    const model = MODEL[input.muc] ?? 'sonnet'
    const text = (t: string) => ({ result: { ok: false }, content: [{ type: 'text' as const, text: t }] })

    let accounts: Account[]
    try {
      accounts = await readAccounts($)
    } catch (err) {
      return text(`Không đọc được quota từ cswap: ${String(err).slice(0, 300)}`)
    }
    const { account, why } = pickAccount(accounts, input.tai_khoan)
    if (!account) return text(`Không giao được: ${why}. Tự làm bằng subagent, hạ mức, hoặc chờ quota.`)

    const argv = ['cswap', 'run', String(account.number), '--', '-p', '--model', model, '--output-format', 'stream-json', '--verbose']
    if (input.cho_sua) argv.push('--permission-mode', 'acceptEdits')
    if (input.tiep_phien) argv.push('--resume', input.tiep_phien)

    await update($, running, n => n + 1)
    await refreshStatus($)
    try {
      const w = await runWorker($, argv, input.viec, `${model}@${account.number}`)
      if (input.cho_sua) await update($, dirty, () => true)
      const state = {
        xong: 'xong',
        treo: `bị ngắt vì không có hoạt động ${IDLE_MS / 60_000} phút (treo)`,
        tran: `bị ngắt vì vượt trần ${HARD_MS / 60_000} phút`,
        loi: `lỗi (exit ${w.code ?? '?'})`,
      }[w.how]
      const lines = [
        `[${P}] ${model} · ${why} · ${state} · ${w.steps} bước${w.cost !== undefined ? ` · ước tính ${w.cost.toFixed(2)} USD` : ''}`,
        `session_id: ${w.sessionId ?? '(không có)'} · tai_khoan: ${account.number}`,
      ]
      if (w.how !== 'xong') {
        lines.push(
          '',
          'VIỆC CÓ THỂ ĐANG DỞ. File đã đổi trong thư mục làm việc (có thể gồm thay đổi trước đó):',
          await changedFiles($),
          '',
          w.sessionId
            ? `Làm tiếp: gọi lại ${TOOL} với tiep_phien="${w.sessionId}", tai_khoan=${account.number}. Hoặc rà file dở rồi giao lại.`
            : 'Không có session_id để làm tiếp: rà file dở rồi giao lại.',
        )
        if (w.stderr.trim()) lines.push('', `stderr: ${w.stderr.trim().slice(-1500)}`)
      }
      lines.push('', w.result ?? '(worker không trả kết quả cuối)')
      return { result: { ok: w.how === 'xong' }, content: [{ type: 'text' as const, text: lines.join('\n') }] }
    } finally {
      await update($, running, n => Math.max(0, n - 1))
      await refreshStatus($)
    }
  })

  on('command.run', { command: P }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'on' || arg === 'off') {
      await update($, enabled, () => arg === 'on')
      if (arg === 'off') await update($, dirty, () => false)
      $.ui.invalidate('tool.offer')
      await refreshStatus($)
      return { text: `Điều phối: ${arg === 'on' ? 'BẬT' : 'TẮT'}. Danh sách tool của phiên chính đổi từ phiên/nén context kế tiếp.` }
    }
    const [en, d, n] = [await read($, enabled), await read($, dirty), await read($, running)]
    let quota: string
    try {
      quota = (await readAccounts($))
        .map(
          a =>
            `- Tài khoản ${a.number}${a.active ? ' (đang đăng nhập)' : ''}: ${
              a.usageStatus === 'ok' && a.usage
                ? `5 giờ ${a.usage.fiveHour?.pct ?? '?'}%, 7 ngày ${a.usage.sevenDay?.pct ?? '?'}%`
                : `không dùng được (${a.usageStatus ?? '?'})`
            }`,
        )
        .join('\n')
    } catch (err) {
      quota = `Không đọc được cswap: ${String(err).slice(0, 200)}`
    }
    return { text: `Điều phối: ${en ? 'BẬT' : 'TẮT'} · chưa review: ${d ? 'có' : 'không'} · việc cswap đang chạy: ${n}\n${quota}` }
  })
}
