import { withoutRedactedSiblingMembers } from '../provisioning/sibling-owned-members/redacted-siblings.js';
import {
  unexplainedKeys,
  withoutUnexplainedMembers,
} from '../provisioning/sibling-owned-members/unexplained-members.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { Logger } from '../types/config.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../utils/display-safe.js';
import {
  type CrossStackWriterLoader,
  type CrossStackWriters,
  NO_CROSS_STACK_WRITERS,
  createCrossStackWriterLoader,
  unreadableStacksFor,
  unreadableStacksRemedy,
} from './cross-stack-writers.js';
import { buildReadCurrentStateContext } from './read-current-state-context.js';
import { carryRedactionMarks } from './secret-redaction/pairs.js';

type Bag = Record<string, unknown>;

interface OtherStackMembersDeps {
  stateBackend: Pick<S3StateBackend, 'getState' | 'listStacks'>;
  logger: Pick<Logger, 'warn'>;
  stackName: string;
  region: string;
}

interface Reading {
  logicalId: string;
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>;
  readback: Bag;
  /** The baseline this one replaces: its members are not looked up again. */
  previous: Bag | undefined;
  siblings: () => ReadCurrentStateContext['siblings'];
  mask: (text: string) => string;
}

/**
 * Keeps a member that may be another stack's secret out of a baseline a deploy or a rollback
 * stores. No stack is listed or read before a readback holds a new member nothing here explains.
 */
export class OtherStackMembers {
  private loader: Promise<CrossStackWriterLoader> | undefined;

  private readonly deps: OtherStackMembersDeps;

  constructor(deps: OtherStackMembersDeps) {
    this.deps = deps;
  }

  async withoutOthersSecrets(reading: Reading): Promise<Bag> {
    const { logicalId, record, readback, previous, mask } = reading;
    const { resourceType, physicalId, properties } = record;
    const open = (
      bag: Bag,
      siblings: NonNullable<ReturnType<Reading['siblings']>>,
      certain = false
    ) =>
      unexplainedKeys(resourceType, physicalId, bag, properties, siblings, { previous, certain });
    if (open(readback, {}).length === 0) return readback;
    const own = reading.siblings() ?? {};
    if (open(readback, own).length === 0) return readback;

    const { others, unread } = await this.load(logicalId, record);
    const siblings = { ...others.siblings, ...own };
    let kept = withoutRedactedSiblingMembers(
      resourceType,
      physicalId,
      readback,
      properties,
      siblings,
      { previous, context: { afterOwnWrite: true } }
    );
    const left = unread === '' ? [] : open(kept, siblings, true);
    if (left.length > 0) {
      kept = withoutUnexplainedMembers(kept, left, previous);
      this.deps.logger.warn(
        safeMsg`${mask(logicalId)} (${resourceType}): AWS holds a new ${left.map(({ key }) => key).join(', ')} member this stack does not record, and the state of other stacks could not be read (${asIsMessage(mask(unread))}), so the member was left out of the drift baseline: it may be a secret of another stack. ${unreadableStacksRemedy(this.deps.stackName)}`
      );
    }
    return kept === readback ? readback : carryRedactionMarks(readback, kept);
  }

  /**
   * `baseline` is what will be stored: it may already lack a member the readback held. A resource
   * this run created holds nothing of another stack yet.
   */
  async withoutOthersSecretsAtDrain(
    logicalId: string,
    baseline: Bag,
    resources: Record<string, ResourceState>,
    previous: Readonly<Record<string, ResourceState>>,
    masker: () => (text: string) => string
  ): Promise<Bag> {
    const record = resources[logicalId]!;
    const before = previous[logicalId];
    if (before?.physicalId !== record.physicalId) return baseline;
    return this.withoutOthersSecrets({
      logicalId,
      record,
      readback: baseline,
      previous: before.observedProperties,
      siblings: () =>
        buildReadCurrentStateContext({ resources: { ...previous, ...resources } }, logicalId)
          .siblings,
      mask: (text) => masker()(text),
    });
  }

  private async load(
    logicalId: string,
    record: Reading['record']
  ): Promise<{ others: CrossStackWriters; unread: string }> {
    const { stateBackend, stackName, region } = this.deps;
    try {
      this.loader ??= stateBackend
        .listStacks()
        .then((refs) => createCrossStackWriterLoader(stateBackend, refs));
      const load = await this.loader;
      const others = await load(stackName, region, {
        resources: { [logicalId]: record as ResourceState },
      });
      return { others, unread: unreadableStacksFor(others, record.resourceType).join(', ') };
    } catch (err) {
      return { others: NO_CROSS_STACK_WRITERS, unread: describeAwsFailure(err).summary };
    }
  }
}
