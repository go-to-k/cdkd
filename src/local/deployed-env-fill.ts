import type { LocalStateProvider } from 'cdk-local';
import { applyDeployedEnvFallback, deployedFillMayBeSecret } from 'cdk-local/internal';
import { getLogger } from '../utils/logger.js';
import type { ResourceState } from '../types/state.js';
import { secretValueRead } from './ecs-task-resolver/container.js';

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
   * ({@link deployedFillMayBeSecretForCdkd}): kept off the `docker run` argv.
   */
  secretKeys: string[];
}

type TemplateShape = { Parameters?: Record<string, unknown>; Resources?: Record<string, unknown> };

/**
 * Whether a value filled from the deployed function's env may be a secret,
 * judged by the template value it stands for: cdk-local's
 * `deployedFillMayBeSecret` (dynamic references, cross-stack reads, `NoEcho`
 * parameters, custom-resource and nested-stack outputs, three credential
 * attributes), OR cdkd's own reading of a secret through state
 * (`secretValueRead`, the one `local run-task` uses): an `Fn::GetAtt` on any
 * attribute `credential-attributes.generated.ts` names (`AWS::IVS::StreamKey`
 * `Value`, ...) or whose name looks credential-bearing, and a `Ref` to a
 * resource whose physical id embeds a secret. Types come from the state
 * record, else the template, so a resource the listing missed is still
 * judged (go-to-k/cdkd#8377).
 */
export function deployedFillMayBeSecretForCdkd(
  templateValue: unknown,
  template: TemplateShape | undefined,
  resources: Readonly<Record<string, ResourceState>>
): boolean {
  if (deployedFillMayBeSecret(templateValue, template)) return true;
  const typed: Record<string, ResourceState> = {};
  for (const [id, res] of Object.entries(template?.Resources ?? {})) {
    const type =
      res && typeof res === 'object' ? (res as Record<string, unknown>)['Type'] : undefined;
    if (typeof type === 'string') {
      typed[id] = { physicalId: '', resourceType: type, properties: {} } as ResourceState;
    }
  }
  for (const [id, rec] of Object.entries(resources)) typed[id] = rec;
  return secretValueRead(templateValue, typed) !== undefined;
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
  template: TemplateShape | undefined,
  /** The state record's resources (types for the credential-attribute table). */
  resources: Readonly<Record<string, ResourceState>>
): DeployedEnvFill {
  const fb = applyDeployedEnvFallback(env, unresolved, deployedEnv);
  const secretKeys = fb.filled.filter((key) =>
    deployedFillMayBeSecretForCdkd(
      declaredEnv && Object.hasOwn(declaredEnv, key) ? declaredEnv[key] : undefined,
      template,
      resources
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
  template: TemplateShape | undefined,
  resources: Readonly<Record<string, ResourceState>>,
  label: string
): Promise<DeployedEnvFill> {
  if (unresolved.length === 0 || !physicalId || !provider.resolveDeployedFunctionEnv) {
    return { env, filled: [], stillUnresolved: [...unresolved], secretKeys: [] };
  }
  const deployedEnv = await provider.resolveDeployedFunctionEnv(physicalId);
  const fill = applyDeployedEnvFill(env, unresolved, deployedEnv, declaredEnv, template, resources);
  for (const key of fill.filled) {
    getLogger().debug(`${label}: filled env var ${key} from deployed function config`);
  }
  return fill;
}
