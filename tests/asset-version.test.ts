import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assetUrl, assetVersion, setAssetVersion } from '../src/assets.ts'
import { page } from '../src/render.ts'
import { DEFAULT_SETTINGS } from '../src/db.ts'

/* 前台 JS 内容寻址版本（2026-11）：治「改完前端必须 Cmd+Shift+R / 手动 Purge」。
 * 版本随文件内容变 → URL 变 → 浏览器必然重新下载；内容不变 → URL 稳定 → 可吃一年长缓存。
 * 这些断言同时守住两端：无版本时（Workers 形态 / 老 HTML 边缘副本）必须原样兼容。 */

const settings = { ...DEFAULT_SETTINGS, siteName: '示例站', siteUrl: 'https://blog.example.com' }
const base = { settings, css: '', title: '文', path: '/', body: '' }
const HASH = 'a1b2c3d4e5f6'

after(() => setAssetVersion(''))

test('assetUrl：无版本时原样返回（Workers 形态 / 老 HTML 兼容）', () => {
  setAssetVersion('')
  assert.equal(assetVersion(), '')
  assert.equal(assetUrl('/site.js'), '/site.js')
  const html = page({ ...base })
  assert.ok(html.includes('<script src="/site.js" defer></script>'))
  assert.ok(!html.includes('data-av='))
})

test('assetUrl：合法版本拼 ?v=；非法输入一律退回无版本', () => {
  setAssetVersion(HASH)
  assert.equal(assetVersion(), HASH)
  assert.equal(assetUrl('/site.js'), `/site.js?v=${HASH}`)
  assert.equal(assetUrl('/share-card.js?x=1'), `/share-card.js?x=1&v=${HASH}`)
  // 这个值会拼进 HTML 属性与 URL，绝不能收带引号 / 路径分隔符的外部输入
  for (const bad of ['"><script>', 'abc/def', '../../x', 'zzzzzzzzzzzz', '']) {
    setAssetVersion(bad)
    assert.equal(assetVersion(), '', `非法版本应被拒绝：${bad}`)
  }
})

test('page()：script URL 带内容版本，并把版本放进 <html data-av> 供按需加载复用', () => {
  setAssetVersion(HASH)
  const html = page({ ...base })
  assert.ok(html.includes(`<script src="/site.js?v=${HASH}" defer></script>`))
  assert.ok(
    html.includes(`<script src="/media.js?v=${HASH}" defer></script>`) &&
      html.indexOf('/media.js') < html.indexOf('/site.js'),
    '共享媒体模块应在 site.js 之前带同版本加载（site.js 直接从 XWMedia 取用）'
  )
  assert.ok(html.includes(`data-av="${HASH}"`))
  assert.ok(!html.includes('<script src="/site.js" defer>'))
})

test('内容变 → URL 变；内容不变 → URL 稳定', () => {
  setAssetVersion(HASH)
  const a = assetUrl('/site.js')
  setAssetVersion('f6e5d4c3b2a1')
  const b = assetUrl('/site.js')
  assert.notEqual(a, b, '部署后必须换 URL，否则浏览器不会重新下载')
  setAssetVersion(HASH)
  assert.equal(assetUrl('/site.js'), a, '同一版本必须稳定，才能吃长缓存')
})

test('site.js：按需加载的 share-card.js 复用同一版本，不留裸路径', () => {
  const src = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  assert.ok(src.includes("var AV = document.documentElement.getAttribute('data-av') || ''"))
  assert.ok(src.includes('function avUrl(p)'))
  assert.equal((src.match(/import\(avUrl\('\/share-card\.js'\)\)/g) || []).length, 2)
  assert.ok(!src.includes("import('/share-card.js')"), '仍有裸路径会拿到浏览器缓存里的旧分享卡片')
})

// 回归（2027-01-01 手机端反馈「微博无法上传图片」）：site.js 重构后把媒体工具拆到 media.js，
// 只靠 HTML 里排在它前面的 <script src="/media.js"> 注入 globalThis.XWMedia。老 HTML 缓存
// （或 media.js 那次请求失败）下 site.js 照常启动、点赞评论都正常，但 pickFiles 是 undefined，
// 点「加图」直接抛错连上传请求都不发。site.js 现在自己保证 XWMedia 就绪，并保留原图直传兜底。
test('site.js：media.js 缺失时动态补加载并保留选图/压缩兜底（旧 HTML 缓存兼容）', () => {
  const src = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  assert.ok(src.includes('if (!window.XWMedia)'), '缺少 media.js 缺失判定')
  assert.ok(src.includes("mediaScript.src = '/media.js'"), '缺少动态补加载 media.js')
  assert.ok(src.includes('function bootSite()'), '动态加载结束（成功/失败）都要继续启动')
  assert.ok(src.includes('XWMedia.pickFiles = function'), '缺少 pickFiles 最小兜底')
  assert.ok(src.includes('XWMedia.compressImage = function'), '缺少 compressImage 原图直传兜底')
  assert.ok(src.includes('XWMedia.isVideoFile = function'), '缺少 isVideoFile 兜底（addFiles 会先调用它）')
  // 前台脚本保持 ES5：老手机浏览器不认可选链，解析期 SyntaxError 会让整份 site.js 瘫痪
  assert.ok(!/\?\./.test(src), 'site.js 不要使用可选链（?.）')
})

test('server.ts：只对「当前」版本给一年 immutable，且版本在启动时算', () => {
  const src = readFileSync(new URL('../docker-poc/server.ts', import.meta.url), 'utf8')
  assert.ok(src.includes('computeAssetVersion'))
  assert.ok(src.includes('v === assetVersion()'), '随便拼 ?v=x 不该被永久缓存')
  assert.ok(src.includes("'public, max-age=31536000, immutable'"))
})

test('_headers：无版本的兜底仍是 1 小时，不能被误改成永久缓存', () => {
  const h = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8')
  assert.ok(/\/site\.js\s*\n\s*Cache-Control: public, max-age=3600/.test(h))
})

test('deploy-oracle.sh：清缓存钩子挂在部署成功之后，失败不影响部署', () => {
  const sh = readFileSync(new URL('../scripts/deploy-oracle.sh', import.meta.url), 'utf8')
  assert.ok(sh.includes('purge_edge_cache'))
  assert.ok(sh.includes('不影响本次部署'))
  assert.ok(/log "部署成功[\s\S]{0,200}purge_edge_cache/.test(sh))
})
