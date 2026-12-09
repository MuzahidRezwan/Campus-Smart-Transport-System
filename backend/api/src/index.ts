/**
 * Vercel Functions entrypoint for the Express API.
 * Mounts the app under /api and lazily initializes PostgreSQL on first request.
 */
import express, { type Express } from 'express';
import { eq, sql } from 'drizzle-orm';
import { addDays, dhakaDate } from '@diu/shared';
import { createApp } from './app.js';
import { buildContext } from './bootstrap.js';
import { loadConfig } from './config.js';
import type { AppContext } from './context.js';
import { populateDemoData } from './db/demo-seed.js';
import { seed } from './db/seed-data.js';
import { predictions, routes, timeSlots } from './db/schema.js';
import { logger } from './logger.js';
import { greedyPlan, upsertAllocation } from './modules/allocations/service.js';
import { refreshForecast } from './modules/predictions/routes.js';
import { getSettings } from './lib/settings.js';

let handlerPromise: Promise<Express> | null = null;

function resolveVercelOrigin(): string | undefined {
  const host = process.env.VERCEL_ENV === 'production' && process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? process.env.VERCEL_PROJECT_PRODUCTION_URL
    : process.env.VERCEL_URL;
  return host ? `https://${host.replace(/^https?:\/\//, '')}` : undefined;
}

async function ensureDemoReady(ctx: AppContext): Promise<void> {
  if (!ctx.config.DEMO_MODE) return;
  const useLock = Boolean(ctx.config.DATABASE_URL);
  const lockId = 710215;
  if (useLock) await ctx.db.execute(sql`select pg_advisory_lock(${lockId})`);
  try {
    const existing = await ctx.db.execute(sql`select count(*)::int as n from semesters`);
    const count = Number(((existing as unknown as { rows: { n: number }[] }).rows[0] ?? { n: 0 }).n);
    if (count > 0) return;

    const deterministic = !ctx.config.DATABASE_URL;
    const seeded = await seed(ctx.db, { adminPassword: ctx.config.DEMO_ADMIN_PASSWORD ?? 'diu-demo-2026', deterministic });
    await populateDemoData(ctx.db, ctx.config.dataKey, { deterministic });

    const today = dhakaDate();
    try {
      await refreshForecast(ctx, today, 7);
    } catch (err) {
      logger.warn({ err }, 'Initial ML forecast failed during demo warm-up');
    }

    const settings = await getSettings(ctx.db);
    let published = 0;
    for (let i = 0; published < 4 && i < 8; i++) {
      const day = addDays(today, i);
      const preds = await ctx.adminDb.select({ p: predictions, slot: timeSlots, route: routes }).from(predictions)
        .innerJoin(timeSlots, eq(timeSlots.id, predictions.timeSlotId)).innerJoin(routes, eq(routes.id, timeSlots.routeId))
        .where(eq(predictions.serviceDate, day));
      if (!preds.length) continue;
      const plan = await greedyPlan(
        ctx.adminDb,
        day,
        preds.map((x) => ({ timeSlotId: x.p.timeSlotId, target: Math.ceil(x.p.p90 * (1 + settings.allocationBufferPct)) })),
      );
      for (const item of plan) {
        if (!item.busIds.length) continue;
        await upsertAllocation(ctx.adminDb, { serviceDate: day, timeSlotId: item.timeSlotId, busIds: item.busIds, status: 'published' }, seeded.mainAdmin.userId).catch(() => undefined);
      }
      published++;
    }
    logger.info({ today, published }, 'Demo database seeded');
  } finally {
    if (useLock) await ctx.db.execute(sql`select pg_advisory_unlock(${lockId})`).catch(() => undefined);
  }
}

async function initHandler(): Promise<Express> {
  const isDemo = process.env.DEMO_MODE === 'true';
  if (!process.env.DATABASE_URL && !isDemo) {
    throw Object.assign(new Error('DATABASE_URL is not configured yet. Connect Neon or Postgres in Vercel Project Storage and redeploy.'), {
      statusCode: 503,
      code: 'database_not_configured',
    });
  }
  const origin = resolveVercelOrigin();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(isDemo ? { NODE_ENV: 'development' } : {}),
    TRUST_PROXY: process.env.TRUST_PROXY ?? 'true',
    PUBLIC_API_URL: process.env.PUBLIC_API_URL ?? (origin ? `${origin}/api` : 'http://localhost:4000/api'),
    WEB_APP_URL: process.env.WEB_APP_URL ?? origin ?? 'http://localhost:5173',
    CORS_ORIGINS: process.env.CORS_ORIGINS ?? [origin, process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined].filter(Boolean).join(','),
  };
  if (!env.DATABASE_URL && isDemo) {
    // Embedded PGlite demo database runs in memory on serverless when no external Postgres is attached.
    env.PGLITE_DIR ??= 'memory://';
  }
  const config = loadConfig(env, (m) => logger.warn(m));
  const { ctx } = await buildContext(config, { migrate: true });
  await ensureDemoReady(ctx);

  const apiApp = createApp(ctx);
  const root = express();
  root.disable('x-powered-by');
  root.use(config.basePath || '/api', apiApp);
  return root;
}

function getHandler(): Promise<Express> {
  if (!handlerPromise) {
    handlerPromise = initHandler().catch((err) => {
      handlerPromise = null;
      throw err;
    });
  }
  return handlerPromise;
}

const entry = express();
entry.disable('x-powered-by');
entry.get(['/api/health', '/health'], (req, res, next) => {
  if (process.env.DATABASE_URL || process.env.DEMO_MODE === 'true') return next();
  res.json({ ok: true, dbConfigured: false });
});
entry.use(async (req, res, next) => {
  try {
    const app = await getHandler();
    app(req, res, next);
  } catch (err) {
    const e = err as Error & { statusCode?: number; code?: string };
    const status = e.statusCode ?? 500;
    if (status >= 500) logger.error({ err }, 'Vercel API initialization failed');
    res.status(status).json({
      error: {
        code: e.code ?? 'init_failed',
        message: status === 503 ? e.message : 'Service initialization failed.',
      },
    });
  }
});

export default entry;
