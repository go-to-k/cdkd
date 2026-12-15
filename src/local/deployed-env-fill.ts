import type { LocalStateProvider } from 'cdk-local';
import { applyDeployedEnvFallback, deployedFillMayBeSecret } from 'cdk-local/internal';
import { getLogger } from '../utils/logger.js';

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
 */

/** The result of filling unresolved keys from a deployed function's env. */
export interface DeployedEnvFill {
  /** The env with the filled keys added. */
  env: Record<string, unknown>;
  /** Keys filled from the deployed env: deploy-time-resolved plaintext. */
  filled: string[];
  /** Keys the deployed env did not carry: still warned about and dropped. */
  stillUnresolved: Array<{ key: string; reason: string }>;
  /**
   * Filled keys whose template value may resolve to a secret
   * (`deployedFillMayBeSecret`): kept off the `docker run` argv.
   */
  secretKeys: string[];
}

/**
 * Splice a deployed function's env into the keys static substitution left
 * unresolved. Pure. `declaredEnv` is the function's template env, read to
 * judge whether each filled value may be a secret.
 */
export function applyDeployedEnvFill(
  env: Record<string, unknown>,
  unresolved: ReadonlyArray<{ key: string; reason: string }>,
  deployedEnv: Record<string, string> | undefined,
  declaredEnv: Record<string, unknown> | undefined,
  template:
    | { Parameters?: Record<string, unknown>; Resources?: Record<string, unknown> }
    | undefined
): DeployedEnvFill {
  const fb = applyDeployedEnvFallback(env, unresolved, deployedEnv);
  const secretKeys = fb.filled.filter((key) =>
    deployedFillMayBeSecret(
      declaredEnv && Object.hasOwn(declaredEnv, key) ? declaredEnv[key] : undefined,
      template
    )
  );
  return { env: fb.env, filled: fb.filled, stillUnresolved: fb.stillUnresolved, secretKeys };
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
  declaredEnv: Record<string, unknown> | undefined,
  template:
    | { Parameters?: Record<string, unknown>; Resources?: Record<string, unknown> }
    | undefined,
  label: string
): Promise<DeployedEnvFill> {
  if (unresolved.length === 0 || !physicalId || !provider.resolveDeployedFunctionEnv) {
    return { env, filled: [], stillUnresolved: [...unresolved], secretKeys: [] };
  }
  const deployedEnv = await provider.resolveDeployedFunctionEnv(physicalId);
  const fill = applyDeployedEnvFill(env, unresolved, deployedEnv, declaredEnv, template);
  for (const key of fill.filled) {
    getLogger().debug(`${label}: filled env var ${key} from deployed function config`);
  }
  return fill;
}
