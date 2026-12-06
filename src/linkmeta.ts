/**
 * 链接卡片（编辑器「插入链接」的卡片风格）
 *
 * 编辑器插入卡片链接时选择「卡片」，先调 /api/admin/tools/linkmeta 抓取目标页的
 * title / description / og:image，再由编辑器把 linkCardHtml() 产出的结构化 HTML
 * 插进正文。卡片本质是一个带 data-link-card 的 <a>（内部 div/img 布局），
 * 存库后走 sanitizeHtml 白名单（div/img/a 本就放行，data-* 走 GLOBAL_ATTRS 扩展），
 * 前台样式由六主题的 .rich .link-card 段渲染——抓不到元数据时退化为标题 + 域名的占位卡。
 *
 * SSRF 约束：只抓 http(s) 公网地址（私有网段 / 非常规端口一律拒绝，重定向逐跳复查），
 * 限长限时，解析异常静默返回空元数据（卡片退化为占位，不阻塞插入）。
 */

import { fetchPublicResource } from './fetchsafe'
import { trimUrlTail } from './utils'

export interface LinkMeta {
  title: string
  description: string
  image: string
  siteName: string
}

const FETCH_TIMEOUT_MS = 8_000
const MAX_PAGE_BYTES = 2 * 1024 * 1024
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

// SSRF 防线统一入口（src/fetchsafe.ts）：私网判定 / 重定向逐跳复查 / 流式大小上限
// fetchableUrl 保持从本文件 re-export（tests/linkmeta.test.ts 与调用方的历史导入路径不变）
export { fetchableUrl } from './fetchsafe'

/** 与 collect.ts 同口径的轻量实体解码（og:title 常含 &quot; 等实体；未知实体原样保留） */
function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#x?[0-9a-fA-F]+);/g, (whole, code: string) => {
    if (code === 'amp') return '&'
    if (code === 'lt') return '<'
    if (code === 'gt') return '>'
    if (code === 'quot') return '"'
    if (code === 'apos') return "'"
    const n = code.startsWith('#x') || code.startsWith('#X') ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    // 上界同 sanitize.ts：超出 Unicode 码点空间 fromCodePoint 抛 RangeError，远端页面可借此打 500
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole
  })
}

/** 从 meta 标签里取 content（property/name 两认，单双引号兼容） */
function metaContent(html: string, key: string): string {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)\\s*=\\s*["']${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'][^>]*>`,
    'i'
  )
  const tag = re.exec(html)?.[0] || ''
  const m = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag)
  const v = (m?.[1] ?? m?.[2] ?? '').trim()
  return decodeEntities(v).replace(/\s+/g, ' ').slice(0, 500)
}

/** <title> 兜底（og:title 缺失时用）；title 内不做解码重放——只剥标签取文本再统一解码 */
function titleTag(html: string): string {
  const m = /<title[^>]*>([\s\S]{0,500}?)<\/title>/i.exec(html)
  return decodeEntities((m?.[1] ?? '').replace(/<[^>]+>/g, '')).trim()
}

/** 抓取页面并解析链接卡元数据；任何异常都返回空对象（卡片退化，不阻塞插入）。
 *  opts 供「在写请求里顺带抓一次」的调用点收紧预算（微博发布 5 秒，见下方
 *  WEIBO_LINK_TIMEOUT_MS；编辑器手动插入卡走默认 8 秒——那边用户在等预览，慢一点没关系） */
export async function fetchLinkMeta(
  rawUrl: string,
  opts?: { timeoutMs?: number; maxBytes?: number }
): Promise<Partial<LinkMeta>> {
  let html = ''
  try {
    const r = await fetchPublicResource(rawUrl, {
      maxBytes: opts?.maxBytes ?? MAX_PAGE_BYTES,
      timeoutMs: opts?.timeoutMs ?? FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
    })
    if (!r) return {}
    const ct = r.res.headers.get('content-type') || ''
    if (ct && !/text\/html|application\/xhtml/i.test(ct)) return {}
    html = new TextDecoder().decode(r.buf)
  } catch {
    return {}
  }
  const title = metaContent(html, 'og:title') || metaContent(html, 'twitter:title') || titleTag(html)
  const description =
    metaContent(html, 'og:description') || metaContent(html, 'description') || metaContent(html, 'twitter:description')
  const image = metaContent(html, 'og:image') || metaContent(html, 'twitter:image')
  const siteName = metaContent(html, 'og:site_name')
  return { title, description, image, siteName }
}

/* ---------------- 微博链接卡（Twitter 式 unfurl：正文第一个外链 → 存一份 OG 摘要） ---------------- */

/** 微博正文里的第一个 http(s) 链接：与 render.ts WEIBO_TEXT_RE 的 URL 分支同口径——
 *  不吞 CJK 与全角标点、尾部句读剔除。两条通路（正文超链 / 链接卡）取到的必须是同一个 URL，
 *  否则会出现「卡片指向 A、文字链指向 B」 */
export function firstWeiboUrl(content: string): string {
  const m = /https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/.exec(content || '')
  return m ? trimUrlTail(m[0]) : ''
}

/** 写请求里顺带抓一次的预算：比编辑器手动插卡的 8 秒短（发布/保存不该为一张装饰卡卡住），
 *  但 3 秒太紧——实测自己的站偶发 3 秒外，取 5 秒：慢一点也能出卡，抓不到就等下次改正文重试 */
export const WEIBO_LINK_TIMEOUT_MS = 5_000
const WEIBO_LINK_MAX_BYTES = 512 * 1024

/** URL 规范化后比对（同一地址的写法差异不该触发重抓） */
function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return false
  }
}

/**
 * 正文第一个外链 → 存库用的链接卡 JSON（'' = 没有卡）。
 *
 * 为什么在写的时候抓、渲染时零出网：微博列表整页走边缘缓存，渲染期抓外站会把每条微博
 * 都变成一次出网，既拖慢回源也毁掉命中率；OG 元数据本来就是发布那一刻的快照。
 *
 * 沿用规则：正文逐字未变且上次也存过同一条链接 → 直接复用（编辑配图 / 上下架不必再等
 * 一次出网）；正文一改就重抓——这同时是「上次没抓到，改一下重试」的路径。草稿不抓
 * （草稿不上前台），转发布时才抓。抓不到存 {url} 占位：渲染层见摘要全空就只留普通链接。
 *
 * 三路发布（后台 / 前台发布框 / TG 机器人·开放 API，见 src/external.ts insertWeibo）
 * 都走这里，否则从 TG 发的带链接微博会没有卡片。
 */
export async function fetchWeiboLinkJson(o: {
  content: string
  prevContent?: string
  prevLink?: string
  status: string
}): Promise<string> {
  const url = firstWeiboUrl(o.content)
  if (!url) return ''
  let href: string
  try {
    href = new URL(url).href
  } catch {
    return ''
  }
  // 正文没动且上次存过同一条：沿用（含「抓过但没抓到」的 {url} 占位，不让它每次保存都重试）
  if (o.prevLink && o.prevContent === o.content) {
    try {
      const prev = JSON.parse(o.prevLink) as { url?: unknown }
      if (typeof prev?.url === 'string' && sameUrl(prev.url, href)) return o.prevLink
    } catch {
      /* 坏数据当没有上次结果，下面重抓 */
    }
  }
  if (o.status !== 'published') return ''
  const meta = await fetchLinkMeta(href, { timeoutMs: WEIBO_LINK_TIMEOUT_MS, maxBytes: WEIBO_LINK_MAX_BYTES })
  const title = (meta.title || '').trim().slice(0, 200)
  const siteName = (meta.siteName || '').trim().slice(0, 80)
  const image = (meta.image || '').trim()
  const description = (meta.description || '').trim().slice(0, 400)
  if (!title && !siteName && !image) return JSON.stringify({ url: href })
  return JSON.stringify({ url: href, title, description, image, siteName })
}

/* ---------------- 组卡（纯函数，Node 测试直接导入） ---------------- */

/** 属性上下文转义（& < > " '），与 sanitize.ts escAttr 同规则——卡片由编辑器拼接，
 *  编辑器侧仅做防破结构的轻转义，存库时 sanitizeHtml 仍会整体复核一遍 */
function escCard(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 卡片上的文案截断（按码点，不劈开代理对） */
function clampText(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  const chars = Array.from(t)
  return chars.length > n ? chars.slice(0, n).join('') + '…' : t
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname
  } catch {
    return ''
  }
}

export interface CardInput {
  url: string
  title: string
  description?: string
  image?: string
  siteName?: string
}

/** 组卡片 HTML：有图出图（站内 /images/ 直存，外图不走中间页也不转存——卡图只是装饰，
 *  加载失败有 layout 兜底），无图出纯文字布局。description ≤64 字、title ≤40 字。
 *  **内部全用 span**：卡片段落里常落在已有 <p> 内，块级 div 会让浏览器提前闭合 <p>
 *  把 <a> 拦腰截断、样式作用域散架（.lc-body 脱离 a.link-card）——span + CSS display:flex
 *  同样的盒模型，段落内插入也不破结构。整卡是一个 <a data-link-card>，鼠标手势、
 *  外链中间页（outHref 渲染层包装）与普通链接一致 */
export function linkCardHtml(input: CardInput): string {
  const host = input.siteName ? clampText(input.siteName, 30) : hostOf(input.url)
  const title = clampText(input.title, 40) || host || '打开链接'
  const desc = clampText(input.description || '', 64)
  // scheme 防线在生成时前移(存库侧 safeUrl 净化是兜底):href/src 只放行 http(s) 与
  // 站内相对地址,javascript: 等一律退化(图省略、链接变 #)
  const img = /^(https?:\/\/|\/)/i.test((input.image || '').trim()) ? (input.image || '').trim() : ''
  const href = /^(https?:\/\/|\/)/i.test(input.url.trim()) ? input.url : '#'
  // 站内相对地址（/post/…）解析不出 host，host 位可能为空——空则不出该行
  const hostPart = host ? `<span class="lc-host">${escCard(host)}</span>` : ''
  const inner = img
    ? `<span class="lc-body"><span class="lc-text"><span class="lc-title">${escCard(title)}</span>${
        desc ? `<span class="lc-desc">${escCard(desc)}</span>` : ''
      }${hostPart}</span><img class="lc-img" src="${escCard(img)}" alt="" loading="lazy"></span>`
    : `<span class="lc-body"><span class="lc-text"><span class="lc-title">${escCard(title)}</span>${
        desc ? `<span class="lc-desc">${escCard(desc)}</span>` : ''
      }${hostPart}</span></span>`
  return `<a class="link-card" data-link-card="link-card" href="${escCard(href)}" target="_blank" rel="noopener noreferrer">${inner}</a><p><br></p>`
}
