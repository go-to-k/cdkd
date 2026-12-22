import { getLogger } from '../../../utils/logger.js';
import {
  displayIdent,
  displaySafe,
  ROLE_ARN_MAX_CODE_POINTS,
  safeMsg,
} from '../../../utils/display-safe.js';
import { quotedOrDescribed, shellBoundedDisplay } from '../../../utils/pasteable-command.js';
import { isIamRoleArn } from '../../../utils/role-arn.js';
import type { StackState } from '../../../types/state.js';
import {
  mixedModeActive,
  stateRecordIsVerifiedReal,
  stateRoleRecordIsEmulatorSide,
  type StateRecordProvenance,
} from '../../../local/local-aws-wiring.js';

export const MIXED_MODE_NO_DEPLOYED_ROLE_READ =
  'In AWS Emulator mixed mode cdkd assumes only a role whose state record is proven to come from ' +
  'real AWS, and does not read one from the deployed resource, since an emulator role would ' +
  'otherwise reach real STS. ';

function suggestAssumeRoleFromState(state: StackState, logicalId: string): void {
  const logger = getLogger();
  const roleArn = resolveExecutionRoleArnFromState(state, logicalId);
  if (roleArn) {
    logger.info(
      `Hint: the deployed function uses execution role ${displayIdent(roleArn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS })}. ` +
        `Re-run with --assume-role to invoke under the deployed function's narrow permissions.`
    );
  }
}

/** `--no-assume-role` (`false`) suppresses the hint; only an absent flag (`undefined`) prints it. */
export function maybeSuggestAssumeRole(
  options: { assumeRole?: string | boolean | undefined; fromState: boolean },
  state: StackState | undefined,
  logicalId: string
): boolean {
  if (options.assumeRole !== undefined) return false;
  if (!options.fromState || !state) return false;
  if (stateRoleRecordIsEmulatorSide()) return false;
  suggestAssumeRoleFromState(state, logicalId);
  return true;
}

/**
 * Every returned ARN must pass `isIamRoleArn`: state is external input, and the value is printed
 * and sent to STS.
 */
export function resolveExecutionRoleArnFromState(
  state: Pick<StackState, 'resources'> & StateRecordProvenance,
  logicalId: string,
  roleProperty = 'Role'
): string | undefined {
  const found = classifyExecutionRoleArnFromState(state, logicalId, roleProperty);
  if (found.kind === 'ok') return found.arn;
  if (found.kind === 'malformed') getLogger().warn(`${found.description}. Ignoring it.`);
  return undefined;
}

export function mixedModeEmulatorRoleWarning(pin: string): string {
  return (
    '--assume-role: in AWS Emulator mixed mode the execution role is assumed in real AWS, but the ' +
    "state record's IAM roles are the emulator's, so cdkd does not read the role from it. Mark IAM " +
    'as a "real-aws" exception under Parameters (AWS_ENDPOINT_URL_IAM), or pass the ARN explicitly: ' +
    `${pin}. Falling back to the developer's shell credentials.`
  );
}

export function resolveBareAssumeRoleFromState(
  state: Pick<StackState, 'resources'> & StateRecordProvenance,
  logicalId: string,
  deployedRoleArn?: string
): string | undefined {
  const logger = getLogger();
  const fromDeployed = (): string => {
    logger.info(
      safeMsg`--assume-role: auto-resolved execution role from GetFunctionConfiguration: ${shellBoundedDisplay(displayIdent(deployedRoleArn!, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`
    );
    return deployedRoleArn!;
  };
  if (stateRoleRecordIsEmulatorSide()) {
    logger.warn(mixedModeEmulatorRoleWarning("--assume-role '<arn>'"));
    return undefined;
  }
  const arn = resolveExecutionRoleArnFromState(state, logicalId);
  if (arn) {
    logger.info(
      safeMsg`--assume-role: auto-resolved execution role from cdkd state: ${shellBoundedDisplay(displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`
    );
    return arn;
  }
  if (deployedRoleArn !== undefined) return fromDeployed();
  logger.warn(
    safeMsg`--assume-role: could not resolve the execution role ARN from the deployed stack for ${quotedOrDescribed(logicalId, 'logical id')}. ` +
      safeMsg`${mixedModeActive() ? displaySafe(MIXED_MODE_NO_DEPLOYED_ROLE_READ) : ''}` +
      "Pass the ARN explicitly: --assume-role '<arn>'. Falling back to the developer's shell credentials."
  );
  return undefined;
}

/** `malformed` is only an `arn:`-prefixed invalid value; any other string is a `miss`. */
export type ExecutionRoleArnLookup =
  | { kind: 'ok'; arn: string }
  | { kind: 'malformed'; description: string }
  | { kind: 'miss' };

export function classifyExecutionRoleArnFromState(
  state: Pick<StackState, 'resources'> & StateRecordProvenance,
  logicalId: string,
  roleProperty = 'Role'
): ExecutionRoleArnLookup {
  const lambda = state.resources[logicalId];
  if (!lambda) return { kind: 'miss' };

  const roleRef = lambda.properties?.[roleProperty] ?? lambda.observedProperties?.[roleProperty];
  if (typeof roleRef === 'string') {
    // Mixed mode: a literal ARN on an unproven record may be an emulator role, which would reach
    // real STS.
    if (!stateRecordIsVerifiedReal(state, logicalId)) return { kind: 'miss' };
    if (isIamRoleArn(roleRef)) return { kind: 'ok', arn: roleRef };
    if (roleRef.startsWith('arn:')) {
      return {
        kind: 'malformed',
        description:
          // Template-supplied text in a message naming a command: never hand-quote it; use these
          // display helpers.
          `Deployed state for ${quotedOrDescribed(logicalId, 'logical id')} carries a ${displayIdent(roleProperty)} that is not ` +
          `a well-formed IAM role ARN: ${shellBoundedDisplay(displayIdent(roleRef, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`,
      };
    }
    return { kind: 'miss' };
  }
  if (typeof roleRef === 'object' && roleRef !== null) {
    const refLogicalId = pickReferencedLogicalId(roleRef as Record<string, unknown>);
    if (refLogicalId && stateRecordIsVerifiedReal(state, refLogicalId)) {
      const roleResource = state.resources[refLogicalId];
      const cached = roleResource?.attributes?.['Arn'];
      if (typeof cached === 'string' && isIamRoleArn(cached)) return { kind: 'ok', arn: cached };
      if (typeof cached === 'string' && cached.startsWith('arn:')) {
        return {
          kind: 'malformed',
          description:
            `The cached Arn attribute of ${quotedOrDescribed(refLogicalId, 'logical id')} is not a well-formed IAM role ARN: ` +
            `${shellBoundedDisplay(displayIdent(cached, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`,
        };
      }
    }
  }
  return { kind: 'miss' };
}

function pickReferencedLogicalId(intrinsic: Record<string, unknown>): string | undefined {
  if ('Ref' in intrinsic && typeof intrinsic['Ref'] === 'string') return intrinsic['Ref'];
  if ('Fn::GetAtt' in intrinsic) {
    const arg = intrinsic['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') return arg[0];
    if (typeof arg === 'string') return arg.split('.')[0];
  }
  return undefined;
}
