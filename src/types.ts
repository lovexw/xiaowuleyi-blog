/* ---------------- 运行时契约（自有词汇，不绑定任何厂商 SDK） ----------------
 * 本站本体是「Node 进程 + SQLite 文件 + 对象存储」。Env 里只出现这两个最小接口，
 * 由谁实现都行：
 *   - 生产（唯一形态）：docker-poc/shims 用 node:sqlite 与本地磁盘实现
 *   - 冻结的 Worker 形态：平台的 D1 / R2 恰好满足同一份结构（字段是超集即成立）
 * 之前这里写 D1Database / R2Bucket，等于把「跑在哪」钉进了业务代码的类型身份——
 * 换运行时就得改全部 90 多处签名。改名的意义只在这一点，不是纯美观。
 * 只声明业务代码实际用到的成员，宁缺勿全：多一个成员，适配层就多一份要实现的东西。
 */

/** 一条已绑定参数的 SQL 语句（D1 / node:sqlite 同形） */
export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<SqlRows<T>>
  run(): Promise<SqlResult<never>>
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>
}

/** 写语句结果：meta 必有（changes / last_row_id 是调用方的判定依据），results 恒空 */
export interface SqlResult<T = Record<string, unknown>> {
  results?: T[]
  success?: boolean
  meta: {
    changes?: number
    last_row_id?: number
    duration?: number
    [key: string]: unknown
  }
}

/** 读语句结果：results 必有（空结果集就是空数组，调用方不必再判 undefined） */
export interface SqlRows<T = Record<string, unknown>> {
  results: T[]
  success?: boolean
  meta?: Record<string, unknown>
}

/** SQL 库：prepare / batch / exec 三件套（业务代码未用 dump / withSession 等平台扩展） */
export interface SqlDb {
  prepare(sql: string): SqlStatement
  batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlResult<T>[]>
  exec(sql: string): Promise<unknown>
}

/** 对象存储里的一个对象：正文可按流/字节/文本读，元数据供 304 协商与 Content-Type 回填 */
export interface BlobObject {
  body: ReadableStream
  size: number
  uploaded?: Date
  httpEtag: string
  httpMetadata?: { contentType?: string; cacheControl?: string; contentDisposition?: string }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
  json<T = unknown>(): Promise<T>
  writeHttpMetadata(headers: Headers): void
}

/** 对象存储：图床与整站包都用它（键内容寻址，同键永不覆盖） */
export interface BlobStore {
  put(
    key: string,
    value: unknown,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string }; customMetadata?: Record<string, string> }
  ): Promise<{ size?: number; uploaded?: Date } | null>
  /** range 是整站包导入用的（zip 中央目录在文件末尾，只读尾部即可） */
  get(key: string, options?: { range?: { offset?: number; length?: number; suffix?: number } }): Promise<BlobObject | null>
  head(key: string): Promise<Omit<BlobObject, 'body' | 'arrayBuffer' | 'text' | 'json'> | null>
  delete(keys: string | string[]): Promise<void>
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    objects: { key: string; size: number; uploaded?: Date }[]
    truncated: boolean
    cursor?: string
  }>
}

export interface Env {
  DB: SqlDb
  IMAGES: BlobStore
}

export interface SessionUser {
  id: number
  username: string
  display_name: string
  avatar: string
}

export type PostStatus = 'draft' | 'published' | 'scheduled'

export interface PostRow {
  id: number
  slug: string
  title: string
  content: string
  summary: string
  cover: string
  tags: string
  status: PostStatus
  pinned: number
  views: number
  likes: number
  author_id: number | null
  published_at: number | null
  /** 定时发布目标时间（毫秒）；仅 scheduled 状态有值 */
  publish_at: number | null
  /** 可见档位（两档站级口令见 src/protect.ts）：all 公开 / fixed 固定密码 / member 会员密码；
   *  会员体系时代的脏值由冷启动迁移收成 member；老库 ALTER 补列前可能缺省 */
  min_tier?: string
  /** 访问密码（src/protect.ts）：salt:hash（PBKDF2），空 = 未加密；不进任何后台响应 */
  password_hash?: string
  /** AI 生成标注（编辑器「更多」自愿申报，0/1）：1 = 文章页 meta 行显示 AI 生成标识；老库 ALTER 补列前可能缺省 */
  ai_generated?: number
  /** 历史 slug（B22）：JSON 数组，改 slug 时追加（utils.ts appendOldSlug），直链 404 前查它 301；老库 ALTER 补列前可能缺省 */
  old_slugs?: string
  created_at: number
  updated_at: number
  /** 回收站：非 NULL = 已移入回收站（毫秒），NULL = 存活（src/trash.ts） */
  deleted_at: number | null
}

export interface WeiboRow {
  id: number
  content: string
  images: string
  /** 单条视频（B19，解析/读侧过滤见 src/db.ts parseWeiboVideo / weiboVideoView）：JSON 串，空串 = 无视频 */
  video: string
  topics: string
  status: PostStatus
  pinned: number
  likes: number
  /** 阅读量（前端曝光埋点累加，每人每条一次）：src/api.ts /public/weibo/views） */
  views: number
  /** 引用的微博 id（0 = 不引用）。只存一层：引用块里不再展开它的引用，防引用链滚雪球 */
  quote_id: number
  /** 链接卡（正文第一个外链的 OG 摘要）：JSON 串 {url,title,description,image,siteName}，
   *  空串 = 没有卡片（无链接 / 抓不到）。写入在 src/api.ts resolveWeiboLink，解析在 render.ts weiboLinkView */
  link: string
  published_at: number | null
  created_at: number
  updated_at: number
  /** 回收站：非 NULL = 已移入回收站（毫秒），NULL = 存活（src/trash.ts） */
  deleted_at: number | null
}

export interface CommentRow {
  id: number
  post_id: number
  weibo_id: number
  /** 播客单集评论归属的单集 id（0 = 非播客评论；podcast 评论 post_id/weibo_id 均为 0） */
  podcast_id: number
  parent_id: number
  is_admin: number
  nickname: string
  email: string
  website: string
  content: string
  status: 'approved' | 'pending'
  ip: string
  /** 评论 IP 属地快照（src/ipregion.ts）：写库定格 cf（CN:Guangdong / US / HK），空 = 无数据不展示；公开出参走 showCommentRegion 门控，标签由 ipRegionLabel 单点格式化 */
  ip_region?: string
  created_at: number
  /** 游客选填的 QQ 号（评论头像 C2）：仅头像抓取记账位，任何公开出参不携带 */
  qq?: string
  /** 游客头像（服务端 qlogo 抓取后站内转存地址）：评论头像位展示用；空 = 首字块 */
  avatar?: string
}

export interface CategoryRow {
  id: number
  name: string
  slug: string
  sort: number
  /** 分类描述（B23）：归档页页头说明 + meta description；纯文本，后台分类编辑维护 */
  description: string
  created_at: number
}

/** 独立页面（pages 表）：自建页面与「关于我」（slug = 'about'） */
export interface PageRow {
  id: number
  title: string
  slug: string
  content: string
  status: 'draft' | 'published'
  show_in_nav: number
  sort: number
  created_at: number
  updated_at: number
  /** 回收站：非 NULL = 已移入回收站（毫秒），NULL = 存活（src/trash.ts） */
  deleted_at: number | null
}

export interface FriendLinkRow {
  id: number
  name: string
  url: string
  description: string
  icon: string
  status: 'approved' | 'pending'
  sort: number
  source: 'admin' | 'user'
  ip: string
  created_at: number
  updated_at: number
}

export type SettingsMap = Record<string, string>
