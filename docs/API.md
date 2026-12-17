# API 参考

所有接口前缀 `/api`，JSON 交互。管理接口需要会话 Cookie（浏览器登录后台后自动携带）。

写爬虫/客户端时注意：非 GET 请求必须**同源**携带 `Origin` 头或直接不携带，跨源一律 403。

## 公开接口

### GET /api/health
`{"ok":true,"time":...}`

### GET /api/public/emoji
微信默认表情映射表（文本码 → 站内小图码点），单一来源 `src/emoji.ts`：`{ base: "/emoji/", codes: { "微笑": "1f60a", ... } }`。静态数据，浏览器缓存一天（`Cache-Control: public, max-age=86400`）；闭站时随公开 API 一律 503（编辑器表情面板降级为空，文本码插入与渲染不受影响）。正文 / 微博 / 评论区渲染层把 `[微笑]` 替换成 `<img class="wxq-emoji" src="/emoji/1f60a.png" alt="[微笑]">`（查表不到原样保留），存库永远是文本码。图源 Twemoji（CC-BY 4.0，归属见 public/emoji/README.md）。

### GET /api/public/posts?page=1&limit=10&tag=生活
已发布文章分页（摘要视图），返回 `{items, total, page, totalPages}`，`items` 元素含 `slug/title/summary/cover/tags/published_at/views/likes/pinned`。

> 列表排序（最新/最多阅读/最多点赞/最多留言/随机）目前只由 SSR 页面（首页 / 分类 / 搜索）使用，本接口固定按最新（置顶优先）返回。

### GET /api/public/search-suggest?q=部署
搜索框输入联想（`/search` 页与各主题首页的搜索框，客户端脚本 180ms 防抖后调用）。
返回 `{"items":[{"type":"tag|post|page","text":"部署","href":"/tag/部署"}]}`，最多 8 条：
标签（名称子串命中）→ 文章（标题匹配，发布时间倒序）→ 独立页面（标题匹配），
`limit` 可选（1–10，默认 8）。**只匹配标题**——联想只要「像不像」，不追求正文命中。

- 与 `/search` 页同口径：草稿 / 回收站 / 加密之外的可见窗口规则一致（窗口外文章不出现）
- 限流同 IP 120 次/分钟；**超限返回空列表而不是 429**——联想失败不该在搜索框旁弹错误，回车搜索照常
- 浏览器缓存 30 秒；不参与边缘页面缓存（有新文章时最多晚半分钟出现在下拉里）

### GET /api/public/weibo?page=1&limit=15&topic=话题
已发布微博分页（摘要视图），返回 `{items, total, page, totalPages}`，元素含 `id/content/imageList/topicList/videoView(封面帧)/commentCount/likes/pinned/created_at`；`topic` 传话题名可按话题筛选。内容口径与 SSR `/weibo` 页一致（站点可见窗口外不出现，无敏感字段：email/qq/ip 不出）。

### POST /api/public/comments
文章留言。Body：

```json
{ "slug": "hello-bloghao", "nickname": "路人甲", "content": "写得真好", "link": "" }
```

- `link` 是蜜罐字段，正常客户端永远传空字符串/不传
- 受限流（同 IP 10 分钟 5 条）与站点「开启留言 / 先审后展」设置约束
- `nickname` ≤ 24 字，`content` ≤ 1000 字，均为纯文本存储
- **作者回复（楼中楼）**：登录管理员携带 `parentId`（被回复的评论 id）即以作者身份回复，免昵称、免限流、绕过「关闭留言」开关、直接展示并带「作者」徽标；未登录携带 `parentId` 一律 403
- 响应 `{ok:true}` 或 `{ok:true, pending:true}`（先审后展开启时，前端据此刻意不刷新）
- **IP 属地**：写库瞬间定格 `request.cf` 快照到 `comments.ip_region`（采集无条件，与 `ip` 同类内部数据；Workers 无 cf / 未知值得空串）。展示走 settings `showCommentRegion` 门控（默认关）——开启后评论区渲染属地标签（国内到省、国外到国家，src/ipregion.ts 单点映射），表单提示「发布后将显示 IP 属地」；关闭时公开面连字段都不出。开启前的旧评论不回填

### POST /api/public/like/:slug
Body `{"delta": 1}` 或 `{"delta": -1}`，返回 `{"ok":true,"likes":7}`。计数不会为负。

### POST /api/public/like/weibo/:id
微博点赞，同上。

### POST /api/public/like/podcast/:id
播客单集点赞，Body 与响应同 `POST /api/public/like/:slug`（`{"delta":1|-1}` → `{"ok":true,"likes":N}`，可取消、不为负）。只认已发布单集；播客栏目未启用 / 草稿 / 不存在统一回 `likes: 0`（不透露存在性）。与文章 / 微博共用同一档限流（30 次/10 分钟/IP）与 localStorage 去重键 `bloghao-liked-pd-<id>`。

### POST /api/public/podcast/:id/play
播客播放埋点（`public/podcast.js` 在音频真正开播时上报）。Body `{"vid":"<匿名访客 id，可选>"}`（只收 `[A-Za-z0-9_-]`、截 64 位，同访客统计 `xw-vid`）。每次调用 `plays + 1`；带 `vid` 且该访客首次听这一集时 `listeners + 1`（`podcast_listeners` 表 `(podcast_id, vid)` 主键幂等去重）。返回 `{"ok":true,"plays":N,"listeners":M}` 供前端就地回填；未启用 / 草稿 / 不存在 / 登录管理员自听都静默 `{"ok":true}` 不计数，限流 120 次/10 分钟/IP。

### POST /api/public/guestbook
留言板留言（`/guestbook` 页）。Body 与规则同 `POST /api/public/comments`（`nickname` / `content` / 蜜罐 `link` / 限流 / 审核），无 `slug`；管理员带 `parentId` 即以作者身份回复（楼中楼）。存储上留言板留言是 `post_id = 0 AND weibo_id = 0 AND podcast_id = 0` 的评论（三列全 0 即留言板；播客评论的单集 id 落在 `podcast_id`，不会混进留言板）。响应 `{ok, pending?}`。

### GET /api/public/weibo/:id/comments
微博的已展示评论（平铺 ASC，最多 200 条），元素含 `id/parent_id/is_admin/nickname/content/created_at`；前端按 `parent_id` 组装楼中楼。响应 `{comments, allowComments, adminAvatar}`——`adminAvatar` 是站点头像（settings.avatarUrl，可为空串），前端给 `is_admin` 评论的作者头像位用。settings `showCommentRegion` 开启时元素多 `ip_region`（**服务端已换算好的属地标签**，如「广东」「美国」，无快照为空串）；关闭时该键整体不出现（门控在 SELECT，不只是前端藏）。


### POST /api/public/weibo/:id/comments
微博评论。规则同 `POST /api/public/comments`（蜜罐 / 限流 / 审核 / 管理员 `parentId` 回复），`nickname`/`content` 约束一致。

### POST /api/public/podcast/:id/comments
播客单集评论（`/podcast/:id` 单集独立页评论区使用）。Body 同 `POST /api/public/comments`，但用路径里的单集 id 定位（不需要 `slug`）：`{ "nickname": "听众", "content": "讲得真好", "link": "" }`。校验单集存在且为 `published`、播客栏目已启用（`podcastEnabled === '1'`），否则 404「这期播客不存在」；其余规则同文章评论（限流 / 开启留言 / 先审后展 / 蜜罐 / 管理员 `parentId` 作者回复）。落在 `comments` 表 `podcast_id = 单集 id`、`post_id = 0`、`weibo_id = 0`（与文章 / 微博 / 留言板互不串门）；评论提交后自动清页面边缘缓存，审核通过 / 作者回复同样会清。

**`parentId` 的回复权限**（四路评论共用）：楼中楼只开放**作者（管理员登录）**回复，其余 403 `{"error":"登录后才能回复…"}`（2026-11-13 精简：评论圈层与会员回复随会员体系删除，回复一律挂线程根）。

### POST /api/public/links/apply
友链申请（访客提交，进入待审核）。Body：

```json
{ "name": "朋友的博客", "url": "blog.example.com", "description": "一句话介绍", "link": "" }
```

- `link` 为蜜罐字段；同 IP 10 分钟限 3 次
- `url` 自动补全 `https://` 前缀并做 URL 规整，非法返回错误；同名网址去重
- `name` ≤ 40 字，`description` ≤ 120 字；成功入库 `status='pending'`、`source='user'`

### POST /api/public/track
访客统计打点（`site.js` 在所有公开页面自动上报，一般无需手动调用）。Body：

```json
{ "p": "/post/hello?utm=x", "r": "https://www.google.com/", "v": "匿名访客id", "t": "页面标题" }
```

- 服务端清洗：`p` 必须以 `/` 开头（剥控制字符，截 300），`r` 只留域名，`v` 只放行 `[A-Za-z0-9_-]`，`t` 截 200；路径不合法直接静默丢弃
- 设备 / 浏览器族由服务端按 User-Agent 解析，国家取 `CF-IPCountry`；不存 IP 与原始 UA
- 同 IP 10 分钟限 30 次；设置 `statsEnabled=0` 时接口返回 `{ok:true}` 但不入库
- 始终返回 `{"ok":true}`（失败静默，不打扰页面）

### GET /go?u=<url>（SSR 页面）
外链中间页（机制见 `src/outlink.ts`）：白名单域名（`TRUSTED_OUT_DOMAINS`，子域名自动跟随）与本站同源地址 302 直跳；其余第三方 http(s) 地址渲染「即将离开本站」确认页（展示目标域名与完整链接、附免责声明，`noindex`，无 JS、不自动跳转，故不构成开放重定向）。目标缺失 / 非 http(s) / 超 2048 字符一律 302 回首页。正文外链在渲染层包装进来：文章 / 页面 / 关于我走 `sanitizeHtml(html, { origin })`，微博文本走 `weiboTextHtml`（客户端镜像在 site.js）——存库与 RSS / 导出保持原始 URL。

### GET /llms.txt · /llms-full.txt（机器可读面）
AI 可获取面（`src/llms.ts`，`text/plain; charset=utf-8`，`public, max-age=600`，进页面边缘缓存数据白名单，恒为游客视角）：`/llms.txt` 是站点导读索引（站名 + 描述 + 最新 100 篇条目、独立页面与订阅清单）；`/llms-full.txt` 附最新 50 篇全文（库存净化 HTML 经 `htmlToMd` 转成干净 Markdown）。防泄漏与 RSS 同一份口径：需要口令的文章（`min_tier` 非 `all`）索引照常出条目、只出作者摘要，正文整体退出；全站 noindex / AI 策略 deny 档出桩。

### GET /post/:slug.md（单篇 Markdown 镜像）
文章 Markdown 版本（`text/markdown`，同上防泄漏与缓存口径；`/llms-full.txt` 同款转换链路 `sanitizeHtml → htmlToMd`）。`min_tier` 非 `all` 的文章一律 404（与不存在同响应，无论是否输入过口令）、AI 策略 deny 档 404、窗口外草稿软删不出现；文章页 head 带 `<link rel="alternate" type="text/markdown">` 自动声明。

## 认证

### GET /api/auth/state
`{"needsSetup": true, "user": null}` —— `needsSetup=true` 表示尚无任何用户，可调用 setup。开启两步验证后多 `needsTotp: true`（登录表单据此预显「两步验证码」输入框；登录 Body 需带 `totp` 6 位码，`±1` 时间窗内有效）。

### POST /api/auth/setup （仅首次）
```json
{ "username": "demo", "password": "至少8位", "displayName": "小吴" }
```
创建管理员 + 欢迎文章，响应 Set-Cookie 会话（30 天）。

### POST /api/auth/login
`{ "username", "password" }`。同 IP 10 分钟内最多尝试 10 次。

### POST /api/auth/logout
销毁会话。

## 管理接口（需登录）

### GET /api/admin/stats
概览统计：`{version, posts, views, likes, drafts, pendingComments, pendingLinks, uploads:{count,bytes}, db:{weibo,pages,comments}, backup:{enabled,at,bytes}, recent:[…]}`（`version` 是系统版本，仅此管理面出口）

### GET /api/admin/visits?days=30
访客统计聚合（后台「统计」页），`days` 1-365 默认 30（含今天共 N 天，北京时间）。响应：

```json
{
  "days": 30, "pv": 0, "uv": 0, "todayPv": 0, "todayUv": 0,
  "series":   [{ "day": "2026-10-01", "pv": 0, "uv": 0 }],
  "topPages": [{ "path": "/post/hello", "title": "…", "pv": 0, "uv": 0 }],
  "topRefs":  [{ "ref": "www.google.com", "pv": 0, "uv": 0 }],
  "devices":  [{ "name": "mobile", "pv": 0 }],
  "browsers": [{ "name": "wechat", "pv": 0 }],
  "countries":[{ "name": "CN", "pv": 0 }],
  "hourly":   [{ "h": 0, "pv": 0 }]
}
```

`series` 按天补零；UV 为去重匿名访客号（`COUNT(DISTINCT vid)`）；数据表 `visit_log` 保留 180 天、不进备份。

响应额外携带 `bot` 键——爬虫 / AI 抓取维度（`src/bots.ts`，服务端按 User-Agent 识别，爬虫不执行 JS 进不了上面的访客统计）：

```json
{
  "total": 0, "todayTotal": 0,
  "byKind":   [{ "name": "ai", "pv": 0 }],
  "byBot":    [{ "name": "GPTBot", "kind": "ai", "pv": 0, "activeDays": 1 }],
  "topPaths": [{ "path": "/post/hello", "pv": 0 }],
  "series":   [{ "day": "2026-10-01", "pv": 0, "ai": 0, "se": 0 }],
  "latest":   [{ "ts": 0, "name": "Google", "kind": "se", "path": "/" }]
}
```

`byKind.name` 是类别编号：`ai`（AI 抓取）/ `se`（搜索引擎）/ `feed`（订阅器）/ `seo`（SEO 工具）/ `arch`（网页存档）。数据表 `bot_log` 与 `visit_log` 同隐私口径（不存 IP / UA 原文，只存识别名 / 类别 / 路径 / 国家码），同 180 天保留、不进备份；识别命中才落库，浏览器流量与爬虫记录天然互斥。

### 文章
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/posts?status=all\|published\|scheduled\|draft&q=关键词&page=1&limit=20&range=all\|3d\|1m\|6m\|1y` | 列表（不含 content；元素附 `tagList`、`categoryName`）；`range` 是时间范围筛选（滚动窗口，按 `COALESCE(published_at, created_at)` 过滤），未传 / 未知值降级为「全部」，真实时间边界由服务端按白名单计算，客户端传不了时间戳 |
| POST | `/api/admin/posts` | 新建 |
| GET | `/api/admin/posts/lookup?q=关键词&page=1` | 站内文章选择器（编辑器「插入链接 → 站内文章」）：仅已发布，轻出参 `{items:[{id, slug, title, summary, cover, published_at, minTier}], total, page, totalPages}`，无正文无口令（`minTier` 给归一后的三档）；**注册在 `/:id` 之前**（否则 lookup 被 id 参数吞掉） |
| GET | `/api/admin/posts/:id` | 详情（含 content、categoryId） |
| PUT | `/api/admin/posts/:id` | 更新（autosave 用；已发布时间不会被草稿保存抹掉）。**改 slug 时旧值自动追加进 `old_slugs`**（去重、上限 20，B22）——前台旧地址此后 301 到新地址（仅现存已发布且可见窗口内命中，回收站 / 草稿 / 窗口外保持 404）。**缺键即保留**：Body 里没出现的字段（content/tags/categoryId/title 等）一律沿用旧值——列表页状态切换只发 `{status}` 不会误清正文；显式传空串/空数组/`null` 才是清空 |
| POST | `/api/admin/posts/:id/pin` | Body `{pinned:true/false}` |
| DELETE | `/api/admin/posts/:id` | 删除：**移入回收站**（软删，30 天后由 cron 自动彻底清除；评论与分类关联保留，恢复时一并跟回；彻底删除见下方「回收站」） |
| GET | `/api/admin/tags` | 全站标签聚合（编辑器补全用，见下方「标签」） |

文章 Body 字段：

```json
{
  "title": "标题",
  "content": "<p>富文本 HTML，服务端会白名单净化</p>",
  "summary": "摘要，可空",
  "cover": "/images/u/202610/xxx.jpg",
  "tags": ["生活", "Cloudflare"],
  "categoryId": 1,
  "status": "draft | published | scheduled",
  "publishAt": 1791121500000,
  "pinned": false,
  "slug": "留空自动生成，可自定义",
  "minTier": "all | fixed | member",
  "aiGenerated": false
}
```

约束：title ≤ 150 字；content ≤ 1MB；tags ≤ 8 个、每个 ≤ 20 字；cover 必须以 `/` 或 `http(s)://` 开头；`categoryId` 为 null/空表示未分类，不存在分类 id 时被忽略；`minTier` 是可见性三档（`all` 公开默认 / `fixed` 固定密码 / `member` 会员密码；会员体系时代的 `coffee`/`top` 等值一律归为 `member`）；`aiGenerated` 是「AI 生成」自愿申报（`true` = 文章页日期行显示 AI 生成标识，对应《人工智能生成合成内容标识办法》显式标识口径，缺省不显示）。`status:"scheduled"` 时 `publishAt` 为毫秒时间戳（到点由每分钟 Cron 翻成 published 并把 `published_at` 设为该时刻，同时推 Telegram；转 published/draft 时 `publishAt` 自动清空）。

**部分更新（PUT）**：`minTier` / `aiGenerated` 与其余键同为「缺键即保留」语义——只发 `{status}` 的列表页状态切换不会误清档位与 AI 标注。

**访问口令（两档站级密码）**：`POST`/`PUT` 不再接受 `password` 字段（单篇密码已退役，传了也被忽略）。可见性由 `minTier` 决定，两把口令在设置里维护：`gateFixedPassword`（固定密码）与 `gateMemberPassword`（会员密码），PUT `/api/admin/settings` 传明文、服务端 PBKDF2 存 `salt:hash`，明文与 hash 都不回显（`SECRET_SETTINGS` 打码）；传空串 = 清除该档。两档是包含关系——**固定密码文章认固定或会员令牌，会员密码文章只认会员令牌**。文章页在口令验证通过前只渲染口令表单（正文、自动摘要、JSON-LD 描述、OG 正文卡图一概不出，管理员登录除外）；解锁走表单 `POST /post/:slug/unlock`（`application/x-www-form-urlencoded`，Body `password=…`，非 JSON API）——成功 303 回文章页并签发 HttpOnly Cookie `bloghao_gate`（令牌 `level.exp.hmac`，HMAC key 即该档当前 hash，30 天有效；**改密码即该档全部失效**），失败 303 回 `?pwerr=1`，限流触发 `?pwerr=slow`（每 IP 10 次 / 10 分钟——口令全站共享，按文章分开计等于给爆破者换一篇就新额度），该档未配口令时页面提示「站长还没有配置」。防泄漏口径：RSS / JSON Feed / llms-full 连试读段都不出；关键词搜索整体不命中（`min_tier = 'all'`）；`/random` 不进锁文；`/post/:slug.md` 404。后台编辑器要判断两档是否已配置，用 `GET /api/admin/gate-state`（只回 `{fixed:boolean, member:boolean}`）

### 微博（随手记）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/weibo?status=all\|published\|draft&page=1&limit=20&range=all\|3d\|1m\|6m\|1y` | 列表（置顶优先，`range` 同文章列表的时间范围筛选；元素附 `imageList`、`topicList`、`videoView`、`commentCount`） |
| GET | `/api/admin/weibo/:id` | 单条原稿（前台卡片「编辑」的数据源，附 `imageList`、`topicList`、`videoView`） |
| POST | `/api/admin/weibo` | 新建（发布或存草稿）。Body：`content` / `images` / `video` / `status` / `quoteId`（引用哪条微博，0 或省略 = 不引用；只引用不写字也算合法微博）。`link` 由服务端按正文第一个外链抓 OG 生成，**不读客户端传入** |
| PUT | `/api/admin/weibo/:id` | 更新（转回草稿会自动取消置顶）。`quoteId` **缺键 = 保留原引用**，显式传 0 = 取消引用；引用目标必须是现存已发布微博（草稿/回收站/自己 → 400）。`link` 随正文重算（正文逐字未变则沿用上次结果，不重抓） |
| POST | `/api/admin/weibo/:id/pin` | Body `{pinned:true/false}` |
| DELETE | `/api/admin/weibo/:id` | 删除：**移入回收站**（软删，30 天后自动彻底清除；其下评论保留，恢复时一并跟回；彻底删除见下方「回收站」） |

微博 Body 字段：

```json
{
  "content": "文字内容，可含 #话题",
  "images": ["/images/u/202610/xxx.jpg"],
  "video": { "url": "/images/u/202610/xxx.mp4", "poster": "/images/u/202610/xxx-poster.jpg", "w": 1280, "h": 720 },
  "status": "published | draft"
}
```

约束：`content` ≤ 5000 字；`images` ≤ 9 张、只接受站内 `/images/` 与 `http(s)` 外链；`content` / `images` / `video` 不能同时为空；**话题不接受直传**——服务端从正文 `#话题`（兼容成对 `#话题#` 与 `#层级/标签`）自动提取；置顶最多 3 条，草稿不能置顶。

微博视频（B19，选填，**一条微博最多 1 个**）：

- `video.url` 必填：站内 `/images/` 或 `http(s)` 外链（其余 scheme 整体 400）；建议经 `POST /admin/upload` 上传 mp4 / webm 后再落库（≤25MB，服务端只认文件魔数，不信任 Content-Type）
- `video.poster` 封面帧（选填，同白名单口径，非法当没填）；`video.w` / `video.h` 原始宽高（选填，渲染期按它写占位比例，非数字或越界归 0）
- **缺键即保留**：PUT 不带 `video` 键时原值不动（后台列表「发布 / 下架」、前台旧编辑器等只发 content+images+status 的调用点不会把视频静默清掉）；显式传 `null` 或空串 = 清除
- 出参里 `video` 是原始 JSON 字符串（与 `images` / `topics` 同口径），解析后的对象在 `videoView`（`{url, poster, w, h}`，无视频 = `null`）
- 防泄漏口径：视频文件不进 RSS，也不随插件同步出站——发布事件 payload 的 `video` 只带 `{url, poster}`，`GET /api/public/weibo` 取封面帧当缩略图

### 友情链接
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/links?status=all\|approved\|pending` | 列表（不回传提交者 ip；附 `pending` 计数、`source: admin\|user`） |
| POST | `/api/admin/links` | 手动添加（默认 `status:'approved'`） |
| POST | `/api/admin/links/fetch-icon` | Body `{url}`，抓取目标站 favicon 存 R2 → `{icon:"/images/u/fav/…"}` |
| POST | `/api/admin/links/:id/approve` | 收录（pending → approved）；无图标时后台异步补抓，不卡响应 |
| POST | `/api/admin/links/:id/refresh-icon` | 重新抓取图标 |
| POST | `/api/admin/links/reorder` | Body `{id, dir:"up"\|"down"}`，按当前顺序交换后整体回写 sort |
| PUT | `/api/admin/links/:id` | 编辑（含改状态：传 `status:'pending'` 即「隐藏」） |
| DELETE | `/api/admin/links/:id` | 删除 |

链接 Body 字段与约束：

```json
{ "name": "站名", "url": "https://…", "description": "简介", "icon": "/images/u/fav/… 或 https://…", "status": "approved | pending", "sort": 0 }
```

`name` ≤ 40 字；`url` 自动补全 `https://` 并规整；`description` ≤ 120 字；`icon` 只接受站内 `/images/` 与 `http(s)` 外链（防 `javascript:` 注入），留空前台用站名首字图标；服务端抓取图标时仅收 ICO/PNG/JPG/WebP/GIF、单文件 ≤ 300KB、超时 6 秒。

### 公告（长期公告 / 临时通知）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/announcements` | 列表（全量，新建在前；附 `now` 服务端时间，前端据此判「展示中 / 未开始 / 已结束」） |
| POST | `/api/admin/announcements` | 新建 |
| PUT | `/api/admin/announcements/:id` | 编辑（整体覆盖） |
| POST | `/api/admin/announcements/:id/status` | Body `{status: "published"\|"draft"}`，启用 / 停用 |
| DELETE | `/api/admin/announcements/:id` | 删除（公告没有回收站，不可恢复） |

```json
{ "content": "今晚 22:00 维护，预计 30 分钟", "kind": "temp | long", "level": "info | warn",
  "status": "published | draft", "starts_at": 0, "ends_at": 0,
  "link_url": "https://… 或 /about", "link_text": "查看详情" }
```

`content` ≤ 300 字（纯文本，换行保留）；`kind=long` 长期公告常驻顶部（灰调），`kind=temp` 临时通知暖色高亮、可按时间自动出现 / 消失；`level=warn` 是「重要提醒」配色；`starts_at` / `ends_at` 为毫秒时间戳，`0` = 立即生效 / 不自动结束（`ends_at` 必须晚于 `starts_at`）；`link_url` 只收 `http(s)` 与站内 `/` 开头地址，`link_text` ≤ 30 字、留空用「查看详情」。未传 `status` 一律落 `draft`（直连接口不会误发到前台）。前台同一页最多展示 3 条，临时通知优先；公告条是 SSR 进页面骨架的（`<body>` 第一个子元素），每次写库都会自动清理页面边缘缓存。

### 播客（单集 / 音频上传 / 节目设置）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/podcast` | 单集列表（含草稿，附 `now`、`program` 节目级 6 键与 `enabled`） |
| POST | `/api/admin/podcast/audio` | multipart 上传音频（字段 `file`），限 MP3 / M4A / AAC / OGG / WAV / FLAC，≤ 40MB，只认文件魔数；返回 `{url, key, mime, size, ext}`。`url` **不带扩展名**（如 `/images/u/202612/mxr6yl0lmsas4x`）：避开 Cloudflare 对 `.mp3` 等静态扩展名的默认缓存，否则其回源剥掉 `Range` 头导致 206 分段失效 |
| POST | `/api/admin/podcast` | 新建单集（发布态必须有音频；首次发布自动启用栏目） |
| PUT | `/api/admin/podcast/:id` | 编辑单集（整体覆盖；缺省 `audio` / `cover` / `transcript` 时沿用原值） |
| POST | `/api/admin/podcast/:id/status` | Body `{status: "published"\|"draft"}`，发布 / 转草稿 |
| DELETE | `/api/admin/podcast/:id` | 删除（不删图床文件，孤儿媒体由媒体体检清理） |

```json
{ "title": "第一期", "episode": 1, "summary": "简介", "audio": "/images/u/202601/xxxxxx",
  "cover": "/images/u/202601/xxx.jpg", "duration": 125, "transcript": "[0:00] 开场白\n[0:42] 第一段",
  "status": "published", "published_at": 0 }
```

`title` ≤ 60 字；`summary` ≤ 2000 字（纯文本，换行保留）；`audio` 只收站内 `/images/` 地址（先经上传端点拿到），`cover` 收站内 `/images/` 或 `http(s)`；`episode` 0-9999（0 = 不编号），`duration` 0-359999 秒；`transcript` ≤ 30000 字（纯文本，每段行首 `[mm:ss]` 或 `[h:mm:ss]` 标记起始秒数，散行并入上一段；前台点击段落把音频跳到该秒，无时间戳则整篇按 0 秒一段）；`status=published` 必须带音频。`audio_size` / `audio_mime` 由服务端回查 uploads 登记落库，不信客户端；RSS 的 `enclosure` 用这两个值。节目级设置（`podcastEnabled` 三态 `'' | '1' | '0'`、`podcastTitle`、`podcastDescription`、`podcastAuthor`、`podcastCover`、`podcastCategory`）走 `PUT /api/admin/settings`。公开面：`/podcast`（栏目未启用 404）、**单集独立页 `/podcast/:id`**（未启用 / 不存在 / 草稿均为 404；大封面、简介、播放器、文字稿、播放次数 / 独立听众数 / 点赞按钮与评论区，评论区复用 `POST /api/public/podcast/:id/comments`，点赞走 `POST /api/public/like/podcast/:id`，播放埋点走 `POST /api/public/podcast/:id/play`）、`/podcast.xml`（iTunes RSS，未启用 404；每个 item 的 `<link>` 指向对应 `/podcast/:id` 单集页）、`/images/*` 支持单段 Range（206 / 416，音频续播拖动进度）。站点首页文章列表在默认「最新」排序且未开可见窗口时会把已发布播客单集一起混排（带「播客 · EP.xx」徽标、链接到单集页；标签 / 搜索 / 其它排序不混入）；「历史上的今天」也纳入往年今日发布的已发布单集（标签「播客」；栏目关闭时首页混排与历史今天都剔除播客）。`podcast_episodes` 带 `plays` / `listeners` / `likes` 三列（启动时老库自动 `ALTER` 补列），`podcast_listeners` 随备份与整站包迁移、删除单集时一并清理。单集页与 `/podcast`、`/podcast.xml`、`/sitemap.xml` 均进页面边缘缓存白名单 / sitemap 收录。删除单集时级联删除其下评论与听众明细（`DELETE /api/admin/podcast/:id`）。

### 分类
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/categories` | 列表（附 `post_count` 文章计数） |
| POST | `/api/admin/categories` | Body `{name, slug?, sort?, description?}`；slug 留空用名称，支持字母/数字/中文/短横线 |
| PUT | `/api/admin/categories/:id` | 编辑（名称与 slug 均不可重复）；`description` 缺键即保留 |
| DELETE | `/api/admin/categories/:id` | 删除（关联文章变为未分类，文章不受影响） |

`name` ≤ 20 字，`description` ≤ 300 字（可选：渲染在 `/category/:slug` 页头并作为该页 meta description，缺省回退站点描述）。单分类模型：一篇文章最多属于一个分类（`post_categories.post_id` 为主键）。

### 独立页面
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/pages` | 列表（全部状态，按 sort 排序） |
| POST | `/api/admin/pages` | Body `{title, slug?, content?, status?: "draft"\|"published", show_in_nav?}`；slug 留空按标题生成（字母/数字/中文/短横线），重名自动加 `-2` 后缀 |
| PUT | `/api/admin/pages/:id` | 编辑；`status` / `show_in_nav` 未提供时沿用旧值 |
| DELETE | `/api/admin/pages/:id` | 删除：**移入回收站**（软删，期间前台立即 404，30 天后自动彻底清除；彻底删除见下方「回收站」） |
| POST | `/api/admin/pages/reorder` | Body `{id, dir: "up"\|"down"}`，上移 / 下移导航排序 |

`title` ≤ 60 字，`content` 为 HTML、白名单净化后 ≤ 100KB。前台渲染在 `/page/:slug`（导航高亮 `p:<slug>`）；`slug='about'` 的页面（迁移自「关于我」）固定渲染在 `/about`，`/page/about` 301 回专属短链。

### 标签
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/tags` | 文章实际用到的标签 + 分类页预建标签（count 0），按使用次数排序，最多 200 个 |
| POST | `/api/admin/tags` | Body `{name}`，预建标签（≤ 20 字，不可重名） |
| DELETE | `/api/admin/tags/:name` | 删除标签，并从所有文章的 tags 中移除 |

### 回收站（软删除）
文章 / 微博 / 独立页面删除时统一打 `deleted_at` 毫秒时间戳标记（不真删），前台与后台各列表立即不可见；**保留 30 天**，每晚备份 cron 顺带把到期项彻底删除并级联清掉其下评论（到期前数据仍在每日备份里）。恢复 = 清除标记，内容原样回到删除前的状态（文章恢复后若定时时间已过则自动转为草稿，不会恢复即发布）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/trash?type=post\|weibo\|page&page=1` | 列表（type 缺省 = 三类合并，按删除时间倒序，每页 20；元素 `{type, id, label, status, deleted_at}`，weibo 的 label 为正文前 120 字） |
| POST | `/api/admin/trash/post\|weibo\|page/:id/restore` | 恢复（内容回到原列表；仅对已在回收站的行生效） |
| DELETE | `/api/admin/trash/post\|weibo\|page/:id` | 彻底删除（**不可恢复**；文章/微博连带其下评论、文章连带分类关联一并删除；仅对已在回收站的行生效，误传存活 id 返回 404） |
| POST | `/api/admin/trash/purge` | 清空回收站，Body 可选 `{type}` 定向清空一类（缺省全清） |

### 上传 / 媒体
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/upload` | multipart，字段名 `file`；图片 JPG/PNG/WebP/GIF（favicon 另允许 ICO）、视频 MP4/WebM；≤ 25MB；限频 60 次/分钟/IP；返回 `{url:"/images/u/...", key, mime, size}`（前端上传前自动压缩大图，API 直传不压缩） |
| POST | `/api/admin/og-image` | multipart，字段名 `file`；仅 PNG（编辑器 canvas 生成的 1200×630 分享卡图），存 R2 `og/` 目录；返回 `{url:"/images/og/...", key}` |
| GET | `/api/admin/uploads?page=1` | 媒体列表（每页 24） |
| DELETE | `/api/admin/uploads?key=u/202610/xxx.png` | 从 R2 与索引中删除 |
| GET | `/api/admin/uploads/audit` | 媒体体检：`{scanned, missingHash, unreferenced:[…], unreferencedBytes, duplicateGroups:[{hash,items:[{key,name,size,referenced}],wasteBytes}], duplicateBytes, ghosts:[…]}`（逻辑见 src/audit.ts；限频 10 次/分钟/IP） |
| POST | `/api/admin/uploads/hash-backfill` | Body `{limit?:25}`（≤50），为本轮 ≤limit 个无指纹文件从 R2 读内容算 SHA-256；R2 里已丢失的写哨兵 `missing`；返回 `{processed, missing, remaining}`，remaining>0 就继续调（限频 60 次/分钟/IP，独立于体检的 10 次桶——前端回填是循环连发） |
| POST | `/api/admin/uploads/merge` | Body `{keep, remove:[key…]}`（≤20 个），把重复文件的引用改写到保留项（posts/pages/weibo/users/friend_links/settings/tg_buffer）再删文件；要求所有 key 内容指纹一致，否则 400 |
| POST | `/api/admin/uploads/cleanup` | Body `{keys:[key…]}`（≤100 个），删除未引用媒体；执行前会重新校验引用，期间被内容引用的保留并回告 `blocked:[…]`；返回 `{deleted, freedBytes, blocked}` |

### 评论
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/comments?status=all\|pending\|approved&type=all\|post\|weibo\|podcast\|guestbook&page=1` | 列表（`type` 拆分文章评论 / 微博评论 / 播客评论 / 留言板；附文章标题/slug、微博内容、`podcast_title` / `podcast_episode`、父评论昵称） |
| PUT | `/api/admin/comments/:id` | Body `{status:"approved"\|"pending"}`（通过 / 隐藏） |
| POST | `/api/admin/comments/:id/replies` | Body `{content}`，以作者身份回复该评论（文章/微博/播客/留言板通用），挂在同一顶层评论下，直接展示并带「作者」徽标；回复继承原评论的归属列（含 `podcast_id`） |
| DELETE | `/api/admin/comments/:id` | 删除（连带其下的回复） |

### 设置 / 账号 / 工具
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/totp/setup` | 开始绑定两步验证（B13）：生成新 secret 存 `totpSecretPending`（已开启状态下重新绑定不降级，旧 secret 在 enable 成功前继续生效），返回 `{secret, uri(otpauth://), qrSvg(内联 SVG)}`——密钥只此一次回显；限频 5 次/分钟/IP |
| POST | `/api/admin/totp/enable` | Body `{code}`：`verifyTotp(pending, code)`（±1 窗口、恒时比较）通过后 `totpSecret=pending`、`totpEnabled='1'`、清 pending；未绑定或码不对 400。登录端点此后强制二段校验 |
| POST | `/api/admin/totp/disable` | Body `{password}`：校验登录密码后清 `totpSecret` / `totpEnabled` / pending；密码错 400 |
| GET | `/api/admin/sessions` | 当前管理员的活跃会话 `{sessions:[{tokenHash(不可逆，作撤销标识), isCurrent, createdAt, expiresAt}]}`（token 落库即 SHA-256，出参无重放风险） |
| DELETE | `/api/admin/sessions` | Body `{tokenHash}`：撤销该设备会话（限定 user_id；当前会话拒绝自撤 400）——「改密码踢其他设备」之外的按台粒度管理 |

| GET / PUT | `/api/admin/settings` | 可写键：`siteName, siteDescription, siteUrl（http(s) scheme 校验，非法整体 400；留空 = 回退当前访问域名）, siteMode（blog-weibo/weibo-blog/blog/weibo 四选一，脏值回退默认）, footerText, avatarUrl, faviconUrl, ogImageDefault, theme, allowComments, moderateComments, showCommentRegion（评论 IP 属地展示开关，默认 0；采集无条件，见 /api/public/comments）, notifyNewComment, rssFullText, backupEnabled, postsPerPage, about（legacy，已由「页面」承载）, pluginsDisabled, serverPluginsDisabled（服务端插件停用名单）, serverPluginConfig（服务端插件配置 JSON：{插件id:{字段:值}}，顶层键必须是注册插件、字段键必须在其 configFields 登记内、值字符串 ≤ 500，插件 configValidate 语义校验不过整体 400）, appearance（主题外观变量 JSON，非法整体 400）, customCss（皮肤包自定义 CSS，样式安检门净化：@import 与脚本类内容拒绝、url() 只收 https 与站内相对或 data:image|font、花括号配平、≤ 8000 字符，非法整体 400）, siteGrayscale, siteClosed, siteClosedMessage, siteNoindex（全站 noindex 开关）, onboarding/onboardingManual（新手引导记账位：`onboarding` 由 `/api/auth/setup` 首装成功时播种 `'1'`，后台概览页据此显示引导清单卡，置 `'0'` 即完成/跳过且不再显示；`onboardingManual` 记录「使用手册」已打开；设置页「保存全部」不含这两键）, tgChannelChatId, commentWebhookUrl（公网 http(s) 校验）, footerHtmlCode（≤5000 字，管理员信任级 HTML）, bufferAccessToken/bufferChannelId（微博同步 Buffer）, externalToken, telegramBotToken, telegramAllowFrom, telegramWebhookSecret, verifyMetas（站点验证 meta：一行一个 meta 标签，name 走白名单、取值形态受限，非法整体 400）, analyticsScript（统计脚本：https 脚本地址或 script 片段，内联脚本体与白名单外属性拒绝）, robotsExtra（robots.txt 追加段，剥控制字符、限 2000 字符）, aiPolicy（AI 抓取策略三档：`allow` 默认 / `seek` 只许检索引用不许训练 / `deny` 全部拒绝；写进 robots.txt 的 AI 声明段 + `Content-signal` 行，**默认档输出与历史逐字节一致**；三值白名单脏值整体 400，渲染端 `readAiPolicy` 脏值兜底当 allow）, contentVisibleRange（站点可见窗口：`''` 全部可见默认 / `3d` / `1m` / `6m` / `1y`，白名单外整体 400——窗口外内容彻底不可见，防泄漏清单见 AGENTS.md「站点可见窗口」节）`；`theme` 必须是已注册主题 id；`avatarUrl`/`faviconUrl`/`ogImageDefault` 只接受站内 `/images/` 与 `http(s)` 外链；`pluginsDisabled`/`serverPluginsDisabled` 为逗号分隔的插件 id（仅字母/数字/`_`/`-`）；`siteGrayscale`/`siteClosed`/`siteNoindex`/布尔开关为 `1`/`0`（闭站时公开页面与公开 API 一律 503，白名单见 src/closed.ts，已登录管理员不受影响）；`siteClosedMessage` ≤1000 字；`externalToken`/`telegramBotToken`/`telegramWebhookSecret`/`commentWebhookUrl`/`bufferAccessToken` 为敏感项，GET 与 PUT 的响应一律打码（`••••••••`），明文只在生成时返回一次，PUT 收到打码占位符视为保持原值；`verifyMetas` / `analyticsScript` 存库为结构化 JSON，GET 与 PUT 响应回显成「可粘贴形态」（与提交格式同形，可原样改回再存），渲染时按结构化值重放——统计脚本域自动进 CSP（`script-src` + `connect-src`），验证 meta 与预取声明（Speculation Rules）注入 head；`robotsExtra` 附在内置 robots 段之后（`GET /robots.txt`，全站 noindex 固定整站 Disallow） |
| PUT | `/api/admin/password` | Body `{oldPassword, newPassword}`（8-64 位） |
| POST | `/api/admin/tools/md` | Body `{md}` → `{html}`，Markdown 渲染 |
| POST | `/api/admin/tools/linkmeta` | Body `{url}` → `{meta:{title, description, image, siteName}}`，编辑器「网址卡片」抓取目标页 og 元数据；只抓 http(s) 公网地址（私有网段/非常规端口拒绝，限长限时），抓不到时字段为空（前端用域名占位组卡）。限频 10 次/分钟/IP |
| POST | `/api/admin/tools/sanitize` | Body `{html}` → `{html}`，白名单净化（粘贴用） |
| POST | `/api/admin/cache/purge` | 一键清理页面边缘缓存：换 settings `pageCacheEpoch` 让旧副本整代作废（浏览器侧响应不变）；后台「概览 → 系统」按钮消费 |

### 插件（编辑器插件远程安装 + 服务端插件，B8）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/server-plugins` | 服务端插件元数据清单 `{plugins:[{id,title,description,version,author,configFields}]}`（后台「插件」页渲染与配置弹窗用，处理函数不出） |
| GET | `/api/admin/plugins/installed` | 远程安装的编辑器插件登记表 `{plugins:[{id,url,at,bytes}]}` |
| POST | `/api/admin/plugins/install` | Body `{url, id?}`：抓取 https 插件文件（统一出网防线，≤ 256KB、须调用 registerPlugin）→ 落 R2 `plugins/<id>.js` → 登记 settings.pluginsInstalled；id 缺省从地址文件名推导（白名单 `[A-Za-z0-9_-]`）。限频 5 次/分钟/IP |
| POST | `/api/admin/plugins/uninstall` | Body `{id}`：删 R2 文件并撤登记（编辑器刷新后不再加载） |
| GET | `/plugins/installed.json` | （Worker 路由，管理员会话）远程插件清单 `[{id, at}]`，编辑器据此加载 `/plugin-files/<id>`；未登录 404 |
| GET | `/plugin-files/:id` | （Worker 路由，管理员会话）下发已安装插件文件（`application/javascript` + nosniff + no-store）；未登录 / 未安装 404 |

服务端插件配置经 `PUT /api/admin/settings` 的 `serverPluginConfig` 键写入（见上表可写键），事件槽清单见 docs/PLUGINS.md。

### 采集（公众号文章）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/collect/wechat` | Body `{url}`，仅接受 `https://mp.weixin.qq.com/s/...`；服务端抓取正文，配图与封面转存 R2（与封面同媒体的正文首图自动去重），生成**保留原文发布时间**的草稿；段内保留加粗 / 斜体 / 下划线 / 文字颜色四类行内样式（其余样式与链接丢弃，草稿可在编辑器继续加工）；返回 `{ok, post, account, images}`。限频 10 次/分钟/IP；单篇最多转存 30 张图、单图 ≤ 25MB、正文 ≤ ~900KB。编辑器插件「采集公众号文章」调用（见 docs/PLUGINS.md） |

### 外部发布（管理）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/external/token` | 生成并保存新的开放 API Token（旧的立即失效），返回 `{ok, token}` |
| POST | `/api/admin/external/telegram/webhook` | 校验 Bot Token（getMe）→ 首次自动生成 Webhook 密钥 → 调 Telegram setWebhook；返回 `{ok, bot:"@name", webhookUrl}`。需先通过设置接口保存 `telegramBotToken` |

外部发布相关设置键（可经 `PUT /api/admin/settings` 写入）：`externalToken`（开放 API 密钥，空 = 接口关闭，建议用上面的专用端点生成）、`telegramBotToken`、`telegramAllowFrom`（逗号分隔的 Chat ID 白名单）、`telegramWebhookSecret`（Webhook 密钥，建议由专用端点自动生成）、`notifyNewComment`（`1`/`0`，新留言推送到 Telegram，目标为白名单第一个 Chat ID）。

### 备份 / 数据导出
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/backup` | 手动触发一次全量备份（与每晚 Cron 同一逻辑）：全部业务表导成 JSON 存进 R2 `backups/` 目录，返回 `{ok, key, bytes}`（开关关闭时 `skipped:true`）。结果同时写入设置 `lastBackupAt` / `lastBackupKey` / `lastBackupBytes`。Cron 由 wrangler.jsonc `triggers.crons` 配置（北京时间 00:30），失败时经 Telegram 提醒站长 |
| GET | `/api/admin/export/markdown` | 下载 Markdown 包 zip：`posts/*.md`（YAML front-matter 含 title/slug/date/status/tags/category/cover/summary，正文 HTML→MD）、`weibo.md`、`pages/*.md`、`images/…`（正文/封面/微博引用的站内图，从 R2 流式打包）、`manifest.json`（含 missingImages 清单）。未被引用的图床文件不打包 |
| GET | `/api/admin/export/wxr` | 下载 WordPress WXR 1.2 单文件：文章（HTML 正文、publish/draft 状态、分类与标签），供 WordPress 导入器使用；微博不进 WXR |

### WordPress 导入（B5：WXR 1.2 迁入，src/import-wxr.ts）
| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/admin/import/wxr` | Body = WXR 文件原文（`text/xml`，≤ 20MB，走 30MB 上传档）。解析映射后一次性写入：文章（保留 `wp:status` 与原发布时间；publish→published / future→scheduled / draft·pending·private→draft / trash·inherit 跳过）、独立页面、评论（approved 原样、待审进待审、spam 不导入）、分类与标签（缺失自动建）；`wp:post_password` 经 `hashPostPassword` 重新哈希上锁；slug 冲突自动加序号（与 uniqueSlugIn 同口径含回收站占用）；正文一律 `sanitizeHtml` 落库；单篇正文 > 1MB 跳过并计入 `report.skipped`。**合并式导入**（不要求空站，重复导入会产生重复内容）；**不触发发布广播**（firePostPublished，防 TG 轰炸）。上限整体 400：500 篇 / 100 页面 / 20 篇密码文 / 300 张图。返回 `{ok, report:{posts,pages,comments,categories,skipped,publishedNoTime}, images:[url…], batches}`。限频 3 次/10 分钟/IP |
| POST | `/api/admin/import/wxr/step` | Body `{urls:[…]}`（≤10 个 http(s) 地址）：逐张 `transferImage` 转存进图床，成功后全局替换 posts / pages 正文与封面里的旧地址；返回 `{moved:[{from,to}], failed:[url]}`。前端循环驱动（Workers 子请求预算）；限频 30 次/10 分钟/IP |

### 整站包（B26：一键导出整站 / 一键还原到空站）

与上面三条导出路的分工：Markdown 包 / WXR 是「带走文章去别家系统」，整站包是「原样搬家」（换服务器 / 换域名 / 重新部署同一系统，数据无损）；备份只导出不导入。包 = `manifest.json` + `tables/<表>.<片>.json` + `images/<key>`，单包 ≤2GB，落在 R2 `bundles/`（**不在 /images 公开白名单**，只有登录管理员能操作）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/bundle/export` | 流式下载整站包 zip（`xwblog-site-<北京日期>.zip`）。含 12 张业务表（`BUNDLE_TABLES`，**不含 users**）+ 图床全部图片；`settings` 按键排除密钥类（`SECRET_SETTINGS`）与实例态键（`siteUrl`/`pageCacheEpoch`/`lastBackup*`/`bundleImport`）。全局窗口 2 次/10 分钟（全表 + 全量图片） |
| POST | `/api/admin/bundle/upload` | 上传整站包（**原始 body 直传**，服务端流式落 R2 不缓冲）→ `{ok, key, size}`。走 100MB 入站体积档位；按 IP 3 次/10 分钟 |
| GET | `/api/admin/bundle/list` | `{bundles:[{key,size,uploaded}], import:{state,key,at,error}}`——包列表（按上传时间倒序，最多 100 条）与当前导入状态（`idle`/`running`/`failed`/`done`） |
| POST | `/api/admin/bundle/import/start` | 导入第一步：解析包 → 校验格式版本 → **校验空站** → 清空目标表（`settings` 除外）→ 置 `running`，返回 `{ok, plan:{key,bytes,manifest,steps:[{unit,cursor}]}}`。**非空站 400**（`posts`/`weibo`/`pages` 三表的**未删除**行数须全为 0，即 `deleted_at IS NULL`；软删进回收站的不算内容，报错会说明「还有几篇文章 / 几条微博 / 几个页面」；上次导入失败留下的 `failed` 残留允许重试 = 重来）；包里出现当前没有的表/列（降版）400 并报出差异；包不完整 400；按 IP 3 次/10 分钟 |
| POST | `/api/admin/bundle/import/step` | 导入一步（`{key, unit, cursor}`）：一张表的一个分片，或一批 50 张图片。**必须先 start**（会话 `running` 且 key 对得上，否则 400）；失败记 `failed`（只把 `running` 标失败）。全局窗口 2000 次/10 分钟 |
| POST | `/api/admin/bundle/import/finish` | 收尾：置 `done` + 清页缓存。同样要求会话 `running` 且 key 匹配 |
| POST | `/api/admin/bundle/delete` | 删除一个整站包（导入成功后**不自动删**，用户可能还要在别的实例再导一次）。key 必须带 `bundles/` 前缀且无穿越字符 |
| POST | `/api/admin/site/reset` | **清空本站内容**（`{confirm}`，必须原样等于 `RESET_CONFIRM_PHRASE = '清空本站'` 否则 400）→ `{ok, cleared:{表:行数}, total, images, imagesDone}`。清 `BUNDLE_CLEAR_TABLES` 11 张业务表（与导入 `start` **同一份常量**，含回收站残留）+ **图床图片**（删的集合 = `collectBundleImageKeys` 与整站包会打包的图同一份口径，**减去**被保留表引用的图 = 站点头像 / 管理员头像），**保留** `settings`/`users`/会话/已上传的整站包（`bundles/`），并把记账位 `bundleImport` 归 `idle`；清完即通过空站守卫可直接导入。**硬删不可撤销**（图片删除是 best-effort，未跑完时 `imagesDone:false`）；按 IP 3 次/10 分钟 |

契约三条（写死的行为，非设置项）：① **只还原到「没有内容的站」**——永不覆盖、永不合并（不做 id/slug 冲突处理）；「没有内容」= `posts`/`weibo`/`pages` 三表没有**未删除**的行（软删进回收站的不算），全新装好的站要先把自带的「示例文章」与「关于我」页面删进回收站，或调 `POST /api/admin/site/reset` 一键清空（导入会清空全站含回收站）；② **只装内容不装实例身份**——不含管理员账号与会话、不含各类密钥（新站自己登录、自己填）；③ **版本不匹配一律拒绝不猜**——包比系统新（降版）报错并列出差异，系统比包新（升版）缺的列按默认值补。导入时 `posts.content` / `pages.content` 过 `sanitizeHtml`（其余字段沿用应用自身信任模型）。闭站时随全局中间件 503。用法见 [GUIDE.md](GUIDE.md) §19，机制与防线见 AGENTS.md「整站包」节

### GET /api/meta/themes
已注册主题列表 `{themes:[{id,name,description,colors,appearance}]}`，`colors` 为后台皮肤卡预览色板（`[背景, 强调条, 卡面, 卡面2, 卡面3]`，未设置时为 `null`）；`appearance` 是该主题支持的外观变量元信息（角色/默认值/变量名清单/字号基线/圆角旋钮 `{var,default,lgFactor}`/字体预设，B9；后台实时预览用变量名构造同款覆盖样式）。

## 外部接口（Token 鉴权，供 Telegram 机器人 / 第三方工具调用）

鉴权方式二选一（只认请求头，避免 Token 进访问日志）：`Authorization: Bearer <token>` 或 `X-Auth-Token: <token>`。Token 在后台「设置 → 外部发布」生成，空 Token = 接口关闭。

### GET /api/external/weibo
连通性测试，返回 `{ok, site, usage}`。

### POST /api/external/weibo
发布一条微博。`Content-Type: application/json` 与 `multipart/form-data` 均可：

```json
{ "content": "文字，可含 #话题", "images": ["https://外链 或 /images/站内 或 data:image/…;base64,…"], "status": "published | draft" }
```

multipart 字段：`content`、`status`、`images`（文件，可重复；也接受图片地址字符串）。`status` 缺省为 `published`。

- 约束与后台一致：`content` ≤ 5000 字、图片 ≤ 9 张（JPG/PNG/WebP/GIF，上传文件 ≤ 25MB，存 R2）、文字与图片不能同时为空
- 返回 `{ok, id, url, status, images}`，`url` 形如 `https://站点/weibo?wb=<id>#wb-<id>`（`?wb=` 让 /weibo 服务端定位到该条所在页，锚点才能落到具体那条微博）
- 错误：401 无效 Token；422 内容为空 / 图片超限 / 格式不支持；429 限频（30 次/分钟/Token）
- 话题不接受直传，服务端从正文提取（同微博管理接口）

### POST /api/telegram/webhook
Telegram Bot API 的 Webhook 接收端，由 Telegram 服务器调用（校验 `X-Telegram-Bot-Api-Secret-Token` 请求头，密钥由后台一键设置生成并经 setWebhook 的 `secret_token` 下发；旧的 `?secret=` 绑定方式仍兼容，重新点一次「一键设置 Webhook」即切换为纯 header）。行为：

- 白名单外会话：回复其 Chat ID 与授权提示，不落库；`/start`、`/help` 回复使用说明
- 文字 / 图片 / 图片+caption（白名单会话）→ 发布为微博，图片经 Bot API 下载后转存 R2；成功后回复微博链接
- 相册（同 `media_group_id`）缓冲合并为一条微博（缓冲表 `tg_buffer`，几秒无新图即发布）
- `/draft 文字` 存草稿；其余指令回复可用指令说明
- 限频 20 次/分钟/Chat

## HTML 白名单（净化器摘要）

- 保留：`p br hr h1-h6 blockquote pre code ul ol li a img video source strong b em i u s del ins mark sup sub small span section div figure figcaption table thead tbody tfoot tr th td caption details summary abbr cite q kbd samp wbr`
- 丢弃（连同内容）：`script style iframe svg math form input button select textarea template link meta base object embed …`；`id` 属性一律剥除（防 DOM clobbering）
- 唯一例外：`<meta data-og-image="/images/…">` 原样保留（编辑器生成的 OG 分享卡图标记，仅限站内路径）
- 链接仅允许 `http(s) / mailto / 站内相对 / #锚点`（校验前剥离 tab/换行，`jav&#9;ascript:` 之类混淆无法绕过）；`data:`/`javascript:` 一律拒绝
- 内联样式仅保留排版属性（颜色/字号/行高/间距/边框/对齐等）；`url()` 只接受站内 `/` 开头路径；`!important` 被剥除
- 规范属性 `data-w / data-ignore-width / data-no-dark / data-ignore-dm` 原样保留；`data-link-card="link-card"` 为编辑器「链接卡片」结构标记（src/linkmeta.ts），只认该固定值，其余值剥除
