import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ANNOUNCE_CSS,
  ANNOUNCE_MAX_CHARS,
  ANNOUNCE_MAX_SHOWN,
  activeAnnouncements,
  announceCacheTtlHint,
  announceKind,
  announceLinkUrl,
  announcementActive,
  announcementBarHtml,
  announcementKey,
  announceStatus,
  listAnnouncements,
  listPublishedAnnouncements,
  nextAnnounceBoundary,
  parseAnnouncementPayload,
  type AnnouncementRow,
} from '../src/announce.ts'

const NOW = 1_800_000_000_000

function row(over: Partial<AnnouncementRow> = {}): AnnouncementRow {
  return {
    id: 1,
    content: '本站今晚 22:00 维护',
    link_url: '',
    link_text: '',
    kind: 'temp',
    level: 'info',
    status: 'published',
    starts_at: 0,
    ends_at: 0,
    created_at: NOW - 1000,
    updated_at: NOW - 1000,
    ...over,
  }
}

/* ---------------- 可见性 ---------------- */

test('announcementActive：停用的一律不展示（时间到了也不冒出来）', () => {
  assert.equal(announcementActive(row({ status: 'draft' }), NOW), false)
  assert.equal(announcementActive(row({ status: 'draft', starts_at: NOW - 1 }), NOW), false)
})

test('announcementActive：起止时间是左闭右开——到点出现、到点消失', () => {
  assert.equal(announcementActive(row({ starts_at: NOW + 1 }), NOW), false, '未到开始时间')
  assert.equal(announcementActive(row({ starts_at: NOW }), NOW), true, '正好到点就该出现')
  assert.equal(announcementActive(row({ ends_at: NOW }), NOW), false, '结束时刻起不再展示')
  assert.equal(announcementActive(row({ ends_at: NOW + 1 }), NOW), true)
  assert.equal(announcementActive(row({ starts_at: 0, ends_at: 0 }), NOW), true, '0 = 立即 / 长期')
})

/* ---------------- 排序与同屏上限 ---------------- */

test('activeAnnouncements：临时通知排前面（新的更靠前），长期公告按创建顺序，最多 3 条', () => {
  const rows = [
    row({ id: 1, kind: 'long', content: '长期一' }),
    row({ id: 2, kind: 'long', content: '长期二' }),
    row({ id: 3, kind: 'temp', content: '临时旧' }),
    row({ id: 4, kind: 'temp', content: '临时新' }),
    row({ id: 5, kind: 'temp', content: '停用的临时', status: 'draft' }),
  ]
  const got = activeAnnouncements(rows, NOW)
  assert.deepEqual(
    got.map((r) => r.id),
    [4, 3, 1]
  )
  assert.equal(got.length, ANNOUNCE_MAX_SHOWN)
})

test('activeAnnouncements：没有可见公告时返回空数组（页面不出公告带）', () => {
  assert.deepEqual(activeAnnouncements([row({ ends_at: NOW - 1 })], NOW), [])
})

/* ---------------- 时间边界与缓存提示 ---------------- */

test('nextAnnounceBoundary：取最近的「到点出现 / 到点消失」，停用行不参与', () => {
  const rows = [
    row({ id: 1, ends_at: NOW + 5 * 60_000 }),
    row({ id: 2, starts_at: NOW + 60_000 }),
    row({ id: 3, starts_at: NOW + 10_000, status: 'draft' }),
  ]
  assert.equal(nextAnnounceBoundary(rows, NOW), NOW + 60_000)
  assert.equal(nextAnnounceBoundary([], NOW), 0)
  assert.equal(nextAnnounceBoundary([row({ ends_at: NOW - 1 })], NOW), 0, '已过去的边界不算')
})

test('announceCacheTtlHint：夹到最近边界，最低 30 秒，无需缩短返回 null', () => {
  assert.equal(announceCacheTtlHint([], NOW), null)
  assert.equal(announceCacheTtlHint([row({ ends_at: NOW + 20 * 60_000 })], NOW), 20 * 60)
  assert.equal(announceCacheTtlHint([row({ starts_at: NOW + 5_000 })], NOW), 30, '边界前 5 秒按 30 秒兜底')
  assert.equal(announceCacheTtlHint([row({ starts_at: NOW + 2 * 3600_000 })], NOW), null, '比默认 TTL 还远，不缩')
})

/* ---------------- 渲染 ---------------- */

test('announcementBarHtml：正文与属性一律转义，换行转 <br>', () => {
  const html = announcementBarHtml([row({ content: '<script>alert(1)</script>\n第二行', link_url: 'https://a.com/"?x=<y>' })])
  assert.ok(!html.includes('<script>'), '标签不得原样输出')
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('<br>第二行'), '换行要保留成 <br>')
  assert.ok(html.includes('href="https://a.com/&quot;?x=&lt;y&gt;"'), 'link_url 走 esc')
  assert.ok(html.includes('data-xw-ann="1:' + (NOW - 1000) + '"'), '关闭记忆键 id:updated_at')
})

test('announcementBarHtml：链接白名单只放行 http(s) 与站内 / 开头，脏 URL 不出链接只留正文', () => {
  const bad = announcementBarHtml([row({ link_url: 'javascript:alert(1)' })])
  assert.ok(!bad.includes('javascript:'), '非法 scheme 不得进 href')
  assert.ok(!bad.includes('xw-ann-more'), '没有合法链接就不出链接')
  assert.ok(bad.includes('本站今晚 22:00 维护'), '正文照常展示')
  const rel = announcementBarHtml([row({ link_url: '/about', link_text: '' })])
  assert.ok(rel.includes('href="/about"'))
  assert.ok(rel.includes('>查看详情</a>'), '没填链接文字用默认文案')
  const text = announcementBarHtml([row({ link_url: '/about', link_text: '了解本站' })])
  assert.ok(text.includes('>了解本站</a>'))
})

test('announcementBarHtml：无公告返回空串（页面字节级不变）', () => {
  assert.equal(announcementBarHtml([]), '')
})

test('announcementBarHtml：长期公告用「公告」标签 + 灰调，临时通知用「通知 / 提醒」', () => {
  const long = announcementBarHtml([row({ kind: 'long' })])
  assert.ok(long.includes('xw-ann-long'))
  assert.ok(long.includes('>公告</span>'))
  const info = announcementBarHtml([row({ kind: 'temp', level: 'info' })])
  assert.ok(info.includes('>通知</span>'))
  const warn = announcementBarHtml([row({ kind: 'temp', level: 'warn' })])
  assert.ok(warn.includes('>提醒</span>'))
  assert.ok(warn.includes('xw-ann-warn'))
})

test('ANNOUNCE_CSS：只锁在 .xw-ann 命名空间内，不改主题元素', () => {
  // 注入的是全站共享的 <style>，选择器必须全部带 .xw-ann 前缀，否则会污染两套主题
  const selectors = ANNOUNCE_CSS.replace(/\s+/g, ' ').match(/[^{}]+\{/g) || []
  for (const one of selectors) {
    const sel = one.replace(/\{$/, '').trim()
    if (sel.startsWith('@')) continue
    for (const part of sel.split(',')) {
      assert.ok(part.trim().startsWith('.xw-ann'), `选择器越界：${part.trim()}`)
    }
  }
})

/* ---------------- 后台排序键 / 启停值 ---------------- */

test('announcementKey：内容改过（updated_at 变）就是新键，关过的人会重新看到', () => {
  assert.equal(announcementKey({ id: 7, updated_at: 100 }), '7:100')
  assert.notEqual(announcementKey({ id: 7, updated_at: 100 }), announcementKey({ id: 7, updated_at: 101 }))
})

test('announceKind / announceStatus：白名单取值，未知值落安全默认（临时 / 停用）', () => {
  assert.equal(announceKind('long'), 'long')
  assert.equal(announceKind('LONG'), 'temp')
  assert.equal(announceKind(undefined), 'temp')
  assert.equal(announceStatus('published'), 'published')
  assert.equal(announceStatus('on'), 'draft')
})

test('announceLinkUrl：协议相对与伪协议一律拒绝', () => {
  assert.equal(announceLinkUrl('https://a.com/x'), 'https://a.com/x')
  assert.equal(announceLinkUrl('http://a.com'), 'http://a.com')
  assert.equal(announceLinkUrl('/about'), '/about')
  for (const bad of ['//evil.com', 'javascript:alert(1)', 'data:text/html,x', 'ftp://a.com', 'https://a.com/ x', '']) {
    assert.equal(announceLinkUrl(bad), '', bad)
  }
})

/* ---------------- 输入校验 ---------------- */

test('parseAnnouncementPayload：内容必填、上限按码点算、换行统一成 \\n', () => {
  const empty = parseAnnouncementPayload({ content: '   ' })
  assert.equal(empty.ok, false)
  const tooLong = parseAnnouncementPayload({ content: '字'.repeat(ANNOUNCE_MAX_CHARS + 1) })
  assert.equal(tooLong.ok, false)
  assert.match((tooLong as { error: string }).error, /最多 300 字/)
  const ok = parseAnnouncementPayload({ content: '第一行\r\n第二行  ' })
  assert.equal(ok.ok, true)
  assert.equal((ok as { value: { content: string } }).value.content, '第一行\n第二行')
})

test('parseAnnouncementPayload：结束时间必须晚于开始时间，0 表示不限', () => {
  const bad = parseAnnouncementPayload({ content: 'x', starts_at: 1000, ends_at: 1000 })
  assert.equal(bad.ok, false)
  const ok = parseAnnouncementPayload({ content: 'x', starts_at: 1000, ends_at: 0 })
  assert.equal(ok.ok, true)
  assert.equal((ok as { value: { ends_at: number } }).value.ends_at, 0)
})

test('parseAnnouncementPayload：非法链接 400，合法链接没填文字就留空（渲染端补「查看详情」）', () => {
  const bad = parseAnnouncementPayload({ content: 'x', link_url: 'javascript:alert(1)' })
  assert.equal(bad.ok, false)
  const ok = parseAnnouncementPayload({ content: 'x', link_url: 'https://a.com', link_text: '   ' })
  assert.equal(ok.ok, true)
  const v = (ok as { value: { link_url: string; link_text: string } }).value
  assert.equal(v.link_url, 'https://a.com')
  assert.equal(v.link_text, '')
})

test('parseAnnouncementPayload：没传 status 落停用（接口直连不会误发到前台）', () => {
  const ok = parseAnnouncementPayload({ content: 'x' })
  assert.equal(ok.ok, true)
  assert.equal((ok as { value: { status: string } }).value.status, 'draft')
})

/* ---------------- 查询 ---------------- */

function fakeDb(rows: AnnouncementRow[], sqls: string[] = []) {
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      return {
        bind: () => ({ all: async () => ({ results: rows }) }),
      }
    },
  } as unknown as D1Database
  return { db, sqls }
}

test('listPublishedAnnouncements：只查已发布（可见性判定在内存里做，时间边界要全量行）', async () => {
  const { db, sqls } = fakeDb([row()])
  const rows = await listPublishedAnnouncements(db)
  assert.equal(rows.length, 1)
  assert.match(sqls[0], /FROM announcements WHERE status = 'published'/)
  assert.match(sqls[0], /ORDER BY id DESC/)
})

test('listAnnouncements：后台列表取全量（含停用），按新建在前', async () => {
  const { db, sqls } = fakeDb([row({ status: 'draft' })])
  const rows = await listAnnouncements(db)
  assert.equal(rows.length, 1)
  assert.ok(!/WHERE status/.test(sqls[0]), '后台要能看见停用的公告')
  assert.match(sqls[0], /ORDER BY id DESC/)
})
