/**
 * go-to-k/cdkd#8604: a record written before #8604 holds an
 * `AWS::CloudWatch::AnomalyDetector`'s descriptor where the AWS id belongs.
 * When the heal cannot read the id (a denied or failed read, no detector
 * listed, a read reporting none, or no read on this path), `Ref` / `Fn::GetAtt`
 * keep serving the descriptor, the value they served before #8604: refusing
 * would break a stack that deploys today under a restricted role. The serve is
 * warned once per resource and resolver, naming the cause.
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

/** Why the heal served no AWS id, worded from its outcome. */
function causeOf(
  resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  context: ResolverContext
): string {
  switch (outcome?.kind) {
    case undefined:
      return 'this command does not re-read the detector';
    case 'not-attempted':
      return 'no read was attempted';
    case 'not-found':
      return 'DescribeAnomalyDetectors lists no detector with its metric';
    case 'failed':
      return describeFailureObserved(
        resolver,
        'the DescribeAnomalyDetectors read',
        outcome.error,
        context
      );
    case 'read':
      return 'the read reported no AnomalyDetectorId';
  }
}

/**
 * Warn, once per resource, that `resource`'s id attribute is served as the
 * pre-#8604 descriptor. No-op for anything but a pre-#8604 AnomalyDetector
 * record's id attribute.
 */
export function warnAnomalyDetectorDescriptorServed(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  outcome: StaleAttributeHealOutcome | undefined,
  context: ResolverContext
): void {
  if (!ANOMALY_DETECTOR_ID_ATTRIBUTES.includes(attributeName)) return;
  // Any id attribute: the record's physical id stands in for the copy it holds.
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
  const cause = causeOf(resolver, outcome, context);
  resolver.logger.warn(
    safeMsg`AnomalyDetector ${displayMasked(resolver, logicalId, context)}: Ref and Fn::GetAtt AnomalyDetectorId / Id keep resolving to cdkd's metric-descriptor id (the value before cdkd recorded the AWS-assigned AnomalyDetectorId CloudFormation returns), because ${cause}. Grant cloudwatch:DescribeAnomalyDetectors and run ${proseQuoted(cdkdRemedy('cdkd deploy'))} again to record the AWS id; consumers receive it from then on.`
  );
}
