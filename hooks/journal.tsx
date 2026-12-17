import type { EngineInterface } from 'claude-code'

import type { ConductorJob, JobKind, JobState } from '../types'

/** Khoá `$.store` giữ nhật ký việc đã giao (bền qua các phiên, dùng chung giữa các phiên). */
export const JOBS_KEY = 'jobs'
export const MAX_JOBS = 60
export const MAX_AGE_MS = 30 * 24 * 3_600_000
/** Việc 'run' mà `beatAt` cũ hơn mức này coi là đã mất chủ. */
export const STALE_MS = 90_000
/** Nhịp làm mới `beatAt` của các việc module đang chạy. */
export const BEAT_MS = 30_000
/** Khoảng tối thiểu giữa hai lần ghi tiến độ khi worker đang chạy. */
export const THROTTLE_MS = 15_000

const STATES = new Set<string>(['run', 'ok', 'err', 'hang', 'gian-doan', 'bo-qua'])

/** Nhãn ngắn của loại việc khác 'lam' (thẻ trong pane, nhật ký). */
export const KIND_LABEL: Record<Exclude<JobKind, 'lam'>, string> = { review: 'review', 'tra-cuu': 'tra cứu', 'y-kien': 'ý kiến' }

export const STATE_TEXT: Record<JobState, string> = {
  run: 'đang chạy',
  ok: 'xong',
  err: 'lỗi',
  hang: 'bị ngắt (treo / quá trần)',
  'gian-doan': 'gián đoạn',
  'bo-qua': 'đã bỏ qua',
}

/** Đọc nhật ký từ dữ liệu store; dữ liệu lạ thì bỏ phần hỏng. */
export function parseJobs(raw: unknown): ConductorJob[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((j): j is ConductorJob => {
    if (!j || typeof j !== 'object') return false
    const o = j as Record<string, unknown>
    return (
      typeof o.id === 'string' &&
      typeof o.state === 'string' &&
      STATES.has(o.state) &&
      typeof o.startedAt === 'number' &&
      typeof o.beatAt === 'number' &&
      typeof o.stepCount === 'number' &&
      Array.isArray(o.lastSteps)
    )
  })
}

export async function readJobs($: EngineInterface): Promise<ConductorJob[]> {
  try {
    return parseJobs(await $.store.get(JOBS_KEY))
  } catch {
    return [] /* store không đọc được: coi như chưa có việc nào */
  }
}

/** Mới nhất trước; bỏ việc quá 30 ngày (tính từ lúc kết thúc, hoặc nhịp cuối); giữ tối đa 60. */
function trim(jobs: ConductorJob[], now: number): ConductorJob[] {
  return jobs
    .filter(j => now - (j.endedAt ?? j.beatAt) <= MAX_AGE_MS)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, MAX_JOBS)
}

/**
 * Đọc – sửa – ghi. `$.store` của Claude Code 2.1.325 chỉ có get/set thường (không còn version / ifVersion),
 * nên hai phiên ghi cùng lúc có thể đè nhau; khoảng hở chỉ giữa một lần get và một lần set.
 * `change` trả `undefined` nghĩa là không có gì để ghi. Trả true khi đã ghi. Lỗi store thì throw: nơi gọi bọc `quiet`.
 */
export function mutateJobs($: EngineInterface, change: (jobs: ConductorJob[], now: number) => ConductorJob[] | undefined): Promise<boolean> {
  // Xếp hàng trong module: hai lần đọc – sửa – ghi của cùng module không xen nhau (thay cho ifVersion đã bỏ).
  const run = jobsQueue.then(() => withTimeout(mutateJobsNow($, change)))
  jobsQueue = run.catch(() => undefined)
  return run
}

let jobsQueue: Promise<unknown> = Promise.resolve()

/** Mỗi bước của hàng đợi store tối đa chừng này; quá thì bước đó lỗi, hàng đợi đi tiếp (không kẹt vĩnh viễn). */
export const STORE_STEP_MS = 10_000

/** Bọc một bước store bằng timeout. Môi trường không có setTimeout thì chạy thẳng. */
export function withTimeout<T>(work: Promise<T>, ms = STORE_STEP_MS): Promise<T> {
  if (typeof setTimeout !== 'function') return work
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`store quá ${ms / 1000} giây`)), ms)
  })
  return Promise.race([work, limit]).finally(() => clearTimeout(timer))
}

/** Bản đã kết thúc thắng bản đang chạy; cùng loại thì bản có endedAt / beatAt mới hơn thắng; bằng nhau thì giữ `ours`. */
function newerJob(ours: ConductorJob, theirs: ConductorJob): ConductorJob {
  const oursEnded = ours.endedAt !== undefined
  const theirsEnded = theirs.endedAt !== undefined
  const win = oursEnded !== theirsEnded ? (oursEnded ? ours : theirs) : (theirs.endedAt ?? theirs.beatAt) > (ours.endedAt ?? ours.beatAt) ? theirs : ours
  return ours.hidden || theirs.hidden ? { ...win, hidden: true } : win
}

/**
 * Gộp khi ghi (phiên khác có thể đã ghi sau lần đọc `base`): việc của `next` trộn với bản mới nhất theo id;
 * việc phiên khác vừa thêm được giữ; việc mình chủ động bỏ (có trong `base`, không có trong `next`) thì bỏ.
 */
export function mergeJobs(base: ConductorJob[], next: ConductorJob[], latest: ConductorJob[]): ConductorJob[] {
  const latestById = new Map(latest.map(j => [j.id, j]))
  const baseById = new Map(base.map(j => [j.id, j]))
  const nextIds = new Set(next.map(j => j.id))
  const removed = new Set(base.map(j => j.id).filter(id => !nextIds.has(id)))
  const same = (a: ConductorJob | undefined, b: ConductorJob) => !!a && JSON.stringify(a) === JSON.stringify(b)
  const mine = next.map(j => {
    const other = latestById.get(j.id)
    if (!other) return j
    const before = baseById.get(j.id)
    // Mình không sửa việc này: lấy bản của phiên khác (giữ thay đổi của họ, vd reviveJob đưa về 'run').
    if (same(before, j)) return other
    // Phiên khác không đụng việc này kể từ lần đọc: giữ thay đổi của mình.
    if (same(before, other)) return j
    // Cả hai cùng sửa: bản đã kết thúc / mới hơn thắng.
    return newerJob(j, other)
  })
  return [...mine, ...latest.filter(j => !nextIds.has(j.id) && !removed.has(j.id))]
}

async function mutateJobsNow($: EngineInterface, change: (jobs: ConductorJob[], now: number) => ConductorJob[] | undefined): Promise<boolean> {
  const now = await $.clock.now()
  const base = parseJobs(await $.store.get(JOBS_KEY))
  const next = change(base, now)
  if (!next) return false
  // Đọc lại ngay trước khi ghi rồi gộp, để không đè mất việc phiên khác vừa ghi.
  const latest = parseJobs(await $.store.get(JOBS_KEY))
  await $.store.set(JOBS_KEY, trim(mergeJobs(base, next, latest), now))
  return true
}

/** Thêm việc mới (hoặc thay việc cùng id). */
export function upsertJob(jobs: ConductorJob[], job: ConductorJob): ConductorJob[] {
  return [job, ...jobs.filter(j => j.id !== job.id)]
}

/** Sửa một việc theo id; không có thì giữ nguyên danh sách. */
export function patchJobs(jobs: ConductorJob[], id: string, patch: Partial<ConductorJob>): ConductorJob[] {
  return jobs.map(j => (j.id === id ? { ...j, ...patch } : j))
}

/** Đưa việc về 'run' với nhịp mới (bỏ endedAt); phần `extra` ghi đè thêm. */
export function reviveJob(j: ConductorJob, now: number, extra: Partial<ConductorJob> = {}): ConductorJob {
  const { endedAt, ...rest } = j
  void endedAt
  return { ...rest, ...extra, state: 'run', beatAt: now }
}

/**
 * Ghi tiến độ cho việc module này ĐANG chạy: việc bị đánh dấu 'gian-doan' nhầm (phiên khác quét, hay session.end không phải thoát thật)
 * thì trở lại 'run'. Việc đã 'bo-qua' hoặc đã kết thúc thì chỉ ghi phần `patch`, không đổi trạng thái.
 */
export function patchLive(jobs: ConductorJob[], id: string, patch: Partial<ConductorJob>): ConductorJob[] {
  return jobs.map(j => {
    if (j.id !== id) return j
    if (j.state !== 'run' && j.state !== 'gian-doan') return { ...j, ...patch }
    return reviveJob(j, patch.beatAt ?? j.beatAt, patch)
  })
}

/** So hai đường dẫn thư mục (bỏ khác biệt `\` / `/`, dấu `/` cuối, hoa thường). */
export function sameDir(a: string | undefined, b: string | undefined): boolean {
  const n = (s: string | undefined) => (s ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return n(a) !== '' && n(a) === n(b)
}

/** "vừa xong", "5 phút trước", "3 giờ trước", "2 ngày trước". */
export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return 'vừa xong'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} phút trước`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} giờ trước` : `${Math.floor(h / 24)} ngày trước`
}

/** Thời điểm một việc dừng lại (hoặc nhịp cuối nếu chưa có). */
export const jobEnd = (j: ConductorJob) => j.endedAt ?? j.beatAt

/**
 * Lời nhắc gửi vào phiên khi bấm "▶ làm tiếp". Có session của worker thì làm tiếp bằng `tiep_phien`;
 * chưa có thì giao lại từ đầu với brief gốc.
 */
export function resumeText(j: ConductorJob): string {
  if (j.workerSession) {
    return `[conductor] Làm tiếp việc bị gián đoạn: gọi giao_viec với tiep_phien=${j.workerSession}, tai_khoan=${j.account}, muc=${j.muc}, cho_sua=${j.choSua}${j.loai ? `, loai=${j.loai}` : ''}, viec='Làm tiếp việc đang dở. Kiểm tra trạng thái file hiện tại trước khi làm.'. Việc gốc: ${j.title}`
  }
  return `[conductor] Việc giao trước đó bị gián đoạn trước khi có session_id để làm tiếp. Hãy giao lại từ đầu bằng giao_viec với muc=${j.muc}, cho_sua=${j.choSua}, sau khi kiểm tra trạng thái file hiện tại (việc cũ có thể đã làm dở). Việc gốc: ${j.title}. Brief gốc: ${j.brief}`
}

/** Văn bản liệt kê việc đã giao cho tool `viec_da_giao` (mới nhất trước). */
export function jobsReport(jobs: ConductorJob[], now: number, scope: string): string {
  if (!jobs.length) return `Không có việc nào đã giao${scope}.`
  const lines = [`Việc đã giao${scope} (${jobs.length} việc, mới nhất trước):`]
  for (const j of jobs) {
    const who = `tài khoản ${j.account}${j.email ? ` (${j.email})` : ''}`
    lines.push(
      '',
      `- [${STATE_TEXT[j.state]}] ${j.title}`,
      `  ${j.loai ? `${KIND_LABEL[j.loai as Exclude<JobKind, 'lam'>] ?? j.loai} · ` : ''}${j.model} · ${who} · session_id: ${j.workerSession ?? '(chưa có)'} · ${j.stepCount} bước · ${fmtAgo(now - jobEnd(j))}${j.state === 'run' ? ' (nhịp cuối)' : ''}`,
    )
    if (j.changed?.length) lines.push(`  file đã đổi: ${j.changed.join(', ')}`)
    if (j.result) lines.push(`  kết quả: ${j.result.replace(/\s+/g, ' ')}`)
    else if (j.lastSteps.length) lines.push(`  bước gần nhất: ${j.lastSteps.join(' | ')}`)
    if (j.state === 'gian-doan') {
      lines.push(
        j.workerSession
          ? `  làm tiếp: giao_viec với tiep_phien="${j.workerSession}", tai_khoan=${j.account}, muc=${j.muc}, cho_sua=${j.choSua}${j.loai ? `, loai=${j.loai}` : ''}`
          : '  chưa có session_id: rà file dở rồi giao lại từ đầu với brief gốc.',
      )
    }
  }
  return lines.join('\n')
}
