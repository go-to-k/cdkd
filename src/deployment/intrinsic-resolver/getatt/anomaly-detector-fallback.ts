/**
 * Old AnomalyDetector records hold a descriptor, not the AWS id. If the heal fails, serve it with
 * a warning: refusing would break deploys.
 */
import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import type { ResourceState } from '../../../types/state.js';
import type { StaleAttributeHealOutcome } from '../../stale-attribute-heal.js';
import type { ResolverContext } from '../context.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  isLegacyAnomalyDetectorIdAttribute,
} from '../../../provisioning/anomaly-detector-id.js';
import { describeFailureObserved } from '../getatt-refusals.js';
import { displayMasked } from '../masking-display.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';

const warned = new WeakMap<IntrinsicFunctionResolver, Set<string>>();

function explain(
  resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  context: ResolverContext
): { cause: string; remedy: string } {
  const deploy = proseQuoted(cdkdRemedy('cdkd deploy'));
  const recordAgain = `Run ${deploy} again to read and record the AWS id`;
  switch (outcome?.kind) {
    case undefined:
      return {
        cause: 'this command does not re-read the detector',
        remedy: `Run ${deploy}: it reads and records the AWS id`,
      };
    case 'not-attempted':
      return { cause: 'no read was attempted', remedy: recordAgain };
    case 'not-found':
      return {
        cause: 'DescribeAnomalyDetectors lists no detector with its metric',
        remedy:
          `The detector may have been deleted outside cdkd: check it with ` +
          `${proseQuoted(cdkdRemedy('cdkd drift'))}, then run ${deploy} once it exists again`,
      };
    case 'failed':
      return {
        cause: describeFailureObserved(
          resolver,
          'the DescribeAnomalyDetectors read',
          outcome.error,
          context
        ),
        remedy: `Grant cloudwatch:DescribeAnomalyDetectors (or fix what failed the read) and run ${deploy} again to record the AWS id`,
      };
    case 'read':
      return { cause: 'the read reported no AnomalyDetectorId', remedy: recordAgain };
  }
}

export function warnAnomalyDetectorDescriptorServed(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  outcome: StaleAttributeHealOutcome | undefined,
  context: ResolverContext
): void {
  if (!ANOMALY_DETECTOR_ID_ATTRIBUTES.includes(attributeName)) return;
  if (
    !isLegacyAnomalyDetectorIdAttribute(
      resource.resourceType,
      attributeName,
      resource.physicalId,
      resource.physicalId
    )
  ) {
    return;
  }
  let seen = warned.get(resolver);
  if (seen === undefined) {
    seen = new Set();
    warned.set(resolver, seen);
  }
  const key = injectiveKey(context.stackName ?? '', logicalId);
  if (seen.has(key)) return;
  seen.add(key);
  const { cause, remedy } = explain(resolver, outcome, context);
  resolver.logger.warn(
    safeMsg`AnomalyDetector ${displayMasked(resolver, logicalId, context)}: Ref and Fn::GetAtt AnomalyDetectorId / Id keep resolving to cdkd's metric-descriptor id (the value before cdkd recorded the AWS-assigned AnomalyDetectorId CloudFormation returns), because ${cause}. ${remedy}; consumers receive it from then on.`
  );
}
