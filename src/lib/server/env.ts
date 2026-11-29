import type { variables } from '../../env.ts';

export type PrivateEnvKey = keyof typeof variables;
export type PrivateEnvRecord = Partial<
  Record<PrivateEnvKey, string | undefined>
>;

function isMissingPrivateEnvModuleError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
}

export async function loadPrivateEnvModule(
  loader: () => Promise<PrivateEnvRecord> = () => import('$app/env/private'),
): Promise<PrivateEnvRecord> {
  try {
    return await loader();
  } catch (error) {
    if (isMissingPrivateEnvModuleError(error)) {
      return {};
    }
    throw error;
  }
}

const kitEnv: PrivateEnvRecord = await loadPrivateEnvModule();

export function readPrivateEnv(key: PrivateEnvKey): string | undefined {
  return process.env[key] ?? kitEnv[key];
}
