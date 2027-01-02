import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createD1 } from '../docker-poc/shims/d1.ts'
import { ensureSchema, refreshFootStats } from '../src/db.ts'
import type { SqlDb } from '../src/types.ts'

// ── 页脚「站点足迹」统计（settings.siteFoot）──
// 回归（2027-01-02 线上报「共 213 篇 · 约 34.7 万字 · 2017 年写起」）：
// ① since 取「已发布且未删」的文章与微博两者更早者（微博 2012 年就开始了，不能只算文章 2017）；
// ② 分类计数：文章篇数 / 文章字数 / 微博条数 / 播客期数各自分明，篇数字数仍只算文章。

const ROOT = join(import.meta.dirname, '..')
const SCHEMA_SQL = readFileSync(join(ROOT, 'schema.sql'), 'utf8')

async function freshDb(): Promise<SqlDb> {
  const db = createD1(':memory:')
  await db.exec(SCHEMA_SQL)
  return db as unknown as SqlDb
}

async function seedPost(db: SqlDb, slug: string, content: string, status: string, ts: number, deletedAt: number | null = null) {
  await db
    .prepare(
      "INSERT INTO posts (slug, title, content, tags, status, created_at, updated_at, published_at, deleted_at) VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?)"
    )
    .bind(slug, slug, content, status, ts, ts, ts, deletedAt)
    .run()
}

async function seedWeibo(db: SqlDb, content: string, status: string, ts: number, deletedAt: number | null = null) {
  await db
    .prepare('INSERT INTO weibo (content, status, published_at, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(content, status, ts, ts, ts, deletedAt)
    .run()
}

async function seedPodcast(db: SqlDb, title: string, status: string, ts: number) {
  await db
    .prepare("INSERT INTO podcast_episodes (title, status, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(title, status, ts, ts, ts)
    .run()
}

async function readFoot(db: SqlDb): Promise<{ posts: number; chars: number; weibos: number; podcasts: number; since: number }> {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'siteFoot'").first<{ value: string }>()
  return JSON.parse(r?.value || 'null')
}

async function readSetting(db: SqlDb, key: string): Promise<string | null> {
  const r = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>()
  return r?.value ?? null
}

test('refreshFootStats：分类计数各归各，since 取文章/微博更早者（草稿与回收站不计）', async () => {
  const db = await freshDb()
  const postTs = Date.UTC(2017, 0, 8, 4)
  const weiboEarly = Date.UTC(2012, 7, 17, 4)
  await seedPost(db, 'p1', '一二三四五', 'published', postTs)
  await seedPost(db, 'p2', '草稿不算', 'draft', Date.UTC(2010, 0, 1))
  await seedPost(db, 'p3', '回收站不算', 'published', Date.UTC(2009, 0, 1), 123)
  await seedWeibo(db, '最早一条微博', 'published', weiboEarly)
  await seedWeibo(db, '后来的微博', 'published', Date.UTC(2020, 0, 1))
  await seedWeibo(db, '草稿微博不算', 'draft', Date.UTC(2008, 0, 1))
  await seedWeibo(db, '回收站微博不算', 'published', Date.UTC(2007, 0, 1), 456)
  await seedPodcast(db, '第一期', 'published', Date.UTC(2026, 11, 17))
  await seedPodcast(db, '草稿单集不算', 'draft', Date.UTC(2026, 0, 1))

  await refreshFootStats(db)
  assert.deepEqual(await readFoot(db), { posts: 1, chars: 5, weibos: 2, podcasts: 1, since: weiboEarly })
  assert.equal(await readSetting(db, 'siteFootV2'), '2', '写入口径版本号')
})

test('refreshFootStats：文章更早或还没有微博时 since 取文章时间，无播客时 podcasts 为 0', async () => {
  const db = await freshDb()
  const postTs = Date.UTC(2017, 0, 8, 4)
  await seedPost(db, 'p1', '正文', 'published', postTs)
  await refreshFootStats(db)
  assert.deepEqual(await readFoot(db), { posts: 1, chars: 2, weibos: 0, podcasts: 0, since: postTs }, '没有微博时取文章时间')
  await seedWeibo(db, '后来的微博', 'published', Date.UTC(2019, 5, 1))
  await refreshFootStats(db)
  assert.equal((await readFoot(db)).since, postTs, '微博比文章晚时仍取文章时间')
  assert.equal((await readFoot(db)).weibos, 1)
})

test('ensureSchema：存量旧口径 siteFoot 冷启动自动重算一次，不等隔夜 cron', async () => {
  const db = await freshDb()
  const postTs = Date.UTC(2017, 0, 8, 4)
  const weiboEarly = Date.UTC(2012, 7, 17, 4)
  await seedPost(db, 'p1', '正文', 'published', postTs)
  await seedWeibo(db, '老微博', 'published', weiboEarly)
  await seedPodcast(db, '第一期', 'published', Date.UTC(2026, 11, 17))
  // 模拟当前线上：siteFoot 只有 posts/chars/since（第一版口径），siteFootV2 记账位落后
  await db
    .prepare("INSERT INTO settings (key, value) VALUES ('siteFoot', ?)")
    .bind(JSON.stringify({ posts: 1, chars: 2, since: postTs }))
    .run()
  await db.prepare("INSERT INTO settings (key, value) VALUES ('siteFootV2', '1')").run()

  await ensureSchema(db)
  assert.deepEqual(await readFoot(db), { posts: 1, chars: 2, weibos: 1, podcasts: 1, since: weiboEarly }, '冷启动重算：纳入微博年份与分类计数')
  assert.equal(await readSetting(db, 'siteFootV2'), '2')

  // 版本号已是当前版本后再次冷启动：不重复重算（保留 cron 写入的最新值）
  await db
    .prepare("UPDATE settings SET value = ? WHERE key = 'siteFoot'")
    .bind(JSON.stringify({ posts: 99, chars: 1, weibos: 0, podcasts: 0, since: 1 }))
    .run()
  await ensureSchema(db)
  assert.deepEqual(await readFoot(db), { posts: 99, chars: 1, weibos: 0, podcasts: 0, since: 1 })
})
