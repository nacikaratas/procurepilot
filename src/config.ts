import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().url(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3010),
  DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  CORS_ORIGINS: z.string().default('http://localhost:3005'),
  /** `fake` = deterministic scripted agent (no key needed); `openai` = any OpenAI-compatible endpoint with tool calling;
   * `hostile-demo` = simulates a hijacked model, to demonstrate the guardrails. */
  LLM_PROVIDER: z.enum(['fake', 'openai', 'hostile-demo']).default('fake'),
  LLM_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta/openai'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().default('gemini-2.0-flash'),
  SEED_DEMO: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type AppConfig = z.infer<typeof schema>;

/** Validates the environment once at start-up so the app fails fast on bad configuration. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  const config = parsed.data;
  if (config.LLM_PROVIDER === 'openai' && config.LLM_API_KEY === '') {
    throw new Error('Invalid configuration: LLM_PROVIDER=openai needs LLM_API_KEY');
  }
  return config;
}
