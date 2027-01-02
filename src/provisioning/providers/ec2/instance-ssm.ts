import {
  CreateAssociationCommand,
  DeleteAssociationCommand,
  DescribeAssociationCommand,
  DescribeDocumentCommand,
  ListAssociationsCommand,
} from '@aws-sdk/client-ssm';
import {
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
  continueAfterDeadline,
} from '../../../deployment/resource-deadline.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { hasReplayMayCollide, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { withReplayEvidence } from '../ambiguous-create.js';
import { isNamedError } from './common.js';
import {
  type InstanceMemberPlan,
  type InstanceSsmAssociation,
  SSM_ASSOCIATION_ROLE_POLL_MS,
  SSM_ASSOCIATION_ROLE_WAIT_CAP_MS,
  sameSsmDocument,
  ssmDocumentName,
  staleSsmAssociationRemedy,
} from './instance-support.js';
import type { EC2Provider } from '../ec2-provider.js';

// Parameters are sensitive: never log a value, and mask every AWS error text.

const IAM_ROLE_NOT_YET_SEEN = 'must associate an IAM role';

const ASSOCIATION_GONE_NAMES: ReadonlySet<string> = new Set(['AssociationDoesNotExist']);
const ASSOCIATION_EXISTS: ReadonlySet<string> = new Set(['AssociationAlreadyExists']);
const INVALID_DOCUMENT_NAMES: ReadonlySet<string> = new Set(['InvalidDocument']);

export interface ListedSsmAssociation {
  AssociationId: string;
  Name: string;
}

/** `noneBefore`: the instance had no association with this document before the call. */
export async function createInstanceSsmAssociation(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  entry: InstanceSsmAssociation,
  mask: MaskerFn,
  noneBefore: boolean
): Promise<string | undefined> {
  const watch = startInterruptWatch(`EC2 Instance ${logicalId} SSM association`);
  const capAt = Date.now() + SSM_ASSOCIATION_ROLE_WAIT_CAP_MS;
  try {
    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired();
      try {
        const resp = await this.awsClients.ssm.send(
          withReplayEvidence(
            new CreateAssociationCommand({
              Name: entry.DocumentName,
              InstanceId: instanceId,
              ...(Object.keys(entry.Parameters).length > 0 && { Parameters: entry.Parameters }),
            })
          )
        );
        return resp.AssociationDescription?.AssociationId;
      } catch (error) {
        if (noneBefore && hasReplayMayCollide(error) && isNamedError(error, ASSOCIATION_EXISTS)) {
          const made = await this.listInstanceSsmAssociations(instanceId, [
            entry.DocumentName,
          ]).catch((): ListedSsmAssociation[] => []);
          if (made.length === 1) return made[0]!.AssociationId;
        }
        const detail = describeAwsFailure(error).detail;
        if (!detail.includes(IAM_ROLE_NOT_YET_SEEN)) throw error;
        const remaining = Math.min(enclosingDeadlineRemainingMs(), capAt - Date.now());
        if (remaining <= 0) throw error;
        if (watch.isInterrupted()) throw watch.onInterrupted();
        this.logger.debug(
          mask(
            `Systems Manager does not see the IAM role of instance ${instanceId} (${logicalId}) yet (CreateAssociation attempt ${attempt}: ${mask(detail)}); retrying`
          )
        );
        await deadlineRetrySleep(
          Math.max(0, Math.min(SSM_ASSOCIATION_ROLE_POLL_MS, remaining)),
          error,
          (ms) => this.sleep(ms)
        );
        if (watch.isInterrupted()) throw watch.onInterrupted();
      }
    }
  } finally {
    watch.dispose();
  }
}

/**
 * The ARN-to-bare-name fallback is for delete/update lookups only, never drift, and only if
 * DescribeDocument finds no document by that name.
 */
export async function listInstanceSsmAssociations(
  this: EC2Provider,
  instanceId: string,
  documentNames: readonly string[],
  options?: { forDelete?: boolean }
): Promise<ListedSsmAssociation[]> {
  const all: ListedSsmAssociation[] = [];
  let nextToken: string | undefined;
  do {
    const resp = await this.awsClients.ssm.send(
      new ListAssociationsCommand({
        AssociationFilterList: [{ key: 'InstanceId', value: instanceId }],
        ...(nextToken !== undefined && { NextToken: nextToken }),
      })
    );
    for (const a of resp.Associations ?? []) {
      if (a.InstanceId !== instanceId || typeof a.AssociationId !== 'string') continue;
      all.push({ AssociationId: a.AssociationId, Name: typeof a.Name === 'string' ? a.Name : '' });
    }
    nextToken = resp.NextToken || undefined;
  } while (nextToken !== undefined);
  const out = all.filter((a) => documentNames.some((d) => sameSsmDocument(d, a.Name)));
  if (options?.forDelete !== true) return out;
  for (const declared of documentNames) {
    if (!declared.startsWith('arn:') || out.some((a) => sameSsmDocument(declared, a.Name)))
      continue;
    const bare = ssmDocumentName(declared);
    const byName = all.filter((a) => a.Name === bare && !out.includes(a));
    if (byName.length === 0) continue;
    const owner = byName.length > 1 ? 'ambiguous' : await this.ssmDocumentNameOwner(bare);
    if (owner === 'none') {
      out.push(...byName);
      continue;
    }
    // The document name may be secret-derived and there is no masker here: name only instance and
    // association ids.
    const ids = byName.map((a) => a.AssociationId).join(', ');
    const why =
      owner === 'exists'
        ? 'this account also has a document by that name, so it may be that document'
        : owner === 'ambiguous'
          ? 'more than one association carries that name, so cdkd cannot tell which'
          : `DescribeDocument failed (${owner.failed}), so cdkd cannot tell`;
    const region = (await this.ssmRemedyRegion(undefined)) ?? "<the stack's region>";
    this.logger.warn(
      safeMsg`An SSM association that the record declares by a shared document's ARN was not found on ${instanceId} under that ARN; association(s) ${ids} carry the document's bare name, but ${why}. cdkd leaves it in place. If it is the shared document's, delete it: aws ssm delete-association --association-id <id> --region ${region}.`
    );
  }
  return out;
}

export async function ssmDocumentNameOwner(
  this: EC2Provider,
  name: string
): Promise<'none' | 'exists' | { failed: string }> {
  try {
    await this.awsClients.ssm.send(new DescribeDocumentCommand({ Name: name }));
    return 'exists';
  } catch (error) {
    if (isNamedError(error, INVALID_DOCUMENT_NAMES)) return 'none';
    return { failed: error instanceof Error ? error.name : 'unknown error' };
  }
}

export async function deleteSsmAssociationById(
  this: EC2Provider,
  associationId: string
): Promise<void> {
  try {
    await this.awsClients.ssm.send(new DeleteAssociationCommand({ AssociationId: associationId }));
  } catch (error) {
    if (isNamedError(error, ASSOCIATION_GONE_NAMES)) return;
    throw error;
  }
}

export async function applyInstanceSsmAssociationChange(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  plan: NonNullable<InstanceMemberPlan['ssmAssociation']>,
  mask: MaskerFn,
  expectedRegion?: string
): Promise<void> {
  const remedy = async (): Promise<string> =>
    staleSsmAssociationRemedy(physicalId, await this.ssmRemedyRegion(expectedRegion), mask);
  if (plan.recordUnreadable) {
    this.logger.warn(
      plan.create !== undefined
        ? safeMsg`${logicalId} (${resourceType}): the previous record's SsmAssociations is unreadable, so cdkd cannot tell which SSM association of ${physicalId} is this resource's; it deletes none and creates the declared one. ${await remedy()}.`
        : safeMsg`${logicalId} (${resourceType}): the previous record's SsmAssociations is unreadable, so cdkd cannot tell which SSM association of ${physicalId} is this resource's and deletes none. ${await remedy()}.`
    );
  }
  const deleted: string[] = [];
  if (plan.documentNames.length > 0) {
    for (const a of await this.listInstanceSsmAssociations(physicalId, plan.documentNames, {
      forDelete: true,
    })) {
      throwIfDeadlineExpired();
      await this.deleteSsmAssociationById(a.AssociationId);
      deleted.push(a.Name);
    }
  }
  if (plan.create === undefined) return;
  try {
    const { create } = plan;
    await this.createInstanceSsmAssociation(
      logicalId,
      physicalId,
      create,
      mask,
      plan.documentNames.some((name) => sameSsmDocument(name, create.DocumentName))
    );
  } catch (error) {
    if (deleted.length === 0 && !plan.recordUnreadable) throw error;
    const cause = error instanceof Error ? error : undefined;
    const failure = describeAwsFailure(error);
    // Stamp withheld or masked text so retry classifiers read the original on the cause chain.
    const stamp = failure.redacted || mask(failure.detail) !== failure.detail;
    const head =
      deleted.length > 0
        ? `Failed to update EC2 Instance ${logicalId}: cdkd deleted its SSM association (document ${deleted.join(', ')}) and then could not create the new one, so the instance ${physicalId} now has NO SSM association. Fix the cause and deploy again to create it: `
        : `Failed to update EC2 Instance ${logicalId}: the previous record's SsmAssociations was unreadable, so cdkd did not remove the old SSM association of ${physicalId}, which may be what refuses this one. ${await remedy()}. The create failed with: `;
    const thrown = new ProvisioningError(
      mask(`${head}${this.warnFailureText(head, error, mask)}`),
      resourceType,
      logicalId,
      physicalId,
      cause
    );
    throw stamp && cause !== undefined ? markRedactedCause(thrown) : thrown;
  }
}

export async function deleteInstanceSsmAssociationsBestEffort(
  this: EC2Provider,
  logicalId: string,
  instanceId: string,
  documentNames: readonly string[],
  mask: MaskerFn
): Promise<void> {
  try {
    await continueAfterDeadline(async () => {
      for (const a of await this.listInstanceSsmAssociations(instanceId, documentNames, {
        forDelete: true,
      })) {
        await this.deleteSsmAssociationById(a.AssociationId);
      }
    });
  } catch (error) {
    const head = `Could not delete the SSM association of EC2 Instance ${logicalId} (${instanceId}): `;
    this.logger.warn(
      safeMsg`${head}${this.warnFailureSentence(head, error, mask)} The instance is deleted; the association stays listed by Systems Manager until it is deleted (aws ssm delete-association --association-id <id>).`
    );
  }
}

/** Keep declared parameter order so comparison and secret masking line up with the template. */
export async function readInstanceSsmAssociations(
  this: EC2Provider,
  instanceId: string,
  declared: readonly InstanceSsmAssociation[]
): Promise<Array<Record<string, unknown>>> {
  const listed = await this.listInstanceSsmAssociations(
    instanceId,
    declared.map((d) => d.DocumentName)
  );
  const out: Array<Record<string, unknown>> = [];
  for (const a of listed) {
    let resp;
    try {
      resp = await this.awsClients.ssm.send(
        new DescribeAssociationCommand({ AssociationId: a.AssociationId })
      );
    } catch (error) {
      if (isNamedError(error, ASSOCIATION_GONE_NAMES)) continue;
      throw error;
    }
    const description = resp.AssociationDescription;
    const name = description?.Name ?? a.Name;
    const match = declared.find((d) => sameSsmDocument(d.DocumentName, a.Name));
    const params = description?.Parameters ?? {};
    const order = match?.parameterKeys ?? [];
    const keys = [
      ...order.filter((k) => k in params),
      ...Object.keys(params)
        .filter((k) => !order.includes(k))
        .sort(),
    ];
    const entry: Record<string, unknown> = {
      DocumentName: match?.DocumentName ?? name,
    };
    if (keys.length > 0 || match?.declaresParameters === true) {
      entry['AssociationParameters'] = keys.map((Key) => ({ Key, Value: params[Key] ?? [] }));
    }
    out.push(entry);
  }
  return out;
}

export async function ssmRemedyRegion(
  this: EC2Provider,
  expectedRegion: string | undefined
): Promise<string | undefined> {
  const recorded = expectedRegion?.trim();
  if (recorded) return recorded;
  try {
    return canonicalizeRegion((await this.ec2Client.config.region())?.trim()) || undefined;
  } catch {
    return undefined;
  }
}

export const instanceSsmMethods = {
  ssmRemedyRegion,
  createInstanceSsmAssociation,
  listInstanceSsmAssociations,
  ssmDocumentNameOwner,
  deleteSsmAssociationById,
  applyInstanceSsmAssociationChange,
  deleteInstanceSsmAssociationsBestEffort,
  readInstanceSsmAssociations,
};
