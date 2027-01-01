import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { friendLinkCards, fmtWeiboViews, weiboCards, weiboComposer, weiboHomeEntry, weiboItemView, weiboLinkCardHtml, weiboLinkView, weiboQuoteHtml, weiboQuoteView, weiboVideoHtml, type WeiboItemView } from '../src/render.ts'
import { DEFAULT_SETTINGS, parseWeiboVideo, weiboImageList, weiboVideoView } from '../src/db.ts'
import { firstWeiboUrl } from '../src/linkmeta.ts'
import { MAX_UPLOAD_BYTES } from '../src/store.ts'
import { esc } from '../src/utils.ts'

// ── 前台微博卡管理（编辑/置顶/删除）：按钮只在管理员登录时渲染（weiboCards 的 adminName 参数）──
const item: WeiboItemView = {
  id: 42,
  content: '随手记一条',
  images: [],
  created_at: 1759651200000,
  likes: 3,
  commentCount: 1,
  views: 128,
}
const base = { settings: DEFAULT_SETTINGS, items: [item], avatarHtml: '<i class="ava"></i>' }

test('访客（不传 adminName）不渲染任何管理按钮', () => {
  const html = weiboCards(base)
  assert.ok(!html.includes('wb-admin'))
  assert.ok(!html.includes('data-wb-act'))
  assert.ok(!html.includes('>编辑<'))
  assert.ok(!html.includes('>删除<'))
})

test('管理员（传 adminName）渲染管理操作：data-wb-admin 带微博 id，编辑/置顶/删除三键', () => {
  const html = weiboCards({ ...base, adminName: '站长' })
  assert.match(html, /data-wb-admin="42"/)
  assert.match(html, /data-wb-act="edit"[\s\S]*?>编辑</)
  assert.match(html, /data-wb-act="pin"[\s\S]*?>置顶</)
  assert.match(html, /data-wb-act="del"[\s\S]*?>删除</)
  // 管理操作仍保留点赞与评论（同一底栏）
  assert.match(html, /like-btn/)
  assert.match(html, /wb-cmt-toggle/)
})

test('已置顶卡片：is-pinned 类 + 「置顶」标签 + 按钮文案为「取消置顶」', () => {
  const html = weiboCards({ ...base, items: [{ ...item, pinned: true }], adminName: '站长' })
  assert.match(html, /wb-card is-pinned/)
  assert.match(html, /<span class="wb-pin">置顶<\/span>/)
  assert.match(html, /data-wb-act="pin"[\s\S]*?>取消置顶</)
})

test('管理按钮的删除键带 is-danger 标记（主题 CSS 据此上危险色）', () => {
  const html = weiboCards({ ...base, adminName: '站长' })
  assert.match(html, /wb-admin-btn is-danger/)
})

test('卡片正文与 id 均经转义：正文 HTML 不逃逸、不破坏 data-wb-admin 属性', () => {
  const html = weiboCards({
    ...base,
    items: [{ ...item, id: 7, content: '<script>alert(1)</script> #" onclick="#' }],
    adminName: '站长',
  })
  assert.ok(!html.includes('<script>'))
  assert.match(html, /data-wb-admin="7"/)
})

// ── 回归（2026-10 安全复查）：读侧 scheme 白名单（备份恢复/手工改库进来的脏 URL 不流进 img/a）──
test('weiboImageList 读侧过滤：只留站内 /images/ 与 http(s) 外链', () => {
  assert.deepEqual(
    weiboImageList({ images: JSON.stringify(['/images/u/a.jpg', 'javascript:alert(1)', 'https://x.com/b.png', 'data:text/html,x', 42]) }),
    ['/images/u/a.jpg', 'https://x.com/b.png']
  )
  assert.deepEqual(weiboImageList({ images: '不是 JSON' }), [])
})

test('friendLinkCards url/icon 过 scheme 白名单，非法时退化为无链接卡片', () => {
  const good = friendLinkCards([{ name: '好站', url: 'https://a.com', description: '', icon: '' }])
  assert.ok(good.includes('href="https://a.com"'))
  const bad = friendLinkCards([{ name: '坏链', url: 'javascript:alert(1)', description: '', icon: 'javascript:alert(2)' }])
  assert.ok(!bad.includes('javascript:'), 'javascript: 不得出现在输出里')
  assert.ok(bad.includes('fl-card'), '内容照常展示')
  assert.ok(bad.includes('fl-ico-letter'), '图标非法时退回字母图标')
})

/* ── 微博视频（B19）：写侧解析 / 读侧过滤 / 渲染 / site.js 镜像守卫 ──
 * 契约：一条微博最多 1 个视频，存 weibo.video 单列 JSON（src/db.ts parseWeiboVideo / weiboVideoView）；
 * 渲染在 render.ts weiboVideoHtml（单行输出），site.js wbVideoHtmlJs 是它的手工 ES5 镜像。 */

test('parseWeiboVideo：站内 /images/ 与 http(s) 放行，非法一律 null，宽高纠偏', () => {
  assert.deepEqual(parseWeiboVideo({ url: '/images/u/202610/a.mp4', poster: '/images/u/202610/a.jpg', w: 1280, h: 720 }), {
    url: '/images/u/202610/a.mp4',
    poster: '/images/u/202610/a.jpg',
    w: 1280,
    h: 720,
  })
  assert.deepEqual(parseWeiboVideo({ url: 'https://cdn.example.com/v.webm' }), {
    url: 'https://cdn.example.com/v.webm',
    poster: '',
    w: 0,
    h: 0,
  })
  // 多余键丢弃；宽高越界 / 非数字一律归 0
  assert.deepEqual(parseWeiboVideo({ url: '/images/u/a.mp4', extra: 'x', w: 'abc', h: -3 }), {
    url: '/images/u/a.mp4',
    poster: '',
    w: 0,
    h: 0,
  })
  assert.deepEqual(parseWeiboVideo({ url: '/images/u/a.mp4', w: 99999, h: 1.9 }), { url: '/images/u/a.mp4', poster: '', w: 10000, h: 1 })
  // poster 非法当没填，不影响视频本身
  assert.deepEqual(parseWeiboVideo({ url: '/images/u/a.mp4', poster: 'javascript:alert(1)' }), {
    url: '/images/u/a.mp4',
    poster: '',
    w: 0,
    h: 0,
  })
  for (const bad of [{ url: 'javascript:alert(1)' }, { url: 'data:video/mp4;base64,AA' }, { url: '  ' }, {}, null, 'x', 42, []])
    assert.equal(parseWeiboVideo(bad), null)
})

test('weiboVideoView 读侧：空串 / 脏 JSON / 非法 scheme 一律 null（不流进 <video src>）', () => {
  assert.equal(weiboVideoView({ video: '' }), null)
  assert.equal(weiboVideoView({ video: '不是 JSON' }), null)
  assert.equal(weiboVideoView({ video: JSON.stringify({ url: 'javascript:alert(1)' }) }), null)
  assert.deepEqual(weiboVideoView({ video: JSON.stringify({ url: '/images/u/a.mp4', poster: '/images/u/a.jpg', w: 720, h: 1280 }) }), {
    url: '/images/u/a.mp4',
    poster: '/images/u/a.jpg',
    w: 720,
    h: 1280,
  })
})

test('weiboVideoHtml：控件 / 占位比例 / 封面帧到位，属性过转义，单行输出', () => {
  const html = weiboVideoHtml({ url: '/images/u/a.mp4', poster: '/images/u/a.jpg', w: 1280, h: 720 })
  assert.match(html, /<video controls playsinline preload="metadata" poster="\/images\/u\/a\.jpg" style="aspect-ratio:1280\/720">/)
  assert.match(html, /<source src="\/images\/u\/a\.mp4" type="video\/mp4">/)
  assert.ok(!html.includes('wb-video-badge'), '有封面帧就不出 ▶ 角标')
  assert.ok(!html.includes('\n'), '必须单行——site.js 镜像靠逐字节比对')
  const portrait = weiboVideoHtml({ url: '/images/u/v.webm', poster: '', w: 720, h: 1280 })
  assert.match(portrait, /wb-video is-portrait is-plain/)
  assert.match(portrait, /type="video\/webm"/)
  assert.match(portrait, /wb-video-badge/)
  assert.ok(!weiboVideoHtml({ url: '/images/u/a.mp4', poster: '', w: 0, h: 0 }).includes('aspect-ratio'), '未知宽高不写占位比例')
  assert.ok(weiboVideoHtml({ url: '/images/u/a".mp4', poster: '', w: 0, h: 0 }).includes('src="/images/u/a&quot;.mp4"'), '属性上下文必须转义')
})

test('微博卡片：媒体区顺序为 正文 → 视频 → 配图', () => {
  const html = weiboCards({
    ...base,
    items: [{ ...item, images: ['/images/u/b.jpg'], video: { url: '/images/u/a.mp4', poster: '/images/u/a.jpg', w: 1280, h: 720 } }],
  })
  const iText = html.indexOf('wb-text')
  const iVideo = html.indexOf('wb-video')
  const iImgs = html.indexOf('wb-imgs')
  assert.ok(iText >= 0 && iVideo > iText && iImgs > iVideo, '顺序应为 正文 → 视频 → 配图')
})

test('首页微博入口卡：视频卡无正文时兜底文案为「发了一段视频」，封面帧充当初图', () => {
  const html = weiboHomeEntry({
    items: [{ ...item, content: '', images: [], video: { url: '/images/u/a.mp4', poster: '/images/u/a.jpg', w: 1280, h: 720 } }],
    total: 1,
  })
  assert.match(html, /发了一段视频/)
  assert.match(html, /wb-home-thumb"><img src="\/images\/u\/a\.jpg@192\.webp"/)
})

// 镜像守卫（与 tests/outlink.test.ts 同款切片手法）：site.js 无构建链，把镜像段包成工厂在 Node 里跑，
// 跟服务端同输入逐字节比对——历史上捕获组错位就是这东西没盯住才漏到线上的
test('site.js wbVideoHtmlJs 镜像：与服务端 weiboVideoHtml 逐字节一致', () => {
  const src = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  const seg = src.slice(src.indexOf('// 视频块与后端 render.ts weiboVideoHtml 同口径'), src.indexOf('// 失败反馈'))
  assert.ok(seg.includes('function wbVideoHtmlJs'), 'site.js 切片失败：镜像段不在预期位置')
  const factory = new Function('esc', 'T', seg + '\n;return { wbVideoHtmlJs: wbVideoHtmlJs }')
  const client = factory(esc, (zh: string) => zh) as { wbVideoHtmlJs: (v: unknown) => string }
  const samples = [
    { url: '/images/u/a.mp4', poster: '/images/u/a.jpg', w: 1280, h: 720 },
    { url: '/images/u/v.webm', poster: '', w: 720, h: 1280 },
    { url: 'https://cdn.example.com/x.mp4', poster: 'https://cdn.example.com/x.jpg', w: 0, h: 0 },
    { url: '/images/u/a.mp4', poster: '', w: 0, h: 0 },
  ]
  for (const s of samples) assert.equal(client.wbVideoHtmlJs(s), weiboVideoHtml(s, false), '双端输出必须一致：' + s.url)
})

test('25MB 口径同源：共享 media.js 的 VIDEO_MAX_BYTES 等于 store.ts MAX_UPLOAD_BYTES（前后台只此一份）', () => {
  const src = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8')
  const m = src.match(/VIDEO_MAX_BYTES = (\d+) \* 1024 \* 1024/)
  assert.ok(m, 'media.js 未声明 VIDEO_MAX_BYTES')
  assert.equal(Number(m[1]) * 1024 * 1024, MAX_UPLOAD_BYTES, 'media.js 的体积上限与服务端漂移了')
  for (const file of ['../public/site.js', '../public/admin/app.js']) {
    const other = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(!/VIDEO_MAX_BYTES = \d+/.test(other), file + ' 不应再自分一份 VIDEO_MAX_BYTES（应取 XWMedia）')
  }
})

// ── iPhone 上传（2026-10-13 站长手机实测）：选择器 accept 与 .mov 容器归一化 ──
// accept 只列 mp4/webm 时，iOS 的「照片图库」会把 iPhone 拍的 .mov 视频整批筛掉（一个都不显示）；
// 选进来之后还要把 ftyp 里的 'qt  ' 品牌改写成 mp4，浏览器与上传端点才认。

test('media.js patchFtypBrand：iPhone 的 qt 品牌就地改写成 isom，其它文件一律不动', () => {
  const src = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8')
  const seg = src.slice(src.indexOf('/** ISO-BMFF 容器归一化'), src.indexOf('/** 粗略探测有没有 HEVC'))
  assert.ok(seg.includes('function patchFtypBrand'), 'media.js 切片失败：patchFtypBrand 不在预期位置')
  const patch = new Function(seg + '\n;return patchFtypBrand')() as (head: Uint8Array) => boolean

  // iPhone 录制：box size 24、主品牌 'qt  '、兼容品牌列表里还有一个 'qt  '，后面跟着 mdat 长度
  const mov = new Uint8Array([
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0, 0, 2, 0, 0x71, 0x74, 0x20, 0x20, 0, 0, 0, 8,
  ])
  const rest = [...mov.slice(20)]
  assert.equal(patch(mov), true)
  assert.equal(String.fromCharCode(...mov.slice(8, 12)), 'isom', '主品牌应改成 isom')
  assert.equal(String.fromCharCode(...mov.slice(16, 20)), 'isom', '兼容品牌里的 qt 也要改')
  assert.deepEqual([...mov.slice(20)], rest, 'ftyp 之外的字节不得改动')

  // 已经是 mp4（isom）/ 不是 ISO-BMFF / 文件头太短，都不动
  assert.equal(patch(new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0])), false)
  assert.equal(
    patch(new Uint8Array([0, 0, 0, 24, 0x77, 0x69, 0x64, 0x65, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])),
    false
  )
  assert.equal(patch(new Uint8Array([0, 0, 0, 16, 0x66])), false)
})

test('media.js detectHevc：认出 hvc1 / hev1，纯 H.264 不误报', async () => {
  const src = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8')
  const seg = src.slice(src.indexOf('/** 粗略探测有没有 HEVC'), src.indexOf('/** 上传前的视频整理'))
  assert.ok(seg.includes('function detectHevc'), 'media.js 切片失败：detectHevc 不在预期位置')
  const detect = new Function(seg + '\n;return detectHevc')() as (f: File) => Promise<boolean>

  assert.equal(await detect(new File([new Uint8Array([0, 0, 0, 8, 0x68, 0x76, 0x63, 0x31, 0, 0, 0, 8])], 'a.mov')), true)
  assert.equal(await detect(new File([new Uint8Array([0, 0, 0, 8, 0x61, 0x76, 0x63, 0x31, 0, 0, 0, 8])], 'b.mov')), false)
})

test('前后台共用一份媒体工具：video/* 选择器与 ftyp 归一化只在 media.js 实现（副本已清除）', () => {
  const media = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8')
  assert.match(media, /VIDEO_ACCEPT = 'video\/\*'/, 'media.js 的 VIDEO_ACCEPT 必须是 video/*')
  assert.ok(media.includes('function patchFtypBrand'), 'media.js 缺少 ftyp 容器归一化')
  for (const file of ['../public/site.js', '../public/admin/app.js', '../public/admin/editor.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(!src.includes('function patchFtypBrand'), file + ' 不应再自带 patchFtypBrand 副本')
    assert.ok(!/VIDEO_ACCEPT = 'video/.test(src), file + ' 不应再自带 VIDEO_ACCEPT 副本')
  }
  // 前后台都从共享模块取用
  const site = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../public/admin/app.js', import.meta.url), 'utf8')
  assert.ok(site.includes('window.XWMedia'), 'site.js 应使用共享 XWMedia')
  assert.ok(app.includes("import '../media.js'") && app.includes('window.XWMedia'), 'app.js 应引入共享 media.js')
})

// 回归（2026-10-13 站长实测）：B19 落地时三处入口只接了两处——前台 /weibo 的发布框
// （render.ts weiboComposer）漏了媒体入口，于是「想传视频只能点加图」：iOS 图库里看不到视频、
// 桌面端也选不出 mp4。站长随后拍板：不要独立的视频按钮，图片与视频共用一个选择器，
// 只留「一条微博最多 1 个视频」的约束。这里把「唯一媒体按钮 + 视频容器 + accept 含 video/*」钉死。
test('前台发布框：媒体按钮只有一个（图片/视频共用），视频预览容器到位', () => {
  const html = weiboComposer({ adminName: '站长' })
  assert.ok(html.includes('class="wb-composer-video"'), '前台发布框缺视频预览容器')
  assert.equal((html.match(/class="wb-composer-add"/g) || []).length, 1, '媒体按钮应恰好一个')
  assert.ok(!html.includes('wb-composer-add-video'), '独立视频按钮已按站长意见去掉')
  // site.js 查的容器类名 / accept 两边对齐（accept 必须含 video/*，否则 iOS 图库筛掉 .mov）
  const site = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  assert.ok(site.includes('.wb-composer-video'), 'site.js 未接线 .wb-composer-video')
  assert.match(site, /image\/jpeg,image\/png,image\/webp,image\/gif,' \+ VIDEO_ACCEPT/, '前台媒体入口的 accept 应拼上 VIDEO_ACCEPT')
  const app = readFileSync(new URL('../public/admin/app.js', import.meta.url), 'utf8')
  assert.ok(app.includes('${VIDEO_ACCEPT}'), '后台媒体入口的 accept 应拼上 VIDEO_ACCEPT')
})

// 拖拽上传（2026-12-23）：发布框原先只在自身那一小块监听 drop，拖偏一点浏览器就会直接打开视频、
// 把写了一半的草稿顶掉。现改为整页投放（document 级监听 + 整页遮罩提示），且不展开 dataTransfer
// 的 types / files（Safari 的 DOMStringList / FileList 不保证可迭代）。
test('微博拖拽上传：前后台都整页接管 Files 拖拽并显示投放遮罩（Safari 兼容）', () => {
  for (const file of ['../public/site.js', '../public/admin/app.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.ok(src.includes("document.addEventListener('dragenter'"), file + ' 应整页监听 dragenter')
    assert.ok(src.includes("document.addEventListener('dragover'"), file + ' 应整页监听 dragover')
    assert.ok(src.includes("document.addEventListener('drop'"), file + ' 应整页监听 drop')
    assert.ok(src.includes('wb-drop-mask'), file + ' 缺少整页拖拽投放遮罩')
    assert.ok(!/\[\.\.\.\(e\.dataTransfer/.test(src), file + ' 不要展开 dataTransfer.types / files（Safari 兼容）')
    assert.ok(src.includes('hasDraggedFiles'), file + ' 缺少 Files 类型判定（不依赖展开语法）')
  }
  const site = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  assert.ok(site.includes('function mountDropZone') && site.includes('dropZones'), 'site.js 的发布框与卡片编辑应共用同一套整页投放')
})

// 回归（2026-12-30 线上）：前台遮罩创建时漏了初始隐藏，CSS 又是 display:flex，结果一进微博页就整页盖着「松开即可上传」。
// 现改为前后台一致：CSS 默认 display:none，只有拖入带 Files 的内容（dragenter / dragover）才加 .is-on 显示。
test('微博拖拽遮罩：默认隐藏，只有拖入 Files 才显示，拖出窗口/失焦要收起', () => {
  const site = readFileSync(new URL('../public/site.js', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../public/admin/app.js', import.meta.url), 'utf8')
  for (const file of ['../src/themes/wechat.css', '../src/themes/minimal.css', '../public/admin/admin.css']) {
    const css = readFileSync(new URL(file, import.meta.url), 'utf8')
    const m = /\.wb-drop-mask\s*\{([^}]*)\}/.exec(css)
    assert.ok(m, file + ' 缺少 .wb-drop-mask 样式')
    assert.ok(/display:\s*none/.test(m![1]), file + ' .wb-drop-mask 默认必须 display:none')
    assert.ok(/\.wb-drop-mask\.is-on\s*\{[^}]*display:\s*flex/.test(css), file + ' 缺少 .wb-drop-mask.is-on 的显示态')
  }
  assert.ok(!/mask\.hidden\s*=/.test(site), '前台遮罩不要用 hidden 属性控制显隐（默认必须靠 CSS 隐藏）')
  assert.ok(!/dropMask\.hidden\s*=/.test(app), '后台遮罩不要用 hidden 属性控制显隐')
  const gateAt = site.indexOf('function hasDraggedFiles')
  const showAt = site.indexOf("mask.classList.add('is-on')")
  assert.ok(gateAt > 0 && showAt > gateAt, '遮罩显示必须位于 Files 判定之后')
  assert.ok(site.includes("mask.classList.remove('is-on')") && site.includes('function resetDropUi'), '缺少前台遮罩收起逻辑')
  assert.ok(site.includes('function dropLeftWindow') && site.includes("window.addEventListener('blur', resetDropUi)"), '前台缺少拖出窗口 / 失焦时的遮罩兜底收起')
  assert.ok(app.includes('e.relatedTarget') && app.includes("window.addEventListener('blur', onBlur)"), '后台缺少拖出窗口 / 失焦时的遮罩兜底收起')
  // 2026-12-30 提交说明提到 Esc 取消但两端都没监听 keydown，这里补上并钉死
  assert.ok(site.includes("e.key === 'Escape'") && site.includes("addEventListener('keydown'"), '前台缺少 Esc 收起遮罩')
  assert.ok(app.includes("e.key === 'Escape'") && app.includes("addEventListener('keydown', onKey)"), '后台缺少 Esc 收起遮罩')
})

// 回归（2026-10-13 站长上传失败）：prepareVideo 曾把「品牌无需改写」当成「不认识的格式」——
// macOS 常把 .mp4 报成 video/quicktime（内容品牌是 isom），于是被直接拒掉。现在只认文件头。
test('media.js prepareVideo：只认文件头——声明成 quicktime 的 isom 文件不再被误拒', async () => {
  const src = readFileSync(new URL('../public/media.js', import.meta.url), 'utf8')
  const seg = src.slice(src.indexOf('/** ISO-BMFF 容器归一化'), src.indexOf('/** 上传视频（带百分比回调）'))
  assert.ok(seg.includes('function prepareVideo') && seg.includes('function patchFtypBrand'), 'media.js 切片失败：视频工具段不在预期位置')
  const api = new Function('T', 'File', seg + '\n;return { prepareVideo }')((zh: string) => zh, File) as {
    prepareVideo: (f: File) => Promise<{ file?: File; hevc?: boolean; error?: boolean }>
  }
  const iso = (brand: string) =>
    new Uint8Array([
      0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70,
      ...brand.split('').map((c) => c.charCodeAt(0)),
      0, 0, 2, 0,
      ...brand.split('').map((c) => c.charCodeAt(0)),
      0, 0, 0, 8, 1, 2, 3, 4,
    ])

  const r1 = await api.prepareVideo(new File([iso('isom')], 'a.mp4', { type: 'video/quicktime' }))
  assert.ok(!r1.error, 'isom 品牌声明成 quicktime 时不该被拒')
  assert.equal(r1.file!.type, 'video/mp4')
  assert.equal(r1.file!.name, 'a.mp4')

  const r2 = await api.prepareVideo(new File([iso('qt  ')], 'b.mov', { type: 'video/quicktime' }))
  assert.ok(!r2.error)
  assert.equal(r2.file!.type, 'video/mp4')
  assert.equal(r2.file!.name, 'b.mp4', 'qt 视频归一化后扩展名对齐 mp4')
  const head = new Uint8Array(await r2.file!.slice(0, 16).arrayBuffer())
  assert.equal(String.fromCharCode(...head.slice(8, 12)), 'isom', 'qt 品牌应被就地改写成 isom')

  const r3 = await api.prepareVideo(
    new File([new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20])], 'c.avi', { type: 'video/x-msvideo' })
  )
  assert.equal(r3.error, true, '非 ISO-BMFF 容器应回 error')

  const r4 = await api.prepareVideo(new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0])], 'd.webm', { type: '' }))
  assert.ok(!r4.error)
  assert.equal(r4.file!.type, 'video/webm')
})

// ── 微博阅读量（前端曝光埋点，服务端 /public/weibo/views 累加）──
test('阅读量：四位数以内原样，上万折成「1.2 万」，脏值按 0', () => {
  assert.equal(fmtWeiboViews(0), '0')
  assert.equal(fmtWeiboViews(7), '7')
  assert.equal(fmtWeiboViews(9999), '9999')
  assert.equal(fmtWeiboViews(10000), '1 万')
  assert.equal(fmtWeiboViews(12345), '1.2 万')
  assert.equal(fmtWeiboViews(99999), '10 万')
  // 负数 / undefined / NaN 一律 0：底栏不能出现 NaN
  assert.equal(fmtWeiboViews(-3), '0')
  assert.equal(fmtWeiboViews(NaN), '0')
})

test('阅读量：卡片底栏是纯文本胶囊（span.wb-views），不是按钮', () => {
  const html = weiboCards(base)
  assert.match(html, /<span class="wb-action wb-views" title="阅读量">/)
  assert.match(html, /wb-views[\s\S]*?<b>128<\/b>/)
  // 不能带 data-act / type=button 之类会让站点交互脚本认领的属性
  assert.doesNotMatch(html, /<button[^>]*wb-views/)
  assert.doesNotMatch(html, /wb-views[^>]*data-(?:type|id|slug)=/)
})

test('阅读量：0 也照常渲染（底栏结构不随数字出现/消失）', () => {
  const html = weiboCards({ ...base, items: [{ ...item, views: 0 }] })
  assert.match(html, /wb-views[\s\S]*?<b>0<\/b>/)
})

// ── 微博长文折叠（超过 5 行折起来，site.js 按实际溢出放按钮）──
test('长文折叠：正文挂 data-wb-text + 唯一 id，「显示全文」默认 hidden', () => {
  const html = weiboCards(base)
  assert.match(html, /<div class="wb-text" data-wb-text id="wb-text-42">/)
  // 按钮必须默认藏起来：真实行数只有浏览器量得出来（同 200 字宽屏 4 行、窄屏 9 行），
  // 服务端先放出来会在短文上挂一个点了没反应的按钮
  assert.match(
    html,
    /<div class="wb-more" data-wb-more-wrap hidden><button class="wb-more-btn" type="button" data-wb-more aria-expanded="false" aria-controls="wb-text-42">显示全文<\/button><\/div>/,
  )
})

test('长文折叠：折叠容器紧跟在正文后面（site.js 靠 nextElementSibling 找它）', () => {
  const html = weiboCards({ ...base, items: [{ ...item, images: ['/images/u/a.jpg'] }] })
  // 正文 → 折叠按钮 → 图片 → 底栏，顺序不能乱：按钮在正文下方、媒体上方
  assert.match(html, /wb-text-42">[\s\S]*?<\/div>\s*<div class="wb-more"[\s\S]*?<\/div>\s*<div class="wb-imgs wb-imgs-1"/)
})

test('长文折叠：无正文的纯媒体微博不渲染折叠容器', () => {
  const html = weiboCards({ ...base, items: [{ ...item, content: '', images: ['/images/u/a.jpg'] }] })
  assert.doesNotMatch(html, /data-wb-text/)
  assert.doesNotMatch(html, /data-wb-more/)
})

// ── 微博引用（转发）──
const quotedRow = {
  id: 900,
  content: '被引用的旧微博：\n第二行写点长的内容，验证换行会被折叠成空格。',
  images: '["/images/u/a.jpg","/images/u/b.jpg","/images/u/c.jpg","/images/u/d.jpg"]',
  video: '',
  topics: '[]',
  status: 'published' as const,
  pinned: 0,
  likes: 0,
  views: 0,
  quote_id: 0,
  published_at: 1759600000000,
  created_at: 1759600000000,
  updated_at: 1759600000000,
  deleted_at: null,
}

test('引用视图：换行折成空格、图最多 3 张、总数单独记', () => {
  const q = weiboQuoteView(quotedRow)
  assert.equal(q.id, 900)
  assert.ok(!q.text.includes('\n'), '摘要里不能留换行（引用块是单段预览）')
  assert.equal(q.images.length, 3)
  assert.equal(q.imageTotal, 4)
  assert.equal(q.created_at, 1759600000000)
})

test('引用视图：超长正文截断到 140 字并加省略号', () => {
  const q = weiboQuoteView({ ...quotedRow, content: '字'.repeat(300) })
  assert.equal(q.text.length, 141)
  assert.ok(q.text.endsWith('…'))
})

test('引用视图：纯视频微博用封面帧当缩略图，正文补「（视频）」', () => {
  const q = weiboQuoteView({
    ...quotedRow,
    content: '',
    images: '[]',
    video: JSON.stringify({ url: '/images/u/v.mp4', poster: '/images/u/v.jpg', w: 1280, h: 720 }),
  })
  assert.equal(q.text, '（视频）')
  assert.deepEqual(q.images, ['/images/u/v.jpg'])
})

test('引用块：整块是链接指向原微博锚点，内部不套 <a>（嵌套链接非法）', () => {
  const html = weiboQuoteHtml(weiboQuoteView(quotedRow))
  assert.match(html, /^<a class="wb-quote" href="\/weibo\?wb=900#wb-900"/)
  assert.equal((html.match(/<a /g) || []).length, 1)
  assert.match(html, /wb-quote-imgs[\s\S]*?wb-quote-more">\+1</)
  assert.match(html, /wb-quote-meta/)
})

test('引用块：原微博不可见时只留占位，不透露内容', () => {
  const html = weiboQuoteHtml({ id: 900, text: '', images: [], imageTotal: 0, created_at: 0, gone: true })
  assert.match(html, /class="wb-quote is-gone"/)
  assert.match(html, /引用的微博已不可见/)
  assert.doesNotMatch(html, /href=/, '占位不能是链接（点进去也没有）')
})

test('卡片：引用块排在正文之后、配图之前', () => {
  const html = weiboCards({
    ...base,
    items: [{ ...item, images: ['/images/u/x.jpg'], quoted: weiboQuoteView(quotedRow) }],
  })
  assert.match(html, /wb-text-42"[\s\S]*?wb-quote[\s\S]*?wb-imgs/)
})

test('引用按钮：只有管理员渲染，访客 HTML 里不存在', () => {
  assert.doesNotMatch(weiboCards(base), /data-wb-quote=/)
  const adminHtml = weiboCards({ ...base, adminName: '站长' })
  assert.match(adminHtml, /data-wb-quote="42"/)
  assert.match(adminHtml, /href="\/weibo\?quote=42#wb-composer"/)
})

test('发布框：引用条默认隐藏，带引用时预填 id 与摘要', () => {
  const empty = weiboComposer({ adminName: '站长' })
  assert.match(empty, /data-quote-strip hidden/)
  assert.match(empty, /data-quote-id value=""/)
  const filled = weiboComposer({ adminName: '站长', quoted: weiboQuoteView(quotedRow) })
  assert.match(filled, /data-quote-strip>/)
  assert.match(filled, /data-quote-id value="900"/)
  assert.match(filled, /引用 · /)
  assert.match(filled, /被引用的旧微博/)
})

test('weiboItemView：行 → 视图统一收口，拷全 views / 图片 / 视频 / 评论数', () => {
  const row = {
    id: 7,
    content: '一条微博',
    images: '["/images/u/a.jpg"]',
    video: '',
    topics: '[]',
    status: 'published' as const,
    pinned: 1,
    likes: 5,
    views: 4321,
    published_at: 1759651200000,
    created_at: 1759600000000,
    updated_at: 1759600000000,
    deleted_at: null,
  }
  const v = weiboItemView(row, 2)
  assert.equal(v.views, 4321)
  assert.equal(v.likes, 5)
  assert.equal(v.commentCount, 2)
  assert.equal(v.pinned, true)
  assert.deepEqual(v.images, ['/images/u/a.jpg'])
  // 时间取 published_at 优先（草稿才回落 created_at）
  assert.equal(v.created_at, 1759651200000)
  assert.equal(weiboItemView({ ...row, published_at: null }).created_at, 1759600000000)
})

// ── 微博链接卡：正文第一个外链的 OG 摘要（写侧 src/api.ts resolveWeiboLink → 存库 → 读侧 weiboLinkView）──
test('firstWeiboUrl：只认第一个 http(s)，尾部标点与紧贴的汉字都不吞进链接', () => {
  assert.equal(firstWeiboUrl('看这个 https://example.com/a?b=1。不错'), 'https://example.com/a?b=1')
  assert.equal(firstWeiboUrl('https://x.com的官网'), 'https://x.com')
  assert.equal(firstWeiboUrl('结尾带句号 https://example.com/a.'), 'https://example.com/a')
  assert.equal(firstWeiboUrl('https://a.com/1 还有 https://b.com/2'), 'https://a.com/1')
  assert.equal(firstWeiboUrl('#只有话题 没有链接'), '')
})

test('weiboLinkView：非法 JSON / 非 http(s) / 相对地址一律当没有卡', () => {
  assert.equal(weiboLinkView(''), null)
  assert.equal(weiboLinkView('   '), null)
  assert.equal(weiboLinkView('不是 JSON'), null)
  assert.equal(weiboLinkView('{"url":"javascript:alert(1)"}'), null)
  assert.equal(weiboLinkView('{"url":"/post/2026-01-01"}'), null)
  assert.equal(weiboLinkView('{"url":"ftp://example.com/a"}'), null)
})

test('weiboLinkView：抓失败的 {url} 占位解析得出来，但不出卡（不生成只有域名的空壳）', () => {
  const v = weiboLinkView('{"url":"https://example.com/x"}')
  assert.ok(v)
  assert.equal(v.url, 'https://example.com/x')
  assert.equal(v.title, '')
  assert.equal(weiboLinkView('{"url":"https://example.com/x"}') && weiboLinkCardHtml(v), '')
})

test('weiboLinkCardHtml：外链仍走 /go 中间页，图带 no-referrer + lazy，摘要折行', () => {
  const html = weiboLinkCardHtml({
    url: 'https://example.com/post/1',
    title: '一篇被引用的文章',
    description: '摘要文字',
    image: 'https://cdn.example.com/cover.jpg',
    siteName: 'example.com',
  })
  assert.match(html, /<a class="wb-lc" href="\/go\?u=https%3A%2F%2Fexample\.com%2Fpost%2F1"/)
  assert.match(html, /rel="noopener noreferrer nofollow"/)
  assert.match(html, /<img src="https:\/\/cdn\.example\.com\/cover\.jpg" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">/)
  assert.match(html, /<span class="wb-lc-host">example\.com<\/span>/)
  assert.match(html, /<span class="wb-lc-title">一篇被引用的文章<\/span>/)
  assert.match(html, /<span class="wb-lc-desc">摘要文字<\/span>/)
})

test('weiboLinkCardHtml：无图退文字卡，无 siteName 用域名兜底，缺摘要就不出那一行', () => {
  const html = weiboLinkCardHtml({ url: 'https://news.example.com/a', title: '标题', description: '', image: '', siteName: '' })
  assert.match(html, /class="wb-lc is-text"/)
  assert.doesNotMatch(html, /wb-lc-media/)
  assert.doesNotMatch(html, /wb-lc-desc/)
  assert.match(html, /<span class="wb-lc-host">news\.example\.com<\/span>/)
})

test('weiboLinkCardHtml：og:image 只放行 http(s)（第三方页面抓来的值不进 src）', () => {
  const v = weiboLinkView(
    JSON.stringify({ url: 'https://example.com/a', title: 'T', image: 'javascript:alert(1)', siteName: 'example.com' })
  )
  assert.ok(v)
  assert.equal(v.image, '')
  assert.doesNotMatch(weiboLinkCardHtml(v), /<img/)
})

test('卡片：链接卡排在配图之后、底栏之前（图是内容主体，卡是附属信息）', () => {
  const html = weiboCards({
    ...base,
    items: [{ ...item, images: ['/images/u/a.jpg'], link: weiboLinkView('{"url":"https://example.com/a","title":"T"}') }],
  })
  assert.match(html, /wb-imgs[\s\S]*wb-lc[\s\S]*wb-foot/)
})

test('weiboItemView：行里的 link JSON 解析成视图，空串 / 坏数据当没有卡', () => {
  const row = {
    id: 9,
    content: '正文 https://example.com/a',
    images: '[]',
    video: '',
    topics: '[]',
    status: 'published' as const,
    pinned: 0,
    likes: 0,
    views: 0,
    quote_id: 0,
    link: '{"url":"https://example.com/a","title":"标题","description":"","image":"","siteName":"example.com"}',
    published_at: 1759651200000,
    created_at: 1759651200000,
    updated_at: 1759651200000,
    deleted_at: null,
  }
  const v = weiboItemView(row)
  assert.equal(v.link?.title, '标题')
  assert.equal(weiboItemView({ ...row, link: '' }).link, null)
  assert.equal(weiboItemView({ ...row, link: '坏数据' }).link, null)
})
