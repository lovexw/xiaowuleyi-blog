import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildPodcastRss,
  episodeNoText,
  podcastContentHtml,
  fmtPodcastDuration,
  fmtPodcastRssDuration,
  fmtPodcastStat,
  fmtTranscriptStamp,
  parsePodcastEpisodePayload,
  podcastLikeBtn,
  parsePodcastTranscript,
  podcastAudioUrl,
  podcastCoverUrl,
  podcastEnabled,
  podcastEpisodeContentHtml,
  podcastEpisodePath,
  podcastTitleOf,
  podcastAuthorOf,
  podcastDescriptionOf,
  podcastProgramCover,
  podcastView,
  type PodcastRow,
} from '../src/podcast.ts'
import { AUDIO_MIME_BY_EXT, AUDIO_MIMES, audioExtOf, parseRangeHeader, saveUpload, sniffAudioExt } from '../src/store.ts'
import { pageCacheKeyFor, isImageStorable } from '../src/pagecache.ts'
import { buildOnThisDayItems, DEFAULT_SETTINGS, listHomeFeed, podcastLikeDelta, recordPodcastPlay } from '../src/db.ts'
import { createD1 } from '../docker-poc/shims/d1.ts'
import type { SqlDb } from '../src/types.ts'
import { buildSitemap } from '../src/rss.ts'
import { siteNav } from '../src/render.ts'
import type { SettingsMap } from '../src/types.ts'

const baseSettings: SettingsMap = {
  ...DEFAULT_SETTINGS,
  siteName: '测试站',
  siteDescription: '站点描述',
  siteUrl: 'https://blog.example.com',
  podcastTitle: '小吴电台',
  podcastDescription: '聊聊技术与生活',
  podcastAuthor: '小吴',
  podcastCover: '/images/u/202601/cover.jpg',
  podcastCategory: 'Technology',
  podcastEnabled: '1',
}

const row = (over: Partial<PodcastRow> = {}): PodcastRow => ({
  id: 7,
  title: '第一期 <script>',
  episode: 1,
  summary: '简介 & 内容',
  audio: '/images/u/202601/ep1.mp3',
  audio_size: 123456,
  audio_mime: 'audio/mpeg',
  duration: 125,
  transcript: '',
  cover: '/images/u/202601/ep1.jpg',
  plays: 0,
  listeners: 0,
  likes: 0,
  status: 'published',
  published_at: 1_700_000_000_000,
  created_at: 1_700_000_000_000,
  updated_at: 1_700_000_000_000,
  ...over,
})

/* ---------------- 纯函数：URL / 配置 / 格式化 ---------------- */

test('podcastEnabled：只有显式 1 才算启用（空串与 0 都关闭）', () => {
  assert.equal(podcastEnabled(baseSettings), true)
  assert.equal(podcastEnabled({ ...baseSettings, podcastEnabled: '' }), false)
  assert.equal(podcastEnabled({ ...baseSettings, podcastEnabled: '0' }), false)
  assert.equal(podcastEnabled({ ...baseSettings, podcastEnabled: 'true' }), false)
})

test('节目配置回退口径：标题/作者/简介置空时回退站点信息，封面回退头像再回退默认卡图', () => {
  const empty = { ...baseSettings, podcastTitle: '', podcastAuthor: '', podcastDescription: '', podcastCover: '', avatarUrl: '' }
  assert.equal(podcastTitleOf(empty), '测试站')
  assert.equal(podcastAuthorOf(empty), '测试站')
  assert.equal(podcastDescriptionOf(empty), '站点描述')
  assert.equal(podcastProgramCover(empty), '/og-default.png')
  assert.equal(podcastProgramCover({ ...empty, avatarUrl: '/images/u/a.png' }), '/images/u/a.png')
  assert.equal(podcastProgramCover({ ...empty, podcastCover: 'https://cdn.example.com/c.jpg', avatarUrl: '/images/u/a.png' }), 'https://cdn.example.com/c.jpg')
})

test('podcastAudioUrl：只收站内 /images/ 地址，拒绝外链/空白/引号/穿越', () => {
  assert.equal(podcastAudioUrl('/images/u/202601/a.mp3'), '/images/u/202601/a.mp3')
  assert.equal(podcastAudioUrl('/images/u/a b.mp3'), '')
  assert.equal(podcastAudioUrl('/images/../secret.mp3'), '')
  assert.equal(podcastAudioUrl('https://evil.example.com/a.mp3'), '')
  assert.equal(podcastAudioUrl('/images/u/"><script>.mp3'), '')
  assert.equal(podcastAudioUrl(''), '')
  assert.equal(podcastAudioUrl('/images/' + 'a'.repeat(600) + '.mp3'), '')
})

test('podcastCoverUrl：站内 /images/ 或 http(s) 外链，其余一律空串', () => {
  assert.equal(podcastCoverUrl('/images/u/c.jpg'), '/images/u/c.jpg')
  assert.equal(podcastCoverUrl('https://cdn.example.com/c.jpg'), 'https://cdn.example.com/c.jpg')
  assert.equal(podcastCoverUrl('javascript:alert(1)'), '')
  assert.equal(podcastCoverUrl('data:image/png;base64,AAAA'), '')
  assert.equal(podcastCoverUrl('/images/../x.jpg'), '')
})

test('时长与期号格式化：m:ss / h:mm:ss 与 HH:MM:SS，0 与非法返回空串', () => {
  assert.equal(fmtPodcastDuration(0), '')
  assert.equal(fmtPodcastDuration(-3), '')
  assert.equal(fmtPodcastDuration(65), '1:05')
  assert.equal(fmtPodcastDuration(3725), '1:02:05')
  assert.equal(fmtPodcastRssDuration(0), '')
  assert.equal(fmtPodcastRssDuration(65), '00:01:05')
  assert.equal(fmtPodcastRssDuration(3725), '01:02:05')
  assert.equal(episodeNoText(0), '')
  assert.equal(episodeNoText(1), 'EP.01')
  assert.equal(episodeNoText(100), 'EP.100')
})

test('parsePodcastEpisodePayload：标题必填、发布态必须有音频、草稿可只存标题、非法地址拒收', () => {
  const ok = parsePodcastEpisodePayload({
    title: '  第一期  ',
    episode: 3,
    summary: 'a\r\nb',
    audio: '/images/u/a.mp3',
    cover: '',
    duration: 61,
    transcript: '[0:00] 开场\r\n[0:42] 第一段',
    status: 'published',
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.value.title, '第一期')
    assert.equal(ok.value.episode, 3)
    assert.equal(ok.value.summary, 'a\nb')
    assert.equal(ok.value.duration, 61)
    assert.equal(ok.value.transcript, '[0:00] 开场\n[0:42] 第一段')
    assert.equal(ok.value.status, 'published')
  }
  assert.equal(parsePodcastEpisodePayload(null).ok, false)
  assert.equal(parsePodcastEpisodePayload({ title: '  ', status: 'draft' }).ok, false)
  assert.equal(parsePodcastEpisodePayload({ title: 'x'.repeat(61), status: 'draft' }).ok, false)
  const draft = parsePodcastEpisodePayload({ title: '草稿', status: 'draft' })
  assert.equal(draft.ok, true)
  const noAudio = parsePodcastEpisodePayload({ title: '要发布', status: 'published' })
  assert.equal(noAudio.ok, false)
  const badAudio = parsePodcastEpisodePayload({ title: '坏音频', audio: 'https://evil.example.com/a.mp3', status: 'draft' })
  assert.equal(badAudio.ok, false)
  const badCover = parsePodcastEpisodePayload({ title: '坏封面', cover: 'javascript:alert(1)', status: 'draft' })
  assert.equal(badCover.ok, false)
  // 数值夹回白名单区间，不信任客户端
  const clamped = parsePodcastEpisodePayload({ title: 'x', episode: 999999, duration: -5, status: 'draft' })
  assert.equal(clamped.ok, true)
  if (clamped.ok) {
    assert.equal(clamped.value.episode, 9999)
    assert.equal(clamped.value.duration, 0)
    assert.equal(clamped.value.transcript, '')
  }
  const tooLong = parsePodcastEpisodePayload({ title: '长文稿', transcript: '字'.repeat(30001), status: 'draft' })
  assert.equal(tooLong.ok, false)
})

test('parsePodcastTranscript：[mm:ss] / [h:mm:ss] 开段，散行并入上段，空段丢弃、越界时间戳当正文', () => {
  const segs = parsePodcastTranscript(
    [
      '开场前的散句',
      '[0:00] 大家好，欢迎收听',
      '第二行仍在同一段',
      '',
      '[0:42] 今天聊量子威胁与比特币',
      '[1:02:03] 一个多小时的段落',
      '  续行  ',
      '[1:75] 秒数越界不算标记，按正文并入上一段',
      '[2:00]',
      '只有时间戳的行开新段，正文在下一行',
      '[2:05]',
    ].join('\r\n')
  )
  assert.deepEqual(segs, [
    { t: 0, text: '开场前的散句' },
    { t: 0, text: '大家好，欢迎收听\n第二行仍在同一段' },
    { t: 42, text: '今天聊量子威胁与比特币' },
    { t: 3723, text: '一个多小时的段落\n续行\n[1:75] 秒数越界不算标记，按正文并入上一段' },
    { t: 120, text: '只有时间戳的行开新段，正文在下一行' },
  ])
  assert.deepEqual(parsePodcastTranscript(''), [])
  assert.deepEqual(parsePodcastTranscript('  \n\n'), [])
  // 无任何时间戳：整篇按 0 秒一段
  assert.deepEqual(parsePodcastTranscript('第一行\n第二行'), [{ t: 0, text: '第一行\n第二行' }])
  // 时间戳封顶（超长秒数不越界）
  assert.equal(parsePodcastTranscript('[99999:59] 很后面')[0].t, 359999)
})

test('fmtTranscriptStamp：0 秒显示 0:00，其余同 fmtPodcastDuration', () => {
  assert.equal(fmtTranscriptStamp(0), '0:00')
  assert.equal(fmtTranscriptStamp(42), '0:42')
  assert.equal(fmtTranscriptStamp(3725), '1:02:05')
})

test('podcastContentHtml：有文稿才渲染文字稿折叠块，段落带 data-pd-seek 与转义后的正文', () => {
  const d = {
    settings: baseSettings,
    episodes: [
      podcastView(row({ transcript: '[0:00] 开场 <b> & 欢迎\n[1:05] 第二段' }))!,
      podcastView(row({ id: 8, title: '无文稿', transcript: '' }))!,
    ],
  }
  const html = podcastContentHtml(d)
  assert.ok(html.includes('class="pd-tx"'))
  assert.ok(html.includes('文字稿 · 2 段'))
  assert.ok(html.includes('data-pd-seek="0"'))
  assert.ok(html.includes('data-pd-seek="65"'))
  assert.ok(html.includes('开场 &lt;b&gt; &amp; 欢迎'))
  assert.ok(html.includes('<span class="pd-tx-time">1:05</span>'))
  // 只有一篇有文稿：折叠块只出现一次
  assert.equal(html.split('class="pd-tx"').length - 1, 1)
  // 无文稿稿件的视图 transcript 为空数组
  assert.deepEqual(d.episodes[1].transcript, [])
})

test('podcastView：音频无效的行返回 null（不进前台列表），有效行补默认日期', () => {
  assert.equal(podcastView(row({ audio: 'https://evil/x.mp3' })), null)
  const v = podcastView(row({ published_at: null, cover: 'javascript:x' }))
  assert.ok(v)
  assert.equal(v!.audio, '/images/u/202601/ep1.mp3')
  assert.equal(v!.cover, '')
  assert.equal(v!.published_at, 1_700_000_000_000)
  assert.deepEqual(v!.transcript, [])
  const withTx = podcastView(row({ transcript: '[0:10] 大家好' }))
  assert.deepEqual(withTx!.transcript, [{ t: 10, text: '大家好' }])
})

/* ---------------- 音频魔数识别与 Range 解析 ---------------- */

const bytesOf = (...parts: (number | string)[]): ArrayBuffer => {
  const arr: number[] = []
  for (const p of parts) {
    if (typeof p === 'string') for (const ch of p) arr.push(ch.charCodeAt(0))
    else arr.push(p)
  }
  return new Uint8Array(arr).buffer
}

test('sniffAudioExt：按魔数识别 MP3 / M4A / AAC / OGG / WAV / FLAC，伪装内容一律拒绝', () => {
  assert.equal(sniffAudioExt(bytesOf('ID3', 3, 0, 0, 0, 0, 0, 0)), 'mp3')
  assert.equal(sniffAudioExt(bytesOf(0xff, 0xfb, 0x90, 0x00)), 'mp3')
  assert.equal(sniffAudioExt(bytesOf(0xff, 0xf1, 0x50, 0x80)), 'aac')
  assert.equal(sniffAudioExt(bytesOf('OggS', 0, 2, 0)), 'ogg')
  assert.equal(sniffAudioExt(bytesOf('fLaC', 0, 0, 0)), 'flac')
  assert.equal(sniffAudioExt(bytesOf('RIFF', 0, 0, 0, 0, 'WAVE')), 'wav')
  assert.equal(sniffAudioExt(bytesOf(0, 0, 0, 0x18, 'ftypM4A ', 0, 0, 0)), 'm4a')
  assert.equal(sniffAudioExt(bytesOf('<html>not audio</html>')), null)
  assert.equal(sniffAudioExt(bytesOf(0xff, 0xd8, 0xff, 0xe0)), null)
  assert.equal(sniffAudioExt(new ArrayBuffer(2)), null)
})

test('AUDIO_MIMES / audioExtOf：hasOwnProperty 挡原型链穿透，mime → 扩展名与落库 mime 一致', () => {
  assert.equal(audioExtOf('audio/mpeg'), 'mp3')
  assert.equal(audioExtOf('audio/x-m4a'), 'm4a')
  assert.equal(audioExtOf('audio/flac'), 'flac')
  assert.equal(audioExtOf('constructor'), undefined)
  assert.equal(audioExtOf('toString'), undefined)
  assert.equal(AUDIO_MIMES['audio/mp4'], 'm4a')
  assert.equal(AUDIO_MIME_BY_EXT.m4a, 'audio/mp4')
  assert.equal(AUDIO_MIME_BY_EXT.mp3, 'audio/mpeg')
})

test('parseRangeHeader：单段 bytes=、开放结尾、尾缀；越界 unsat；多段/非法忽略', () => {
  assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=100-', 1000), { start: 100, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=-50', 1000), { start: 950, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=900-2000', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=0-0', 1000), { start: 0, end: 0 })
  assert.equal(parseRangeHeader('bytes=1000-', 1000), 'unsatisfiable')
  assert.equal(parseRangeHeader('bytes=-0', 1000), 'unsatisfiable')
  assert.equal(parseRangeHeader('bytes=0-', 0), 'unsatisfiable')
  assert.equal(parseRangeHeader('bytes=0-10,20-30', 1000), null)
  assert.equal(parseRangeHeader('items=0-10', 1000), null)
  assert.equal(parseRangeHeader('bytes=-', 1000), null)
  assert.equal(parseRangeHeader(undefined, 1000), null)
})

test('图床边缘缓存：音频 200 可回填，206 切片与 404 不回填', () => {
  const mk = (status: number, type: string) => new Response('x', { status, headers: { 'Content-Type': type } })
  assert.equal(isImageStorable(mk(200, 'audio/mpeg')), true)
  assert.equal(isImageStorable(mk(200, 'audio/mp4')), true)
  assert.equal(isImageStorable(mk(206, 'audio/mpeg')), false)
  assert.equal(isImageStorable(mk(404, 'audio/mpeg')), false)
})

/* ---------------- RSS 订阅源 ---------------- */

test('buildPodcastRss：只出已发布且音频有效的单集，iTunes 字段与 enclosure 齐全，转义正确', () => {
  const rows = [
    row({ id: 7 }),
    row({ id: 8, status: 'draft', title: '草稿不该出现' }),
    row({ id: 9, audio: 'https://evil.example.com/x.mp3', title: '坏音频不该出现' }),
    row({ id: 10, episode: 0, duration: 0, cover: '', audio_mime: '', audio_size: 0, title: '无编号', published_at: 1_700_000_100_000 }),
  ]
  const xml = buildPodcastRss(baseSettings, rows, 'https://blog.example.com/')
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'))
  assert.ok(xml.includes('xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"'))
  assert.ok(xml.includes('<title>小吴电台</title>'))
  assert.ok(xml.includes('<itunes:author>小吴</itunes:author>'))
  assert.ok(xml.includes('<itunes:category text="Technology"/>'))
  assert.ok(xml.includes('<itunes:image href="https://blog.example.com/images/u/202601/cover.jpg"/>'))
  assert.ok(xml.includes('<atom:link href="https://blog.example.com/podcast.xml" rel="self" type="application/rss+xml"/>'))
  // item 7：标题/简介 XML 转义、enclosure 绝对地址与 length/type、itunes 时长/期号/单集封面
  assert.ok(xml.includes('<title>第一期 &lt;script&gt;</title>'))
  assert.ok(xml.includes('<description>简介 &amp; 内容</description>'))
  assert.ok(xml.includes('<enclosure url="https://blog.example.com/images/u/202601/ep1.mp3" length="123456" type="audio/mpeg"/>'))
  assert.ok(xml.includes('<itunes:duration>00:02:05</itunes:duration>'))
  assert.ok(xml.includes('<itunes:episode>1</itunes:episode>'))
  assert.ok(xml.includes('<itunes:image href="https://blog.example.com/images/u/202601/ep1.jpg"/>'))
  assert.ok(xml.includes('<guid isPermaLink="false">podcast-ep-7</guid>'))
  // 单集独立页（/podcast/:id）作为 item link（2026-12）：站点列表页只是目录，具体单集才是被索引的落地页
  assert.ok(xml.includes('<link>https://blog.example.com/podcast/7</link>'))
  // 草稿与坏音频不进 feed
  assert.ok(!xml.includes('草稿不该出现'))
  assert.ok(!xml.includes('坏音频不该出现'))
  // 无编号单集：不出 itunes:episode / 时长；mime 默认 audio/mpeg；封面回退节目封面
  assert.ok(xml.includes('<title>无编号</title>'))
  assert.ok(xml.includes('<enclosure url="https://blog.example.com/images/u/202601/ep1.mp3" length="0" type="audio/mpeg"/>'))
  assert.ok(!xml.includes('<itunes:episode>0</itunes:episode>'))
  assert.ok(xml.includes('<lastBuildDate>'))
})

test('buildPodcastRss：空单集列表也输出合法 channel（订阅器仍能抓取节目信息），无 lastBuildDate', () => {
  const xml = buildPodcastRss(baseSettings, [], 'https://blog.example.com')
  assert.ok(xml.includes('<channel>'))
  assert.ok(xml.includes('</channel>'))
  assert.ok(!xml.includes('<item>'))
  assert.ok(!xml.includes('<lastBuildDate>'))
})

/* ---------------- 导航 / 页面缓存白名单 / schema 登记 ---------------- */

test('siteNav：podcast=true 才出现「播客」入口（compact 与完整两种布局同口径）', () => {
  const opts = { cls: 'wx-snav', categories: [{ name: '分类', slug: 'cat' }], tags: [], pages: [] }
  assert.ok(siteNav({ ...opts, podcast: true }).includes('href="/podcast"'))
  assert.ok(!siteNav({ ...opts, podcast: false }).includes('href="/podcast"'))
  assert.ok(!siteNav(opts).includes('href="/podcast"'))
  assert.ok(siteNav({ ...opts, compact: true, sticky: true, podcast: true }).includes('href="/podcast"'))
})

test('pageCache 白名单：/podcast 页面与 /podcast.xml 订阅源都可进边缘缓存，其它非白名单不放行', () => {
  const key = (url: string) =>
    pageCacheKeyFor({ method: 'GET', url, cookie: '', grayscale: false, epoch: '0' })
  assert.ok(key('https://blog.example.com/podcast'))
  assert.ok(key('https://blog.example.com/podcast.xml'))
  assert.ok(key('https://blog.example.com/podcast.xml?x=1') === null, '未知 query 参数回源')
})

test('schema 登记：schema.sql 与 db.ts 增量表都有 podcast_episodes 与 idx_podcast_feed，设置键在 DEFAULT_SETTINGS', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  const dbSrc = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8')
  for (const src of [schema, dbSrc]) {
    assert.ok(src.includes('CREATE TABLE IF NOT EXISTS podcast_episodes'))
    assert.ok(src.includes('CREATE INDEX IF NOT EXISTS idx_podcast_feed'))
    // 文字稿列：新库建表与老库 ALTER 都要有（三处口径同步：schema.sql / SCHEMA_TABLES / SCHEMA_COLUMNS）
    assert.ok(src.includes('transcript'))
  }
  assert.ok(dbSrc.includes("ALTER TABLE podcast_episodes ADD COLUMN transcript TEXT NOT NULL DEFAULT ''"))
  assert.ok(schema.includes('podcast_episodes'))
  const keys = ['podcastEnabled', 'podcastTitle', 'podcastDescription', 'podcastAuthor', 'podcastCover', 'podcastCategory']
  for (const k of keys) assert.ok(k in DEFAULT_SETTINGS, `DEFAULT_SETTINGS 缺 ${k}`)
})

test('备份清单与整站包清单都含 podcast_episodes；媒体审计引用列登记 audio 与 cover', () => {
  const backup = readFileSync(new URL('../src/backup.ts', import.meta.url), 'utf8')
  const bundle = readFileSync(new URL('../src/sitebundle.ts', import.meta.url), 'utf8')
  const audit = readFileSync(new URL('../src/audit.ts', import.meta.url), 'utf8')
  assert.ok(backup.includes("'podcast_episodes'"))
  assert.ok(bundle.includes("'podcast_episodes'"))
  assert.ok(bundle.includes("db, 'podcast_episodes', 'audio, cover'"))
  assert.ok(audit.includes("{ table: 'podcast_episodes', col: 'audio', mode: 'small' }"))
  assert.ok(audit.includes("{ table: 'podcast_episodes', col: 'cover', mode: 'small' }"))
})

test('saveUpload 传空 ext 时落库键不带扩展名（播客音频避开 CDN 静态扩展名缓存剥 Range）', async () => {
  const stored: string[] = []
  const env = {
    IMAGES: { put: async (key: string) => void stored.push(key) },
    DB: { prepare: () => ({ bind: () => ({ run: async () => undefined }) }) },
  } as unknown as Parameters<typeof saveUpload>[0]
  const url = await saveUpload(env, new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]).buffer, 'audio/mpeg', 'a.mp3', '')
  assert.match(url, /^\/images\/u\/\d{6}\/[a-z0-9]+$/)
  assert.equal(stored[0], url.slice('/images/'.length))
  assert.ok(!stored[0].includes('.'), '键不得带扩展名')
  // 带扩展名的常规上传不受影响
  const img = await saveUpload(env, new Uint8Array([1, 2, 3]).buffer, 'image/png', 'a.png', 'png')
  assert.match(img, /^\/images\/u\/\d{6}\/[a-z0-9]+\.png$/)
})

/* ---------------- 单集独立页 / 历史上的今天 / 首页混排 / 播客评论登记 ---------------- */

test('podcastEpisodeContentHtml：单集独立页含播放器标记、文稿跳转、返回与 RSS 入口，正文转义', () => {
  assert.equal(podcastEpisodePath(7), '/podcast/7')
  const ep = podcastView(row({ id: 7, transcript: '[0:00] 开场\n[1:05] 第二段 <b>' }))!
  const html = podcastEpisodeContentHtml({ settings: baseSettings, episode: ep })
  assert.ok(html.includes('data-pd-root'))
  assert.ok(html.includes('data-pd-ep'))
  assert.ok(html.includes('data-id="7"'))
  assert.ok(html.includes('class="pd-ep-single-title"'))
  assert.ok(html.includes('href="/podcast"'))
  assert.ok(html.includes('href="/podcast.xml"'))
  assert.ok(html.includes('data-pd-seek="65"'))
  assert.ok(html.includes('第二段 &lt;b&gt;'))
  assert.ok(!html.includes('第二段 <b>'))
})

test('buildOnThisDayItems：播客单集与文章/微博一起按时间倒序进「历史上的今天」', () => {
  const nowTs = Date.UTC(2026, 11, 17, 4, 0, 0)
  const items = buildOnThisDayItems(
    [{ key: 'hello', title: '旧文章', content: '', images: '', video: '', ts: Date.UTC(2025, 11, 17, 2) }],
    [],
    nowTs,
    [{ key: '3', title: '旧单集', content: '', images: '', video: '', ts: Date.UTC(2024, 11, 17, 2) }]
  )
  assert.equal(items[0].kind, 'post')
  const pod = items.find((i) => i.kind === 'podcast')
  assert.ok(pod)
  assert.equal(pod!.href, '/podcast/3')
  assert.equal(pod!.text, '旧单集')
  assert.equal(pod!.yearsAgo, 2)
  // 空标题单集不占位
  const none = buildOnThisDayItems([], [], nowTs, [{ key: '4', title: '  ', content: '', images: '', video: '', ts: Date.UTC(2024, 11, 17, 2) }])
  assert.equal(none.length, 0)
})

test('buildSitemap：播客单集独立页随栏目收录（/podcast/:id）', () => {
  const xml = buildSitemap(baseSettings, [], 'https://blog.example.com', [], [], 0, 1_700_000_000_000, [
    { id: 7, updated_at: 1_700_000_000_000 },
  ])
  assert.ok(xml.includes('<loc>https://blog.example.com/podcast</loc>'))
  assert.ok(xml.includes('<loc>https://blog.example.com/podcast/7</loc>'))
})

test('播客评论：schema.sql 与 db.ts 增量迁移都有 comments.podcast_id 与 idx_comments_podcast', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  const dbSrc = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8')
  const apiSrc = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
  assert.ok(schema.includes('podcast_id INTEGER NOT NULL DEFAULT 0'))
  assert.ok(dbSrc.includes("ALTER TABLE comments ADD COLUMN podcast_id INTEGER NOT NULL DEFAULT 0"))
  assert.ok(dbSrc.includes('CREATE INDEX IF NOT EXISTS idx_comments_podcast ON comments (podcast_id, created_at)'))
  assert.ok(apiSrc.includes("api.post('/public/podcast/:id/comments'"))
  // 留言板等值必须同时排掉播客评论（post_id/weibo_id 均为 0 的播客评论不得混进留言板）
  assert.ok(dbSrc.includes('c.post_id = 0 AND c.weibo_id = 0 AND c.podcast_id = 0'))
  // 首页混排：db.ts 里有 listHomeFeed，pages.ts 首页列表按需调用
  const pagesSrc = readFileSync(new URL('../src/pages.ts', import.meta.url), 'utf8')
  assert.ok(dbSrc.includes('export async function listHomeFeed'))
  assert.ok(pagesSrc.includes('listHomeFeed(c.env.DB'))
  assert.ok(pagesSrc.includes('export async function renderPodcastEpisode'))
})

/* ---------------- 播放量 / 独立听众 / 点赞（2026-12） ---------------- */

test('fmtPodcastStat：上万折「万」，0 与非法收敛到 0；podcastLikeBtn 带 data-type=podcast', () => {
  assert.equal(fmtPodcastStat(0), '0')
  assert.equal(fmtPodcastStat(9999), '9999')
  assert.equal(fmtPodcastStat(10000), '1 万')
  assert.equal(fmtPodcastStat(12345), '1.2 万')
  assert.equal(fmtPodcastStat(-5), '0')
  assert.equal(fmtPodcastStat(Number.NaN), '0')
  const btn = podcastLikeBtn({ id: 7, likes: 12 })
  assert.ok(btn.includes('data-type="podcast"'))
  assert.ok(btn.includes('data-id="7"'))
  assert.ok(btn.includes('data-count>12</b>'))
})

test('单集列表与单集独立页都显示播放/收听数与点赞按钮；空数据也显示 0', () => {
  const ep = podcastView(row({ id: 7, plays: 12345, listeners: 66, likes: 5 }))!
  const list = podcastContentHtml({ settings: baseSettings, episodes: [ep] })
  for (const hay of [list, podcastEpisodeContentHtml({ settings: baseSettings, episode: ep })]) {
    assert.ok(hay.includes('data-pd-plays>1.2 万</span>'))
    assert.ok(hay.includes('data-pd-listeners>66</span>'))
    assert.ok(hay.includes('次播放'))
    assert.ok(hay.includes('人收听'))
    assert.ok(hay.includes('class="like-btn pd-like"'))
    assert.ok(hay.includes('data-type="podcast" data-id="7"'))
    assert.ok(hay.includes('data-count>5</b>'))
  }
})

test('播客统计与点赞 schema/迁移/备份/接口登记齐全', () => {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
  const dbSrc = readFileSync(new URL('../src/db.ts', import.meta.url), 'utf8')
  const apiSrc = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
  const backup = readFileSync(new URL('../src/backup.ts', import.meta.url), 'utf8')
  const bundle = readFileSync(new URL('../src/sitebundle.ts', import.meta.url), 'utf8')
  assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS podcast_listeners'))
  for (const col of ['plays', 'listeners', 'likes']) {
    assert.ok(dbSrc.includes(`ALTER TABLE podcast_episodes ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`), `缺 ${col} 老库迁移`)
  }
  // 混排查询带出真实统计列
  assert.ok(dbSrc.includes('episode, duration, plays, listeners'))
  assert.ok(apiSrc.includes("api.post('/public/like/podcast/:id'"))
  assert.ok(apiSrc.includes("api.post('/public/podcast/:id/play'"))
  assert.ok(apiSrc.includes("DELETE FROM podcast_listeners WHERE podcast_id = ?"))
  assert.ok(backup.includes("'podcast_listeners'"))
  assert.ok(bundle.includes("'podcast_listeners'"))
})

test('recordPodcastPlay / podcastLikeDelta / listHomeFeed：播放累计、按 vid 去重听众、点赞可取消、混排带统计', async () => {
  const db = createD1(':memory:') as unknown as SqlDb
  await db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  const now = 1_800_000_000_000
  await db
    .prepare("INSERT INTO podcast_episodes (id, title, episode, audio, status, published_at, created_at, updated_at) VALUES (1, '第一集', 1, '/images/u/a', 'published', ?, ?, ?)")
    .bind(now, now, now)
    .run()
  await db
    .prepare("INSERT INTO podcast_episodes (id, title, status, created_at, updated_at) VALUES (2, '草稿', 'draft', ?, ?)")
    .bind(now, now)
    .run()
  await db
    .prepare("INSERT INTO posts (slug, title, content, summary, tags, status, pinned, views, likes, published_at, created_at, updated_at) VALUES ('hello', '文章', '<p>x</p>', '', '[]', 'published', 0, 3, 4, ?, ?, ?)")
    .bind(now - 1000, now - 1000, now)
    .run()

  // 播放：无 vid 只加播放量；同 vid 重复只算一次听众；不同 vid 再加听众；草稿不可点
  assert.deepEqual(await recordPodcastPlay(db, 1, ''), { plays: 1, listeners: 0 })
  assert.deepEqual(await recordPodcastPlay(db, 1, 'vidAAA'), { plays: 2, listeners: 1 })
  assert.deepEqual(await recordPodcastPlay(db, 1, 'vidAAA'), { plays: 3, listeners: 1 })
  assert.deepEqual(await recordPodcastPlay(db, 1, 'vidBBB'), { plays: 4, listeners: 2 })

  // 点赞：加一 / 取消 / 再减不为负；草稿点不到
  assert.equal(await podcastLikeDelta(db, 1, 1), 1)
  assert.equal(await podcastLikeDelta(db, 1, 1), 2)
  assert.equal(await podcastLikeDelta(db, 1, -1), 1)
  assert.equal(await podcastLikeDelta(db, 1, -1), 0)
  assert.equal(await podcastLikeDelta(db, 1, -1), 0)
  assert.equal(await podcastLikeDelta(db, 2, 1), 0)
  assert.equal(await podcastLikeDelta(db, 1, 1), 1)

  // 首页混排行带真实统计（文章行 plays/listeners 恒 0、likes 为文章点赞数）
  const feed = await listHomeFeed(db, { page: 1, limit: 10 })
  assert.equal(feed.total, 2)
  const pod = feed.items.find((i) => i.kind === 'podcast')!
  assert.equal(pod.plays, 4)
  assert.equal(pod.listeners, 2)
  assert.equal(pod.likes, 1)
  const post = feed.items.find((i) => i.kind === 'post')!
  assert.equal(post.plays, 0)
  assert.equal(post.listeners, 0)
  assert.equal(post.likes, 4)
})

