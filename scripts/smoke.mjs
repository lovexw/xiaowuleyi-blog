#!/usr/bin/env node
/**
 * 本地冒烟测试：npm run smoke
 *
 * 流程：初始化本地 D1（幂等）→ 写入夹具（幂等）→ 起 wrangler dev → 逐路由断言 → 收尾退出。
 * 其中「多标签文章页」是回归守卫：relatedPosts 的多标签 OR 拼接曾被误删 join，
 * 导致所有 2 个以上标签的文章 500（线上事故 2026-10，见 8be1c71）。
 *
 * 规矩：改过 SQL 拼接 / 渲染相关代码，提交前先跑这个；部署后再对线上同路由 curl 一遍。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 8799
const READY_TIMEOUT_MS = 180_000
/* 子进程统一 node 直跑底层 js 入口（wrangler 自带 bin/wrangler.js，等效 npx wrangler）：
 * spawn 'npm'/.bin 垫片在 Windows 会 ENOENT（Node 18+ 不再自动补 .cmd），
 * 配 shell:true 又会把带空格/引号的参数（--command 的 SQL）拆碎——node + js 路径两平台行为一致 */
const NODE = process.execPath
const WRANGLER_JS = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')

const results = []
let dev = null

function run(cmd, args, label) {
  return new Promise((resolve, reject) => {
    console.log(`\n▸ ${label}`)
    const p = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    p.on('close', (code) => {
      if (code === 0) {
        console.log('  ✓ 完成')
        resolve(out)
      } else {
        console.error(out.trim().split('\n').slice(-15).join('\n'))
        reject(new Error(`${label} 失败（exit ${code}）`))
      }
    })
    p.on('error', reject)
  })
}

async function startDevServer() {
  console.log(`\n▸ 启动 wrangler dev（端口 ${PORT}）`)
  dev = spawn(NODE, [WRANGLER_JS, 'dev', '--port', String(PORT), '--ip', '127.0.0.1'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  dev.stdout.on('data', (d) => (out += d))
  dev.stderr.on('data', (d) => (out += d))

  const started = Date.now()
  while (Date.now() - started < READY_TIMEOUT_MS) {
    if (dev.exitCode !== null) {
      console.error(out.trim().split('\n').slice(-15).join('\n'))
      throw new Error(`wrangler dev 提前退出（exit ${dev.exitCode}）`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(3000) })
      console.log(`  ✓ 服务已就绪（耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`)
      void res
      return
    } catch {
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  console.error(out.trim().split('\n').slice(-30).join('\n'))
  throw new Error('wrangler dev 启动超时')
}

/** 页面缓存旁路（src/pagecache.ts）：冒烟大量「写完立即匿名重读同一 URL」的断言，
 *  会撞上 5 分钟边缘缓存的旧副本。对页面与订阅源/公开 API 白名单路由的
 *  GET 自动追加 _smoke 时间戳——SSR 渲染路径与不带参数完全一致，只是绕开边缘层 */
const PAGE_BYPASS_RE = /^(\/|\/tag\/[^\/?]+|\/category\/[^\/?]+|\/post\/[^\/?]+|\/page\/[^\/?]+|\/about|\/archives|\/guestbook|\/weibo|\/links|\/search|\/rss\.xml|\/feed\.json|\/sitemap\.xml|\/api\/public\/weibo|\/api\/public\/posts)$/
function bypassUrl(url) {
  if (url.includes('?')) return url
  const q = url.indexOf('#')
  const path = q >= 0 ? url.slice(0, q) : url
  const tail = q >= 0 ? url.slice(q) : ''
  return PAGE_BYPASS_RE.test(path) ? `${path}?_smoke=${Date.now()}${tail}` : url
}

async function check(method, url, expectStatus, expectBody, opts = {}) {
  const label = `${method} ${url}${expectBody ? '（含内容断言）' : ''}${opts.notContains ? '（不含断言）' : ''}${opts.expectHeaders ? '（响应头断言）' : ''}`
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}${bypassUrl(url)}`, {
      method,
      headers: opts.headers,
      body: opts.body,
      signal: AbortSignal.timeout(15_000),
    })
    let bodyOk = true
    const text = expectBody || opts.notContains ? await res.text() : ''
    if (expectBody) {
      bodyOk = text.includes(expectBody)
      if (!bodyOk) console.error(`  ✗ ${label}：响应中未找到「${expectBody}」`)
    }
    if (bodyOk && opts.notContains) {
      bodyOk = !text.includes(opts.notContains)
      if (!bodyOk) console.error(`  ✗ ${label}：响应中不应出现「${opts.notContains}」`)
    }
    if (bodyOk && opts.expectHeaders) {
      // 响应头包含断言（public/_headers 的后台防嵌套头等）：值取 includes 口径，
      // 防 CSP 这类多指令头因追加指令而整体比对失败
      for (const [name, want] of Object.entries(opts.expectHeaders)) {
        const got = res.headers.get(name) || ''
        if (!got.toLowerCase().includes(String(want).toLowerCase())) {
          console.error(`  ✗ ${label}：响应头 ${name} 期望含「${want}」，实际「${got || '(缺失)'}」`)
          bodyOk = false
        }
      }
    }
    if (res.status !== expectStatus) {
      console.error(`  ✗ ${label}：期望 ${expectStatus}，实际 ${res.status}`)
      results.push([label, false])
      return
    }
    if (!bodyOk) {
      results.push([label, false])
      return
    }
    console.log(`  ✓ ${label}`)
    results.push([label, true])
  } catch (e) {
    console.error(`  ✗ ${label}：${e.message}`)
    results.push([label, false])
  }
}

try {
  // 与 npm run db:init:local 同义（wrangler d1 execute DB --local --file schema.sql），直跑免 npm 中转
  await run(NODE, [WRANGLER_JS, 'd1', 'execute', 'DB', '--local', '--file', 'schema.sql'], '初始化本地 D1（幂等）')
  await run(
    NODE,
    [WRANGLER_JS, 'd1', 'execute', 'DB', '--local', '--file', 'scripts/smoke.fixtures.sql'],
    '写入冒烟夹具（幂等）'
  )
  await startDevServer()

  console.log('\n▸ 页面缓存端到端（src/pagecache.ts）')
  const probeBase = `http://127.0.0.1:${PORT}`
  /** 同 URL 连打两次：第一次回源填充（waitUntil 回填），第二次断言 X-Page-Cache 头。
   *  expectHeader=null 断言「不进缓存键、两次都回源」（未知参数旁路） */
  const cacheProbe = async (path, expectHeader) => {
    const label = `缓存探针 ${path} → 第二次 X-Page-Cache: ${expectHeader ?? '（无，回源旁路）'}`
    try {
      await fetch(`${probeBase}${path}`, { signal: AbortSignal.timeout(15_000) })
      await new Promise((r) => setTimeout(r, 300))
      const res = await fetch(`${probeBase}${path}`, { signal: AbortSignal.timeout(15_000) })
      const got = res.headers.get('x-page-cache') ?? null
      if (got !== expectHeader) {
        console.error(`  ✗ ${label}：实际 ${got}`)
        results.push([label, false])
        return
      }
      console.log(`  ✓ ${label}`)
      results.push([label, true])
    } catch (e) {
      console.error(`  ✗ ${label}：${e.message}`)
      results.push([label, false])
    }
  }
  await cacheProbe('/archives', 'hit') // 公开页：第二次命中边缘层
  await cacheProbe('/api/public/weibo?limit=5', 'hit') // 公开只读 API 同口径
  await cacheProbe('/rss.xml', 'hit') // 订阅源同口径（爬虫订阅器高频）
  await cacheProbe('/weibo?_smoke=probe', null) // 未知参数不进缓存键：两次都回源

  console.log('\n▸ 路由断言')
  await check('GET', '/', 200)
  // 页脚站点名片：全站页脚渲染（统计由 cron 夜更 + 冷启动播种）
  await check('GET', '/', 200, 'fc-name')
  // 回归守卫：多标签文章（relatedPosts OR 拼接）与无标签文章（兜底查询）都必须 200
  await check('GET', '/post/smoke-multi-tag', 200, '冒烟测试：多标签文章')
  await check('GET', '/post/smoke-no-tag', 200)
  // 上一篇/下一篇：夹具 ≥2 篇已发布文章，文章页必有相邻导航
  await check('GET', '/post/smoke-multi-tag', 200, 'pn-nav')
  // 标题锚点：headingAnchors 给 h2/h3 注入 toc-N id（wechat 主题目录卡与 site.js hover ¶ 同源）
  await check('GET', '/post/smoke-multi-tag', 200, 'id="toc-')
  // 结构化数据（roadmap A3）：文章页必须输出 schema.org JSON-LD
  await check('GET', '/post/smoke-multi-tag', 200, 'application/ld+json')
  await check('GET', `/tag/${encodeURIComponent('冒烟测试')}`, 200, 'smoke-multi-tag')
  await check('GET', '/archives', 200)
  // 创作热力图：归档页渲染年历网格（夹具与运行期创建的文章均落过去一年）
  await check('GET', '/archives', 200, 'hm-grid')
  await check('GET', '/weibo', 200)
  // 前台微博卡管理（roadmap：管理员前台管理随手记）：访客 HTML 里不得出现管理按钮
  await check('GET', '/weibo', 200, undefined, { notContains: 'data-wb-admin' })
  await check('GET', '/api/admin/weibo/990101', 401)
  // 回归守卫：?wb= 深链定位——历史上的今天/首页入口卡/TG 通知链到 /weibo?wb=x#wb-x，
  // 服务端必须把目标微博所在页渲染出来（17 条夹具中 990101 最老，落在第 2 页）；无效 id 回退第 1 页
  await check('GET', '/weibo?wb=990101', 200, '微博定位目标')
  await check('GET', '/weibo?wb=999999999', 200)
  await check('GET', '/links', 200)
  await check('GET', '/guestbook', 200)
  await check('GET', '/about', 200)
  await check('GET', '/search?q=smoke', 200)
  // FTS5 全文搜索（roadmap B4）：「多标签」≥3 字走 posts_fts（workerd 的 SQLite 必须真支持
  // FTS5 trigram，这条守着 D1 兼容性）；「定位目标」走 weibo_fts 且渲染微博结果区
  await check('GET', `/search?q=${encodeURIComponent('多标签')}`, 200, 'smoke-multi-tag')
  await check('GET', `/search?q=${encodeURIComponent('定位目标')}`, 200, 'wb-home-feed')
  // 2 字短词退回 LIKE 老路：新旧两条路都必须能搜到
  await check('GET', `/search?q=${encodeURIComponent('冒烟')}`, 200, 'smoke-multi-tag')
  // 搜索强化（2026-11）：命中词高亮（class="srch-hl" 只出现在真标记里，样式表里是 mark.srch-hl）、
  // 排序切换两档、分页不炸、联想端点出 JSON
  await check('GET', `/search?q=${encodeURIComponent('多标签')}`, 200, 'class="srch-hl"')
  await check('GET', `/search?q=${encodeURIComponent('多标签')}&sort=time`, 200, 'aria-label="搜索结果排序"')
  await check('GET', `/search?q=${encodeURIComponent('多标签')}&page=2`, 200)
  await check('GET', `/api/public/search-suggest?q=${encodeURIComponent('多标签')}`, 200, '"items"')
  await check('GET', '/api/public/search-suggest?q=', 200, '"items":[]')
  await check('GET', '/rss.xml', 200)
  // JSON Feed 1.1（C12）：机器可读订阅格式，与 RSS 同一份防泄漏口径
  await check('GET', '/feed.json', 200, '"version":"https://jsonfeed.org/version/1.1"')
  await check('GET', '/feed.json', 200, '"home_page_url"')
  // RSS 订阅别名（src/index.ts RSS_ALIASES）：常用盲猜路径必须与规范地址同内容，断言代表样本
  await check('GET', '/feed', 200, '<?xml')
  await check('GET', '/feed/', 200, '<?xml')
  await check('GET', '/atom.xml', 200, '<?xml')
  await check('GET', '/index.xml', 200, '<?xml')
  await check('GET', '/feeds/posts/default', 200, '<?xml')
  // WordPress 风格 ?feed=rss2：302 到 /rss.xml（fetch 默认跟随，断言最终拿到订阅内容）
  await check('GET', '/?feed=rss2', 200, '<?xml')
  await check('GET', '/sitemap.xml', 200)
  // 分享卡图：内置默认卡必须能被社交平台抓到，页面必须输出 og:image / twitter:card（og:image 绝不缺位）
  await check('GET', '/og-default.png', 200)
  await check('GET', '/', 200, 'twitter:card')
  await check('GET', '/', 200, 'og:image')
  // 后台防嵌套响应头（public/_headers）：XFO 与 CSP frame-ancestors 双写——meta CSP 装不下
  // frame-ancestors，只能在响应头层；冒烟同时守「_headers 在 wrangler dev 下确实生效」
  await check('GET', '/admin/', 200, undefined, {
    expectHeaders: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
  })
  await check('GET', '/_headers', 404) // 配置文件本身不对外服务（与 Cloudflare 行为一致）
  // 皮肤/插件市场：编辑器插件清单与市场目录是后台「插件 / 皮肤」页的数据源，必须可访问且是合法 JSON
  await check('GET', '/plugins/manifest.json', 200, 'hello-sign')
  await check('GET', '/market/catalog.json', 200, 'plugins')
  await check('GET', '/post/no-such-post-should-404', 404)
  // 访客统计：公开打点 200、后台聚合接口未登录必须 401（在 /admin/* 鉴权保护之下）
  await check('POST', '/api/public/track', 200, 'ok', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p: '/post/smoke-multi-tag', r: 'https://www.google.com/', v: 'smoke-visitor-1', t: '冒烟测试' }),
  })
  await check('GET', '/api/admin/visits', 401)
  // 数据导出（roadmap A1）：登录中间件保护之下，未登录必须 401
  await check('GET', '/api/admin/export/markdown', 401)
  await check('GET', '/api/admin/export/wxr', 401)
  // 服务端插件（roadmap A5）：列表接口同样在鉴权保护之下
  await check('GET', '/api/admin/server-plugins', 401)
  // 回收站（软删除）：管理接口在鉴权保护之下
  await check('GET', '/api/admin/trash', 401)

  // 回归守卫：打点真的落进了 visit_log（waitUntil 异步写，稍等一拍再用 d1 查）——
  // 防止「接口 200 但 INSERT 静默失败」的假绿
  await new Promise((r) => setTimeout(r, 1500))
  try {
    // Windows 抖动兜底：wrangler 子进程偶发崩溃（exit 0xC0000409 / 0x80000003），最多重试两次
    const d1Query = () =>
      run(
        NODE,
        [
          WRANGLER_JS, 'd1', 'execute', 'DB', '--local', '--json', '--command',
          "SELECT COUNT(*) AS n FROM visit_log WHERE vid = 'smoke-visitor-1'",
        ],
        '校验打点已落库（visit_log）'
      )
    let out
    try {
      try {
        out = await d1Query()
      } catch {
        await new Promise((r) => setTimeout(r, 2000))
        out = await d1Query()
      }
    } catch {
      await new Promise((r) => setTimeout(r, 4000))
      out = await d1Query()
    }
    if (/"n"\s*:\s*[1-9]/.test(out)) {
      console.log('  ✓ visit_log 已收到打点记录')
      results.push(['visit_log 落库校验', true])
    } else {
      console.error('  ✗ visit_log 未查到 smoke 打点记录')
      results.push(['visit_log 落库校验', false])
    }
  } catch (e) {
    console.error(`  ✗ visit_log 落库校验：${e.message}`)
    results.push(['visit_log 落库校验', false])
  }

  // ── 一键闭站（设置 → 站点状态）：完整链路——登录 → 开关 → 断言 → 恢复 ──
  // 闭站必须拦得住公开页面 / RSS / 公开写入 API，同时放行后台与登录（不然自己被锁在门外）
  console.log('\n▸ 一键闭站链路')
  const BASE = `http://127.0.0.1:${PORT}`
  const raw = (method, path, opts = {}) =>
    fetch(`${BASE}${path}`, { method, signal: AbortSignal.timeout(15_000), ...opts })

  const loginRes = await raw('POST', '/api/auth/login', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'smokeadmin', password: 'smoke-pass-12345' }),
  })
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0]
  results.push([
    '闭站链路：登录夹具管理员',
    loginRes.status === 200 && cookie.startsWith('bloghao_session='),
  ])
  console.log(`  ${loginRes.status === 200 && cookie.startsWith('bloghao_session=') ? '✓' : '✗'} 闭站链路：登录夹具管理员（status ${loginRes.status}）`)

  // ── 上传体积预检链路（2026-10-13 修复回归）──
  // 真 bug：预检的豁免路径写成 '/admin/upload'，而实际路径是 /api/admin/upload（api 挂在 /api 下），
  // 永不匹配 → 上传端点一直按 2MB 普通限额预检：超过 2MB 的视频 / 大图 / 开放接口配图直接 413，
  // 前端只看到「上传失败」。此前没有 >2MB 请求体的用例，所以一路潜伏到线上（站长 20MB 视频失败暴露）。
  console.log('\n▸ 上传体积预检链路')
  {
    const upCookie = { headers: { Cookie: cookie } }
    // 3MB 合成 mp4：服务端只认文件魔数（前 4 字节长度 + 'ftyp' + 'isom' 主品牌 + 兼容品牌）
    const mp4 = new Uint8Array(3 * 1024 * 1024)
    mp4.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 8])
    const fd = new FormData()
    fd.append('file', new File([mp4], 'smoke-3mb.mp4', { type: 'video/mp4' }))
    const upRes = await raw('POST', '/api/admin/upload', { ...upCookie, body: fd })
    const upBody = await upRes.json().catch(() => null)
    const passOk = upRes.status === 200 && !!(upBody && upBody.url)
    results.push(['上传预检：3MB mp4 放行（>2MB 不再 413）', passOk])
    console.log(`  ${passOk ? '✓' : '✗'} 上传预检：3MB mp4 放行（status ${upRes.status}）`)
    if (upBody && upBody.key) await raw('DELETE', `/api/admin/uploads?key=${encodeURIComponent(upBody.key)}`, upCookie)

    // 超限仍要被拦下（豁免路径修好不能顺手把上限也放宽了）
    const huge = new Uint8Array(31 * 1024 * 1024)
    huge.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
    const fd2 = new FormData()
    fd2.append('file', new File([huge], 'smoke-31mb.mp4', { type: 'video/mp4' }))
    const overRes = await raw('POST', '/api/admin/upload', { ...upCookie, body: fd2 })
    const overOk = overRes.status === 413
    results.push(['上传预检：31MB 仍被拒（413）', overOk])
    console.log(`  ${overOk ? '✓' : '✗'} 上传预检：31MB 仍被拒（status ${overRes.status}）`)
  }

  const putSettings = (patch) =>
    raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(patch),
    })
  const closeRes = await putSettings({ siteClosed: '1', siteGrayscale: '1' })
  results.push(['闭站链路：开启闭站+灰度', closeRes.status === 200])
  console.log(`  ${closeRes.status === 200 ? '✓' : '✗'} 闭站链路：开启闭站+灰度（status ${closeRes.status}）`)

  // 匿名访客：公开页面 / RSS / sitemap / 公开写入 API 全部 503
  await check('GET', '/', 503, '站点暂时关闭')
  await check('GET', '/post/smoke-multi-tag', 503)
  await check('GET', '/rss.xml', 503)
  await check('GET', '/feed.json', 503) // JSON Feed 同口径：闭站连订阅面一起关
  await check('GET', '/feed', 503) // 订阅别名路径同样进闭站拦截（与规范地址同中间件链）
  await check('GET', '/sitemap.xml', 503)
  await check('POST', '/api/public/track', 503, '站点已关闭', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ p: '/x', r: '', v: 'smoke-closed-1', t: '' }),
  })
  // 503 + Retry-After：搜索引擎据此暂时保留收录
  const closedHome = await raw('GET', bypassUrl('/'))
  const retryAfterOk = closedHome.status === 503 && closedHome.headers.get('retry-after') === '3600'
  results.push(['闭站链路：503 + Retry-After', retryAfterOk])
  console.log(`  ${retryAfterOk ? '✓' : '✗'} 闭站链路：503 + Retry-After（retry-after: ${closedHome.headers.get('retry-after')}）`)

  // 白名单：后台 SPA、登录、健康检查、主题元数据、图床都活着（不然自己被锁在门外）
  await check('GET', '/admin/', 200)
  await check('GET', '/api/auth/state', 200)
  await check('GET', '/api/health', 200)
  await check('GET', '/api/meta/themes', 200)
  await check('GET', '/images/u/smoke-none.jpg', 404) // 404（R2 查无此图）而非 503 = 图床路由已放行
  await check('GET', '/api/admin/visits', 200, undefined, { headers: { Cookie: cookie } })
  // 系统状态卡（B12）：/admin/stats 必须带备份状态与各表行数字段
  await check('GET', '/api/admin/stats', 200, '"backup"', { headers: { Cookie: cookie } })
  await check('GET', '/api/admin/stats', 200, '"weibo"', { headers: { Cookie: cookie } })
  // 已登录管理员：闭站期间仍可全站预览，且灰度样式随页面输出（两个开关一次验到）
  await check('GET', '/', 200, 'html{filter:grayscale(100%)}', { headers: { Cookie: cookie } })

  // 恢复：关站后匿名访客应重新看到正常站点，灰度也撤掉
  const reopenRes = await putSettings({ siteClosed: '0', siteGrayscale: '0' })
  results.push(['闭站链路：恢复访问', reopenRes.status === 200])
  console.log(`  ${reopenRes.status === 200 ? '✓' : '✗'} 闭站链路：恢复访问（status ${reopenRes.status}）`)
  await check('GET', '/', 200)
  const reopenedHome = await raw('GET', '/', { headers: { Cookie: cookie } })
  const reopenedText = await reopenedHome.text()
  const grayscaleOff = reopenedHome.status === 200 && !reopenedText.includes('grayscale')
  results.push(['闭站链路：灰度已随恢复撤下', grayscaleOff])
  console.log(`  ${grayscaleOff ? '✓' : '✗'} 闭站链路：灰度已随恢复撤下`)

  // ── 新手引导记账位链路（概览页清单卡，db.ts onboarding 两键）──
  // 本地库不经 /api/auth/setup（夹具直灌），「首装播种」断言在 docker-poc/smoke.sh 的真实首装段；
  // 这里验证 Workers 形态下 GET 键在场（DEFAULT_SETTINGS 兜底）与 PUT 布尔归一化两口
  console.log('\n▸ 新手引导记账位链路')
  const obGet = await raw('GET', '/api/admin/settings', { headers: { Cookie: cookie } })
  const obKeyOk = obGet.status === 200 && (await obGet.text()).includes('"onboarding":"')
  results.push(['引导记账位：GET settings 键在场', obKeyOk])
  console.log(`  ${obKeyOk ? '✓' : '✗'} 引导记账位：GET settings 键在场`)
  const obOff = await putSettings({ onboarding: '0' })
  const obOffOk = obOff.status === 200 && (await obOff.text()).includes('"onboarding":"0"')
  results.push(['引导记账位：PUT 置 0 回显（跳过/完成口）', obOffOk])
  console.log(`  ${obOffOk ? '✓' : '✗'} 引导记账位：PUT 置 0 回显（status ${obOff.status}）`)
  const obOn = await putSettings({ onboarding: 'true', onboardingManual: '1' })
  const obOnText = await obOn.text()
  const obOnOk = obOn.status === 200 && obOnText.includes('"onboarding":"1"') && obOnText.includes('"onboardingManual":"1"')
  results.push(['引导记账位：PUT \'true\' 归一化为 1 + 手册键', obOnOk])
  console.log(`  ${obOnOk ? '✓' : '✗'} 引导记账位：PUT 'true' 归一化 + 手册键（status ${obOn.status}）`)
  const obManualOff = await putSettings({ onboardingManual: '0' })
  results.push(['引导记账位：手册键复位', obManualOff.status === 200])
  console.log(`  ${obManualOff.status === 200 ? '✓' : '✗'} 引导记账位：手册键复位`)

  // ── 内容可见范围链路（文章 / 微博分键，api.ts 设置 PUT 白名单）──
  // 纯函数口径（脏值降级、旧键回落）由 tests/list-range.test.ts 守；这里只验 API 接线：
  // 两个键能存能回显、旧单键被清空、脏值整体 400、复位后回 ''
  console.log('\n▸ 内容可见范围链路')
  const vrSet = await putSettings({ contentVisibleRangePosts: '3d', contentVisibleRangeWeibo: '1m' })
  const vrSetBody = await vrSet.json().catch(() => null)
  const vrSetOk =
    vrSet.status === 200 &&
    vrSetBody?.settings?.contentVisibleRangePosts === '3d' &&
    vrSetBody?.settings?.contentVisibleRangeWeibo === '1m' &&
    vrSetBody?.settings?.contentVisibleRange === ''
  results.push(['可见范围：文章 / 微博分键保存并回显 + 旧键清空', vrSetOk])
  console.log(`  ${vrSetOk ? '✓' : '✗'} 可见范围：分键保存回显 + 旧键清空（status ${vrSet.status}）`)

  const vrBadRange = await putSettings({ contentVisibleRangePosts: '10y' })
  const vrBadOk = vrBadRange.status === 400
  results.push(['可见范围：脏档位整体 400（不静默降级）', vrBadOk])
  console.log(`  ${vrBadOk ? '✓' : '✗'} 可见范围：脏档位 400（${vrBadRange.status}）`)

  const vrOff = await putSettings({ contentVisibleRangePosts: '', contentVisibleRangeWeibo: '' })
  const vrOffBody = await vrOff.json().catch(() => null)
  const vrOffOk =
    vrOff.status === 200 &&
    vrOffBody?.settings?.contentVisibleRangePosts === '' &&
    vrOffBody?.settings?.contentVisibleRangeWeibo === ''
  results.push(['可见范围：复位为全部可见', vrOffOk])
  console.log(`  ${vrOffOk ? '✓' : '✗'} 可见范围：复位（status ${vrOff.status}）`)

  // ── 微博前台管理链路（登录管理员在 /weibo 页直接编辑/置顶/删除随手记）──
  // 全程用临时数据（新建→置顶→编辑→删除），不碰夹具，可重复运行
  console.log('\n▸ 微博前台管理链路')
  const adminWeiboPage = await raw('GET', '/weibo', { headers: { Cookie: cookie } })
  const adminBtnOk = adminWeiboPage.status === 200 && (await adminWeiboPage.text()).includes('data-wb-admin')
  results.push(['微博管理：登录后 /weibo 渲染管理按钮', adminBtnOk])
  console.log(`  ${adminBtnOk ? '✓' : '✗'} 微博管理：登录后 /weibo 渲染管理按钮`)

  const wbCreate = await raw('POST', '/api/admin/weibo', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ content: '冒烟管理链路临时微博 #冒烟话题#', status: 'published' }),
  })
  const wbCreated = await wbCreate.json().catch(() => null)
  const wbId = wbCreated && wbCreated.weibo && wbCreated.weibo.id
  results.push(['微博管理：发布临时微博', wbCreate.status === 200 && !!wbId])
  console.log(`  ${wbCreate.status === 200 && !!wbId ? '✓' : '✗'} 微博管理：发布临时微博（id ${wbId}）`)

  if (wbId) {
    const wbCookie = { headers: { Cookie: cookie } }
    // 链接卡：正文第一个外链的 OG 摘要（写时抓、渲染零出网）。软断言——抓不到是合法结果
    // （对方挡爬虫就退化成普通链接），只有「抓到了却没出卡」才算失败
    const lcCreate = await raw('POST', '/api/admin/weibo', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟链接卡临时微博 https://example.com', status: 'published' }),
    })
    const lcJson = await lcCreate.json().catch(() => null)
    const lcId = lcJson && lcJson.weibo && lcJson.weibo.id
    const lcLink = lcJson && lcJson.weibo ? String(lcJson.weibo.link || '') : ''
    let lcOk = lcCreate.status === 200 && typeof lcLink === 'string'
    if (lcOk && lcLink.includes('"title"')) {
      const lcPage = await raw('GET', `/weibo?wb=${lcId}&_smoke=lc${Date.now()}`, wbCookie)
      const lcHtml = await lcPage.text()
      lcOk = lcPage.status === 200 && lcHtml.includes('wb-lc')
    }
    results.push(['微博链接卡：首个外链抓到摘要后渲染成卡', lcOk])
    console.log(`  ${lcOk ? '✓' : '✗'} 微博链接卡：首个外链抓到摘要后渲染成卡（link=${lcLink ? '有摘要' : '无/抓不到'}）`)
    if (lcId) await raw('DELETE', `/api/admin/weibo/${lcId}`, wbCookie)
    // 单条取原稿：前台「编辑」的数据源（正文必须是未转义原文）
    await check('GET', `/api/admin/weibo/${wbId}`, 200, '冒烟管理链路临时微博', wbCookie)
    // 置顶 → 深链页渲染置顶卡 → 取消置顶
    const pinOn = await raw('POST', `/api/admin/weibo/${wbId}/pin`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ pinned: true }),
    })
    results.push(['微博管理：置顶', pinOn.status === 200])
    console.log(`  ${pinOn.status === 200 ? '✓' : '✗'} 微博管理：置顶`)
    await check('GET', `/weibo?wb=${wbId}`, 200, 'is-pinned', wbCookie)
    const pinOff = await raw('POST', `/api/admin/weibo/${wbId}/pin`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ pinned: false }),
    })
    results.push(['微博管理：取消置顶', pinOff.status === 200])
    console.log(`  ${pinOff.status === 200 ? '✓' : '✗'} 微博管理：取消置顶`)
    // 编辑（PUT 全量更新，前台编辑保存同款请求体）→ 单条与前台页都应看到新文本
    const wbEdit = await raw('PUT', `/api/admin/weibo/${wbId}`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟管理链路已编辑 #冒烟话题#', images: [], status: 'published' }),
    })
    results.push(['微博管理：编辑保存', wbEdit.status === 200])
    console.log(`  ${wbEdit.status === 200 ? '✓' : '✗'} 微博管理：编辑保存`)
    await check('GET', `/api/admin/weibo/${wbId}`, 200, '冒烟管理链路已编辑', wbCookie)
    await check('GET', `/weibo?wb=${wbId}`, 200, '冒烟管理链路已编辑', wbCookie)

    // 微博视频（B19）：一条微博最多 1 个视频，url / poster 过 scheme 白名单，缺键即保留
    const vidUrl = '/images/u/smoke/smoke-video.mp4'
    const wbVid = await raw('PUT', `/api/admin/weibo/${wbId}`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        content: '冒烟视频微博 #冒烟话题#',
        images: [],
        video: { url: vidUrl, poster: '', w: 640, h: 360 },
        status: 'published',
      }),
    })
    const wbVidBody = await wbVid.json().catch(() => null)
    const vidSaved = !!(wbVidBody && wbVidBody.weibo && wbVidBody.weibo.videoView && wbVidBody.weibo.videoView.url === vidUrl)
    results.push(['微博视频：带 video 保存', wbVid.status === 200 && vidSaved])
    console.log(`  ${wbVid.status === 200 && vidSaved ? '✓' : '✗'} 微博视频：带 video 保存`)
    // 前台卡片：播放器 + 按原始宽高写的占位比例（断言数据而不是类名——类名在主题 CSS 里恒在）
    await check('GET', `/weibo?wb=${wbId}`, 200, `src="${vidUrl}"`, wbCookie)
    await check('GET', `/weibo?wb=${wbId}`, 200, 'aspect-ratio:640/360', wbCookie)

    // 缺键即保留：后台列表「发布/下架」与前台老编辑器只发 content+images+status，视频不能被静默清掉
    const wbKeep = await raw('PUT', `/api/admin/weibo/${wbId}`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟视频微博 · 缺键保留 #冒烟话题#', images: [], status: 'published' }),
    })
    const wbKeepBody = await wbKeep.json().catch(() => null)
    const kept = !!(wbKeepBody && wbKeepBody.weibo && wbKeepBody.weibo.videoView && wbKeepBody.weibo.videoView.url === vidUrl)
    results.push(['微博视频：PUT 缺 video 键 = 保留原视频', wbKeep.status === 200 && kept])
    console.log(`  ${wbKeep.status === 200 && kept ? '✓' : '✗'} 微博视频：PUT 缺 video 键 = 保留原视频`)
    await check('GET', `/weibo?wb=${wbId}`, 200, `src="${vidUrl}"`, wbCookie)

    // 显式 null = 清除
    const wbClear = await raw('PUT', `/api/admin/weibo/${wbId}`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟视频微博 · 已清除 #冒烟话题#', images: [], video: null, status: 'published' }),
    })
    const wbClearBody = await wbClear.json().catch(() => null)
    const cleared = !!(wbClearBody && wbClearBody.weibo && wbClearBody.weibo.videoView === null)
    results.push(['微博视频：显式 null = 清除', wbClear.status === 200 && cleared])
    console.log(`  ${wbClear.status === 200 && cleared ? '✓' : '✗'} 微博视频：显式 null = 清除`)
    await check('GET', `/weibo?wb=${wbId}`, 200, undefined, { notContains: `src="${vidUrl}"`, headers: { Cookie: cookie } })
    // 删除 → 单条 404、深链定位失效但页面仍 200
    const wbDel = await raw('DELETE', `/api/admin/weibo/${wbId}`, wbCookie)
    results.push(['微博管理：删除', wbDel.status === 200])
    console.log(`  ${wbDel.status === 200 ? '✓' : '✗'} 微博管理：删除`)
    await check('GET', `/api/admin/weibo/${wbId}`, 404, undefined, wbCookie)
    await check('GET', `/weibo?wb=${wbId}`, 200)
  }

  // ── 微博阅读量（前端曝光埋点上报，服务端只做限流 + 可见性过滤）──
  // 关键不在数字本身，而在「谁允许被计数」：草稿 / 回收站 / 窗口外一条都不许加；
  // 站长自己登录着上报也不算（后台自查不该把公开数字顶上去）
  console.log('\n▸ 微博阅读量上报')
  {
    const mk = await raw('POST', '/api/admin/weibo', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟阅读量临时微博', status: 'published' }),
    })
    const mkBody = await mk.json().catch(() => null)
    const vid = mkBody && mkBody.weibo && mkBody.weibo.id
    results.push(['微博阅读量：建临时微博', mk.status === 200 && !!vid])
    console.log(`  ${mk.status === 200 && !!vid ? '✓' : '✗'} 微博阅读量：建临时微博（id ${vid}）`)
    if (vid) {
      const viewsOf = async () => {
        const r = await raw('GET', `/api/admin/weibo/${vid}`, { headers: { Cookie: cookie } })
        const d = await r.json().catch(() => null)
        return d && d.weibo ? Number(d.weibo.views || 0) : -1
      }
      // 重复 id + 不存在的 id：一次请求只该加 1（服务端去重，且按 id 命中已发布行）
      const r1 = await raw('POST', '/api/public/weibo/views', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [vid, vid, 999999999, 'abc'] }),
      })
      const v1 = await viewsOf()
      results.push(['微博阅读量：游客上报去重累加 = 1', r1.status === 200 && v1 === 1])
      console.log(`  ${r1.status === 200 && v1 === 1 ? '✓' : '✗'} 微博阅读量：游客上报去重累加 = 1（views=${v1}）`)

      // 站长自己登录着上报：服务端直接跳过，数字不动
      const r2 = await raw('POST', '/api/public/weibo/views', {
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ ids: [vid] }),
      })
      const v2 = await viewsOf()
      results.push(['微博阅读量：登录站长上报不计数', r2.status === 200 && v2 === 1])
      console.log(`  ${r2.status === 200 && v2 === 1 ? '✓' : '✗'} 微博阅读量：登录站长上报不计数（views=${v2}）`)

      // 前台卡片：阅读量是纯文本胶囊（span.wb-views），不是按钮
      const pageHtml = await raw('GET', `/weibo?wb=${vid}`, { headers: { Cookie: cookie } })
      const pageText = await pageHtml.text()
      const hasViews = pageText.includes('class="wb-action wb-views"')
      results.push(['微博阅读量：卡片底栏渲染阅读量', pageHtml.status === 200 && hasViews])
      console.log(`  ${pageHtml.status === 200 && hasViews ? '✓' : '✗'} 微博阅读量：卡片底栏渲染阅读量`)

      // 下架成草稿后上报无效（与点赞/评论同口径：非公开内容不进计数）
      await raw('PUT', `/api/admin/weibo/${vid}`, {
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ content: '冒烟阅读量临时微博', status: 'draft' }),
      })
      await raw('POST', '/api/public/weibo/views', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [vid] }),
      })
      const v3 = await viewsOf()
      results.push(['微博阅读量：草稿不计数', v3 === 1])
      console.log(`  ${v3 === 1 ? '✓' : '✗'} 微博阅读量：草稿不计数（views=${v3}）`)

      await raw('DELETE', `/api/admin/weibo/${vid}`, { headers: { Cookie: cookie } })
    }
  }

  // ── 文章列表「发布/下架」守卫（2026-10 安全复查 P0 回归）：PUT 缺键即保留 ──
  // 列表页状态切换只发 {status}，服务端必须保留正文/标签/分类——曾经整包 {...post}
  // 提交（列表项无 content 键）导致正文标签分类被清空且假成功
  console.log('[B22] 旧 slug 301')
  {
    // 建一篇 slug=a 的已发布文 → PUT 改 slug=b → 旧地址必须 301 到新地址；软删进回收站后旧地址必须 404
    const c1 = await raw('POST', '/api/admin/posts', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '冒烟：旧 slug 301', slug: 'smoke-oldslug-a', content: '<p>正文</p>', status: 'published' }),
    })
    const j1 = await c1.json().catch(() => null)
    const id1 = j1 && j1.post && j1.post.id
    // 断言用响应里的真实 slug（uniqueSlug 可能为撞名加序号，与库残留状态解耦）
    const realA = j1 && j1.post && j1.post.slug
    let renamed = false
    if (id1 && realA) {
      const put = await raw('PUT', `/api/admin/posts/${id1}`, {
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ slug: 'smoke-oldslug-b' }),
      })
      const j2 = await put.json().catch(() => null)
      const realB = j2 && j2.post && j2.post.slug
      renamed = put.status === 200 && !!realB
      const old301 = await fetch(`${BASE}/post/${realA}`, { redirect: 'manual', headers: { Cookie: cookie }, signal: AbortSignal.timeout(15_000) })
      const loc = old301.headers.get('location') || ''
      results.push(['旧 slug 301：改名后旧地址 301 到新地址', old301.status === 301 && loc.endsWith(`/post/${realB}`)])
      console.log(`  ${old301.status === 301 && loc.endsWith(`/post/${realB}`) ? 'Y' : 'X'} 旧 slug 301（status ${old301.status} loc ${loc}）`)
      const new200 = await raw('GET', `/post/${realB}`)
      results.push(['旧 slug 301：新地址 200', new200.status === 200])
      await raw('DELETE', `/api/admin/posts/${id1}`, { headers: { Cookie: cookie } })
      const gone404 = await fetch(`${BASE}/post/${realA}`, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
      results.push(['旧 slug 301：回收站后旧地址 404', gone404.status === 404])
      console.log(`  ${gone404.status === 404 ? 'Y' : 'X'} 旧 slug 301：回收站后 404（status ${gone404.status}）`)
    }
    if (!renamed) {
      results.push(['旧 slug 301：改名后旧地址 301 到新地址', false])
      console.log('  X 旧 slug 301：建文/改名失败，链路未跑')
    }
  }

  console.log('\n▸ 文章状态切换保留正文')
  const pCreate = await raw('POST', '/api/admin/posts', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      title: '冒烟：状态切换守卫',
      content: '<p>守卫正文不能被清掉</p>',
      tags: ['冒烟守卫'],
      status: 'draft',
    }),
  })
  const pCreated = await pCreate.json().catch(() => null)
  const pId = pCreated && pCreated.post && pCreated.post.id
  results.push(['状态切换：建临时草稿', pCreate.status === 200 && !!pId])
  console.log(`  ${pCreate.status === 200 && !!pId ? '✓' : '✗'} 状态切换：建临时草稿（id ${pId}）`)
  if (pId) {
    const pCookie = { headers: { Cookie: cookie } }
    // 只发 {status}（列表页 toggle 的真实载荷形态），随后逐项核对内容未丢
    const toggle = await raw('PUT', `/api/admin/posts/${pId}`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'published' }),
    })
    results.push(['状态切换：只发 status 的 PUT', toggle.status === 200])
    console.log(`  ${toggle.status === 200 ? '✓' : '✗'} 状态切换：只发 status 的 PUT`)
    await check('GET', `/api/admin/posts/${pId}`, 200, '守卫正文不能被清掉', pCookie)
    await check('GET', `/api/admin/posts/${pId}`, 200, '冒烟守卫', pCookie)
    // SETTING 回显打码：写入真实 Token 后，保存/读取的回显都必须是打码形态而非明文
    const seedToken = await raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ telegramBotToken: 'smoke-secret-12345' }),
    })
    const seededBody = await seedToken.json().catch(() => null)
    const seedMaskOk =
      seedToken.status === 200 && seededBody?.settings?.telegramBotToken === '••••••••'
    results.push(['状态切换：settings 保存后密钥打码回显', seedMaskOk])
    console.log(`  ${seedMaskOk ? '✓' : '✗'} 状态切换：settings 保存后密钥打码回显`)
    // 打码占位符整表提交 = 保持原值（前端整表提交不会被占位符写坏库）
    const reSave = await raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ telegramBotToken: '••••••••', footerText: '冒烟临时页脚' }),
    })
    const reSaved = await reSave.json().catch(() => null)
    const reMaskOk = reSave.status === 200 && reSaved?.settings?.telegramBotToken === '••••••••'
    results.push(['状态切换：打码占位符提交不覆盖真实值', reMaskOk])
    console.log(`  ${reMaskOk ? '✓' : '✗'} 状态切换：打码占位符提交不覆盖真实值`)
    await raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ telegramBotToken: '', footerText: '由 博客号 驱动 · 住在 Cloudflare 上' }),
    })
    const cleanup = await raw('DELETE', `/api/admin/posts/${pId}`, pCookie)
    results.push(['状态切换：清理临时文章', cleanup.status === 200])
    console.log(`  ${cleanup.status === 200 ? '✓' : '✗'} 状态切换：清理临时文章`)
  }

  // ── 前台删评论链路（2026-10-14）──
  // 管理员在前台（文章 / 留言板 / 微博评论区）直接删评论：SSR 出 data-cmt-del 键，写操作复用
  // /api/admin/comments/:id（会话鉴权、连带楼中楼、不可恢复——评论没有回收站）。
  // 三个断言：管理员页有键 / **访客页不得有键**（越权面）/ 删完前台随即不可见。
  console.log('\n▸ 前台删评论链路')
  {
    const dMark = `冒烟前台待删评论 ${Date.now()}`
    await raw('POST', '/api/public/comments', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slug: 'smoke-multi-tag', content: dMark, nickname: '作者' }),
    })
    const adminPage = await raw('GET', '/post/smoke-multi-tag', { headers: { Cookie: cookie } })
    const adminHtml = await adminPage.text()
    const anonPage = await raw('GET', bypassUrl('/post/smoke-multi-tag'))
    const anonHtml = await anonPage.text()

    const adminHasBtn = adminHtml.includes(dMark) && adminHtml.includes('data-cmt-del')
    results.push(['前台删评论：管理员页带 data-cmt-del 键', adminHasBtn])
    console.log(`  ${adminHasBtn ? '✓' : '✗'} 前台删评论：管理员页带 data-cmt-del 键`)

    const anonLeak = anonHtml.includes('data-cmt-del') || anonHtml.includes('data-reply')
    results.push(['前台删评论：访客页不含管理键（越权面）', !anonLeak])
    console.log(`  ${!anonLeak ? '✓' : '✗'} 前台删评论：访客页不含管理键（越权面）`)

    // 从管理员页里取这条评论的 id：内容是 li#cmt-<id> → head（含按钮）→ body（正文），
    // 所以离标记文本最近的上一个 data-cmt-del 就是它
    const at = adminHtml.indexOf(dMark)
    const near = at > 0 ? adminHtml.slice(Math.max(0, at - 3000), at) : ''
    const ids = [...near.matchAll(/data-cmt-del="(\d+)"/g)]
    const delId = ids.length ? ids[ids.length - 1][1] : ''
    results.push(['前台删评论：能从页面拿到待删 id', !!delId])
    console.log(`  ${delId ? '✓' : '✗'} 前台删评论：能从页面拿到待删 id（${delId || '未取到'}）`)

    if (delId) {
      const delRes = await raw('DELETE', `/api/admin/comments/${delId}`, { headers: { Cookie: cookie } })
      results.push(['前台删评论：DELETE 后台端点', delRes.status === 200])
      console.log(`  ${delRes.status === 200 ? '✓' : '✗'} 前台删评论：DELETE 后台端点（status ${delRes.status}）`)
      const after = await raw('GET', '/post/smoke-multi-tag', { headers: { Cookie: cookie } })
      const afterHtml = await after.text()
      results.push(['前台删评论：删完前台随即不可见', !afterHtml.includes(dMark)])
      console.log(`  ${!afterHtml.includes(dMark) ? '✓' : '✗'} 前台删评论：删完前台随即不可见`)
    }
  }

  // ── 评论 IP 属地链路（settings.showCommentRegion 默认关）──
  // 采集无条件（写库定格 request.cf 快照），展示门控在服务端。wrangler dev 会注入样本 cf
  // （US/Texas），这里守「采集 → 换算 → 门控」全链真实生效：关 = SSR/JSON 连属地名都不出现；
  // 开 = SSR 出披露 + 快照评论渲染属地标签 + JSON 带 ip_region。标签映射在 tests/ipregion.test.ts
  console.log('\n▸ 评论 IP 属地链路')
  {
    const rMark = `冒烟属地评论 ${Date.now()}`
    await raw('POST', '/api/public/comments', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slug: 'smoke-multi-tag', content: rMark, nickname: '作者' }),
    })
    // 默认关：SSR 无属地元素与披露文案；微博评论 JSON 不带 ip_region 键（门控在 SELECT，不只是前端藏）
    const offPage = await raw('GET', bypassUrl('/post/smoke-multi-tag'))
    const offHtml = await offPage.text()
    const offOk = !offHtml.includes('cmt-region') && !offHtml.includes('IP 属地')
    results.push(['评论属地：默认关，SSR 无属地与披露', offOk])
    console.log(`  ${offOk ? '✓' : '✗'} 评论属地：默认关，SSR 无属地与披露`)

    // 开启：SSR 表单出披露 + 属地快照渲染成标签；JSON 出参带换算好的 ip_region
    await raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ showCommentRegion: '1' }),
    })
    const onPage = await raw('GET', bypassUrl('/post/smoke-multi-tag'))
    const onHtml = await onPage.text()
    const onRegion = onHtml.match(/<span class="cmt-region"[^>]*>([^<]+)<\/span>/)
    // 不写死具体地名：wrangler dev 注入的 cf 样本随运行环境变化（曾为 US，也曾为 CN:Inner Mongolia），
    // 这里只验「披露文案 + 属地标签存在且非空」，具体映射口径由 tests/ipregion.test.ts 守
    const onOk = onHtml.includes('IP 属地') && !!onRegion && onRegion[1].trim().length > 0
    results.push(['评论属地：开启后 SSR 出披露 + 属地标签', onOk])
    console.log(`  ${onOk ? '✓' : '✗'} 评论属地：开启后 SSR 出披露 + 属地标签（${onRegion?.[1]?.trim() || '无'}）`)

    // 临时微博走一遍 JSON 面（微博 id 时点不定，自建再验），验完软删清理
    const wbCreate = await raw('POST', '/api/admin/weibo', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: '冒烟属地临时微博', status: 'published' }),
    })
    const wbCreated = await wbCreate.json().catch(() => null)
    const wbId = wbCreated?.weibo?.id
    if (wbId) {
      await raw('POST', `/api/public/weibo/${wbId}/comments`, {
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ content: rMark }),
      })
      const onJson = await (await raw('GET', `/api/public/weibo/${wbId}/comments`)).json()
      const onJsonOk = onJson.comments?.some((x) => x.content === rMark && typeof x.ip_region === 'string' && x.ip_region.length > 0)
      results.push(['评论属地：微博 JSON 出 ip_region（服务端换算标签）', onJsonOk])
      console.log(`  ${onJsonOk ? '✓' : '✗'} 评论属地：微博 JSON 出 ip_region（${onJson?.comments?.find((x) => x.content === rMark)?.ip_region || '空'}）`)
      await raw('DELETE', `/api/admin/weibo/${wbId}`, { headers: { Cookie: cookie } })
    } else {
      results.push(['评论属地：微博 JSON 出 ip_region（服务端换算标签）', false])
      console.log('  ✗ 评论属地：微博 JSON 出 ip_region（临时微博创建失败）')
    }

    // 还原默认关
    const back = await raw('PUT', '/api/admin/settings', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ showCommentRegion: '0' }),
    })
    const backSettings = await back.json().catch(() => null)
    const backOk = back.status === 200 && backSettings?.settings?.showCommentRegion === '0'
    results.push(['评论属地：开关还原', backOk])
    console.log(`  ${backOk ? '✓' : '✗'} 评论属地：开关还原`)
  }

  // ── 回收站（软删除）链路：删除 → 前台/RSS/sitemap/后台列表全部不可见 → 回收站可见
  // → 恢复复活 → 再删 → 彻底删除。防「软删行从某个公开面泄漏」的核心回归守卫 ──
  console.log('\n▸ 回收站（软删除）链路')
  const tCreate = await raw('POST', '/api/admin/posts', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      title: '冒烟：回收站链路文章',
      content: '<p>回收站链路正文</p>',
      tags: ['冒烟回收站'],
      status: 'published',
    }),
  })
  const tCreated = await tCreate.json().catch(() => null)
  const tPost = tCreated && tCreated.post
  const tId = tPost && tPost.id
  results.push(['回收站：建临时已发布文章', tCreate.status === 200 && !!tId])
  console.log(`  ${tCreate.status === 200 && !!tId ? '✓' : '✗'} 回收站：建临时已发布文章（id ${tId}）`)

  if (tId) {
    const tCookie = { headers: { Cookie: cookie } }
    const tSlug = tPost.slug
    await check('GET', `/post/${tSlug}`, 200, '回收站链路正文')
    // 软删：前台文章页/RSS/sitemap/首页与后台列表全部不可见，回收站可见
    const tDel = await raw('DELETE', `/api/admin/posts/${tId}`, tCookie)
    results.push(['回收站：删除（软删）', tDel.status === 200])
    console.log(`  ${tDel.status === 200 ? '✓' : '✗'} 回收站：删除（软删）`)
    await check('GET', `/post/${tSlug}`, 404)
    await check('GET', '/rss.xml', 200, undefined, { notContains: tSlug })
    await check('GET', '/sitemap.xml', 200, undefined, { notContains: tSlug })
    await check('GET', '/', 200, undefined, { notContains: tSlug })
    await check('GET', '/api/admin/posts?status=all', 200, undefined, { notContains: '回收站链路文章', headers: tCookie.headers })
    await check('GET', '/api/admin/trash', 200, '回收站链路文章', tCookie)
    // 恢复 → 文章复活
    const tRestore = await raw('POST', `/api/admin/trash/post/${tId}/restore`, tCookie)
    results.push(['回收站：恢复', tRestore.status === 200])
    console.log(`  ${tRestore.status === 200 ? '✓' : '✗'} 回收站：恢复`)
    await check('GET', `/post/${tSlug}`, 200, '回收站链路正文')
    // 再删 → 彻底删除（级联评论）→ 回收站也不含，文章 404
    await raw('DELETE', `/api/admin/posts/${tId}`, tCookie)
    const tPurge = await raw('DELETE', `/api/admin/trash/post/${tId}`, tCookie)
    results.push(['回收站：彻底删除', tPurge.status === 200])
    console.log(`  ${tPurge.status === 200 ? '✓' : '✗'} 回收站：彻底删除`)
    await check('GET', `/post/${tSlug}`, 404)
    await check('GET', '/api/admin/trash', 200, undefined, { notContains: '回收站链路文章', headers: tCookie.headers })
  }

  // ── 站内公告链路（src/announce.ts）：未登录 401 → 新建临时通知 → 前台页面顶部 SSR 出现
  // → 停用后立即消失（写库要 purge 页面缓存，不然访客最长 30 分钟看不到变化）→ 删除 ──
  console.log('\n▸ 站内公告链路')
  await check('GET', '/api/admin/announcements', 401)
  const anCreate = await raw('POST', '/api/admin/announcements', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ content: '冒烟：今晚 22:00 维护，约 30 分钟', kind: 'temp', level: 'warn', status: 'published' }),
  })
  const anCreated = await anCreate.json().catch(() => null)
  const anId = anCreated && anCreated.announcement && anCreated.announcement.id
  results.push(['公告：新建临时通知', anCreate.status === 200 && !!anId])
  console.log(`  ${anCreate.status === 200 && !!anId ? '✓' : '✗'} 公告：新建临时通知（id ${anId}）`)
  if (anId) {
    const anCookie = { headers: { Cookie: cookie } }
    // 写库的 purge 走 waitUntil：给它一拍再断言页面，避免读到旧边缘副本（真机上同样只差几十毫秒）
    await new Promise((r) => setTimeout(r, 300))
    await check('GET', '/', 200, '冒烟：今晚 22:00 维护')
    await check('GET', '/weibo', 200, 'xw-ann')
    // 校验口径：非法链接与空内容都要 400（脏值不进库）
    const anBad = await raw('POST', '/api/admin/announcements', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ content: 'x', link_url: 'javascript:alert(1)' }),
    })
    results.push(['公告：非法链接 400', anBad.status === 400])
    console.log(`  ${anBad.status === 400 ? '✓' : '✗'} 公告：非法链接 400`)
    const anOff = await raw('POST', `/api/admin/announcements/${anId}/status`, {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'draft' }),
    })
    results.push(['公告：停用', anOff.status === 200])
    console.log(`  ${anOff.status === 200 ? '✓' : '✗'} 公告：停用`)
    await new Promise((r) => setTimeout(r, 300))
    await check('GET', '/', 200, undefined, { notContains: '冒烟：今晚 22:00 维护' })
    const anDel = await raw('DELETE', `/api/admin/announcements/${anId}`, anCookie)
    results.push(['公告：删除', anDel.status === 200])
    console.log(`  ${anDel.status === 200 ? '✓' : '✗'} 公告：删除`)
    await check('GET', '/api/admin/announcements', 200, undefined, { notContains: '冒烟：今晚 22:00 维护', headers: anCookie.headers })
  }

  // 误删守卫：对「存活」文章调单条彻底删除必须 404，且级联不得动它的评论。
  // 历史真 bug：级联 DELETE 缺 deleted_at IS NOT NULL 守卫——先删光存活文章的评论再回 404，
  // 接口报错但数据已丢。守卫正确时级联子查询匹配不到存活行，什么都不会发生
  const gCreate = await raw('POST', '/api/admin/posts', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ title: '冒烟：彻底删除误删守卫', content: '<p>误删守卫正文</p>', status: 'published' }),
  })
  const gCreated = await gCreate.json().catch(() => null)
  const gId = gCreated && gCreated.post && gCreated.post.id
  if (gId) {
    const gCookie = { headers: { Cookie: cookie } }
    const gSlug = gCreated.post.slug
    const gMark = '误删守卫评论唯一标记'
    const gCmt = await raw('POST', '/api/public/comments', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ slug: gSlug, content: gMark, nickname: '作者' }),
    })
    const gPurge = await raw('DELETE', `/api/admin/trash/post/${gId}`, gCookie)
    const gList = await raw('GET', '/api/admin/comments?type=post', gCookie)
    const gListBody = await gList.json().catch(() => null)
    const gCmtAlive = JSON.stringify(gListBody || {}).includes(gMark)
    const gOk = gPurge.status === 404 && gCmt.status === 200 && gCmtAlive
    results.push(['回收站：误删守卫（存活行彻底删除 404 且评论无恙）', gOk])
    console.log(`  ${gOk ? '✓' : '✗'} 回收站：误删守卫（purge 存活行 → ${gPurge.status}，评论${gCmtAlive ? '在' : '丢'}）`)
    await check('GET', `/post/${gSlug}`, 200, '误删守卫正文')
    // 正常链路：软删 → 彻底删除，评论此时才随级联清掉
    await raw('DELETE', `/api/admin/posts/${gId}`, gCookie)
    const gPurge2 = await raw('DELETE', `/api/admin/trash/post/${gId}`, gCookie)
    const gList2 = await raw('GET', '/api/admin/comments?type=post', gCookie)
    const gList2Body = await gList2.json().catch(() => null)
    const gCascade = gPurge2.status === 200 && !JSON.stringify(gList2Body || {}).includes(gMark)
    results.push(['回收站：彻底删除级联清评论', gCascade])
    console.log(`  ${gCascade ? '✓' : '✗'} 回收站：彻底删除级联清评论`)
  }

  // 回收站恢复语义守卫：过期的定时文（到点未被 cron 发出）恢复后必须转草稿，不能恢复即撞发
  const sCreate = await raw('POST', '/api/admin/posts', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      title: '冒烟：过期定时恢复转草稿',
      content: '<p>定时守卫</p>',
      status: 'scheduled',
      publishAt: Date.now() - 3_600_000,
    }),
  })
  const sCreated = await sCreate.json().catch(() => null)
  const sId = sCreated && sCreated.post && sCreated.post.id
  if (sId) {
    const sCookie = { headers: { Cookie: cookie } }
    await raw('DELETE', `/api/admin/posts/${sId}`, sCookie)
    const sRestore = await raw('POST', `/api/admin/trash/post/${sId}/restore`, sCookie)
    const sRow = await raw('GET', `/api/admin/posts/${sId}`, sCookie)
    const sBody = await sRow.json().catch(() => null)
    // 转草稿的同时 publish_at 必须清空：残留旧定时点的话，这条草稿之后被切回 scheduled 会立即撞发
    const staleOk =
      sRestore.status === 200 && sBody?.post?.status === 'draft' && (sBody?.post?.publish_at ?? null) === null
    results.push(['回收站：过期定时文恢复转草稿（publish_at 一并清空）', staleOk])
    console.log(
      `  ${staleOk ? '✓' : '✗'} 回收站：过期定时文恢复转草稿（status ${sBody?.post?.status}，publish_at ${sBody?.post?.publish_at ?? 'null'}）`
    )
    await raw('DELETE', `/api/admin/posts/${sId}`, sCookie)
    await raw('DELETE', `/api/admin/trash/post/${sId}`, sCookie)
  }

  // 微博回收站链路：软删 → 前台微博页/公开评论接口不可见 → 回收站可见 → 恢复 → 彻底删除
  const twCreate = await raw('POST', '/api/admin/weibo', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ content: '冒烟回收站临时微博', status: 'published' }),
  })
  const twCreated = await twCreate.json().catch(() => null)
  const twId = twCreated && twCreated.weibo && twCreated.weibo.id
  if (twId) {
    const twCookie = { headers: { Cookie: cookie } }
    const twDel = await raw('DELETE', `/api/admin/weibo/${twId}`, twCookie)
    results.push(['回收站：微博软删', twDel.status === 200])
    console.log(`  ${twDel.status === 200 ? '✓' : '✗'} 回收站：微博软删（id ${twId}）`)
    await check('GET', '/weibo', 200, undefined, { notContains: '冒烟回收站临时微博' })
    await check('GET', `/api/public/weibo/${twId}/comments`, 404)
    await check('GET', '/api/admin/trash?type=weibo', 200, '冒烟回收站临时微博', twCookie)
    const twRestore = await raw('POST', `/api/admin/trash/weibo/${twId}/restore`, twCookie)
    results.push(['回收站：微博恢复', twRestore.status === 200])
    console.log(`  ${twRestore.status === 200 ? '✓' : '✗'} 回收站：微博恢复`)
    await check('GET', '/weibo', 200, '冒烟回收站临时微博')
    // 恢复后评论接口恢复 200：响应体带 adminAvatar 键（作者评论头像位的数据来源，site.js 消费）
    await check('GET', `/api/public/weibo/${twId}/comments`, 200, 'adminAvatar')
    await raw('DELETE', `/api/admin/weibo/${twId}`, twCookie)
    const twPurge = await raw('DELETE', `/api/admin/trash/weibo/${twId}`, twCookie)
    results.push(['回收站：微博彻底删除', twPurge.status === 200])
    console.log(`  ${twPurge.status === 200 ? '✓' : '✗'} 回收站：微博彻底删除`)
    await check('GET', '/api/admin/trash?type=weibo', 200, undefined, { notContains: '冒烟回收站临时微博', headers: twCookie.headers })
  }


  // ── 文章访问口令（src/protect.ts）：两档站级密码 → 防泄漏 → 解锁 → 覆盖关系 → 改密失效 ──
  console.log('\n▸ 文章访问口令链路（固定密码 / 会员密码）')
  const GATE_SECRET = '锁住正文密语 smoke-secret-body-99031'
  const GATE_SUMMARY = '作者导读 smoke-summary-99031'
  const FIXED_PW = 'smoke-fixed-99031'
  const MEMBER_PW = 'smoke-member-99031'
  const MEMBER_PW2 = 'smoke-member-rotated-99032'
  const gateSet = await putSettings({ gateFixedPassword: FIXED_PW, gateMemberPassword: MEMBER_PW })
  results.push(['口令链路：设置两把口令', gateSet.status === 200])
  console.log(`  ${gateSet.status === 200 ? '✓' : '✗'} 口令链路：设置两把口令（status ${gateSet.status}）`)
  // 设置接口只回打码值：明文与 hash 都不该出现在响应里
  const gateSettingsRes = await raw('GET', '/api/admin/settings', { headers: { Cookie: cookie } })
  const gateSettingsText = await gateSettingsRes.text()
  const gateMaskOk =
    gateSettingsRes.status === 200 && !gateSettingsText.includes(FIXED_PW) && !gateSettingsText.includes(MEMBER_PW)
  results.push(['口令链路：设置接口不回显口令', gateMaskOk])
  console.log(`  ${gateMaskOk ? '✓' : '✗'} 口令链路：设置接口不回显口令`)

  const mkLocked = async (title, minTier) => {
    const r = await raw('POST', '/api/admin/posts', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title, content: `<p>${GATE_SECRET}</p>`, summary: GATE_SUMMARY, status: 'published', minTier }),
    })
    const d = await r.json().catch(() => null)
    return { ok: r.status === 200, id: d && d.post && d.post.id, slug: d && d.post && d.post.slug, minTier: d && d.post && d.post.minTier }
  }
  const fx = await mkLocked('冒烟：固定密码文章', 'fixed')
  const mb = await mkLocked('冒烟：会员密码文章', 'member')
  const mkOk = fx.ok && !!fx.id && fx.minTier === 'fixed' && mb.ok && !!mb.id && mb.minTier === 'member'
  results.push(['口令链路：建两篇锁文（fixed / member 落库）', mkOk])
  console.log(`  ${mkOk ? '✓' : '✗'} 口令链路：建两篇锁文（fixed=${fx.minTier} / member=${mb.minTier}）`)

  if (fx.id && mb.id) {
    const fxPath = `/post/${encodeURIComponent(fx.slug)}`
    const mbPath = `/post/${encodeURIComponent(mb.slug)}`
    // 访客：两篇各出对应口令表单，正文一个字不出；作者摘要照常出
    await check('GET', fxPath, 200, '这篇文章需要密码')
    await check('GET', mbPath, 200, '这篇文章需要密码')
    await check('GET', mbPath, 200, '会员密码')
    await check('GET', fxPath, 200, GATE_SUMMARY)
    await check('GET', fxPath, 200, undefined, { notContains: GATE_SECRET })
    await check('GET', mbPath, 200, undefined, { notContains: GATE_SECRET })
    // 后台出参：不再有 hasPassword，可见性是归一后的 minTier；password_hash 绝不出现
    const fxRow = await raw('GET', `/api/admin/posts/${fx.id}`, { headers: { Cookie: cookie } })
    const fxRowText = await fxRow.text()
    const fxStripOk = fxRow.status === 200 && fxRowText.includes('"minTier":"fixed"') && !fxRowText.includes('password_hash')
    results.push(['口令链路：后台出参剥哈希、可见性为 minTier', fxStripOk])
    console.log(`  ${fxStripOk ? '✓' : '✗'} 口令链路：后台出参剥哈希、可见性为 minTier`)
    // 防泄漏：RSS 连试读段都不出；关键词搜索整体不命中
    await check('GET', '/rss.xml', 200, '冒烟：固定密码文章')
    await check('GET', '/rss.xml', 200, undefined, { notContains: GATE_SECRET })
    await check('GET', `/search?q=${encodeURIComponent('smoke-secret-body')}`, 200, undefined, { notContains: '冒烟：固定密码文章' })

    // 解锁端点：错误密码 303 带 pwerr=1；正确密码 303 + bloghao_gate Cookie
    const unlock = (slug, pwd) =>
      fetch(`${BASE}/post/${encodeURIComponent(slug)}/unlock`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `password=${encodeURIComponent(pwd)}`,
        signal: AbortSignal.timeout(15_000),
      })
    const badRes = await unlock(fx.slug, 'wrong-guess')
    const badLoc = badRes.headers.get('location') || ''
    const badOk = badRes.status === 303 && badLoc.includes('pwerr=1')
    results.push(['口令链路：错误密码拒绝', badOk])
    console.log(`  ${badOk ? '✓' : '✗'} 口令链路：错误密码拒绝（${badRes.status} → ${badLoc}）`)

    const fxRes = await unlock(fx.slug, FIXED_PW)
    const fxCookie = (fxRes.headers.get('set-cookie') || '').split(';')[0]
    const fxOk = fxRes.status === 303 && !(fxRes.headers.get('location') || '').includes('pwerr') && fxCookie.startsWith('bloghao_gate=fixed.')
    results.push(['口令链路：固定密码签发 fixed 令牌', fxOk])
    console.log(`  ${fxOk ? '✓' : '✗'} 口令链路：固定密码签发 fixed 令牌（${fxRes.status}）`)

    const mbRes = await unlock(mb.slug, MEMBER_PW)
    const mbCookie = (mbRes.headers.get('set-cookie') || '').split(';')[0]
    const mbOk = mbRes.status === 303 && mbCookie.startsWith('bloghao_gate=member.')
    results.push(['口令链路：会员密码签发 member 令牌', mbOk])
    console.log(`  ${mbOk ? '✓' : '✗'} 口令链路：会员密码签发 member 令牌（${mbRes.status}）`)

    // 亮牌：固定令牌读固定文可以、读会员文不行；会员令牌两篇都能读（高档覆盖低档）
    await check('GET', fxPath, 200, GATE_SECRET, { headers: { Cookie: fxCookie } })
    await check('GET', mbPath, 200, undefined, { notContains: GATE_SECRET, headers: { Cookie: fxCookie } })
    await check('GET', mbPath, 200, GATE_SECRET, { headers: { Cookie: mbCookie } })
    await check('GET', fxPath, 200, GATE_SECRET, { headers: { Cookie: mbCookie } })
    // 管理员登录不受口令限制
    await check('GET', mbPath, 200, GATE_SECRET, { headers: { Cookie: cookie } })

    // 换会员密码 → 旧 member 令牌立刻失效（必须重输），固定令牌不受影响
    await putSettings({ gateMemberPassword: MEMBER_PW2 })
    await check('GET', mbPath, 200, undefined, { notContains: GATE_SECRET, headers: { Cookie: mbCookie } })
    await check('GET', fxPath, 200, GATE_SECRET, { headers: { Cookie: fxCookie } })
    await check('GET', mbPath, 200, undefined, { notContains: GATE_SECRET })
    results.push(['口令链路：换会员密码后旧解锁失效', true])
    console.log('  ✓ 口令链路：换会员密码后旧解锁失效、固定令牌不受影响')

    // 清理：软删 + 彻底删除 + 清空两把口令
    const fxDel = await raw('DELETE', `/api/admin/posts/${fx.id}`, { headers: { Cookie: cookie } })
    await raw('DELETE', `/api/admin/trash/post/${fx.id}`, { headers: { Cookie: cookie } })
    await raw('DELETE', `/api/admin/posts/${mb.id}`, { headers: { Cookie: cookie } })
    await raw('DELETE', `/api/admin/trash/post/${mb.id}`, { headers: { Cookie: cookie } })
    results.push(['口令链路：清理临时文章', fxDel.status === 200])
    console.log(`  ${fxDel.status === 200 ? '✓' : '✗'} 口令链路：清理临时文章`)
  }
  await putSettings({ gateFixedPassword: '', gateMemberPassword: '' })

  // ── 站长 SEO 小件链路（B20 / B23 / B24）：设置 → 公开面验证 → 还原 ──
  // 服务端只认结构化输入（验证 meta 白名单 / 统计脚本白名单属性），断言公开面输出与 CSP 同步放宽
  console.log('\n▸ 站长 SEO 链路（B20 / B23 / B24）')
  await check('GET', '/robots.txt', 200, `Sitemap: ${BASE}/sitemap.xml`)
  // 微博分页禁令（2026-10-23 D1 读放大治理）：薄聚合页 + OFFSET 深翻页，禁止爬虫顺翻页烧读额度
  await check('GET', '/robots.txt', 200, 'Disallow: /weibo?page=')
  const seoOn = await putSettings({
    verifyMetas: '<meta name="google-site-verification" content="smoke-verify-123">',
    analyticsScript: '<script defer src="https://analytics.smoke.example/s.js" data-website-id="smoke"></script>',
    robotsExtra: 'Disallow: /smoke-drafts/',
  })
  results.push(['SEO 链路：保存验证 meta / 统计脚本 / robots 追加段', seoOn.status === 200])
  console.log(`  ${seoOn.status === 200 ? '✓' : '✗'} SEO 链路：保存三项配置（status ${seoOn.status}）`)
  // 非法输入整体 400（不落库）：白名单外验证字段、内联脚本体
  const badVerify = await putSettings({ verifyMetas: '<meta name="description" content="x">' })
  const badScript = await putSettings({ analyticsScript: '<script>alert(1)</script>' })
  const rejectOk = badVerify.status === 400 && badScript.status === 400
  results.push(['SEO 链路：非法输入整体 400', rejectOk])
  console.log(`  ${rejectOk ? '✓' : '✗'} SEO 链路：非法输入整体 400（${badVerify.status}/${badScript.status}）`)
  await check('GET', '/robots.txt', 200, 'Disallow: /smoke-drafts/')
  const seoHome = await raw('GET', bypassUrl('/'))
  const seoHtml = await seoHome.text()
  const seoCsp = seoHome.headers.get('content-security-policy') || ''
  const injectOk =
    seoHtml.includes('<meta name="google-site-verification" content="smoke-verify-123">') &&
    seoHtml.includes('<script type="speculationrules">') &&
    seoHtml.includes('https://analytics.smoke.example/s.js')
  results.push(['SEO 链路：首页 head 注入验证 meta / 统计脚本 / 预取声明', injectOk])
  console.log(`  ${injectOk ? '✓' : '✗'} SEO 链路：首页 head 注入（status ${seoHome.status}）`)
  const cspOk =
    seoCsp.includes("'inline-speculation-rules'") &&
    seoCsp.includes('https://analytics.smoke.example') &&
    seoCsp.includes("script-src 'self'")
  results.push(['SEO 链路：CSP 同步放行统计域与内联预取声明', cspOk])
  console.log(`  ${cspOk ? '✓' : '✗'} SEO 链路：CSP 同步放宽`)
  // 文章页面包屑 JSON-LD（首页 → 分类 → 文章）
  await check('GET', '/post/smoke-multi-tag', 200, 'BreadcrumbList')
  // 分类描述（B23）：建临时分类 → 分类页出描述行 / meta description / 面包屑 → 清理
  const catCreate = await raw('POST', '/api/admin/categories', {
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: '冒烟分类描述', slug: 'smoke-cat-desc', description: '冒烟分类描述：这个分类收些什么' }),
  })
  const catCreated = await catCreate.json().catch(() => null)
  const catId = catCreated && catCreated.category && catCreated.category.id
  results.push(['分类描述：建临时分类', catCreate.status === 200 && !!catId])
  console.log(`  ${catCreate.status === 200 && !!catId ? '✓' : '✗'} 分类描述：建临时分类（id ${catId}）`)
  if (catId) {
    const catPage = await raw('GET', '/category/smoke-cat-desc')
    const catHtml = await catPage.text()
    const catOk =
      catPage.status === 200 &&
      catHtml.includes('冒烟分类描述：这个分类收些什么') &&
      catHtml.includes('<meta name="description" content="冒烟分类描述：这个分类收些什么">') &&
      catHtml.includes('BreadcrumbList')
    results.push(['分类描述：分类页出描述行 / meta description / 面包屑', catOk])
    console.log(`  ${catOk ? '✓' : '✗'} 分类描述：分类页输出（status ${catPage.status}）`)
    const catDel = await raw('DELETE', `/api/admin/categories/${catId}`, { headers: { Cookie: cookie } })
    results.push(['分类描述：清理临时分类', catDel.status === 200])
    console.log(`  ${catDel.status === 200 ? '✓' : '✗'} 分类描述：清理临时分类`)
  }
  // AI 抓取策略（src/seo.ts buildRobotsTxt + src/bots.ts AI 令牌表，2026-10-17）：
  // 三档声明写进 /robots.txt——检索引用型显式 Allow、训练型独立 Disallow、Content-signal 行；
  // 脏档位整体 400。默认档（allow）与历史输出逐字节一致，已由 tests/seo.test.ts 守着
  const aiSeek = await putSettings({ aiPolicy: 'seek' })
  const seekTxt = await (await raw('GET', '/robots.txt')).text()
  const seekOk =
    aiSeek.status === 200 &&
    seekTxt.includes('Content-signal: search=yes, ai-input=yes, ai-train=no') &&
    seekTxt.includes('User-agent: OAI-SearchBot') &&
    seekTxt.includes('User-agent: PerplexityBot') &&
    seekTxt.includes('User-agent: GPTBot') &&
    seekTxt.includes('User-agent: CCBot') &&
    seekTxt.includes('Content-signal: search=yes') &&
    seekTxt.includes('Disallow: /admin') &&
    seekTxt.includes('Sitemap:')
  results.push(['AI 抓取策略：seek 档（检索放行 / 训练拒绝 + Content-signal）', seekOk])
  console.log(`  ${seekOk ? '✓' : '✗'} AI 抓取策略：seek 档（status ${aiSeek.status}）`)
  const aiDeny = await putSettings({ aiPolicy: 'deny' })
  const denyTxt = await (await raw('GET', '/robots.txt')).text()
  const denyOk =
    aiDeny.status === 200 &&
    denyTxt.includes('Content-signal: search=yes, ai-input=no, ai-train=no') &&
    denyTxt.includes('User-agent: OAI-SearchBot') &&
    denyTxt.includes('User-agent: GPTBot')
  results.push(['AI 抓取策略：deny 档（训练 + 检索全部拒绝，ai-input=no）', denyOk])
  console.log(`  ${denyOk ? '✓' : '✗'} AI 抓取策略：deny 档（status ${aiDeny.status}）`)
  const aiBad = await putSettings({ aiPolicy: 'yolo' })
  results.push(['AI 抓取策略：非法档位整体 400（不落库）', aiBad.status === 400])
  console.log(`  ${aiBad.status === 400 ? '✓' : '✗'} AI 抓取策略：非法档位 400（status ${aiBad.status}）`)

  const seoOff = await putSettings({ verifyMetas: '', analyticsScript: '', robotsExtra: '', aiPolicy: 'allow' })
  results.push(['SEO 链路：还原配置', seoOff.status === 200])
  console.log(`  ${seoOff.status === 200 ? '✓' : '✗'} SEO 链路：还原配置`)
  await check('GET', '/robots.txt', 200, undefined, { notContains: 'smoke-drafts' })
  const restoredTxt = await (await raw('GET', '/robots.txt')).text()
  const restoredAiOk = !restoredTxt.includes('Content-signal') && !restoredTxt.includes('AI 抓取策略')
  results.push(['AI 抓取策略：还原 allow 档后回到内置段（无 AI 声明）', restoredAiOk])
  console.log(`  ${restoredAiOk ? '✓' : '✗'} AI 抓取策略：还原 allow 档`)

  // ── SEO 收录口径链路（2026-10 SEO 审计）：sitemap 收录面收敛、标签页 noindex + canonical 自指、
  //    全站 noindex 开关（settings.siteNoindex）。与 src/rss.ts buildSitemap / pages.ts renderList /
  //    seo.ts buildRobotsTxt 三处同口径，改任一侧先跑这段 ──
  console.log('\n▸ SEO 收录口径链路')
  {
    const sm = await raw('GET', '/sitemap.xml')
    const smBody = await sm.text()
    const smOk =
      sm.status === 200 &&
      smBody.includes('/post/smoke-multi-tag') &&
      smBody.includes('/about</loc>') &&
      smBody.includes('/weibo</loc>') &&
      smBody.includes('<lastmod>') &&
      // 标签薄页 / 留言板 / 友链不再主动提交；/page/about 是 301 目标，只提交规范地址 /about
      !smBody.includes('/tag/') &&
      !smBody.includes('/guestbook') &&
      !smBody.includes('/links</loc>') &&
      !smBody.includes('/page/about')
    results.push(['sitemap 收录口径：文章/关于/微博在，标签页与薄页/301 页不在', smOk])
    console.log(`  ${smOk ? '✓' : '✗'} sitemap 收录口径（status ${sm.status}）`)

    // 标签页：noindex 退出索引，canonical 用 /tag/短链形态自指（不再指首页）
    const tagEnc = encodeURIComponent('冒烟测试')
    const tagPage = await raw('GET', `/tag/${tagEnc}`)
    const tagHtml = await tagPage.text()
    const tagOk =
      tagPage.status === 200 &&
      tagHtml.includes('<meta name="robots" content="noindex">') &&
      new RegExp(`rel="canonical" href="[^"]*\\/tag\\/${tagEnc}"`).test(tagHtml)
    results.push(['标签页 noindex + canonical 自指 /tag/短链', tagOk])
    console.log(`  ${tagOk ? '✓' : '✗'} 标签页 noindex + canonical 自指（status ${tagPage.status}）`)

    // 收录可见性守卫（2026-10-17）：/admin/stats 的 crawl 三态是后台概览告警条的唯一数据源，
    // 与 buildRobotsTxt 的整站 Disallow 同口径（演示站 demo=true 时前台不告警，故这里只断布尔形状）
    const crawl0 = await (await raw('GET', '/api/admin/stats', { headers: { Cookie: cookie } })).json()
    const crawlShapeOk = !!crawl0.crawl && crawl0.crawl.noindex === false && crawl0.crawl.closed === false
    results.push(['收录守卫：stats 出 crawl 三态（默认全可抓）', crawlShapeOk])
    console.log(`  ${crawlShapeOk ? '✓' : '✗'} 收录守卫：stats 出 crawl 三态`)

    // 全站 noindex 开关：页面出 noindex meta、robots.txt 整站 Disallow；关闭后恢复
    const nxOn = await putSettings({ siteNoindex: '1' })
    const nxHome = await raw('GET', bypassUrl('/'))
    const nxHtml = await nxHome.text()
    const nxRobotsTxt = await (await raw('GET', '/robots.txt')).text()
    const nxStats = await (await raw('GET', '/api/admin/stats', { headers: { Cookie: cookie } })).json()
    const nxOk =
      nxOn.status === 200 &&
      nxHtml.includes('<meta name="robots" content="noindex">') &&
      nxRobotsTxt === 'User-agent: *\nDisallow: /\n' &&
      nxStats.crawl?.noindex === true
    results.push(['全站 noindex：页面 meta + robots.txt 整站 Disallow + 概览告警数据源翻真', nxOk])
    console.log(`  ${nxOk ? '✓' : '✗'} 全站 noindex：页面 meta + robots.txt（status ${nxOn.status}）`)

    const nxOff = await putSettings({ siteNoindex: '0' })
    const backRobotsTxt = await (await raw('GET', '/robots.txt')).text()
    const backHome = await raw('GET', bypassUrl('/'))
    // 恢复后 robots.txt 回到内置段（Allow: / + 仅 Disallow: /admin + Sitemap 行），页面无 noindex
    const backOk =
      nxOff.status === 200 &&
      backRobotsTxt.includes('Allow: /') &&
      backRobotsTxt.includes('Disallow: /admin') &&
      backRobotsTxt.includes('Sitemap:')
    const backNoindex = !(await backHome.text()).includes('<meta name="robots" content="noindex">')
    results.push(['全站 noindex：关闭后恢复正常收录（robots.txt 还原 + 页面无 noindex）', backOk && backNoindex])
    console.log(`  ${backOk && backNoindex ? '✓' : '✗'} 全站 noindex：关闭后恢复`)
  }

  // ── 页面边缘缓存链路（src/pagecache.ts）：miss 回填 → 命中 → 设置换代作废 → 一键清理端点 ──
  // wrangler dev 有 caches.default（workerd 模拟），链路可端到端验证；冒烟其余段落全走
  // bypassUrl（带 query 不进缓存），本段是唯一刻意不带旁路参数的页面请求
  console.log('\n▸ 页面边缘缓存链路')
  {
    const cacheHome1 = await raw('GET', '/')
    const h1 = cacheHome1.headers.get('x-page-cache')
    results.push(['页缓存：首次请求回源（miss 并回填）', cacheHome1.status === 200 && h1 === 'miss'])
    console.log(`  ${h1 === 'miss' ? '✓' : '✗'} 页缓存：首次请求回源（x-page-cache: ${h1}）`)

    const cacheHome2 = await raw('GET', '/')
    const h2 = cacheHome2.headers.get('x-page-cache')
    const cc2 = cacheHome2.headers.get('cache-control') || ''
    const sameBody = (await cacheHome2.text()).includes('fc-name')
    results.push(['页缓存：第二次请求命中边缘副本', cacheHome2.status === 200 && h2 === 'hit' && sameBody])
    console.log(`  ${h2 === 'hit' ? '✓' : '✗'} 页缓存：第二次请求命中（x-page-cache: ${h2}）`)

    // 命中时浏览器侧仍必须是 no-cache：边缘副本的 max-age 不能外泄给浏览器
    // （HTTP 缓存不按 Cookie 分键，否则登入 / 登出后 30 分钟内还看到上一个身份的页面）
    const ccOk = h2 === 'hit' && cc2.includes('no-cache') && !cc2.includes('max-age')
    results.push(['页缓存：命中时浏览器侧仍是 no-cache', ccOk])
    console.log(`  ${ccOk ? '✓' : '✗'} 页缓存：命中时浏览器侧 no-cache（cache-control: ${cc2 || '空'}）`)

    // 登录视角永远实时（不进缓存键），副本在也不能发给登录者
    const adminHome = await raw('GET', '/', { headers: { Cookie: cookie } })
    const ah = adminHome.headers.get('x-page-cache')
    results.push(['页缓存：管理员会话不进缓存（登录视角实时）', adminHome.status === 200 && ah !== 'hit'])
    console.log(`  ${ah !== 'hit' ? '✓' : '✗'} 页缓存：管理员会话不进缓存（x-page-cache: ${ah}）`)

    const purgeRes = await raw('POST', '/api/admin/cache/purge', { headers: { Cookie: cookie } })
    results.push(['页缓存：一键清理端点 200', purgeRes.status === 200])
    console.log(`  ${purgeRes.status === 200 ? '✓' : '✗'} 页缓存：一键清理端点（status ${purgeRes.status}）`)

    const cacheHome3 = await raw('GET', '/')
    const h3 = cacheHome3.headers.get('x-page-cache')
    results.push(['页缓存：清理后回源（旧副本整代作废）', cacheHome3.status === 200 && h3 === 'miss'])
    console.log(`  ${h3 === 'miss' ? '✓' : '✗'} 页缓存：清理后回源（x-page-cache: ${h3}）`)
  }

  // ── AI 可获取面链路（B28：/llms.txt、/llms-full.txt、/post/:slug.md Markdown 镜像）──
  // 守四件：① .md 镜像 200 且 Content-Type 是 text/markdown、内容与库同源且标签剥净（库存是
  // 净化 HTML，镜像经 htmlToMd 转换）；② llms.txt 索引出条目与订阅清单；③ llms-full.txt 出正文
  // 且不带标签；④ 密码文 .md 404（与关键词搜索「整体退出」同口径）
  console.log('\n▸ AI 可获取面链路（B28）')
  {
    const mdMark = 'smoke-llms-md-body-77881'
    const mdCreate = await raw('POST', '/api/admin/posts', {
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '冒烟：AI 镜像文章', content: '<p>AI 镜像正文 ' + mdMark + '</p>', summary: '镜像摘要 77881', status: 'published' }),
    })
    const mdCreated = await mdCreate.json().catch(() => null)
    const mdId = mdCreated && mdCreated.post && mdCreated.post.id
    const mdSlug = mdCreated && mdCreated.post && mdCreated.post.slug
    results.push(['AI 面建文', mdCreate.status === 200 && !!mdId])
    if (mdId) {
      const mdRes = await raw('GET', `/post/${encodeURIComponent(mdSlug)}.md`)
      const mdType = (mdRes.headers.get('content-type') || '').includes('text/markdown')
      const mdBody = await mdRes.text()
      const mdOk =
        mdRes.status === 200 &&
        mdType &&
        mdBody.includes('AI 镜像正文 ' + mdMark) &&
        !mdBody.includes('<p>') &&
        mdBody.includes('镜像摘要 77881')
      results.push(['AI 面：.md 镜像 200 + text/markdown + 正文同源且标签剥净', mdOk])
      console.log(`  ${mdOk ? '✓' : '✗'} AI 面：.md 镜像 200 + text/markdown + 正文同源且标签剥净`)

      const llmsRes = await raw('GET', '/llms.txt')
      const llmsBody = await llmsRes.text()
      const llmsOk =
        llmsRes.status === 200 &&
        (llmsRes.headers.get('content-type') || '').includes('text/markdown') &&
        llmsBody.includes(`/post/${encodeURIComponent(mdSlug)}`) &&
        llmsBody.includes('/rss.xml')
      results.push(['AI 面：llms.txt 索引出条目与机器可读清单', llmsOk])
      console.log(`  ${llmsOk ? '✓' : '✗'} AI 面：llms.txt 索引出条目与机器可读清单`)

      const fullRes = await raw('GET', '/llms-full.txt')
      const fullBody = await fullRes.text()
      const fullOk =
        fullRes.status === 200 && fullBody.includes('AI 镜像正文 ' + mdMark) && !fullBody.includes('<p>AI 镜像正文')
      results.push(['AI 面：llms-full.txt 出正文且标签剥净', fullOk])
      console.log(`  ${fullOk ? '✓' : '✗'} AI 面：llms-full.txt 出正文且标签剥净`)

      // AI 策略 deny 档：AI 面整体关闭——llms 出桩（文案指向策略）、.md 404；恢复后回正常
      const denyPut = await putSettings({ aiPolicy: 'deny' })
      const denyLlms = await raw('GET', `/llms.txt?_smoke=${Date.now()}`)
      const denyLlmsBody = await denyLlms.text()
      const denyMd = await raw('GET', `/post/${encodeURIComponent(mdSlug)}.md?_smoke=${Date.now()}`)
      const denyOk =
        denyPut.status === 200 &&
        denyLlms.status === 200 &&
        denyLlmsBody.includes('不允许 AI 抓取') &&
        !denyLlmsBody.includes('演示') &&
        denyMd.status === 404
      results.push(['AI 面：aiPolicy=deny 时 llms 出桩 + .md 404', denyOk])
      console.log(`  ${denyOk ? '✓' : '✗'} AI 面：aiPolicy=deny 时 llms 出桩 + .md 404`)
      await putSettings({ aiPolicy: 'allow' })

      // 需要口令的文：.md 一律 404（与不存在同响应，不透露存在性）
      const pwCreate = await raw('POST', '/api/admin/posts', {
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '冒烟：AI 镜像锁文', content: 'smoke-llms-pw-body', status: 'published', minTier: 'member' }),
      })
      const pwCreated = await pwCreate.json().catch(() => null)
      const pwId = pwCreated && pwCreated.post && pwCreated.post.id
      const pwSlug = pwCreated && pwCreated.post && pwCreated.post.slug
      if (pwId) {
        const pwMd = await raw('GET', `/post/${encodeURIComponent(pwSlug)}.md`)
        const pwOk = pwMd.status === 404 && !(await pwMd.text()).includes('smoke-llms-pw-body')
        results.push(['AI 面：锁文 .md 404 不透露存在性', pwOk])
        console.log(`  ${pwOk ? '✓' : '✗'} AI 面：锁文 .md 404 不透露存在性`)
        await raw('DELETE', `/api/admin/posts/${pwId}`, { headers: { Cookie: cookie } })
        await raw('DELETE', `/api/admin/trash/post/${pwId}`, { headers: { Cookie: cookie } })
      }

      // 清理：软删后 llms 索引即不含（listPosts 的 deleted_at 过滤同源）
      await raw('DELETE', `/api/admin/posts/${mdId}`, { headers: { Cookie: cookie } })
      await raw('DELETE', `/api/admin/trash/post/${mdId}`, { headers: { Cookie: cookie } })
      const llmsAfter = await (await raw('GET', '/llms.txt')).text()
      // 断言按「条目」匹配（/post/<slug>），不用裸子串——短 slug（如标题《冒烟：AI 镜像文章》
      // 只留得下 'ai'）会撞上其它文章 URL 里的字母序列（weekend-hiking-tr**ai**l-notes）造成误报
      const goneOk = !llmsAfter.includes(`/post/${encodeURIComponent(mdSlug)}`)
      results.push(['AI 面：软删后索引不再含该文', goneOk])
      console.log(`  ${goneOk ? '✓' : '✗'} AI 面：软删后索引不再含该文`)
    }
  }

  // ── WordPress 导入链路（B5，src/import-wxr.ts）──
  // 导入是重操作（写库 + 出网转存），未登录必须 401，绝不落在鉴权之外
  console.log('[B5] WordPress 导入链路')
  {
    const anonPost = await raw('POST', '/api/admin/import/wxr', { headers: { 'Content-Type': 'text/xml' }, body: '<rss></rss>' })
    const anonStep = await raw('POST', '/api/admin/import/wxr/step', { headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const anonOk = anonPost.status === 401 && anonStep.status === 401
    results.push(['WordPress 导入：未登录一律 401', anonOk])
    console.log(`  ${anonOk ? '✓' : '✗'} WordPress 导入：未登录一律 401（import ${anonPost.status} / step ${anonStep.status}）`)

    // 已登录但结构不对：400 明确报错（不 500、不静默）
    const bad = await raw('POST', '/api/admin/import/wxr', { headers: { 'Content-Type': 'text/xml', Cookie: cookie }, body: '<html><body>不是 WXR</body></html>' })
    const badOk = bad.status === 400
    results.push(['WordPress 导入：非 WXR 结构 400', badOk])
    console.log(`  ${anonOk ? '✓' : '✗'} WordPress 导入：非 WXR 结构 400（status ${bad.status}）`)
  }

  // ── 整站包链路（B26：一键导出整站 / 一键还原到空站，src/sitebundle.ts）──
  // 守三件最容易被改坏的事：① 导出必须回真 zip（PK 魔数）；② /api/admin/bundle/upload 走的是
  // 「整站包档位」（100MB）而不是 2MB 普通档——>2MB 的包必须放行；③ **空站守卫**：冒烟库里
  // 有夹具内容，导入必须被明确拒绝（永不覆盖、永不合并），且没有 start 会话时 step 也不可绕过。
  console.log('\n▸ 整站包链路（B26）')
  {
    const auth = { headers: { Cookie: cookie } }
    const jsonHeaders = { 'Content-Type': 'application/json', Cookie: cookie }

    // 未登录：与 /admin/* 同口径一律 401（导入是重操作，绝不能落在鉴权之外）
    const anonList = await raw('GET', '/api/admin/bundle/list')
    const anonExport = await raw('GET', '/api/admin/bundle/export')
    const anonOk = anonList.status === 401 && anonExport.status === 401
    results.push(['整站包：未登录一律 401', anonOk])
    console.log(`  ${anonOk ? '✓' : '✗'} 整站包：未登录一律 401（list ${anonList.status} / export ${anonExport.status}）`)

    // 导出：流式 zip（PK 魔数 + 体积合理）
    const exRes = await raw('GET', '/api/admin/bundle/export', auth)
    const exBytes = new Uint8Array(await exRes.arrayBuffer())
    const zipOk =
      exRes.status === 200 &&
      exBytes.length > 200 &&
      exBytes[0] === 0x50 &&
      exBytes[1] === 0x4b &&
      exBytes[2] === 0x03 &&
      exBytes[3] === 0x04
    results.push(['整站包：导出返回合法 zip（PK 魔数）', zipOk])
    console.log(`  ${zipOk ? '✓' : '✗'} 整站包：导出返回合法 zip（status ${exRes.status} / ${exBytes.length} 字节）`)

    // 上传（原始 body，服务端流式落 R2）：>2MB 必须放行（证明走的是整站包档位，不是普通 2MB 档）
    const bigBundle = new Uint8Array(3 * 1024 * 1024)
    bigBundle.set([0x50, 0x4b, 0x03, 0x04])
    const bigUp = await raw('POST', '/api/admin/bundle/upload', {
      headers: { 'Content-Type': 'application/zip', Cookie: cookie },
      body: bigBundle,
    })
    const bigUpBody = await bigUp.json().catch(() => null)
    const bigOk = bigUp.status === 200 && !!(bigUpBody && bigUpBody.key)
    results.push(['整站包：上传 3MB 放行（>2MB 不再 413）', bigOk])
    console.log(`  ${bigOk ? '✓' : '✗'} 整站包：上传 3MB 放行（status ${bigUp.status}）`)

    // 真包上传：拿刚导出的字节再传一遍，用来验「空站守卫」（假包会先在 zip 解析处失败）
    const realUp = await raw('POST', '/api/admin/bundle/upload', {
      headers: { 'Content-Type': 'application/zip', Cookie: cookie },
      body: exBytes,
    })
    const realUpBody = await realUp.json().catch(() => null)
    const realKey = realUpBody && realUpBody.key

    // 列表回显（含导入状态记账位）
    const listRes = await raw('GET', '/api/admin/bundle/list', auth)
    const listBody = await listRes.json().catch(() => null)
    const listed =
      listRes.status === 200 && !!(listBody && (listBody.bundles || []).some((b) => b.key === realKey) && listBody.import)
    results.push(['整站包：列表回显已上传的包与导入状态', listed])
    console.log(`  ${listed ? '✓' : '✗'} 整站包：列表回显（status ${listRes.status}）`)

    // 空站守卫：冒烟库有夹具内容 → 必须明确拒绝（且不清空任何东西）
    const startRes = await raw('POST', '/api/admin/bundle/import/start', {
      headers: jsonHeaders,
      body: JSON.stringify({ key: realKey }),
    })
    const startBody = await startRes.json().catch(() => null)
    const guardOk = startRes.status === 400 && !!(startBody && /只允许还原到/.test(startBody.error || ''))
    results.push(['整站包：非空站导入被拒（永不覆盖、永不合并）', guardOk])
    console.log(`  ${guardOk ? '✓' : '✗'} 整站包：非空站导入被拒（status ${startRes.status}）`)

    // 没有 start 会话时直接调 step 也要被拒（否则可绕过空站守卫往有内容的站里灌）
    const stepRes = await raw('POST', '/api/admin/bundle/import/step', {
      headers: jsonHeaders,
      body: JSON.stringify({ key: realKey, unit: 'posts', cursor: 0 }),
    })
    const stepOk = stepRes.status === 400
    results.push(['整站包：无会话直接调 step 被拒（守卫不可绕过）', stepOk])
    console.log(`  ${stepOk ? '✓' : '✗'} 整站包：无会话直接调 step 被拒（status ${stepRes.status}）`)

    // 夹具内容分毫未动（守卫失败的典型表现就是「被清空了」）
    const stillThere = await raw('GET', bypassUrl('/post/smoke-multi-tag'))
    const untouched = stillThere.status === 200
    results.push(['整站包：被拒后站点内容分毫未动', untouched])
    console.log(`  ${untouched ? '✓' : '✗'} 整站包：被拒后站点内容分毫未动（status ${stillThere.status}）`)

    // 「清空本站内容」（空站守卫的配套）两道闸：未登录 401 / 确认语不对 400。
    // 真清空**不在冒烟里跑**——它会毁掉本地开发库的内容（happy path 由 tests/sitebundle.test.ts 覆盖，
    // 那里用内存库跑「清空 → 导入成功」的完整链路）。
    const anonReset = await raw('POST', '/api/admin/site/reset', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: '清空本站' }),
    })
    const badReset = await raw('POST', '/api/admin/site/reset', {
      headers: jsonHeaders,
      body: JSON.stringify({ confirm: '清空' }),
    })
    const resetGuardOk = anonReset.status === 401 && badReset.status === 400
    results.push(['整站包：清空本站 未登录 401 / 确认语错 400', resetGuardOk])
    console.log(
      `  ${resetGuardOk ? '✓' : '✗'} 整站包：清空本站守卫（未登录 ${anonReset.status} / 确认语错 ${badReset.status}）`
    )

    // 确认语不对时绝不能动数据（这类「不可撤销」端点的典型事故就是参数校验放在删除之后）
    const afterBad = await raw('GET', bypassUrl('/post/smoke-multi-tag'))
    const notWiped = afterBad.status === 200
    results.push(['整站包：清空本站确认语错时内容分毫未动', notWiped])
    console.log(`  ${notWiped ? '✓' : '✗'} 整站包：清空本站确认语错时内容分毫未动（status ${afterBad.status}）`)

    // 清理：删掉本次上传的两个包，列表随之消失
    const del = (key) =>
      raw('POST', '/api/admin/bundle/delete', { headers: jsonHeaders, body: JSON.stringify({ key }) })
    if (bigUpBody && bigUpBody.key) await del(bigUpBody.key)
    if (realKey) await del(realKey)
    const afterList = await raw('GET', '/api/admin/bundle/list', auth)
    const afterBody = await afterList.json().catch(() => null)
    const cleaned = !!(
      afterBody &&
      !(afterBody.bundles || []).some((b) => b.key === realKey || b.key === (bigUpBody && bigUpBody.key))
    )
    results.push(['整站包：删除后列表不再回显', cleaned])
    console.log(`  ${cleaned ? '✓' : '✗'} 整站包：删除后列表不再回显`)
  }

} finally {
  if (dev && dev.exitCode === null) dev.kill('SIGTERM')
}

const failed = results.filter(([, ok]) => !ok)
console.log(`\n${failed.length ? '✗' : '✓'} 冒烟结果：${results.length - failed.length}/${results.length} 通过`)
if (failed.length) {
  console.error('失败项：\n' + failed.map(([l]) => `  - ${l}`).join('\n'))
  process.exitCode = 1
}
