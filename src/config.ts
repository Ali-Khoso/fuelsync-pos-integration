export interface Config {
  port: number;
  databaseUrl?: string;
  pgSsl: boolean;
  apiKey: string;
  /** Public demo: no API key needed. NEVER enable with real store data. */
  demoMode: boolean;
  simEnabled: boolean;
  webhookSecret: string;
  webhookUrl: string;
  offlineAfterMin: number;
  backoffBaseSec: number;
  workerInline: boolean;
  seedOnEmpty: boolean;
}

const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : v === 'true');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL,
    pgSsl: bool(env.PGSSL, false),
    apiKey: env.API_KEY ?? '',
    demoMode: bool(env.DEMO_MODE, false),
    simEnabled: bool(env.SIM_ENABLED, false),
    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-webhook-secret',
    webhookUrl: env.WEBHOOK_URL ?? '',
    offlineAfterMin: Number(env.OFFLINE_AFTER_MIN ?? 30),
    backoffBaseSec: Number(env.BACKOFF_BASE_SEC ?? 5),
    workerInline: bool(env.WORKER_INLINE, true),
    seedOnEmpty: bool(env.SEED_ON_EMPTY, false),
  };
}
