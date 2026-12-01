import { isSnsTopicArn } from '../../../provisioning/sns-default-topic-policy.js';
import { writtenTopicArns } from '../../../provisioning/providers/sns-topic-policy/topic-arns.js';
import {
  isListedQueueUrl,
  listedQueues,
  recordedQueues,
} from '../../../provisioning/providers/sqs-queue-policy/queue-urls.js';
import { type StackState } from '../../../types/state.js';
import { type BlockedResource, type RecreateBeforePhase2Entry } from './plan-types.js';
import {
  deployRepairCommand,
  diffCheckCommand,
  importRepairCommand,
} from './composite-physical-id.js';
import { plainOrNotShown, showRecordValue } from './render.js';
import { captureResourcePolicyDocument, type PreDeleteJournal } from './pre-delete-restore.js';

/**
 * go-to-k/cdkd#7437: the export's between-phase step for the two
 * resource-policy types CloudFormation cannot import, `AWS::SQS::QueuePolicy`
 * and `AWS::SNS::TopicPolicy`. A queue or topic holds ONE policy, and phase 2's
 * CREATE overwrites it in place (measured live, us-east-1: a CREATE over a
 * queue / topic already holding a policy succeeds and replaces it), so nothing
 * is deleted first. The step only reads and journals each policy: a failed
 * phase 2's rollback DELETEs the created policy, which leaves the queue with
 * none, and the read document is put back then (`restorePreDeletedPolicies`).
 */
const RESOURCE_POLICY_KINDS = {
  'AWS::SQS::QueuePolicy': { kind: 'queue', listKey: 'Queues', targetType: 'AWS::SQS::Queue' },
  'AWS::SNS::TopicPolicy': { kind: 'topic', listKey: 'Topics', targetType: 'AWS::SNS::Topic' },
} as const;

type ResourcePolicyType = keyof typeof RESOURCE_POLICY_KINDS;

export function isResourcePolicyType(resourceType: string): resourceType is ResourcePolicyType {
  return Object.hasOwn(RESOURCE_POLICY_KINDS, resourceType);
}

/** What {@link resourcePolicyTargets} returns for a record it can act on. */
export interface ResourcePolicyTargets {
  kind: 'queue' | 'topic';
  /** The queue URLs / topic ARNs whose policy the record wrote. */
  targets: string[];
}

/**
 * THE decision for a queue / topic policy pre-delete: which queues or topics
 * the record wrote, read as the provider's own delete reads them (a queue
 * policy's written-set attribute plus its id and listed URLs; a topic
 * policy's ARN list). Shared by the plan, which prints it, and the handler,
 * which acts on it.
 */
export function resourcePolicyTargets(
  entry: Pick<RecreateBeforePhase2Entry, 'resourceType' | 'physicalId' | 'properties'> & {
    attributes?: Record<string, unknown>;
  }
): ResourcePolicyTargets | { refusal: string } {
  if (!isResourcePolicyType(entry.resourceType)) {
    return { refusal: 'the record is not a queue or topic policy' };
  }
  const { kind } = RESOURCE_POLICY_KINDS[entry.resourceType];
  const physicalId = typeof entry.physicalId === 'string' ? entry.physicalId : '';
  const named =
    kind === 'queue'
      ? [
          ...new Set([
            ...recordedQueues(physicalId, entry.attributes),
            ...listedQueues(entry.properties),
          ]),
        ]
      : writtenTopicArns(physicalId, entry.properties);
  const valid = kind === 'queue' ? isListedQueueUrl : isSnsTopicArn;
  if (named.length === 0 || !named.every((t) => valid(t))) {
    return {
      refusal:
        `its record does not name the ${kind === 'queue' ? 'queue URLs' : 'topic ARNs'} it ` +
        'wrote, so the export cannot tell which policy to put back if phase 2 fails; re-import it so its record ' +
        `carries the ${kind === 'queue' ? 'queues' : 'topics'} the template names`,
    };
  }
  return { kind, targets: named };
}

/** How {@link resourcePolicyTemplateCheck} says a policy may not be exported as it stands. */
export interface ResourcePolicyBlock {
  blocked: string;
  remedy: 'deploy' | 'manual';
}

/**
 * Compare what the record wrote with what phase 2 writes: the record's
 * queues / topics against the template's `Queues` / `Topics`. A recorded one
 * the template does not name would keep a policy no stack manages, so it
 * blocks the export (an undeployed template change, which a deploy settles). A template entry is a literal, or a `Ref` to a queue /
 * topic of this template that cdkd state records (its physical id is the URL
 * / ARN); anything else cannot be compared, and a recorded target it might
 * name is returned UNCONFIRMED for the plan to mark.
 *
 * A second record of the stack writing the same queue or topic blocks too:
 * the queue holds one policy, and phase 2 would re-create both records'
 * documents on it, leaving whichever CloudFormation writes last.
 */
export function resourcePolicyTemplateCheck(
  logicalId: string,
  resourceType: string,
  targets: ResourcePolicyTargets,
  templateProperties: unknown,
  templateResources: Record<string, unknown>,
  stateResources: StackState['resources']
): ResourcePolicyBlock | { unconfirmed: string[] } {
  if (!isResourcePolicyType(resourceType)) return { unconfirmed: [] };
  const { listKey, targetType } = RESOURCE_POLICY_KINDS[resourceType];
  const noun = targets.kind;

  for (const [otherId, other] of Object.entries(stateResources)) {
    if (otherId === logicalId || other?.resourceType !== resourceType) continue;
    const otherTargets = resourcePolicyTargets({
      resourceType,
      physicalId: other.physicalId,
      properties: other.properties ?? {},
      ...(other.attributes && { attributes: other.attributes }),
    });
    if ('refusal' in otherTargets) continue;
    const shared = targets.targets.filter((t) => otherTargets.targets.includes(t));
    if (shared.length > 0) {
      return {
        blocked:
          `${showRecordValue(otherId)} of this stack also writes the policy of ${noun} ` +
          `${shared.map((t) => showRecordValue(t)).join(', ')}, which holds only one policy: ` +
          `phase 2 would re-create both and leave whichever CloudFormation writes last. Merge ` +
          `the two into one ${resourceType} in the app and deploy before exporting`,
        remedy: 'manual',
      };
    }
  }

  const props =
    templateProperties &&
    typeof templateProperties === 'object' &&
    !Array.isArray(templateProperties)
      ? (templateProperties as Record<string, unknown>)
      : {};
  const declared = props[listKey];
  const names = new Set<string>();
  let resolved = Array.isArray(declared);
  if (Array.isArray(declared)) {
    for (const el of declared) {
      if (typeof el === 'string') {
        names.add(el);
        continue;
      }
      const ref =
        el && typeof el === 'object' && !Array.isArray(el)
          ? (el as Record<string, unknown>)['Ref']
          : undefined;
      const templateTarget =
        typeof ref === 'string' && Object.hasOwn(templateResources, ref)
          ? (templateResources[ref] as { Type?: unknown } | undefined)
          : undefined;
      const recorded =
        templateTarget?.Type === targetType &&
        typeof ref === 'string' &&
        Object.hasOwn(stateResources, ref)
          ? stateResources[ref]
          : undefined;
      if (recorded?.resourceType === targetType && typeof recorded.physicalId === 'string') {
        names.add(recorded.physicalId);
      } else {
        resolved = false;
      }
    }
  }
  const unnamed = targets.targets.filter((t) => !names.has(t));
  if (unnamed.length > 0 && resolved) {
    return {
      blocked:
        `its record wrote the policy of ${noun} ${unnamed.map((t) => showRecordValue(t)).join(', ')}, ` +
        `which the template's ${listKey} does not name, so after the export it would keep a policy ` +
        `no stack manages. This is typically a template change not yet deployed, ` +
        "and the deploy below removes it there: run the 'Check first with:' diff and confirm it " +
        'before running the deploy',
      remedy: 'deploy',
    };
  }
  return { unconfirmed: unnamed };
}

/**
 * `buildImportPlan`'s checks for a queue / topic policy, BEFORE the lock: a
 * record whose targets cannot be read, a target the template does not name
 * back, or a target another record also writes blocks the export; a target
 * cdkd cannot compare is recorded on `entry` for the plan to mark. `undefined`
 * for any other type, and for a policy that may proceed.
 */
export function resourcePolicyPlanBlock(
  entry: RecreateBeforePhase2Entry,
  templateProperties: unknown,
  templateResources: Record<string, unknown>,
  stateResources: StackState['resources'],
  rootStackName: string | undefined
): BlockedResource | undefined {
  if (!isResourcePolicyType(entry.resourceType)) return undefined;
  const { logicalId, resourceType } = entry;
  const targets = resourcePolicyTargets(entry);
  if ('refusal' in targets) {
    return {
      logicalId,
      resourceType,
      reason: `the pre-delete of this policy would refuse: ${targets.refusal}`,
      repair: importRepairCommand(logicalId),
    };
  }
  const check = resourcePolicyTemplateCheck(
    logicalId,
    resourceType,
    targets,
    templateProperties,
    templateResources,
    stateResources
  );
  if ('blocked' in check) {
    return {
      logicalId,
      resourceType,
      reason: check.blocked,
      ...(check.remedy === 'deploy'
        ? {
            checkFirst: diffCheckCommand(rootStackName),
            repair: deployRepairCommand(rootStackName),
          }
        : { manual: true as const }),
    };
  }
  if (check.unconfirmed.length > 0) entry.unconfirmedTargets = check.unconfirmed;
  return undefined;
}

/**
 * The between-phase step of one queue / topic policy: each queue's or topic's
 * live policy is read and journaled, and nothing is cleared, since phase 2's
 * CREATE overwrites it. A read that fails refuses, as the IAM policy's does:
 * without the document a failed phase 2 would leave the queue without one.
 */
export async function preDeleteResourcePolicy(
  entry: RecreateBeforePhase2Entry,
  journal?: PreDeleteJournal
): Promise<void> {
  const targets = resourcePolicyTargets(entry);
  if ('refusal' in targets) {
    throw new Error(
      `cdkd state for ${plainOrNotShown(entry.logicalId)} (${plainOrNotShown(entry.resourceType)}) ` +
        `cannot be pre-deleted: ${targets.refusal}`
    );
  }
  if (!journal) return;
  for (const target of targets.targets) {
    const document = await captureResourcePolicyDocument(
      targets.kind,
      target,
      entry.properties['PolicyDocument']
    );
    if (document !== undefined) {
      journal.push({ logicalId: entry.logicalId, kind: targets.kind, target, document });
    }
  }
}

/** The plan lines naming which queues' / topics' policy phase 2 re-creates. */
export function resourcePolicyListingLines(entry: RecreateBeforePhase2Entry): string[] {
  const targets = resourcePolicyTargets(entry);
  // UNREACHABLE from the plan: `buildImportPlan` blocks a refusing record.
  if ('refusal' in targets) return [`  the pre-delete will refuse: ${targets.refusal}`];
  const lines = [
    `  nothing is deleted: phase 2's CREATE replaces the policy of ${targets.kind} ` +
      targets.targets.map((t) => showRecordValue(t)).join(', ') +
      ` in place (each ${targets.kind} holds one); cdkd reads it first, to put it back if ` +
      'phase 2 fails',
  ];
  if (entry.unconfirmedTargets && entry.unconfirmedTargets.length > 0) {
    lines.push(
      `  phase 2 cannot be confirmed to write it back to ${targets.kind} ` +
        entry.unconfirmedTargets.map((t) => showRecordValue(t)).join(', ') +
        ': the template names them through a value cdkd cannot resolve'
    );
  }
  return lines;
}
