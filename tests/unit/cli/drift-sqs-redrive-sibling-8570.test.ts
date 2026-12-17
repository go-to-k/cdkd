/**
 * go-to-k/cdkd#8570: an SNS subscription's `RedrivePolicy` is the
 * subscription's own dead-letter setting; no SNS call writes a queue's
 * `RedrivePolicy`. The unreviewed sibling-writer table paired the two by the
 * shared property name, so `drift --revert` refused every queue whose
 * `RedrivePolicy` drifted in a stack holding any SNS subscription.
 */
import { describe, it, expect } from 'vite-plus/test';
import { siblingRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../src/provisioning/unreviewed-sibling-writers.generated.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members/pairs.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';

const outcome = (path: string) =>
  ({
    resourceType: 'AWS::SQS::Queue',
    changes: [{ path, stateValue: undefined, awsValue: '{"deadLetterTargetArn":"arn"}' }],
  }) as unknown as Pick<DriftedOutcome, 'resourceType' | 'changes'>;

describe('a queue RedrivePolicy revert beside an SNS subscription (#8570)', () => {
  it('is reviewed: the subscription writes nothing onto a queue', () => {
    expect(
      SIBLING_WRITE_PAIRS.some(
        (p) =>
          p.child === 'AWS::SNS::Subscription' && p.parent === 'AWS::SQS::Queue' && p.verdict === 'none'
      )
    ).toBe(true);
    expect(
      (UNREVIEWED_SIBLING_WRITERS.get('AWS::SQS::Queue') ?? []).some(
        (w) => w.child === 'AWS::SNS::Subscription'
      )
    ).toBe(false);
  });

  it('is not refused', () => {
    const types = new Set(['AWS::SQS::Queue', 'AWS::SNS::Topic', 'AWS::SNS::Subscription']);
    expect(siblingRevertRefusal(outcome('RedrivePolicy'), types)).toBeUndefined();
    expect(siblingRevertRefusal(outcome('RedrivePolicy'), types, { writeOnlyResend: [] })).toBeUndefined();
  });
});
