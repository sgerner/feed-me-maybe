import { defineEnvVars } from '@sveltejs/kit/env';

// SvelteKit only exposes variables declared here through `$app/env/private`.
// All of them are optional: the code that reads each one decides whether it is
// required (see README.md for what is needed to run the app).
const optional = (description: string) => ({
  description,
  schema: (value: string | undefined) => value,
});

export const variables = defineEnvVars({
  APP_PASSWORD: optional('Password for application access.'),
  APP_SECRET: optional(
    'Random secret used to encrypt provider and webhook credentials.',
  ),
  COOKIE_SECURE: optional(
    'Override Secure attribute on session and CSRF cookies (true or false).',
  ),
  DATABASE_URL: optional('Path to the SQLite database file.'),
  PROXY_BASE_URL: optional(
    'Generic proxy worker used for per-feed proxying, Reddit comments, and other blocked fetches.',
  ),
  REDDIT_BASE_URL: optional('Legacy alias for PROXY_BASE_URL.'),
  REDDIT_USER_AGENT: optional(
    'Custom User-Agent header for Reddit JSON fallback and comment requests.',
  ),
  TTS_BASE_URL: optional(
    'Trusted OpenAI-compatible speech server, which may be on a private network.',
  ),
});
