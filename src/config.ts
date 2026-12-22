export function config(env: NodeJS.ProcessEnv = process.env, options?: { deferDatabase: boolean }) {
  function required(key: string, min = 1) {
    const value = env[key]?.trim();
    if (!value || value.length < min) throw new Error(`${key} must have at least ${min} characters`);
    return value;
  }
  function integer(key: string, fallback: number, min: number, max: number) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${key}`);
    return value;
  }
  const evaluation = env.ENABLE_EVAL === 'true';
  const webhookSecret = required('WEBHOOK_SECRET', 16);
  if (!evaluation && webhookSecret === 'whsec_aiopen_r2_test') {
    throw new Error('Use a private WEBHOOK_SECRET outside evaluation');
  }
  const radius = integer('DISPATCH_RADIUS_M', 5000, 100, 50000);
  return {
    url: options?.deferDatabase ? (env.DATABASE_URL?.trim() ?? '') : required('DATABASE_URL'),
    jwtSecret: required('JWT_SECRET', 32),
    webhookSecret,
    evaluation,
    port: integer('PORT', 3000, 1, 65535),
    host: env.HOST ?? '127.0.0.1',
    radius,
    surgeRadius: integer('SURGE_RADIUS_M', Math.min(50000, Math.round(radius * 1.5)), radius, 50000),
    workers: integer('DISPATCH_WORKERS', 4, 0, 16),
    rateLimit: integer('RATE_LIMIT_PER_MINUTE', 1200, 1, 100000),
    modelKey: env.OPENAI_API_KEY,
    model: env.SUPPORT_MODEL ?? 'gpt-4.1-mini',
  };
}
export type Config = ReturnType<typeof config>;
