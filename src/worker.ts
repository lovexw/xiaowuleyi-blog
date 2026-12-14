/**
 * 冻结的 Cloudflare Workers 入口（不是生产形态）。
 *
 * 生产只有一个形态：docker-poc 里的 Node 进程（nginx → 容器 → app.fetch）。
 * 本文件存在的唯一理由是本地自检还靠 wrangler：`npm run dev` / `npm run smoke`
 * 用 wrangler dev 起服务，它要求默认导出 { fetch, scheduled }。业务代码不 import 它，
 * 只有 wrangler.jsonc 的 main 指向这里。
 *
 * 业务本体全在 src/index.ts（导出 app 与 handleScheduled），本文件只做形状转换——
 * 哪天这份自检也换成 Node（docker-poc 已具备该能力），删掉本文件即可，零残留。
 */
import type { ScheduledController } from '@cloudflare/workers-types'
import { app, handleScheduled } from './index'
import type { Env } from './types'

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => app.fetch(req, env, ctx),
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext) => handleScheduled(controller, env, ctx),
}
