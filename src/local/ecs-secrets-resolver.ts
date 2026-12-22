import { displayIdent, SECRET_REF_MAX_CODE_POINTS } from '../utils/display-safe.js';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { getLogger } from '../utils/logger.js';
import { describeLocalAwsFailureForWarn } from '../utils/local-aws-failure.js';
import { ownValue } from '../utils/own-keys.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { realAwsException } from './local-aws-wiring.js';
import { regionForWorkloadValue } from './workload-value-region.js';
import { injectiveKey } from '../state/record-keys.js';

export class EcsSecretsResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsSecretsResolutionError';
    Object.setPrototypeOf(this, EcsSecretsResolutionError.prototype);
  }
}

export interface SecretEntry {
  containerName: string;
  name: string;
  valueFrom: string;
}

export interface ResolvedSecret extends SecretEntry {
  value: string;
}

export interface ResolveEcsSecretsOptions {
  region?: string;
  /**
   * Test-only: an injected client bypasses the `ignoreAssumedRole` opt-out and may read secrets as
   * a more privileged role.
   */
  secretsManagerClient?: SecretsManagerClient;
  ssmClient?: SSMClient;
}

export async function resolveEcsSecrets(
  entries: SecretEntry[],
  options: ResolveEcsSecretsOptions = {}
): Promise<ResolvedSecret[]> {
  if (entries.length === 0) return [];
  const logger = getLogger().child('ecs-secrets');

  // Plaintext goes into the container: `ignoreAssumedRole` reads it as the caller, never the
  // `--role-arn` role.
  const owned: { destroy(): void }[] = [];
  const secretsClients = new Map<string, SecretsManagerClient>();
  const ssmClients = new Map<string, SSMClient>();
  const secretsFor = (containerName: string, valueFrom: string): SecretsManagerClient => {
    if (options.secretsManagerClient) return options.secretsManagerClient;
    const workload = { containerName };
    const region = regionForWorkloadValue(valueFrom, options.region);
    const realAws = realAwsException('SECRETS_MANAGER', workload);
    const key = injectiveKey(String(realAws), region ?? '');
    let client = secretsClients.get(key);
    if (!client) {
      client = new SecretsManagerClient({
        ...awsClientDefaults({ ignoreAssumedRole: true, realAws }),
        ...(region && { region }),
      });
      secretsClients.set(key, client);
      owned.push(client);
    }
    return client;
  };
  const ssmFor = (containerName: string, valueFrom: string): SSMClient => {
    if (options.ssmClient) return options.ssmClient;
    const workload = { containerName };
    const region = regionForWorkloadValue(valueFrom, options.region);
    const realAws = realAwsException('SSM', workload);
    const key = injectiveKey(String(realAws), region ?? '');
    let client = ssmClients.get(key);
    if (!client) {
      client = new SSMClient({
        ...awsClientDefaults({ ignoreAssumedRole: true, realAws }),
        ...(region && { region }),
      });
      ssmClients.set(key, client);
      owned.push(client);
    }
    return client;
  };

  try {
    const results = await Promise.all(
      entries.map(async (entry) => {
        const value = await resolveOne(
          entry,
          () => secretsFor(entry.containerName, entry.valueFrom),
          () => ssmFor(entry.containerName, entry.valueFrom)
        );
        logger.debug(
          `Resolved secret ${displayIdent(entry.containerName)}.${displayIdent(entry.name)} (${displayIdent(entry.valueFrom, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })})`
        );
        return { ...entry, value };
      })
    );
    return results;
  } finally {
    for (const c of owned) c.destroy();
  }
}

async function resolveOne(
  entry: SecretEntry,
  secretsClient: () => SecretsManagerClient,
  ssmClient: () => SSMClient
): Promise<string> {
  const arn = entry.valueFrom;
  const shape = classifySecretArn(arn);
  switch (shape.kind) {
    case 'secrets-manager':
      return resolveSecretsManager(entry, shape, secretsClient());
    case 'ssm':
      return resolveSsm(entry, shape, ssmClient());
    case 'unknown':
      throw new EcsSecretsResolutionError(
        `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} references an unsupported ValueFrom shape ${displayIdent(arn, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })}. ` +
          'Expected Secrets Manager ARN (optionally with :<json-key>::) or SSM Parameter ARN.'
      );
  }
}

interface SecretsManagerShape {
  kind: 'secrets-manager';
  baseArn: string;
  jsonKey?: string;
}

interface SsmShape {
  kind: 'ssm';
  name: string;
}

interface UnknownShape {
  kind: 'unknown';
}

export function classifySecretArn(arn: string): SecretsManagerShape | SsmShape | UnknownShape {
  if (!arn.startsWith('arn:')) return { kind: 'unknown' };

  const smMatch = /^(arn:[^:]+:secretsmanager:[^:]+:\d+:secret:[^:]+)(?::([^:]+)::?)?$/.exec(arn);
  if (smMatch) {
    const out: SecretsManagerShape = { kind: 'secrets-manager', baseArn: smMatch[1]! };
    if (smMatch[2]) out.jsonKey = smMatch[2];
    return out;
  }

  const ssmMatch = /^arn:[^:]+:ssm:[^:]+:\d+:parameter(\/.+)$/.exec(arn);
  if (ssmMatch) {
    return { kind: 'ssm', name: ssmMatch[1]! };
  }

  return { kind: 'unknown' };
}

async function resolveSecretsManager(
  entry: SecretEntry,
  shape: SecretsManagerShape,
  client: SecretsManagerClient
): Promise<string> {
  let secretString: string | undefined;
  try {
    const resp = await client.send(new GetSecretValueCommand({ SecretId: shape.baseArn }));
    secretString = resp.SecretString;
  } catch (err) {
    throw new EcsSecretsResolutionError(
      `Failed to resolve Secrets Manager secret for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayIdent(shape.baseArn, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })}): ${describeLocalAwsFailureForWarn(err, 'SecretsManager GetSecretValue')}.`
    );
  }
  if (secretString === undefined) {
    throw new EcsSecretsResolutionError(
      `Secrets Manager returned no SecretString for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayIdent(shape.baseArn, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })}). ` +
        'Binary secrets are not supported.'
    );
  }
  if (shape.jsonKey === undefined) return secretString;

  let parsed: unknown;
  try {
    parsed = JSON.parse(secretString);
  } catch (err) {
    // Never include the parser's message: V8 quotes the input, which is the secret plaintext.
    const kind = err instanceof Error ? err.name : 'unknown';
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but the secret value is not valid JSON (${displayIdent(kind)}). ` +
        'The parser detail is withheld because it would echo the secret plaintext.'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but the secret root is not a JSON object.`
    );
  }
  // Own-key read: a json-key such as `constructor` must not resolve through `Object.prototype`.
  const value = ownValue(parsed as Record<string, unknown>, shape.jsonKey);
  if (value === undefined) {
    throw new EcsSecretsResolutionError(
      `Container ${displayIdent(entry.containerName)} secret ${displayIdent(entry.name)} specified json-key ${displayIdent(shape.jsonKey)} but no such key exists in the secret JSON.`
    );
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function resolveSsm(entry: SecretEntry, shape: SsmShape, client: SSMClient): Promise<string> {
  try {
    const resp = await client.send(
      new GetParameterCommand({ Name: shape.name, WithDecryption: true })
    );
    const value = resp.Parameter?.Value;
    if (value === undefined) {
      throw new EcsSecretsResolutionError(
        `SSM parameter ${displayIdent(shape.name, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })} returned no Value for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)}.`
      );
    }
    return value;
  } catch (err) {
    if (err instanceof EcsSecretsResolutionError) throw err;
    throw new EcsSecretsResolutionError(
      `Failed to resolve SSM parameter for container ${displayIdent(entry.containerName)} / env ${displayIdent(entry.name)} (${displayIdent(shape.name, { maxCodePoints: SECRET_REF_MAX_CODE_POINTS })}): ${describeLocalAwsFailureForWarn(err, 'SSM GetParameter')}.`
    );
  }
}
