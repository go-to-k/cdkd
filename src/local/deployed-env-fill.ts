import type { LocalStateProvider } from 'cdk-local';
import { applyDeployedEnvFallback } from 'cdk-local/internal';
import { getLogger } from '../utils/logger.js';
import { finchSecretArgvRefusal } from '../utils/docker-cmd.js';
import { displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';

export function deployedEnvWithheldByFinch(): boolean {
  return finchSecretArgvRefusal(['-'], '') !== undefined;
}

export function warnDeployedEnvWithheld(label: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  getLogger().warn(
    safeMsg`${displaySafe(label)}: under CDK_DOCKER=finch on macOS / Windows, values read back from the deployed function ` +
      safeMsg`would land on finch's own command line, so cdkd does not read them and drops ` +
      safeMsg`${keys.map((k) => displayIdent(k)).join(', ')}. Pass them with --env-vars, or set ` +
      'CDKD_ALLOW_SECRETS_ON_ARGV=1 to read them back and accept that exposure.'
  );
}

/** Read only the expected type: its physical id holds no credential, and a warning may print it. */
export function physicalIdOfType(
  resources: Readonly<Record<string, { physicalId?: string; resourceType?: string }>>,
  logicalId: string,
  resourceType: 'AWS::Lambda::Function' | 'AWS::BedrockAgentCore::Runtime'
): string | undefined {
  const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  if (record?.resourceType !== resourceType) return undefined;
  return typeof record.physicalId === 'string' && record.physicalId !== ''
    ? record.physicalId
    : undefined;
}

export interface DeployedEnvFill {
  env: Record<string, unknown>;
  filled: string[];
  stillUnresolved: Array<{ key: string; reason: string }>;
  withheld?: string[];
}

// Treat every filled value as a secret (value-less `-e KEY`): nothing proves what a deployed value
// is.
export async function fillFromDeployedFunctionEnv(
  provider: Pick<LocalStateProvider, 'resolveDeployedFunctionEnv'>,
  physicalId: string | undefined,
  env: Record<string, unknown>,
  unresolved: ReadonlyArray<{ key: string; reason: string }>,
  label: string
): Promise<DeployedEnvFill> {
  if (unresolved.length === 0 || !physicalId || !provider.resolveDeployedFunctionEnv) {
    return { env, filled: [], stillUnresolved: [...unresolved] };
  }
  if (deployedEnvWithheldByFinch()) {
    const withheld = unresolved.map((u) => u.key);
    warnDeployedEnvWithheld(label, withheld);
    return { env, filled: [], stillUnresolved: [...unresolved], withheld };
  }
  return applyDeployedEnvFill(
    env,
    unresolved,
    await provider.resolveDeployedFunctionEnv(physicalId),
    label
  );
}

export function applyDeployedEnvFill(
  env: Record<string, unknown>,
  unresolved: ReadonlyArray<{ key: string; reason: string }>,
  deployedEnv: Record<string, string> | undefined,
  label: string
): DeployedEnvFill {
  const fb = applyDeployedEnvFallback(env, unresolved, deployedEnv);
  for (const key of fb.filled) {
    getLogger().debug(safeMsg`${label}: filled env var ${key} from deployed function config`);
  }
  return { env: fb.env, filled: fb.filled, stillUnresolved: fb.stillUnresolved };
}
