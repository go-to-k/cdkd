import type { LocalStateProvider } from 'cdk-local';
import { applyDeployedEnvFallback } from 'cdk-local/internal';
import { getLogger } from '../utils/logger.js';
import { finchSecretArgvRefusal } from '../utils/docker-cmd.js';
import { displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';

/**
 * The `--from-cfn-stack` deployed-env fallback for cdkd's own `local invoke`
 * and `local start-api` (go-to-k/cdkd#8377), mirroring cdk-local's copies of
 * the two commands.
 *
 * `ListStackResources` returns no attribute values, so an `Fn::GetAtt` in a
 * function's env stays unresolved after static substitution. The function
 * itself is deployed, and CloudFormation already resolved that value into its
 * `Environment.Variables`; the provider reads them back
 * (`lambda:GetFunctionConfiguration`, as the CALLER — cdk-local builds the
 * client through `workloadClientConfig`, never the `--role-arn` role) and the
 * still-unresolved keys are filled from there. Only the CFn provider
 * implements `resolveDeployedFunctionEnv`: cdkd's `--from-state` record
 * carries deploy-time attributes, so its `Fn::GetAtt` resolves statically.
 *
 * EVERY filled value is a secret for the `docker run` argv: a value-less
 * `-e KEY`. Nothing proves what a deployed value is — the template judged is
 * the one synthesized NOW, and a key that held a secret at the last deploy
 * can declare something else today, or reach a secret through a nested
 * stack's parameter — and SECURITY.md puts a secret on a command line in
 * scope. Under finch on macOS / Windows, which re-emits value-less flags on
 * its own argv (an `--env-file` too), no fill is made unless the operator
 * opts in ({@link deployedEnvWithheldByFinch}): the keys are dropped with one
 * warning, as before the readback existed, and the run goes ahead.
 */

/**
 * Whether the container client would put a filled value on a command line
 * anyway (finch on macOS / Windows without `CDKD_ALLOW_SECRETS_ON_ARGV=1`), so
 * the deployed env is neither read nor filled.
 */
export function deployedEnvWithheldByFinch(): boolean {
  return finchSecretArgvRefusal(['-'], '') !== undefined;
}

/** The one warning for keys {@link deployedEnvWithheldByFinch} leaves unfilled. */
export function warnDeployedEnvWithheld(label: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  getLogger().warn(
    safeMsg`${displaySafe(label)}: under CDK_DOCKER=finch on macOS / Windows, values read back from the deployed function ` +
      safeMsg`would land on finch's own command line, so cdkd does not read them and drops ` +
      safeMsg`${keys.map((k) => displayIdent(k)).join(', ')}. Pass them with --env-vars, or set ` +
      'CDKD_ALLOW_SECRETS_ON_ARGV=1 to read them back and accept that exposure.'
  );
}

/**
 * The physical id of `logicalId`'s record, only when the record IS a
 * `resourceType` (an `AWS::Lambda::Function`, an `AWS::BedrockAgentCore::Runtime`):
 * the id handed to a deployed-resource readback (`GetFunctionConfiguration`,
 * `GetAgentRuntime`), which cdk-local's provider also names in its warning
 * when the lookup fails. Those types' physical ids (a function name, a runtime
 * id) hold no credential (`secretPhysicalIdSegment` names none for them), so
 * the warning prints nothing secret; a record of any other type is not read.
 */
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

/** The result of filling unresolved keys from a deployed function's env. */
export interface DeployedEnvFill {
  /** The env with the filled keys added. */
  env: Record<string, unknown>;
  /**
   * Keys filled from the deployed env: deploy-time-resolved plaintext, every
   * one kept off the `docker run` argv.
   */
  filled: string[];
  /** Keys the deployed env did not carry: still warned about and dropped. */
  stillUnresolved: Array<{ key: string; reason: string }>;
  /**
   * Keys left unfilled under finch ({@link deployedEnvWithheldByFinch}),
   * already named by {@link warnDeployedEnvWithheld}: the caller's per-key
   * warning skips them, so each key draws one warning.
   */
  withheld?: string[];
}

/**
 * Read the deployed function's env through `provider` and fill the
 * unresolved keys. No read when nothing is unresolved, the provider cannot
 * read a deployed env, or the state record has no physical ID for the
 * function. A failed read is the provider's warning and leaves every key
 * unresolved.
 */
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

/** Splice a deployed function's env into the keys static substitution left unresolved. */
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
