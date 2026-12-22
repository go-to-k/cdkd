import { effectiveAssumeRoleArn, type AssumeRoleOption } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { isIamRoleArn } from '../../../utils/role-arn.js';
import type { TemplateResource } from '../../../types/resource.js';
import { classifyExecutionRoleArnFromState } from '../local-invoke.js';
import {
  MIXED_MODE_NO_DEPLOYED_ROLE_READ,
  mixedModeEmulatorRoleWarning,
} from '../local-invoke/execution-role.js';
import { mixedModeActive, stateRoleRecordIsEmulatorSide } from '../../../local/local-aws-wiring.js';
import {
  displayIdent,
  displaySafe,
  ROLE_ARN_MAX_CODE_POINTS,
  safeMsg,
} from '../../../utils/display-safe.js';
import { isPasteableIdent } from '../state-file-keys.js';
import {
  plainOrDescribed,
  quotedOrDescribed,
  shellBoundedDisplay,
} from '../../../utils/pasteable-command.js';
import type { LocalStartApiOptions } from './types.js';
import type { StackStateBundle } from './state.js';

export function resolveStartApiAssumeRoleArn(args: {
  logicalId: string;
  assumeRole: AssumeRoleOption | undefined;
  lambdaResource: TemplateResource;
  stateBundle: StackStateBundle | undefined;
}): string | undefined {
  const { logicalId, assumeRole, lambdaResource, stateBundle } = args;
  if (!assumeRole) return undefined;

  const explicit = effectiveAssumeRoleArn(logicalId, assumeRole);
  if (explicit) return explicit;

  if (!assumeRole.bareAutoResolve) return undefined;

  // A malformed role ARN is refused, not treated as a miss: falling back to shell credentials
  // widens access.
  const roleProp = (lambdaResource.Properties ?? {})['Role'];
  if (typeof roleProp === 'string' && isIamRoleArn(roleProp)) {
    return roleProp;
  }
  if (typeof roleProp === 'string' && roleProp.startsWith('arn:')) {
    throw malformedAutoRoleError(
      logicalId,
      `the template Role for ${quotedOrDescribed(logicalId, 'logical id')} is not a well-formed IAM role ARN: ` +
        shellBoundedDisplay(displayIdent(roleProp, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))
    );
  }
  if (stateBundle && stateRoleRecordIsEmulatorSide()) {
    getLogger().warn(mixedModeEmulatorRoleWarning(assumeRolePin(logicalId)));
    return undefined;
  }
  if (stateBundle) {
    const fromState = classifyExecutionRoleArnFromState(stateBundle.state, logicalId);
    if (fromState.kind === 'malformed') {
      throw malformedAutoRoleError(logicalId, fromState.description);
    }
    if (fromState.kind === 'ok') {
      getLogger().info(
        `--assume-role: auto-resolved execution role for ${quotedOrDescribed(logicalId, 'logical id')} from state: ${shellBoundedDisplay(displayIdent(fromState.arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS }))}`
      );
      return fromState.arn;
    }
  }

  getLogger().warn(
    `--assume-role: could not auto-resolve the execution role ARN for ${quotedOrDescribed(logicalId, 'logical id')}. ` +
      `Pair --assume-role-auto with --from-state or --from-cfn-stack ` +
      `so the deployed Role's ARN can be looked up, OR pin the ARN explicitly with ` +
      `${assumeRolePin(logicalId)}. ` +
      safeMsg`${stateBundle && mixedModeActive() ? displaySafe(MIXED_MODE_NO_DEPLOYED_ROLE_READ) : ''}` +
      "Falling back to the developer's shell credentials for this Lambda."
  );
  return undefined;
}

/**
 * Name the id only if pasteable: `$( )` runs inside double quotes, and a pasted `<x>=` hole
 * truncates a file.
 */
function assumeRolePin(logicalId: string): string {
  return isPasteableIdent(logicalId)
    ? `--assume-role ${plainOrDescribed(logicalId, 'logical id')}='<arn>'`
    : "--assume-role, naming this Lambda's logical id";
}

function malformedAutoRoleError(logicalId: string, detail: string): Error {
  return new Error(
    // cdkd-raw-beside-safe: `detail` is built by this function's two callers
    // entirely from `displayIdent` / `quotedOrDescribed` renders and fixed
    // prose (the template arm here, `classifyExecutionRoleArnFromState`'s
    // `description`), so it is already-sanitized text rather than a raw value.
    `--assume-role-auto: ${detail}. Refusing to start rather than fall back to your shell ` +
      `credentials for this Lambda. Fix the deployed role ARN, or pin one explicitly with ` +
      `${assumeRolePin(logicalId)}.`
  );
}

export function dynamicReferenceSpecOptions(
  options: Pick<LocalStartApiOptions, 'profile' | 'stackRegion'>
): { profile?: string; stackRegionOverride?: string } {
  return {
    ...(options.profile !== undefined && { profile: options.profile }),
    ...(options.stackRegion !== undefined && { stackRegionOverride: options.stackRegion }),
  };
}
