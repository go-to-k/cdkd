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

/**
 * Resolve `ContainerDefinitions[].Secrets[].ValueFrom` references to real
 * values via the AWS SDK so containers can be started with the secret
 * material injected as plain env vars.
 *
 * Same resolution rules as the ECS Agent: `valueFrom` is either a
 * Secrets Manager secret ARN (optionally with a `:<json-key>::` suffix for
 * key extraction from a JSON blob) or an SSM Parameter ARN. Resolution
 * happens once at startup, before any container boots — partial resolution
 * is meaningless because a "missing" secret would otherwise look like a
 * literal empty string and break the container silently.
 *
 * Failure mode is hard-fail. Mirrors `cdkd local invoke --from-state`'s
 * philosophy: explicit failure beats silently-empty. The user fixes their
 * AWS creds / IAM policy / parameter name and re-runs.
 */

export class EcsSecretsResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsSecretsResolutionError';
    Object.setPrototypeOf(this, EcsSecretsResolutionError.prototype);
  }
}

export interface SecretEntry {
  /** Container name (only used to thread richer error messages). */
  containerName: string;
  /** Env var name the resolved value lands at. */
  name: string;
  /** Raw ValueFrom (Secrets Manager ARN or SSM Parameter ARN). */
  valueFrom: string;
}

/**
 * Result of secret resolution: each entry maps to the container that
 * requested it plus the resolved value. Returned as a flat list (not
 * grouped) so the caller can populate per-container env maps in one pass.
 */
export interface ResolvedSecret extends SecretEntry {
  value: string;
}

export interface ResolveEcsSecretsOptions {
  /**
   * Region for an entry whose ARN names none (go-to-k/cdkd#8404): an entry's
   * own ARN region always wins. Falls back to env defaults when unset.
   */
  region?: string;
  /**
   * Hook for tests: supply pre-built SDK clients. Production callers
   * leave both unset and let the resolver construct + destroy its own
   * clients.
   *
   * **A SEAM PAST THE IDENTITY OPT-OUT, and the reason it is test-only.** The
   * `ignoreAssumedRole: true` below is what keeps the resolved plaintext on the
   * CALLER's identity rather than a `--role-arn` assumed for cdkd's own calls
   * (issue [#3130](https://github.com/go-to-k/cdkd/issues/3130)). An injected
   * client carries whatever identity its builder chose, and it is INVISIBLE to
   * `tests/unit/local/local-surface-role-identity.test.ts` — that fence reads
   * construction sites in `src/**`, and an injected client is constructed
   * somewhere else. So a production caller must never pass either: the whole
   * point is that the secret values injected into the user's emulated task are
   * readable by the principal the user named, and nothing more privileged.
   */
  secretsManagerClient?: SecretsManagerClient;
  ssmClient?: SSMClient;
}

/**
 * Resolve every secret entry in parallel. Returns successfully only when
 * every entry resolved — a single failure aborts the whole batch with the
 * offending container + secret name in the error message.
 */
export async function resolveEcsSecrets(
  entries: SecretEntry[],
  options: ResolveEcsSecretsOptions = {}
): Promise<ResolvedSecret[]> {
  if (entries.length === 0) return [];
  const logger = getLogger().child('ecs-secrets');

  // `ignoreAssumedRole` because these two reads become the CONTAINER's
  // environment: the resolved plaintext is injected into the user's emulated
  // task. A `--role-arn` assumed for cdkd's own calls is typically the more
  // privileged identity, so letting it answer here would read secrets the
  // caller's own principal cannot — and hand them to local code (issue
  // [#3130](https://github.com/go-to-k/cdkd/issues/3130) review round 2).
  // Nothing else is threaded: `AWS_PROFILE` is left in the environment, so
  // opting out of the published role restores the CALLER's identity — the
  // profile when one is selected, and otherwise the caller's own pre-assume
  // chain. Never the role. An earlier revision of this comment said the
  // no-profile case resolved "the assumed role's own credentials", which was
  // the round-5 defect stated as intent: `ignoreAssumedRole` returned `{}` and
  // the SDK chain's first link read back the triple `applyRoleArnIfSet` had
  // just overwritten. Reading that sentence as a specification is how a
  // "simplification" reintroduces it.
  // AWS Emulator mixed mode (go-to-k/cdkd#6150): each container's secrets go
  // where ITS exceptions send the service (`Parameters` plus its own section),
  // as its runtime calls do. One client per (service, side), built lazily: a
  // container excepting the service shares the real-AWS client, every other
  // one the emulator client.
  //
  // REGION (go-to-k/cdkd#8404): the one in the entry's ARN, as the ECS agent
  // fetches it; `options.region` only when the ARN names none. A secret is
  // answered only in its own region, so the configured default (the profile's,
  // or the emulator run's `config` region copied into `AWS_REGION`) failed a
  // stack pinned elsewhere with `ResourceNotFoundException`. One client per
  // (side, region).
  const owned: { destroy(): void }[] = [];
  const secretsClients = new Map<string, SecretsManagerClient>();
  const ssmClients = new Map<string, SSMClient>();
  const secretsFor = (containerName: string, valueFrom: string): SecretsManagerClient => {
    if (options.secretsManagerClient) return options.secretsManagerClient;
    const workload = { containerName };
    const region = regionForWorkloadValue(valueFrom, options.region);
    // Mixed mode: real AWS only for a `"real-aws"` exception of THIS container.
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
    // Mixed mode: real AWS only for a `"real-aws"` exception of THIS container.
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
  /** Full ARN minus the optional `:<json-key>::` suffix. */
  baseArn: string;
  /** When set, extract this top-level key from the JSON-decoded SecretString. */
  jsonKey?: string;
}

interface SsmShape {
  kind: 'ssm';
  /** Parameter name (with leading `/`). */
  name: string;
}

interface UnknownShape {
  kind: 'unknown';
}

/**
 * Classify the `ValueFrom` string per the AWS ECS Agent rules. Three
 * accepted shapes:
 *   - `arn:aws:secretsmanager:<region>:<account>:secret:<name>`
 *   - `arn:aws:secretsmanager:<region>:<account>:secret:<name>:<json-key>::`
 *   - `arn:aws:ssm:<region>:<account>:parameter/<name>`
 */
export function classifySecretArn(arn: string): SecretsManagerShape | SsmShape | UnknownShape {
  if (!arn.startsWith('arn:')) return { kind: 'unknown' };

  // Secrets Manager: 7 colon-delimited segments minimum
  // (arn:aws:secretsmanager:region:account:secret:name). The optional
  // json-key suffix appends `:<json-key>::` — exactly two trailing colons
  // because the SecretsManager ARN convention reserves `version-stage`
  // and `version-id` slots that follow.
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
    // NEVER interpolate the parser's own message here. V8 embeds a ~10-char
    // prefix of the PARSED INPUT in `SyntaxError.message`
    // (`Unexpected token 's', "supersecre"... is not valid JSON`), and the
    // parsed input IS the secret plaintext — so echoing it puts the secret on
    // stderr and into any surrounding log capture (issue #2189). `err.name`
    // is input-independent and safe as a discriminator; the container, env
    // var and json-key already make the message actionable.
    // `'unknown'` rather than `'SyntaxError'` for the non-Error arm: it is
    // unreachable today (JSON.parse has no reviver here, so V8 throws only a
    // SyntaxError), and reporting a class the throw was not would be a small
    // lie the moment it becomes reachable.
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
  // Own-key read (issue #3515): a bare index answered for a json-key named
  // after an `Object.prototype` member the secret does not carry, with the
  // inherited function, which passed the check below and stringified to
  // `undefined` -- a value-less secret docker resolves against the client env.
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
