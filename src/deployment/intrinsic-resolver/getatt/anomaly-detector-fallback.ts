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

/** Why the heal served no AWS id, and the step that fits it, worded from its outcome. */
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
  const { cause, remedy } = explain(resolver, outcome, context);
  resolver.logger.warn(
    safeMsg`AnomalyDetector ${displayMasked(resolver, logicalId, context)}: Ref and Fn::GetAtt AnomalyDetectorId / Id keep resolving to cdkd's metric-descriptor id (the value before cdkd recorded the AWS-assigned AnomalyDetectorId CloudFormation returns), because ${cause}. ${remedy}; consumers receive it from then on.`
  );
}
