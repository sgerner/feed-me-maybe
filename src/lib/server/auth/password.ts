import crypto from 'node:crypto';
import { readPrivateEnv } from '#lib/server/env.ts';

function getAppPassword(): string | undefined {
  return readPrivateEnv('APP_PASSWORD');
}

export function verifyPassword(input: string): boolean {
  const appAuthSecret = getAppPassword();
  if (!appAuthSecret) {
    console.error(
      '[auth] APP_PASSWORD environment variable is not set. All login attempts will be rejected.',
    );
    return false;
  }
  return timingSafeEqual(input, appAuthSecret);
}

function timingSafeEqual(a: string, b: string): boolean {
  const encodedA = Buffer.from(a);
  const encodedB = Buffer.from(b);
  if (encodedA.length !== encodedB.length) {
    // Compare against self to keep timing consistent
    crypto.timingSafeEqual(encodedA, encodedA);
    return false;
  }
  return crypto.timingSafeEqual(encodedA, encodedB);
}

export function isPasswordSet(): boolean {
  return Boolean(getAppPassword());
}
