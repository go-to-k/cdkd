import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { ELBv2Provider } from '../elbv2-provider.js';
import {
  DescribeTargetHealthCommand,
  AddTagsCommand,
  RemoveTagsCommand,
  type Tag,
  type Action,
  type Certificate,
  type TargetDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import {
  readTargets,
  removableRecordedTargets,
  toTargetDescriptions,
  targetsSecretCause,
  TARGETS_WHAT,
} from './shared.js';

export function normalizeAttributes(
  this: ELBv2Provider,
  raw: unknown
): Array<{ Key: string; Value: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ Key: string; Value: string }> = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as { Key?: unknown; Value?: unknown };
    if (typeof e.Key !== 'string') continue;
    let value: string;
    if (e.Value === undefined || e.Value === null) {
      value = '';
    } else if (
      typeof e.Value === 'string' ||
      typeof e.Value === 'number' ||
      typeof e.Value === 'boolean'
    ) {
      value = String(e.Value);
    } else {
      continue;
    }
    out.push({ Key: e.Key, Value: value });
  }
  return out;
}

export function diffAttributes(
  this: ELBv2Provider,
  newAttrs: Array<{ Key: string; Value: string }>,
  oldAttrs: Array<{ Key: string; Value: string }>,
  removalValue: (key: string, currentValue: string) => string | undefined
): Array<{ Key: string; Value: string }> {
  const newAttrMap = new Map(newAttrs.map((a) => [a.Key, a.Value]));
  const oldAttrMap = new Map(oldAttrs.map((a) => [a.Key, a.Value]));
  const submitted: Array<{ Key: string; Value: string }> = [];
  for (const [k, v] of newAttrMap) {
    if (oldAttrMap.get(k) !== v) submitted.push({ Key: k, Value: v });
  }
  for (const [k, currentValue] of oldAttrMap) {
    if (!newAttrMap.has(k)) {
      const value = removalValue(k, currentValue);
      if (value !== undefined) submitted.push({ Key: k, Value: value });
    }
  }
  return submitted;
}

/**
 * On `drift --revert` a key only the readback holds is never sent as a removal: no ELB call
 * removes an attribute key.
 */
export function diffAttributeBag(
  this: ELBv2Provider,
  bag: 'LoadBalancerAttributes' | 'TargetGroupAttributes' | 'ListenerAttributes',
  logicalId: string,
  desired: unknown,
  previous: unknown,
  removalValue: (key: string, currentValue: string) => string | undefined,
  fromReadback: boolean,
  maskSecrets: SecretMasker | undefined
): Array<{ Key: string; Value: string }> {
  const leftInPlace: string[] = [];
  const submitted = this.diffAttributes(
    this.normalizeAttributes(desired),
    this.normalizeAttributes(previous),
    fromReadback
      ? (key) => {
          leftInPlace.push(key);
          return undefined;
        }
      : removalValue
  );
  if (leftInPlace.length > 0) {
    // Mask each raw key, not the finished sentence, so whole-value masking applies at any length.
    const mask = maskerOrIdentity(maskSecrets);
    const keys = leftInPlace.map((key) => mask(key)).join(', ');
    const one = leftInPlace.length === 1;
    const noun = one ? 'key' : 'keys';
    const values = one ? 'its live value' : 'their live values';
    const them = one ? 'it' : 'them';
    const be = one ? 'is' : 'are';
    const theValue = one ? 'the value' : 'the values';
    this.logger.warn(
      safeMsg`${logicalId}: AWS reports ${bag} ${noun} ${keys}, which the recorded baseline holds no value for. No Elastic Load Balancing call removes an attribute key, so the revert leaves ${values} in place, and 'cdkd drift' keeps reporting ${them}. If ${values} ${be} what you intend, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} to record ${them}; otherwise declare ${theValue} in the template and deploy.`
    );
  }
  return submitted;
}

/**
 * A malformed desired side is refused (as empty it would deregister all); a malformed record is
 * read from the live group, add-only.
 */
export async function readUpdateTargets(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  desiredRaw: unknown,
  recordedRaw: unknown,
  groupPort: unknown
): Promise<{ newTargets: TargetDescription[]; oldTargets: TargetDescription[] }> {
  const desired = readTargets(desiredRaw, 'desired');
  if (desired.kind === 'malformed') {
    throw markNonRetryable(
      new ProvisioningError(
        `desired Targets of TargetGroup ${logicalId} is not a list of ${TARGETS_WHAT}` +
          `${targetsSecretCause(desired)} — the target group was not updated`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const newTargets = toTargetDescriptions(desired.items, groupPort);

  const recorded = readTargets(recordedRaw, 'recorded');
  if (recorded.kind === 'list') {
    return {
      newTargets,
      oldTargets: toTargetDescriptions(removableRecordedTargets(recorded.items), groupPort),
    };
  }

  let live: TargetDescription[];
  try {
    const resp = await this.getClient().send(
      new DescribeTargetHealthCommand({ TargetGroupArn: physicalId })
    );
    live = (resp.TargetHealthDescriptions ?? [])
      .filter((d) => d.TargetHealth?.State !== 'draining')
      .map((d) => d.Target)
      .filter((t): t is TargetDescription => typeof t?.Id === 'string' && t.Id.length > 0);
  } catch (error) {
    // Not marked non-retryable: a throttled read is worth retrying.
    throw new ProvisioningError(
      `the recorded Targets of TargetGroup ${logicalId} is not a list cdkd can read, and the ` +
        `registered targets could not be read from Elastic Load Balancing instead — the ` +
        `target group was not updated`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
  }
  const holds = (want: TargetDescription, have: TargetDescription): boolean =>
    want.Id === have.Id &&
    (want.Port ?? null) === (have.Port ?? null) &&
    (want.AvailabilityZone === undefined || want.AvailabilityZone === have.AvailabilityZone) &&
    (want.QuicServerId === undefined || want.QuicServerId === have.QuicServerId);
  const replaces = (want: TargetDescription, have: TargetDescription): boolean =>
    want.QuicServerId !== undefined &&
    have.QuicServerId !== undefined &&
    want.Id === have.Id &&
    (want.Port ?? null) === (have.Port ?? null) &&
    (want.AvailabilityZone === undefined || want.AvailabilityZone === have.AvailabilityZone);
  const retained = live.filter(
    (have) => !newTargets.some((want) => holds(want, have) || replaces(want, have))
  );
  if (retained.length > 0) {
    this.logger.warn(
      safeMsg`The recorded Targets of TargetGroup ${logicalId} is not a list cdkd can read, so cdkd read the registered targets from Elastic Load Balancing; the target group holds ${retained.length} target(s) the desired Targets does not name, and cdkd left them registered. Deregister them yourself if they are no longer wanted.`
    );
  }
  // AWS refuses to register a new server id while the old one is held, so the live tuple goes on
  // the old side to be deregistered first.
  const oldTargets: TargetDescription[] = [];
  for (const want of newTargets) {
    if (live.some((have) => holds(want, have))) {
      oldTargets.push(want);
      continue;
    }
    const changed = live.find((have) => replaces(want, have));
    if (changed !== undefined) {
      oldTargets.push({
        Id: changed.Id,
        ...(changed.Port !== undefined && { Port: changed.Port }),
        ...(want.AvailabilityZone !== undefined && { AvailabilityZone: want.AvailabilityZone }),
        QuicServerId: changed.QuicServerId,
      });
    }
  }
  return { newTargets, oldTargets };
}

export async function applyTagDiff(
  this: ELBv2Provider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  // A load balancer ARN carries its `Name`, which can be secret-derived.
  maskSecrets?: SecretMasker
): Promise<void> {
  const mask = maskerOrIdentity(maskSecrets);
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsCommand({ ResourceArns: [arn], TagKeys: tagsToRemove })
    );
    this.logger.debug(mask(`Removed ${tagsToRemove.length} tag(s) from ELBv2 resource ${arn}`));
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(new AddTagsCommand({ ResourceArns: [arn], Tags: tagsToAdd }));
    this.logger.debug(mask(`Added/updated ${tagsToAdd.length} tag(s) on ELBv2 resource ${arn}`));
  }
}

export function convertActions(
  this: ELBv2Provider,
  actions: Array<Record<string, unknown>> | undefined
): Action[] | undefined {
  if (!actions || actions.length === 0) return undefined;
  return actions as unknown as Action[];
}

export function convertCertificates(
  this: ELBv2Provider,
  certificates: Array<Record<string, unknown>> | undefined
): Certificate[] | undefined {
  if (!certificates || certificates.length === 0) return undefined;
  return certificates as unknown as Certificate[];
}
