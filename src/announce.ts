/**
 * 站内公告（2026-12）：长期公告 + 临时通知。
 *
 * 为什么是「一个自洽小文件」：公告只要一张小表 + 一段顶部 HTML，没有既有主题/渲染依赖。
 * 前端注入点不在主题里（八个页面 × 两套主题共 16 处，一改就是一大片），而是页面骨架
 * 的唯一出口 pages.ts `pageOpts()`——它把公告条拼在 `body` 最前面（= `<body>` 第一子元素），
 * 于是所有公开页自动都有，主题零改动、换主题不丢；样式随 `ANNOUNCE_CSS` 只在该页有公告时内联。
 *
 * 两类公告的差别只有两处（其余字段共用）：
 * - `kind = long` 长期公告：常驻，样式低调（灰调），适合「投稿须知 / 转载授权 / 本站说明」；
 * - `kind = temp` 临时通知：可设起止时间，到点自动出现/消失，暖色高亮，适合「今晚维护」。
 * 读者点 × 关闭的记忆在浏览器 localStorage（`site.js`），键含 `updated_at`——站长改了内容，
 * 关过的人也会重新看到新版本。
 *
 * 时间边界与边缘缓存：页面缓存默认 30 分钟副本，若不管，22:00 的临时通知可能 22:20 才出现。
 * 这里用 `announceCacheTtlHint()` 把副本有效期夹到最近一个起止边界（最低 30 秒），
 * pages.ts 通过 `X-Page-TTL` 响应头交给 pagecache.ts 消费（存边缘副本时用它当 max-age，
 * 不泄漏给浏览器）。公告的任何写操作本身还会 purge 全站页面缓存，保存即生效。
 */
import type { SqlDb } from './types'
import { esc } from './utils'

/** 单条正文上限（按码点算，中英混排都按「看得见的字」计数） */
export const ANNOUNCE_MAX_CHARS = 300
/** 同屏最多展示几条：再多就是一堆横幅，临时通知优先（读者最需要知道的先看到） */
export const ANNOUNCE_MAX_SHOWN = 3
/** 「了解详情」链接文字上限 */
export const ANNOUNCE_LINK_TEXT_MAX = 30
/** 后台列表一次最多取多少条（公告是少量配置，不需要分页） */
export const ANNOUNCE_LIST_LIMIT = 200
/** 页面缓存的基础 TTL（与 pagecache.ts PAGE_CACHE_TTL_S 同口径，这里只为算提示值） */
const PAGE_CACHE_TTL_S = 1800
/** 边界前的最低缓存有效期：太短会把边缘缓存打成穿透 */
const TTL_FLOOR_S = 30

export type AnnounceKind = 'long' | 'temp'
export type AnnounceLevel = 'info' | 'warn'
export type AnnounceStatus = 'published' | 'draft'

export interface AnnouncementRow {
  id: number
  content: string
  link_url: string
  link_text: string
  kind: string
  level: string
  status: string
  starts_at: number
  ends_at: number
  created_at: number
  updated_at: number
}

/** 一次渲染拿到的公告条结果（index.ts 中间件取好挂到 c 上，pages.ts pageOpts 消费） */
export interface AnnounceBar {
  html: string
  count: number
  /** 页面边缘缓存 TTL 提示（秒），null = 不缩短 */
  ttl: number | null
}

export interface AnnouncementInput {
  content: string
  link_url: string
  link_text: string
  kind: AnnounceKind
  level: AnnounceLevel
  status: AnnounceStatus
  /** 0 = 立即生效 */
  starts_at: number
  /** 0 = 不自动结束 */
  ends_at: number
}

/* ---------------- 纯函数（tests/announce.test.ts 直接导入） ---------------- */

export function announceKind(v: unknown): AnnounceKind {
  return v === 'long' ? 'long' : 'temp'
}

export function announceLevel(v: unknown): AnnounceLevel {
  return v === 'warn' ? 'warn' : 'info'
}

export function announceStatus(v: unknown): AnnounceStatus {
  return v === 'published' ? 'published' : 'draft'
}

/** 只放行 http(s) 与站内相对地址：公告链接由站长手填，读侧与写侧同口径（同 friendLinkCards） */
export function announceLinkUrl(raw: unknown): string {
  const u = String(raw ?? '').trim()
  if (!u || u.length > 500) return ''
  if (/^https?:\/\/[^\s]+$/i.test(u)) return u
  return /^\/[^/\s]/.test(u) ? u : ''
}

/** 单条是否在展示窗口内：已发布 + 已到开始时间 + 未过结束时间（0 = 不限） */
export function announcementActive(row: Pick<AnnouncementRow, 'status' | 'starts_at' | 'ends_at'>, now: number): boolean {
  if (row.status !== 'published') return false
  if (row.starts_at && row.starts_at > now) return false
  if (row.ends_at && row.ends_at <= now) return false
  return true
}

/** 展示顺序：临时在前面（越新的临时通知越靠前），长期公告按创建顺序；同屏最多 ANNOUNCE_MAX_SHOWN 条 */
export function activeAnnouncements(rows: AnnouncementRow[], now: number, max = ANNOUNCE_MAX_SHOWN): AnnouncementRow[] {
  const pick = rows.filter((r) => announcementActive(r, now))
  pick.sort((a, b) => {
    const ka = announceKind(a.kind) === 'temp' ? 0 : 1
    const kb = announceKind(b.kind) === 'temp' ? 0 : 1
    if (ka !== kb) return ka - kb
    return ka === 0 ? b.id - a.id : a.id - b.id
  })
  return pick.slice(0, max)
}

/**
 * 最近一个「会改变可见结果」的时刻（毫秒）：未开始的通知到点出现、进行中的通知到点消失。
 * 没有边界返回 0。停用/草稿的行不参与——它们不会因为时间推移自己冒出来。
 */
export function nextAnnounceBoundary(rows: AnnouncementRow[], now: number): number {
  let min = 0
  for (const r of rows) {
    if (r.status !== 'published') continue
    if (r.starts_at > now && (!min || r.starts_at < min)) min = r.starts_at
    if (r.ends_at > now && (!min || r.ends_at < min)) min = r.ends_at
  }
  return min
}

/** 页面边缘缓存有效期（秒）：夹到最近的时间边界；无需缩短返回 null（走默认 30 分钟） */
export function announceCacheTtlHint(rows: AnnouncementRow[], now: number, maxTtl = PAGE_CACHE_TTL_S): number | null {
  const boundary = nextAnnounceBoundary(rows, now)
  if (!boundary) return null
  const sec = Math.ceil((boundary - now) / 1000)
  if (sec <= 0 || sec >= maxTtl) return null
  return Math.max(TTL_FLOOR_S, sec)
}

/** 读者关闭记忆的键：内容一改（updated_at 变）就换新键，关过的人重新看到新版 */
export function announcementKey(row: Pick<AnnouncementRow, 'id' | 'updated_at'>): string {
  return `${row.id}:${row.updated_at}`
}

/** 公告条 HTML：无可见公告返回空串（页面字节级不变）。正文一律 esc，换行转 <br> */
export function announcementBarHtml(items: AnnouncementRow[]): string {
  if (!items.length) return ''
  const rows = items
    .map((r) => {
      const kind = announceKind(r.kind)
      const level = announceLevel(r.level)
      const tag = kind === 'long' ? '公告' : level === 'warn' ? '提醒' : '通知'
      const text = esc(r.content).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>')
      const url = announceLinkUrl(r.link_url)
      const linkText = (r.link_text || '').trim() || '查看详情'
      const link = url ? `<a class="xw-ann-more" href="${esc(url)}" rel="noopener noreferrer">${esc(linkText)}</a>` : ''
      return `<div class="xw-ann-row xw-ann-${kind} xw-ann-${level}" data-xw-ann="${announcementKey(r)}">
  <span class="xw-ann-tag">${tag}</span>
  <div class="xw-ann-text">${text}</div>${link}
  <button class="xw-ann-x" type="button" data-xw-ann-close aria-label="关闭这条公告" title="关闭">×</button>
</div>`
    })
    .join('\n')
  return `<div class="xw-ann" role="region" aria-label="本站公告">
${rows}
</div>`
}

/** 公告条样式：只在该页真有公告时随 <style> 内联（无公告零字节）。两套主题共用，
 *  配色取中性灰 + 暖色提醒两档，深浅都不刺眼；`max-width: 640px` 与两套主题容器同宽 */
export const ANNOUNCE_CSS = `
.xw-ann{background:#f4f2ef;border-bottom:1px solid #e5e0d8;color:#57534e;font-size:13px;line-height:1.6}
.xw-ann-row{display:flex;align-items:flex-start;gap:8px;max-width:640px;margin:0 auto;padding:9px 20px}
.xw-ann-row+.xw-ann-row{border-top:1px dashed #e3ddd2}
.xw-ann-tag{flex:0 0 auto;margin-top:2px;padding:0 6px;border-radius:4px;background:#e7e3db;color:#6b655c;font-size:11px;line-height:18px;white-space:nowrap}
.xw-ann-text{flex:1 1 auto;min-width:0;word-break:break-word}
.xw-ann-more{flex:0 0 auto;color:#8a6a2f;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}
.xw-ann-x{flex:0 0 auto;border:0;background:none;color:inherit;opacity:.45;font-size:16px;line-height:1;padding:1px 3px;margin-top:1px;cursor:pointer;font-family:inherit}
.xw-ann-x:hover{opacity:.9}
.xw-ann-temp{background:#fdf5e4;color:#5c4a26}
.xw-ann-temp .xw-ann-tag{background:#f5e3bd;color:#8a6a2f}
.xw-ann-warn{background:#fdeee0;color:#7a3f12}
.xw-ann-warn .xw-ann-tag{background:#f6d7bb;color:#8a4210}
.xw-ann-warn .xw-ann-more{color:#8a4210}
@media (max-width:560px){
  .xw-ann-row{padding:8px 14px;gap:6px}
  .xw-ann-tag{font-size:10px;line-height:17px}
}
@media print{.xw-ann{display:none}}
`

/**
 * 后台 / 开放 API 的输入规整（纯函数）：非法形态一律 400 文案，不做「猜他想说什么」。
 * 时间戳由前端 datetime-local 换算成毫秒后传；0 = 立即 / 不结束。
 */
export function parseAnnouncementPayload(raw: unknown): { ok: true; value: AnnouncementInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '请求格式错误' }
  const b = raw as Record<string, unknown>
  const content = Array.from(String(b.content ?? '').replace(/\r\n?/g, '\n').trim())
  if (!content.length) return { ok: false, error: '公告内容不能为空' }
  if (content.length > ANNOUNCE_MAX_CHARS) return { ok: false, error: `公告内容最多 ${ANNOUNCE_MAX_CHARS} 字` }
  const linkUrl = announceLinkUrl(b.link_url)
  if (String(b.link_url ?? '').trim() && !linkUrl) return { ok: false, error: '链接只支持 http(s) 或站内 / 开头的地址' }
  const linkText = linkUrl ? Array.from(String(b.link_text ?? '').trim()).slice(0, ANNOUNCE_LINK_TEXT_MAX).join('') : ''
  const startsAt = tsOf(b.starts_at)
  const endsAt = tsOf(b.ends_at)
  if (startsAt && endsAt && endsAt <= startsAt) return { ok: false, error: '结束时间要晚于开始时间' }
  return {
    ok: true,
    value: {
      content: content.slice(0, ANNOUNCE_MAX_CHARS).join(''),
      link_url: linkUrl,
      link_text: linkText,
      kind: announceKind(b.kind),
      level: announceLevel(b.level),
      status: announceStatus(b.status),
      starts_at: startsAt,
      ends_at: endsAt,
    },
  }
}

/** 毫秒时间戳：只收正整数且不超过 2100 年（防手搓 Infinity / 天文数字进库） */
function tsOf(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(4102444800000, Math.floor(n))
}

/* ---------------- 查询（表很小，读侧不做分页，写侧统一在 api.ts） ---------------- */

const COLUMNS = 'id, content, link_url, link_text, kind, level, status, starts_at, ends_at, created_at, updated_at'

/** 后台列表：新建的排前面（公告是少量配置，不排序也不分页） */
export async function listAnnouncements(db: SqlDb): Promise<AnnouncementRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM announcements ORDER BY id DESC LIMIT ?`)
    .bind(ANNOUNCE_LIST_LIMIT)
    .all<AnnouncementRow>()
  return results ?? []
}

/** 前台渲染要的「已发布」全集：可见性判定与时间边界计算共用一份，别在别处再查一次 */
export async function listPublishedAnnouncements(db: SqlDb): Promise<AnnouncementRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM announcements WHERE status = 'published' ORDER BY id DESC LIMIT ?`)
    .bind(ANNOUNCE_LIST_LIMIT)
    .all<AnnouncementRow>()
  return results ?? []
}

export async function getAnnouncementById(db: SqlDb, id: number): Promise<AnnouncementRow | null> {
  return db.prepare(`SELECT ${COLUMNS} FROM announcements WHERE id = ?`).bind(id).first<AnnouncementRow>()
}

/** 页面骨架一次拿齐：公告条 HTML + 缓存 TTL 提示（null = 不缩短） */
export async function announceBarFor(db: SqlDb, now: number): Promise<AnnounceBar> {
  const rows = await listPublishedAnnouncements(db)
  const items = activeAnnouncements(rows, now)
  return { html: announcementBarHtml(items), count: items.length, ttl: announceCacheTtlHint(rows, now) }
}
