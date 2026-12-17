/**
 * 播客（2026-12）：独立播客栏目 /podcast + 订阅源 /podcast.xml。
 *
 * 一张 `podcast_episodes` 小表（音频与封面走图床 /images/ 公开面）+ 节目级配置在 settings
 * （podcastEnabled / podcastTitle / podcastDescription / podcastAuthor / podcastCover / podcastCategory）。
 * 单文件自洽：纯函数（解析 / 时长格式化 / RSS 组装 / 页面片段）tests/podcast.test.ts 直接导入；
 * 前端持久播放器在 public/podcast.js（只进 /podcast 页，主题零脚本改动）。
 *
 * 口径：
 * - 栏目开关 podcastEnabled 空串 = 未启用（导航不出入口、/podcast 与 /podcast.xml 404）；
 *   首次发布单集由 api.ts 自动置 '1'，后台显式选 '0' 后不再自动打开。
 * - 音频只收站内 /images/（上传端点 /api/admin/podcast/audio 魔数识别，≤ MAX_AUDIO_UPLOAD_BYTES），
 *   外链不接收——RSS enclosure 需要 length/type 与稳定可达地址，图床一并管住。
 * - /images/* 路由按 parseRangeHeader 支持单段 Range（206 / 416），音频 seek 与续播靠它；
 *   链接卡片/封面/RSS 全部走 esc/xmlEsc 输出（XML 侧同源 src/xml.ts 剥控制字符）。
 */
import type { SqlDb, SettingsMap } from './types'
import { clampInt, esc, fmtDate } from './utils'
import { rfc822, xmlEsc } from './xml'

export const PODCAST_PATH = '/podcast'
export const PODCAST_RSS_PATH = '/podcast.xml'
export const PODCAST_TITLE_MAX = 60
export const PODCAST_SUMMARY_MAX = 2000
export const PODCAST_CATEGORY_MAX = 80
export const PODCAST_DESC_MAX = 1000
export const PODCAST_AUTHOR_MAX = 60
export const PODCAST_EPISODE_MAX = 9999
export const PODCAST_DURATION_MAX = 359999
export const PODCAST_LIST_LIMIT = 200
/** 文稿上限（字符数）：12 分钟口播约 3 千字，3 万字够 2 小时长节目 */
export const PODCAST_TRANSCRIPT_MAX = 30000

/** 单集独立页路径（/podcast/:id）：列表、历史上的今天、RSS item link、首页混排都指向它 */
export function podcastEpisodePath(id: number): string {
  return `${PODCAST_PATH}/${Math.max(0, Math.floor(Number(id) || 0))}`
}

export type PodcastStatus = 'published' | 'draft'

/** 文稿段落：t = 起始秒数（前台点击段落把音频跳到该位置） */
export interface PodcastTranscriptSegment {
  t: number
  text: string
}

export interface PodcastRow {
  id: number
  title: string
  episode: number
  summary: string
  audio: string
  audio_size: number
  audio_mime: string
  duration: number
  transcript: string
  cover: string
  plays: number
  listeners: number
  likes: number
  status: string
  published_at: number | null
  created_at: number
  updated_at: number
}

/** 主题渲染用单集视图（只含公开字段，草稿不进） */
export interface PodcastEpisodeView {
  id: number
  title: string
  episode: number
  summary: string
  audio: string
  duration: number
  cover: string
  published_at: number
  transcript: PodcastTranscriptSegment[]
  /** 统计与互动（2026-12）：播放次数 / 独立听众数 / 点赞数 */
  plays: number
  listeners: number
  likes: number
}

export interface PodcastInput {
  title: string
  episode: number
  summary: string
  audio: string
  cover: string
  duration: number
  transcript: string
  status: PodcastStatus
  /** 0 = 未指定（发布时用当前时间 / 更新时沿用旧值） */
  published_at: number
}

/* ---------------- 纯函数：配置读取 / URL / 格式化 ---------------- */

export function podcastEnabled(settings: SettingsMap): boolean {
  return settings.podcastEnabled === '1'
}

export function podcastStatus(v: unknown): PodcastStatus {
  return v === 'published' ? 'published' : 'draft'
}

export function podcastTitleOf(settings: SettingsMap): string {
  return String(settings.podcastTitle || '').trim().slice(0, PODCAST_TITLE_MAX) || String(settings.siteName || '').trim() || '播客'
}

export function podcastAuthorOf(settings: SettingsMap): string {
  return String(settings.podcastAuthor || '').trim().slice(0, PODCAST_AUTHOR_MAX) || String(settings.siteName || '').trim()
}

export function podcastDescriptionOf(settings: SettingsMap): string {
  return String(settings.podcastDescription || '').trim().slice(0, PODCAST_DESC_MAX) || String(settings.siteDescription || '').trim()
}

/** 音频地址白名单：只收站内 /images/ 图床地址（与 saveUpload 产物同形，无空白/引号/穿越） */
export function podcastAudioUrl(raw: unknown): string {
  const u = String(raw ?? '').trim()
  if (!u || u.length > 500) return ''
  if (!u.startsWith('/images/')) return ''
  if (/[\s"'<>\\]/.test(u) || u.includes('..')) return ''
  return u
}

/** 封面地址：站内 /images/ 或 http(s) 外链（与设置里 avatarUrl 同口径），其余一律空串 */
export function podcastCoverUrl(raw: unknown): string {
  const u = String(raw ?? '').trim()
  if (!u || u.length > 500) return ''
  if (/^https?:\/\/[^\s]+$/i.test(u)) return u
  if (u.startsWith('/images/') && !/[\s"'<>\\]/.test(u) && !u.includes('..')) return u
  return ''
}

/** 节目封面：播客封面 → 站点头像 → 内置默认卡图（相对路径，RSS 侧再补绝对地址） */
export function podcastProgramCover(settings: SettingsMap): string {
  return podcastCoverUrl(settings.podcastCover) || podcastCoverUrl(settings.avatarUrl) || '/og-default.png'
}

/** 时长显示：<1h 为 m:ss，≥1h 为 h:mm:ss；0 / 非法返回空串（页面不显示） */
export function fmtPodcastDuration(sec: number): string {
  const s = Math.floor(Number(sec))
  if (!Number.isFinite(s) || s <= 0) return ''
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${m}:${p(ss)}`
}

/** RSS itunes:duration 口径：HH:MM:SS（0 / 非法返回空串，调用方省略标签） */
export function fmtPodcastRssDuration(sec: number): string {
  const s = Math.floor(Number(sec))
  if (!Number.isFinite(s) || s <= 0) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`
}

/** 期号标签：EP.01 / EP.100（0 = 不编号返回空串） */
export function episodeNoText(episode: number): string {
  const n = Math.floor(Number(episode))
  if (!Number.isFinite(n) || n <= 0) return ''
  return `EP.${String(n).padStart(2, '0')}`
}

/* ---------------- 文字稿（[mm:ss] / [h:mm:ss] 段首标记，前台点击段落跳音频） ---------------- */

const TX_HMS_RE = /^\[(\d{1,2}):(\d{1,2}):(\d{1,2})\]\s*(.*)$/
const TX_MS_RE = /^\[(\d{1,5}):(\d{1,2})\]\s*(.*)$/

/** 解析文稿纯文本 → 段落数组（带起始秒数）。
 *  - 行首 `[mm:ss]` / `[h:mm:ss]` 开新段；无标记的行并入上一段（段内换行保留）；首段前的散行按 0 秒起段
 *  - 秒/分越界（如 `[1:75]`）不当标记、按正文处理；空段丢弃；时间戳封顶 PODCAST_DURATION_MAX
 *  纯函数、无副作用，写库与渲染各调一次（不存解析结果，口径单点） */
export function parsePodcastTranscript(raw: string): PodcastTranscriptSegment[] {
  const src = String(raw || '').replace(/\r\n?/g, '\n')
  if (!src.trim()) return []
  const out: PodcastTranscriptSegment[] = []
  const append = (text: string) => {
    if (!out.length) {
      out.push({ t: 0, text })
      return
    }
    const last = out[out.length - 1]
    last.text = last.text ? `${last.text}\n${text}` : text
  }
  for (const rawLine of src.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let t = -1
    let rest = ''
    const hms = TX_HMS_RE.exec(line)
    if (hms && Number(hms[2]) < 60 && Number(hms[3]) < 60) {
      t = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3])
      rest = hms[4].trim()
    } else {
      const ms = TX_MS_RE.exec(line)
      if (ms && Number(ms[2]) < 60) {
        t = Number(ms[1]) * 60 + Number(ms[2])
        rest = ms[3].trim()
      }
    }
    if (t >= 0) {
      out.push({ t: Math.min(PODCAST_DURATION_MAX, t), text: rest })
      continue
    }
    append(line)
  }
  return out.filter((s) => s.text)
}

/** 段落起始时间显示：0 秒也显示 0:00（fmtPodcastDuration 对 0 返回空串） */
export function fmtTranscriptStamp(sec: number): string {
  return fmtPodcastDuration(sec) || '0:00'
}

/** 统计数字文案（播放量 / 听众数）：四位数以内原样，上万折成「1.2 万」（与微博阅读量同口径） */
export function fmtPodcastStat(n: number): string {
  const v = Math.max(0, Math.floor(Number(n) || 0))
  if (v < 10000) return String(v)
  return `${(v / 10000).toFixed(1).replace(/\.0$/, '')} 万`
}

/** 播客点赞按钮：复用全站 .like-btn 交互（public/site.js 统一委托），data-type=podcast 走
 *  /api/public/like/podcast/:id，localStorage 键 bloghao-liked-pd-<id>；只在播客页内出现 */
export function podcastLikeBtn(ep: Pick<PodcastEpisodeView, 'id' | 'likes'>): string {
  return `<button class="like-btn pd-like" type="button" data-type="podcast" data-id="${ep.id}" data-likes="${ep.likes}" aria-label="点赞" title="点赞">
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 21s-7.5-4.9-10-9.3C.5 8.4 2.3 4.9 5.7 4.5c2-.2 3.9.8 5 2.5a5.7 5.7 0 0 1 5-2.5c3.4.4 5.2 3.9 3.7 7.2C19.5 16.1 12 21 12 21z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
  <b class="like-count" data-count>${ep.likes}</b>
</button>`
}

/** 单集统计行（列表条目与单集独立页共用）：播放次数 + 独立听众数，data-pd-plays / data-pd-listeners
 *  留作 public/podcast.js 播放上报后就用回填（首次开播 plays++，新访客 listeners++） */
function podcastStatsHtml(ep: PodcastEpisodeView): string {
  return `<span class="pd-ep-stats"><span class="pd-ep-stat"><span class="pd-ep-stat-n" data-pd-plays>${fmtPodcastStat(ep.plays)}</span> 次播放</span><span class="pd-ep-stat"><span class="pd-ep-stat-n" data-pd-listeners>${fmtPodcastStat(ep.listeners)}</span> 人收听</span></span>`
}

/** 时间戳白名单：0 / 非法返回 0，正值封顶 2100 年 */
function tsOf(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(4102444800000, Math.floor(n))
}

/**
 * 后台 / 开放输入的纯函数解析：非法形态一律 400 文案，不做猜测。
 * 发布态必须有音频（RSS enclosure 缺不了）；草稿可先存标题与简介。
 */
export function parsePodcastEpisodePayload(raw: unknown): { ok: true; value: PodcastInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '请求格式错误' }
  const b = raw as Record<string, unknown>
  const titleChars = Array.from(String(b.title ?? '').trim())
  if (!titleChars.length) return { ok: false, error: '单集标题不能为空' }
  if (titleChars.length > PODCAST_TITLE_MAX) return { ok: false, error: `单集标题最多 ${PODCAST_TITLE_MAX} 字` }
  const title = titleChars.join('')
  const rawSummary = String(b.summary ?? '').replace(/\r\n?/g, '\n').trim()
  const summaryChars = Array.from(rawSummary)
  if (summaryChars.length > PODCAST_SUMMARY_MAX) return { ok: false, error: `单集简介最多 ${PODCAST_SUMMARY_MAX} 字` }
  const summary = summaryChars.join('')
  const audioRaw = String(b.audio ?? '').trim()
  const audio = podcastAudioUrl(audioRaw)
  if (audioRaw && !audio) return { ok: false, error: '音频地址无效：请通过「上传音频」按钮上传到站内图床' }
  const coverRaw = String(b.cover ?? '').trim()
  const cover = podcastCoverUrl(coverRaw)
  if (coverRaw && !cover) return { ok: false, error: '封面地址无效：请上传图片或填写 http(s) 地址' }
  const rawTx = String(b.transcript ?? '').replace(/\r\n?/g, '\n').trim()
  if (Array.from(rawTx).length > PODCAST_TRANSCRIPT_MAX) return { ok: false, error: `文稿最多 ${PODCAST_TRANSCRIPT_MAX} 字` }
  const status = podcastStatus(b.status)
  if (status === 'published' && !audio) return { ok: false, error: '发布单集前需要先上传音频' }
  return {
    ok: true,
    value: {
      title,
      episode: clampInt(b.episode, 0, PODCAST_EPISODE_MAX, 0),
      summary,
      audio,
      cover,
      duration: clampInt(b.duration, 0, PODCAST_DURATION_MAX, 0),
      transcript: rawTx,
      status,
      published_at: tsOf(b.published_at),
    },
  }
}

/** 数据库行 → 主题公开视图（音频无效的行返回 null，调用方过滤掉） */
export function podcastView(row: PodcastRow): PodcastEpisodeView | null {
  const audio = podcastAudioUrl(row.audio)
  if (!audio) return null
  return {
    id: row.id,
    title: row.title,
    episode: Number(row.episode) || 0,
    summary: row.summary || '',
    audio,
    duration: Number(row.duration) || 0,
    cover: podcastCoverUrl(row.cover),
    published_at: Number(row.published_at) || Number(row.created_at) || 0,
    transcript: parsePodcastTranscript(row.transcript || ''),
    plays: Number(row.plays) || 0,
    listeners: Number(row.listeners) || 0,
    likes: Number(row.likes) || 0,
  }
}

/* ---------------- 数据库 ---------------- */

const COLS = 'id, title, episode, summary, audio, audio_size, audio_mime, duration, transcript, cover, plays, listeners, likes, status, published_at, created_at, updated_at'

export async function listPublishedPodcastEpisodes(db: SqlDb): Promise<PodcastRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLS} FROM podcast_episodes WHERE status = 'published' ORDER BY published_at DESC, id DESC LIMIT ?`)
    .bind(PODCAST_LIST_LIMIT)
    .all<PodcastRow>()
  return results ?? []
}

/** 后台列表：含草稿，按发布时间（草稿回退创建时间）倒序 */
export async function listPodcastEpisodes(db: SqlDb): Promise<PodcastRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLS} FROM podcast_episodes ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT ?`)
    .bind(PODCAST_LIST_LIMIT)
    .all<PodcastRow>()
  return results ?? []
}

export async function getPodcastEpisodeById(db: SqlDb, id: number): Promise<PodcastRow | null> {
  return db.prepare(`SELECT ${COLS} FROM podcast_episodes WHERE id = ?`).bind(id).first<PodcastRow>()
}

/** 最新已发布单集时间（sitemap /podcast lastmod；无单集返回 0） */
export async function getPodcastLastmod(db: SqlDb): Promise<number> {
  const r = await db
    .prepare("SELECT COALESCE(MAX(COALESCE(published_at, created_at)), 0) AS ts FROM podcast_episodes WHERE status = 'published'")
    .first<{ ts: number }>()
  return Number(r?.ts) || 0
}

/* ---------------- 订阅源（Apple Podcasts / 小宇宙等通用的 iTunes RSS 口径） ---------------- */

function absUrl(base: string, url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  return `${base}${url.startsWith('/') ? url : '/' + url}`
}

export function buildPodcastRss(settings: SettingsMap, rows: PodcastRow[], siteUrl: string): string {
  const base = String(siteUrl || '').replace(/\/+$/, '')
  const title = podcastTitleOf(settings)
  const desc = podcastDescriptionOf(settings)
  const author = podcastAuthorOf(settings)
  const cover = absUrl(base, podcastProgramCover(settings))
  const category = String(settings.podcastCategory || '').trim().slice(0, PODCAST_CATEGORY_MAX)
  // 只出已发布且音频有效的单集：草稿/坏地址绝不进订阅源（订阅器是公开侧路）
  const published = rows.filter((r) => r.status === 'published' && podcastAudioUrl(r.audio))
  const items = published
    .map((r) => {
      const audio = podcastAudioUrl(r.audio)
      const coverImg = podcastCoverUrl(r.cover)
      const dur = fmtPodcastRssDuration(r.duration)
      const ts = Number(r.published_at) || Number(r.created_at) || 0
      const ep = r.episode > 0 ? Math.floor(r.episode) : 0
      const size = Math.max(0, Math.floor(Number(r.audio_size) || 0))
      const mime = String(r.audio_mime || '').trim() || 'audio/mpeg'
      return `    <item>
      <title>${xmlEsc(r.title)}</title>
      <link>${xmlEsc(`${base}${podcastEpisodePath(r.id)}`)}</link>
      <guid isPermaLink="false">podcast-ep-${r.id}</guid>
      <pubDate>${rfc822(ts)}</pubDate>
      <description>${xmlEsc(r.summary || '')}</description>
      <enclosure url="${xmlEsc(absUrl(base, audio))}" length="${size}" type="${xmlEsc(mime)}"/>${dur ? `\n      <itunes:duration>${dur}</itunes:duration>` : ''}${ep ? `\n      <itunes:episode>${ep}</itunes:episode>\n      <itunes:episodeType>full</itunes:episodeType>` : ''}${coverImg ? `\n      <itunes:image href="${xmlEsc(absUrl(base, coverImg))}"/>` : ''}
    </item>`
    })
    .join('\n')
  const lastBuild = published.reduce((m, r) => Math.max(m, Number(r.published_at) || Number(r.created_at) || 0), 0)
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${xmlEsc(title)}</title>
    <link>${xmlEsc(`${base}${PODCAST_PATH}`)}</link>
    <language>zh-CN</language>
    <description>${xmlEsc(desc)}</description>
    <atom:link href="${xmlEsc(`${base}${PODCAST_RSS_PATH}`)}" rel="self" type="application/rss+xml"/>
    <itunes:author>${xmlEsc(author)}</itunes:author>
    <itunes:summary>${xmlEsc(desc)}</itunes:summary>
    <itunes:type>episodic</itunes:type>
    <itunes:owner>
      <itunes:name>${xmlEsc(author)}</itunes:name>
    </itunes:owner>
    <itunes:image href="${xmlEsc(cover)}"/>
    <itunes:explicit>false</itunes:explicit>${category ? `\n    <itunes:category text="${xmlEsc(category)}"/>` : ''}${published.length ? `\n    <lastBuildDate>${rfc822(lastBuild)}</lastBuildDate>` : ''}
${items}${items ? '\n' : ''}  </channel>
</rss>`
}

/* ---------------- 前台页面片段（两套主题共用 .pd-* 结构与 PODCAST_CSS） ---------------- */

export interface PodcastContentData {
  settings: SettingsMap
  episodes: PodcastEpisodeView[]
}

/** 文字稿折叠块（列表与单集页共用）：每段按钮带 data-pd-seek，点击由 public/podcast.js 跳到该秒 */
function transcriptHtml(ep: PodcastEpisodeView): string {
  if (!ep.transcript.length) return ''
  return `
      <details class="pd-tx">
        <summary class="pd-tx-sum"><span class="pd-tx-label">文字稿 · ${ep.transcript.length} 段</span><span class="pd-tx-hint">点击段落跳到对应音频</span></summary>
        <div class="pd-tx-list">${ep.transcript
          .map(
            (seg) =>
              `<button class="pd-tx-seg" type="button" data-pd-seek="${seg.t}" aria-label="从 ${fmtTranscriptStamp(seg.t)} 播放"><span class="pd-tx-time">${fmtTranscriptStamp(seg.t)}</span><span class="pd-tx-text">${esc(seg.text)}</span></button>`
          )
          .join('')}</div>
      </details>`
}

/** 列表里的单集条目（/podcast 列表与首页混排共用同一套 data-pd-* 标记；首页只出链接不出播放器） */
function podcastEpisodeRowHtml(ep: PodcastEpisodeView, progCover: string): string {
  const cover = ep.cover || progCover
  const no = episodeNoText(ep.episode)
  const date = fmtDate(ep.published_at).replace(/-/g, '.')
  const dur = fmtPodcastDuration(ep.duration)
  const coverHtml = cover
    ? `<img src="${esc(cover)}" alt="" loading="lazy" decoding="async">`
    : `<span class="pd-cover-ph" aria-hidden="true">${esc(no || 'EP')}</span>`
  return `<article class="pd-ep" data-pd-ep data-id="${ep.id}" data-audio="${esc(ep.audio)}" data-title="${esc(ep.title)}" data-cover="${esc(ep.cover || '')}" data-episode="${ep.episode}" data-duration="${ep.duration}" data-date="${esc(date)}">
  <button class="pd-ep-cover" type="button" data-pd-play aria-label="播放：${esc(ep.title)}">${coverHtml}<span class="pd-ep-play" aria-hidden="true"><i></i></span></button>
  <div class="pd-ep-main">
    <div class="pd-ep-top">${no ? `<span class="pd-ep-no">${esc(no)}</span>` : ''}<time class="pd-ep-date">${esc(date)}</time>${dur ? `<span class="pd-ep-dur">${esc(dur)}</span>` : ''}${podcastStatsHtml(ep)}</div>
    <h2 class="pd-ep-title"><a class="pd-ep-link" href="${esc(podcastEpisodePath(ep.id))}">${esc(ep.title)}</a><button type="button" data-pd-play aria-label="播放：${esc(ep.title)}"><span class="pd-ep-title-ico" aria-hidden="true"></span></button></h2>
    ${ep.summary ? `<p class="pd-ep-sum">${esc(ep.summary).replace(/\n/g, '<br>')}</p>` : ''}
    <div class="pd-ep-foot">
      <button class="pd-ep-btn pd-ep-playbtn" type="button" data-pd-play><span data-pd-play-label>播放</span></button>
      ${podcastLikeBtn(ep)}
      <a class="pd-ep-btn" href="${esc(podcastEpisodePath(ep.id))}">单集详情</a>
      <a class="pd-ep-btn" href="${esc(ep.audio)}" download>下载音频</a>
      <audio class="pd-native" controls preload="none" src="${esc(ep.audio)}"></audio>
    </div>${transcriptHtml(ep)}
  </div>
</article>`
}

/** 单集独立页主体（/podcast/:id）：封面 / 期号 / 日期 / 时长 / 播放下载 / 文字稿，复用 .pd 结构与播放器脚本 */
export function podcastEpisodeContentHtml(d: PodcastEpisodeContentData): string {
  const s = d.settings
  const ep = d.episode
  const title = podcastTitleOf(s)
  const author = podcastAuthorOf(s)
  const progCover = podcastCoverUrl(s.podcastCover) || podcastCoverUrl(s.avatarUrl)
  const cover = ep.cover || progCover
  const no = episodeNoText(ep.episode)
  const date = fmtDate(ep.published_at).replace(/-/g, '.')
  const dur = fmtPodcastDuration(ep.duration)
  const coverHtml = cover
    ? `<img src="${esc(cover)}" alt="${esc(ep.title)}" loading="eager" decoding="async">`
    : `<span class="pd-cover-ph" aria-hidden="true">${esc(no || 'EP')}</span>`
  return `<div class="pd pd-single" data-pd-root data-pd-title="${esc(title)}" data-pd-author="${esc(author)}" data-pd-cover="${esc(progCover)}">
  <nav class="pd-crumb" aria-label="播客导航">
    <a href="${PODCAST_PATH}">← ${esc(title)}</a>
    <a class="pd-crumb-rss" href="${PODCAST_RSS_PATH}">RSS 订阅</a>
  </nav>
  <article class="pd-ep pd-ep-single" data-pd-ep data-id="${ep.id}" data-audio="${esc(ep.audio)}" data-title="${esc(ep.title)}" data-cover="${esc(ep.cover || '')}" data-episode="${ep.episode}" data-duration="${ep.duration}" data-date="${esc(date)}">
    <button class="pd-ep-single-cover" type="button" data-pd-play aria-label="播放：${esc(ep.title)}">${coverHtml}<span class="pd-ep-play" aria-hidden="true"><i></i></span></button>
    <div class="pd-ep-main">
      <div class="pd-ep-top">${no ? `<span class="pd-ep-no">${esc(no)}</span>` : ''}<time class="pd-ep-date">${esc(date)}</time>${dur ? `<span class="pd-ep-dur">${esc(dur)}</span>` : ''}${podcastStatsHtml(ep)}</div>
      <h1 class="pd-ep-single-title">${esc(ep.title)}</h1>
      ${ep.summary ? `<p class="pd-ep-sum pd-ep-single-sum">${esc(ep.summary).replace(/\n/g, '<br>')}</p>` : ''}
      <div class="pd-ep-foot">
        <button class="pd-ep-btn pd-ep-playbtn" type="button" data-pd-play><span data-pd-play-label>播放</span></button>
        ${podcastLikeBtn(ep)}
        <a class="pd-ep-btn" href="${esc(ep.audio)}" download>下载音频</a>
        <a class="pd-ep-btn" href="${PODCAST_PATH}">全部单集</a>
        <audio class="pd-native" controls preload="metadata" src="${esc(ep.audio)}"></audio>
      </div>${transcriptHtml(ep)}
    </div>
  </article>
</div>`
}

export interface PodcastEpisodeContentData {
  settings: SettingsMap
  episode: PodcastEpisodeView
}

/** 播客页主体：节目头图 + 单集列表（`<div class="pd">`），主题只负责外层壳与导航页脚。
 *  持久播放条由 public/podcast.js 按 data-pd-* 标记挂载；无 JS 时列表内每个 .pd-native <audio> 仍可播放 */
export function podcastContentHtml(d: PodcastContentData): string {
  const s = d.settings
  const title = podcastTitleOf(s)
  const desc = podcastDescriptionOf(s)
  const author = podcastAuthorOf(s)
  const progCover = podcastCoverUrl(s.podcastCover) || podcastCoverUrl(s.avatarUrl)
  const episodes = d.episodes.filter((e) => e.audio)
  const heroCover = progCover
    ? `<img src="${esc(progCover)}" alt="${esc(title)}" loading="eager">`
    : `<span class="pd-cover-ph" aria-hidden="true">${esc(title.charAt(0) || '播')}</span>`
  const rows = episodes.map((ep) => podcastEpisodeRowHtml(ep, progCover)).join('\n')
  const empty = `<div class="pd-empty"><div class="pd-empty-ico" aria-hidden="true">🎙</div><p>还没有发布单集，敬请期待。</p></div>`
  return `<div class="pd" data-pd-root data-pd-title="${esc(title)}" data-pd-author="${esc(author)}" data-pd-cover="${esc(progCover)}">
  <section class="pd-hero">
    <div class="pd-hero-cover">${heroCover}</div>
    <div class="pd-hero-main">
      <p class="pd-kicker">PODCAST · 播客</p>
      <h1 class="pd-hero-title">${esc(title)}</h1>
      ${desc ? `<p class="pd-hero-desc">${esc(desc).replace(/\n/g, '<br>')}</p>` : ''}
      <p class="pd-hero-meta">${esc(author)}${episodes.length ? ` · 共 ${episodes.length} 期` : ''}</p>
      <div class="pd-hero-actions">
        <button class="pd-sub" type="button" data-pd-sub-copy>复制订阅地址</button>
        <a class="pd-sub" href="${PODCAST_RSS_PATH}">RSS 订阅</a>
      </div>
    </div>
  </section>
  <main class="pd-list">${rows || empty}</main>
</div>`
}

/** 播客页样式（只随 /podcast 页内联，主题 CSS 之后再拼）：两套主题共用，
 *  .pd 内自定 --pd-* 变量，minimal 外层 .mn-wrap 内改中性主色；持久播放条固定底部 */
export const PODCAST_CSS = `
.pd{--pd-accent:#b23a29;--pd-ink:#2b2622;--pd-sub:#7a7168;--pd-line:#e9e3da;--pd-card:#fff;--pd-soft:#f3eee7;color:var(--pd-ink)}
.mn-wrap .pd{--pd-accent:#111;--pd-ink:#111;--pd-sub:#777;--pd-line:#eaeaea;--pd-card:#fff;--pd-soft:#f5f5f5}
.pd img{display:block}
.pd button{font:inherit;color:inherit}
.pd-hero{display:flex;gap:22px;align-items:center;padding:26px 0 22px;border-bottom:1px solid var(--pd-line)}
.pd-hero-cover{flex:0 0 132px;width:132px;height:132px;border-radius:14px;overflow:hidden;background:var(--pd-soft);box-shadow:0 10px 26px rgba(0,0,0,.16)}
.pd-hero-cover img{width:100%;height:100%;object-fit:cover}
.pd-cover-ph{display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-size:40px;font-weight:700;color:#fff;background:linear-gradient(135deg,#b23a29,#7a2318);user-select:none}
.mn-wrap .pd .pd-cover-ph{background:linear-gradient(140deg,#222,#000)}
.pd-hero-main{min-width:0;flex:1 1 auto}
.pd-kicker{margin:0 0 6px;font-size:11px;letter-spacing:.16em;color:var(--pd-accent);font-weight:600}
.pd-hero-title{margin:0 0 8px;font-size:24px;line-height:1.3;font-weight:700;word-break:break-word}
.pd-hero-desc{margin:0 0 10px;font-size:14px;line-height:1.7;color:var(--pd-sub);word-break:break-word}
.pd-hero-meta{margin:0 0 12px;font-size:12.5px;color:var(--pd-sub)}
.pd-hero-actions{display:flex;flex-wrap:wrap;gap:8px}
.pd-sub{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;border:1px solid var(--pd-line);background:var(--pd-card);font-size:12.5px;line-height:1.4;text-decoration:none;cursor:pointer;transition:border-color .15s,color .15s}
.pd-sub:hover{border-color:var(--pd-accent);color:var(--pd-accent)}
.pd-list{padding:6px 0 8px}
.pd-ep{display:flex;gap:14px;padding:18px 0;border-bottom:1px solid var(--pd-line)}
.pd-ep:last-child{border-bottom:0}
.pd-ep-cover{position:relative;flex:0 0 84px;width:84px;height:84px;border-radius:12px;overflow:hidden;border:0;padding:0;background:var(--pd-soft);cursor:pointer}
.pd-ep-cover img{width:100%;height:100%;object-fit:cover;transition:transform .25s}
.pd-ep-cover .pd-cover-ph{font-size:22px}
.pd-ep-cover:hover img{transform:scale(1.04)}
.pd-ep-play{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.32);opacity:0;transition:opacity .15s}
.pd-ep:hover .pd-ep-play,.pd-ep.is-current .pd-ep-play{opacity:1}
.pd-ep-play i{display:block;width:0;height:0;margin-left:3px;border-style:solid;border-width:9px 0 9px 15px;border-color:transparent transparent transparent #fff}
.pd-ep.is-playing .pd-ep-play i{width:4px;height:16px;margin-left:-8px;border:0;background:#fff;box-shadow:8px 0 0 #fff}
.pd-ep-main{min-width:0;flex:1 1 auto}
.pd-ep-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:5px;font-size:12px;color:var(--pd-sub)}
.pd-ep-no{padding:1px 7px;border-radius:4px;background:var(--pd-soft);color:var(--pd-accent);font-weight:600;letter-spacing:.04em}
.pd-ep-title{margin:0 0 6px;font-size:17px;line-height:1.45;font-weight:600}
.pd-ep-title button{border:0;padding:0;background:none;text-align:left;cursor:pointer;color:inherit;font-weight:inherit;font-size:inherit;line-height:inherit;word-break:break-word}
.pd-ep-title button:hover{color:var(--pd-accent)}
.pd-ep.is-current .pd-ep-title button{color:var(--pd-accent)}
.pd-ep-sum{margin:0 0 10px;font-size:13.5px;line-height:1.7;color:var(--pd-sub);word-break:break-word}
.pd-ep-stats{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin-left:auto;font-size:11.5px;color:var(--pd-sub)}
.pd-ep-stat-n{font-weight:600;color:var(--pd-ink);font-variant-numeric:tabular-nums}
.pd-ep-foot{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.pd .like-btn.pd-like{display:inline-flex;align-items:center;gap:5px;padding:5px 12px;border:1px solid var(--pd-line);border-radius:999px;background:var(--pd-card);font-size:12.5px;line-height:1.5;color:var(--pd-ink);cursor:pointer;transition:border-color .15s,color .15s,background .15s}
.pd .like-btn.pd-like:hover{border-color:var(--pd-accent);color:var(--pd-accent)}
.pd .like-btn.pd-like.liked{background:var(--pd-accent);border-color:var(--pd-accent);color:#fff}
.pd .like-btn.pd-like.liked svg path{fill:currentColor}
.pd .like-btn.pd-like b{font-weight:500;font-variant-numeric:tabular-nums}
.pd-tx{margin-top:10px;border:1px solid var(--pd-line);border-radius:10px;background:var(--pd-card)}
.pd-tx-sum{display:flex;align-items:center;gap:8px;padding:8px 12px;font-size:12.5px;line-height:1.5;color:var(--pd-ink);cursor:pointer;list-style:none;user-select:none;-webkit-user-select:none}
.pd-tx-sum::-webkit-details-marker{display:none}
.pd-tx-sum::before{content:'▸';flex:0 0 auto;font-size:11px;color:var(--pd-accent);transition:transform .15s}
.pd-tx[open] .pd-tx-sum::before{transform:rotate(90deg)}
.pd-tx-list{max-height:360px;overflow:auto;padding:4px 6px 8px;border-top:1px solid var(--pd-line)}
.pd-tx-label{font-weight:600}
.pd-tx-hint{font-size:11.5px;color:var(--pd-sub)}
.pd-tx-sum:hover .pd-tx-label{color:var(--pd-accent)}
.pd .pd-tx-seg{display:flex;align-items:flex-start;gap:10px;width:100%;padding:7px 8px;border:0;border-radius:8px;background:transparent;text-align:left;cursor:pointer;font-size:13.5px;line-height:1.8;color:var(--pd-ink);transition:background .12s}
.pd .pd-tx-seg:hover{background:var(--pd-soft)}
.pd .pd-tx-seg.is-active{background:var(--pd-soft)}
.pd .pd-tx-seg.is-active .pd-tx-time{color:#fff;background:var(--pd-accent)}
.pd .pd-tx-seg.is-active .pd-tx-text{color:var(--pd-accent)}
.pd .pd-tx-time{flex:0 0 auto;min-width:38px;margin-top:3px;padding:0 4px;border-radius:4px;font-size:11px;line-height:1.6;text-align:center;font-variant-numeric:tabular-nums;color:var(--pd-accent);background:var(--pd-soft)}
.pd .pd-tx-text{min-width:0;flex:1 1 auto;white-space:pre-line;word-break:break-word}
.pd-ep-btn{display:inline-flex;align-items:center;gap:5px;padding:5px 12px;border-radius:999px;border:1px solid var(--pd-line);background:var(--pd-card);font-size:12.5px;line-height:1.5;text-decoration:none;cursor:pointer;color:var(--pd-ink);transition:border-color .15s,color .15s}
.pd-ep-btn:hover{border-color:var(--pd-accent);color:var(--pd-accent)}
.pd-ep-playbtn{display:none;border-color:var(--pd-accent);background:var(--pd-accent);color:#fff}
.pd-ep-playbtn:hover{color:#fff;opacity:.9}
.pd.is-enhanced .pd-ep-playbtn{display:inline-flex}
.pd.is-enhanced .pd-native{display:none}
.pd-native{width:100%;max-width:340px;height:36px;margin-top:2px}
.pd-empty{padding:58px 16px;text-align:center;color:var(--pd-sub)}
.pd-empty-ico{font-size:30px;margin-bottom:10px}
.pd-empty p{margin:0;font-size:14px}
/* 单集独立页（/podcast/:id）：面包屑 + 大封面 + 标题，复用列表条目本体与播放器标记 */
.pd-crumb{display:flex;justify-content:space-between;gap:12px;padding:16px 0 0;font-size:12.5px}
.pd-crumb a{color:var(--pd-sub);text-decoration:none}
.pd-crumb a:hover{color:var(--pd-accent)}
.pd-single .pd-ep-single{flex-direction:column;gap:16px;padding:18px 0;border-bottom:0}
.pd-ep-single-cover{position:relative;align-self:flex-start;flex:0 0 auto;width:180px;height:180px;border-radius:16px;overflow:hidden;border:0;padding:0;background:var(--pd-soft);cursor:pointer;box-shadow:0 12px 30px rgba(0,0,0,.16)}
.pd-ep-single-cover img{width:100%;height:100%;object-fit:cover}
.pd-ep-single-cover .pd-cover-ph{font-size:48px}
.pd-ep-single-cover:hover .pd-ep-play{opacity:1}
.pd-ep-single-title{margin:0 0 8px;font-size:23px;line-height:1.35;font-weight:700;word-break:break-word}
.pd-ep-single-sum{font-size:14.5px;line-height:1.8}
.pd-ep-title{display:flex;align-items:flex-start;gap:8px}
.pd-ep-title a{color:inherit;text-decoration:none}
.pd-ep-title a:hover,.pd-ep.is-current .pd-ep-title a{color:var(--pd-accent)}
.pd-ep-title button{border:0;padding:0;background:none;cursor:pointer;color:var(--pd-sub);line-height:1.45}
.pd-ep-title-ico{display:inline-block;width:0;height:0;margin-top:5px;border-style:solid;border-width:5px 0 5px 8px;border-color:transparent transparent transparent currentColor}
.pd-ep.is-current .pd-ep-title-ico{width:8px;height:10px;border:0;background:var(--pd-accent);box-shadow:none;border-radius:1px}
/* 持久播放条（public/podcast.js 挂载到 body 上，不在 .pd 内，变量自带） */
body.pd-has-player{padding-bottom:104px}
.pd-player{--pd-accent:#b23a29;--pd-line:#e9e3da;--pd-soft:#f3eee7;--pd-ink:#2b2622;--pd-sub:#7a7168;position:fixed;left:0;right:0;bottom:0;z-index:60;padding:10px 14px calc(10px + env(safe-area-inset-bottom));background:rgba(255,255,255,.95);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);border-top:1px solid var(--pd-line);box-shadow:0 -10px 28px rgba(0,0,0,.1);color:var(--pd-ink)}
.pd-player.pd-player-mn{--pd-accent:#111;--pd-line:#eaeaea;--pd-soft:#f5f5f5;--pd-ink:#111;--pd-sub:#777}
.pd-player[hidden]{display:none}
.pd-player-in{max-width:760px;margin:0 auto;display:flex;align-items:center;gap:12px}
.pd-player-art{flex:0 0 52px;width:52px;height:52px;border-radius:10px;overflow:hidden;background:var(--pd-soft)}
.pd-player-art img{width:100%;height:100%;object-fit:cover}
.pd-player-art .pd-cover-ph{font-size:20px;background:linear-gradient(135deg,var(--pd-accent),#555)}
.pd-player-body{min-width:0;flex:1 1 auto}
.pd-player-head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
.pd-player-meta{min-width:0;flex:1 1 auto;display:flex;align-items:baseline;gap:8px}
.pd-player-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:600}
.pd-player-sub{flex:0 0 auto;font-size:11.5px;color:var(--pd-sub)}
.pd-player-close{flex:0 0 26px;width:26px;height:26px;border:0;border-radius:50%;background:transparent;font-size:18px;line-height:1;color:var(--pd-sub);cursor:pointer}
.pd-player-close:hover{background:rgba(0,0,0,.06);color:#333}
.pd-player-ctl{display:flex;align-items:center;gap:8px}
.pd-player-toggle{flex:0 0 34px;width:34px;height:34px;border-radius:50%;border:0;background:var(--pd-accent);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer}
.pd-player-toggle svg{width:16px;height:16px;fill:currentColor}
.pd-player-toggle:hover{opacity:.9}
.pd-player-skip{flex:0 0 auto;border:0;background:transparent;padding:4px 2px;font-size:11.5px;color:var(--pd-sub);cursor:pointer;white-space:nowrap}
.pd-player-skip:hover{color:var(--pd-accent)}
.pd-player-time,.pd-player-dur{flex:0 0 auto;font-size:11.5px;font-variant-numeric:tabular-nums;color:var(--pd-sub);min-width:34px;text-align:center}
.pd-player-seek{-webkit-appearance:none;appearance:none;flex:1 1 120px;min-width:70px;height:4px;border-radius:2px;background:linear-gradient(to right,var(--pd-accent) var(--pd-pct,0%),#e6e1d8 var(--pd-pct,0%));outline:none;cursor:pointer;margin:0}
.pd-player-seek::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:12px;border-radius:50%;background:var(--pd-accent);border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.pd-player-seek::-moz-range-thumb{width:10px;height:10px;border-radius:50%;background:var(--pd-accent);border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.pd-player-rate{flex:0 0 auto;min-width:44px;padding:3px 7px;border-radius:6px;border:1px solid var(--pd-line);background:transparent;font-size:11.5px;color:var(--pd-sub);cursor:pointer}
.pd-player-rate:hover{border-color:var(--pd-accent);color:var(--pd-accent)}
.pd-player-next{flex:0 0 auto;padding:3px 8px;border-radius:6px;border:1px solid var(--pd-line);background:transparent;font-size:11.5px;color:var(--pd-sub);cursor:pointer;white-space:nowrap}
.pd-player-next:hover{border-color:var(--pd-accent);color:var(--pd-accent)}
.pd-player-next[disabled]{opacity:.4;cursor:default}
@media (max-width:560px){
  .pd-hero{gap:16px;padding:20px 0 18px}
  .pd-hero-cover{flex:0 0 96px;width:96px;height:96px;border-radius:12px}
  .pd-hero-title{font-size:20px}
  .pd-ep{gap:11px;padding:15px 0}
  .pd-ep-cover{flex:0 0 68px;width:68px;height:68px}
  .pd-ep-title{font-size:15.5px}
  .pd-player{padding:8px 12px calc(8px + env(safe-area-inset-bottom))}
  .pd-player-art{flex:0 0 42px;width:42px;height:42px}
  .pd-player-ctl{gap:6px}
  .pd-player-skip{padding:4px 0}
  .pd-player-next{display:none}
  .pd-tx-list{max-height:300px}
  .pd-ep-single-cover{width:128px;height:128px;border-radius:13px}
  .pd-ep-single-title{font-size:19px}
  body.pd-has-player{padding-bottom:118px}
}
@media print{.pd-player{display:none!important}}
`
