/**
 * 上传常量与 R2 图床落库：api.ts 手动上传 / collect.ts 公众号采集转存 / external.ts 外部发布共用。
 * 常量与白名单只此一份——此前三份拷贝曾漂移出行为差异（image/jpg 别名、ico），改口径一处生效。
 */
import type { Env } from './types'
import { cstDate, sha256Hex } from './utils'
import { stripImageMetadata } from './exif'
import { fetchPublicResource } from './fetchsafe'

/** 上传体积上限（手动上传与各转存链路同口径） */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

/** 音频上传上限（播客单集，走 /api/admin/podcast/audio 独立端点）：40MB。
 *  取 40 而非贴近 100MB 的理由：nginx 反代 client_max_body_size 最小的一站是 50m，
 *  留出 multipart 头部与余量；按 64kbps 口播 ≈ 80 分钟、128kbps ≈ 40 分钟。
 *  api.ts 的 BODY_LIMIT_AUDIO_BYTES 必须比它大（预检在解析 multipart 之前） */
export const MAX_AUDIO_UPLOAD_BYTES = 40 * 1024 * 1024

/** 图片 mime → 扩展名白名单。ico 供 favicon 上传；image/jpg 是部分客户端发的
 *  非标准别名一并放行；不放行 SVG——同源直接打开 SVG 可执行脚本，有存储 XSS 风险 */
export const IMAGE_MIMES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
}

/** 白名单查表：必须走 hasOwnProperty（IMAGE_MIMES['constructor'] 是继承属性，truthy 可穿透校验） */
export function imageExtOf(mime: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(IMAGE_MIMES, mime) ? IMAGE_MIMES[mime] : undefined
}

/** 扩展名 → mime，给 /images/* 读取侧兜底。
 *  为什么要兜：存量对象常缺 httpMetadata.contentType（迁移/导入进 R2 的历史文件），读出就退化成
 *  application/octet-stream——浏览器还能显示，但微信抓 og:image、Safari、图片索引都不认，而且
 *  pagecache 的 isImageStorable 只放行 image|video，等于这些图连边缘缓存都进不去。
 *  只列白名单里真实存在的图片扩展名加 mp4/webm：SVG 永不补类型（同源直开可执行脚本，见上），
 *  认不出的一律保持 octet-stream，配合 nosniff。 */
export const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
}

/* ---------------- 音频（播客单集）：魔数识别 + mime 白名单，与图片/视频同一套「只认字节」口径 ---------------- */

/** 音频 mime → 扩展名白名单（查表必须 hasOwnProperty，别直接索引） */
export const AUDIO_MIMES: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
}

/** 识别出的音频扩展名 → 落库 content-type（由字节反推，不信任客户端声明） */
export const AUDIO_MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
}

/** mime 白名单查表（hasOwnProperty 挡原型链穿透，同 imageExtOf） */
export function audioExtOf(mime: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(AUDIO_MIMES, mime) ? AUDIO_MIMES[mime] : undefined
}

export type AudioExt = 'mp3' | 'm4a' | 'aac' | 'ogg' | 'wav' | 'flac'

/** 音频魔数嗅探：MP3（ID3v2 或 MPEG 帧同步）/ M4A（ISO-BMFF ftyp）/ AAC ADTS /
 *  OGG（Vorbis/Opus）/ WAV（RIFF+WAVE）/ FLAC。认不出一律 null（HTML/SVG/脚本伪装拒收） */
export function sniffAudioExt(buf: ArrayBuffer): AudioExt | null {
  const len = buf.byteLength
  if (len < 4) return null
  const b = new Uint8Array(buf, 0, Math.min(16, len))
  // MP3：ID3v2 标签头
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'mp3'
  // AAC ADTS：12 位同步 0xFFF + layer 位 00（MPEG 帧同步的 layer 位非 00，正好区分）
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac'
  // MP3 裸帧同步：0xFFE + layer 位非 00
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return 'mp3'
  // OGG（OggS）
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'ogg'
  // FLAC（fLaC）
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return 'flac'
  // WAV：RIFF 容器 + WAVE 格式（WEBP 同为 RIFF 但 8-11 字节是 WEBP，不会误判）
  if (
    len >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45
  )
    return 'wav'
  // M4A：ftyp box（偏移 4）+ major brand（M4A / M4B / M4P / F4A 及常见纯音频/通用品牌的音频容器）
  if (len >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase()
    if (
      brand === 'm4a ' || brand === 'm4b ' || brand === 'm4p ' || brand === 'f4a ' ||
      brand === 'isom' || brand === 'iso2' || brand === 'mp41' || brand === 'mp42' || brand === 'dash'
    )
      return 'm4a'
  }
  return null
}

/** 单段 Byte Range 解析（RFC 7233）：/images/* 音频播放 seek 的支撑。
 *  返回 null = 忽略 Range 头按整份 200 回（语法不合法 / 多段 / 无 Range）；
 *  'unsatisfiable' = 416（起止越界 / suffix=0 / 空文件）；否则返回闭区间 [start, end]。
 *  多段 Range 直接忽略（浏览器 <audio> 与音频播放器只发单段） */
export function parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const h = (header || '').trim()
  if (!h) return null
  const m = /^bytes\s*=\s*(.+)$/i.exec(h)
  if (!m) return null
  const spec = m[1].trim()
  if (!spec || spec.includes(',')) return null
  const dm = /^(\d*)\s*-\s*(\d*)$/.exec(spec)
  if (!dm) return null
  const a = dm[1]
  const b = dm[2]
  if (a === '' && b === '') return null
  if (a === '') {
    // bytes=-N：最后 N 字节
    const suffix = Number(b)
    if (!Number.isSafeInteger(suffix)) return null
    if (suffix <= 0 || size <= 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(a)
  if (!Number.isSafeInteger(start)) return null
  if (start >= size) return 'unsatisfiable'
  if (b === '') return { start, end: size - 1 }
  const parsedEnd = Number(b)
  if (!Number.isSafeInteger(parsedEnd)) return null
  if (parsedEnd < start) return null
  return { start, end: Math.min(parsedEnd, size - 1) }
}

/** 按图床键的扩展名取 mime，认不出返回 ''（调用方保持 octet-stream）。
 *  同 imageExtOf，必须 hasOwnProperty：键名可控，`x.constructor` 直查表会取到函数对象 */
export function mimeOfKey(key: string): string {
  const dot = key.lastIndexOf('.')
  if (dot < 0) return ''
  const ext = key.slice(dot + 1).toLowerCase()
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : ''
}

/** 图床变体键 → 原图键：`u/202610/a.jpg@480.webp` → `u/202610/a.jpg`。
 *  变体是 deploy/images/gen-variants.py 预生成的纯静态文件（key 直接映射磁盘），
 *  应用侧只负责「变体没生成好就回退原图」——否则刚上传的图在定时器跑之前会 404。
 *  不是变体形态、或原图不是会生成变体的那几种（gif/svg/ico）时返回 null。 */
export function variantBaseKey(key: string): string | null {
  const m = /^(.+)@\d{2,4}\.webp$/.exec(key)
  if (!m) return null
  const base = m[1]
  const dot = base.lastIndexOf('.')
  if (dot < 0) return null
  const ext = base.slice(dot + 1).toLowerCase()
  // 只有这几种会生成变体；其余白跑一次 R2 get 没意义
  return ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp' ? base : null
}

/** 变体槽位宽：与 deploy/images/gen-variants.py 的 --widths 默认值一字不差（改任一侧同改） */
export const IMAGE_VARIANT_WIDTHS = [192, 480, 960] as const

/** 原图 key → 全部变体派生 key。变体文件不进 uploads 表、正文引用的永远是原图 key——
 *  所以「删图 / 合并 / 清理 / 清空本站」的删除口径必须带上这批派生 key：
 *  漏删 = 已删图经 `<key>@480.webp` 永久可达（2026-11 审计 P1-7）。
 *  传入的 key 本身是变体形态时按其原图展开（幂等）。 */
export function mediaDeleteKeys(keys: string[]): string[] {
  const out = new Set<string>()
  for (const k of keys) {
    const base = variantBaseKey(k) ?? k
    out.add(base)
    for (const w of IMAGE_VARIANT_WIDTHS) out.add(`${base}@${w}.webp`)
  }
  return [...out]
}

/** 字节进 R2 图床并登记 uploads 表，返回站内地址。
 *  ext/mime 由调用方先过白名单（imageExtOf）或魔数识别（sniffImageExt）；
 *  dir 为图床目录（普通上传 u/，OG 卡图 og/），年月子目录由这里统一拼。
 *  落库前统一剥 EXIF/GPS 元数据（src/exif.ts，纯字节手术；GIF/视频/带旋转标记的
 *  JPEG 原样返回）——哈希与登记 size 都取剥离后的字节，媒体查重与体检查重口径一致。
 *  ext='' 时 key 不带扩展名：播客音频专用（见 api.ts 上传端点的说明——带 .mp3 会被 Cloudflare
 *  当静态可缓存扩展名处理，缓存未命中时剥掉 Range 头拉整份，206 分段失效）。 */
export async function saveUpload(
  env: Env,
  buf: ArrayBuffer,
  mime: string,
  name: string,
  ext: string,
  dir = 'u'
): Promise<string> {
  // 年月子目录按北京时间（cstDate）取墙上日期：Workers 本地时区是 UTC，直接 getMonth()
  // 会让北京每月 1 日 0-8 点的上传归入上月目录（与全站 +8h 时间口径一致）
  const d = cstDate(Date.now())
  const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  const key = `${dir}/${ym}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${ext ? `.${ext}` : ''}`
  const clean = stripImageMetadata(buf)
  await env.IMAGES.put(key, clean, {
    httpMetadata: { contentType: mime, cacheControl: 'public, max-age=31536000, immutable' },
  })
  await env.DB.prepare('INSERT INTO uploads (key, name, mime, size, created_at, hash) VALUES (?, ?, ?, ?, ?, ?)')
    // SHA-256 指纹随登记入库（媒体「体检」查重用，见 src/audit.ts）；老数据由 hash-backfill 端点增量回填
    .bind(key, name.slice(0, 120), mime, clean.byteLength, Date.now(), await sha256Hex(clean))
    .run()
  return `/images/${key}`
}

/* ---------------- 远程图片转存（collect 公众号采集 / 编辑器粘贴净化共用） ---------------- */

/** 单篇内容转存外链图的数量上限：Workers 免费档单请求 50 个子请求，预留余量 */
export const MAX_REMOTE_IMAGES = 30

/** 单次远程抓取（图片）超时 */
const REMOTE_FETCH_TIMEOUT_MS = 15_000

/** 部分源站（mmbiz.qpic.cn 等）对无浏览器特征的请求回防盗链占位图，带 UA + 微信 Referer */
const REMOTE_FETCH_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 从文件魔数识别图片真实类型；识别不出返回 null（HTML/SVG/其它一律拒收） */
export function sniffImageExt(buf: ArrayBuffer): 'jpg' | 'png' | 'gif' | 'webp' | null {
  const b = new Uint8Array(buf, 0, Math.min(16, buf.byteLength))
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif' // GIF87a / GIF89a
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // RIFF
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 // WEBP
  )
    return 'webp'
  return null
}

/** 手动上传（/admin/upload、/admin/og-image）的魔数识别：与转存链路同口径「只认文件魔数」，
 *  不信任客户端声明的 Content-Type（nosniff 只防浏览器嗅探，防不住伪装成图片的其他内容入库）。
 *  在 sniffImageExt 基础上补 ico 与视频（上传白名单内的全部类型） */
export function sniffUploadExt(
  buf: ArrayBuffer
): 'jpg' | 'png' | 'gif' | 'webp' | 'ico' | 'mp4' | 'webm' | null {
  const img = sniffImageExt(buf)
  if (img) return img
  const b = new Uint8Array(buf, 0, Math.min(16, buf.byteLength))
  // ICO / CUR：reserved(2B)=0 + type(2B)=1/2
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'ico'
  // MP4：ftyp box（偏移 4-7）
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'mp4'
  // WebM / Matroska：EBML 魔数
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm'
  return null
}

/** 视频编码（只在「上传时记账 + 播放端说清为什么」用到：Workers 没有转码能力，
 *  认出 HEVC 也不能就地转码，别指望这里救回浏览器放不出来的视频） */
export type VideoCodec = 'h264' | 'hevc' | 'vp9' | 'av1'

/** ISO-BMFF 样本描述 fourcc → 编码（avc3 是带内参数集的 H.264，同样按 h264 记） */
const SAMPLE_ENTRY_CODEC: Record<string, VideoCodec> = {
  avc1: 'h264',
  avc3: 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
  vp09: 'vp9',
  av01: 'av1',
}

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0
}

function fourccAt(b: Uint8Array, at: number): string {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3])
}

/** 在字节里找一段 ASCII（WebM 的 CodecID 是明文串，不解码整段省内存） */
function findAscii(b: Uint8Array, needle: string, limit: number): boolean {
  const n = needle.length
  const end = Math.min(b.length, limit) - n
  outer: for (let i = 0; i <= end; i++) {
    for (let j = 0; j < n; j++) if (b[i + j] !== needle.charCodeAt(j)) continue outer
    return true
  }
  return false
}

/** 沿 box 树找 stsd 的第一个样本描述（moov 在文件头 / 尾都能走到）；
 *  尺寸越界 / 层数过深一律放弃返回 null——解析异常宁可「认不出」，不做猜测 */
function codecFromBoxes(b: Uint8Array, start: number, end: number, depth: number): VideoCodec | null {
  if (depth > 8) return null
  let at = start
  while (at + 8 <= end) {
    const size = readU32(b, at)
    const type = fourccAt(b, at + 4)
    let header = 8
    let boxSize = size
    if (size === 1) {
      // 64 位 largesize（超过 4GB 的视频，正常上传碰不到，但别把结构走歪）
      if (at + 16 > end) return null
      boxSize = readU32(b, at + 8) * 4294967296 + readU32(b, at + 12)
      header = 16
    } else if (size === 0) {
      boxSize = end - at // 到文件末尾
    }
    if (boxSize < header || at + boxSize > end) return null
    if (type === 'stsd') {
      // version/flags(4) + entry_count(4)，其后每个 entry 是 size(4) + fourcc(4)
      const p = at + header + 8
      const code = p + 8 <= end ? SAMPLE_ENTRY_CODEC[fourccAt(b, p + 4)] : undefined
      return code || null
    }
    if (type === 'moov' || type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl') {
      const found = codecFromBoxes(b, at + header, at + boxSize, depth + 1)
      if (found) return found
    }
    at += boxSize
  }
  return null
}

/** 视频编码嗅探（mp4/mov 与 webm）：只认容器内的真实样本描述，不信任 mime / 扩展名。
 *  iPhone 默认录的 HEVC（hvc1）在 Chrome / 安卓大部分浏览器解不出来（表现为 0:00 黑屏），
 *  上传时记一笔、播放端据此给一句可读的原因（src/render.ts / public/site.js）。
 *  认不出（结构异常 / 陌生编码）返回 null，按「不知道」处理，不误报。 */
export function sniffVideoCodec(
  buf: ArrayBuffer
): VideoCodec | null {
  if (buf.byteLength < 16) return null
  const b = new Uint8Array(buf)
  // WebM / Matroska：EBML 魔数 + CodecID 明文串
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const limit = Math.min(b.length, 512 * 1024)
    if (findAscii(b, 'V_MPEGH/ISO/HEVC', limit)) return 'hevc'
    if (findAscii(b, 'V_AV1', limit)) return 'av1'
    if (findAscii(b, 'V_VP9', limit) || findAscii(b, 'V_VP8', limit)) return 'vp9'
    if (findAscii(b, 'V_MPEG4/ISO/AVC', limit)) return 'h264'
    return null
  }
  // ISO-BMFF（mp4 / mov，ftyp 在偏移 4）
  if (fourccAt(b, 4) === 'ftyp') return codecFromBoxes(b, 0, b.length, 0)
  return null
}

/** 抓远程图片 → 魔数识别 → R2 图床落库，返回站内地址；失败返回 null，回退策略由调用方定。
 *  类型只认文件魔数，不信任源站 Content-Type / URL 参数（如 wx_fmt）：声明成图片但内容
 *  是 HTML/SVG 的响应一律拒收，存储的 Content-Type 由识别出的扩展名反推，
 *  保证 /images/ 回源时永远是安全的图片类型。
 *  referer 缺省沿用公众号场景（有防盗链的源各自定义，如豆瓣图床要求豆瓣域 Referer）。
 *  SSRF 防线走 fetchPublicResource（私网拒绝 + 重定向逐跳复查 + 流式大小上限，
 *  见 src/fetchsafe.ts）——配图 URL 来自被抓页面等不可信内容，不能裸 fetch */
export async function transferImage(env: Env, url: string, name: string, referer?: string): Promise<string | null> {
  try {
    const r = await fetchPublicResource(url, {
      maxBytes: MAX_UPLOAD_BYTES,
      timeoutMs: REMOTE_FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': REMOTE_FETCH_UA, Referer: referer || 'https://mp.weixin.qq.com/' },
    })
    if (!r) return null
    const ext = sniffImageExt(r.buf)
    if (!ext) return null
    return saveUpload(env, r.buf, `image/${ext === 'jpg' ? 'jpeg' : ext}`, name, ext)
  } catch {
    return null
  }
}
