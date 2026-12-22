import type { S3Client } from '@aws-sdk/client-s3';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { syntheticStackId } from '../../../provisioning/providers/custom-resource/response-body.js';
import { recordedCustomResourceStackIdOf } from '../../../provisioning/custom-resource-stack-id.js';
import { type ResourceState } from '../../../types/state.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayAwsMessage, safeMsg } from '../../../utils/display-safe.js';
import { getLogger } from '../../../utils/logger.js';
import { type Phase2CreateEntry, type RecreateBeforePhase2Entry } from './plan-types.js';
import { preDeleteManualCommands, recreateSplit } from './pre-delete.js';
import {
  BUCKET_NOTIFICATION_RULE_LISTS,
  type BucketNotificationRule,
  type PreDeleteJournal,
  type ReleasedBucketNotificationRules,
} from './pre-delete-restore.js';
import { plainOrNotShown, recordValueOrNotShown } from './render.js';

/**
 * CDK's unmanaged notification handler appends on Create, and S3 rejects overlaps: remove old
 * rules before phase 2.
 */
export const BUCKET_NOTIFICATIONS_TYPE = 'Custom::S3BucketNotifications';

export interface BucketNotificationRelease {
  logicalId: string;
  bucket: string;
  region: string;
  idPrefix: string;
  /** A legacy prefix is shared by every stack with that logical id, so also match rule content. */
  contentKeys?: string[];
}

export function ruleContentKey(rule: Record<string, unknown>): string {
  const filter = (rule['Filter'] as { Key?: { FilterRules?: unknown } } | undefined)?.Key
    ?.FilterRules;
  const filters = (Array.isArray(filter) ? filter : [])
    .map((f: { Name?: unknown; Value?: unknown }) => [
      typeof f.Name === 'string' ? f.Name.toLowerCase() : '',
      f.Value,
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const events = Array.isArray(rule['Events'])
    ? [...(rule['Events'] as unknown[])].map(String).sort()
    : [];
  return JSON.stringify([
    rule['LambdaFunctionArn'] ?? rule['QueueArn'] ?? rule['TopicArn'] ?? null,
    events,
    filters,
  ]);
}

function recordedContentKeys(properties: Record<string, unknown> | undefined): string[] {
  const config = properties?.['NotificationConfiguration'];
  if (typeof config !== 'object' || config === null) return [];
  const keys: string[] = [];
  for (const list of BUCKET_NOTIFICATION_RULE_LISTS) {
    const rules = (config as Record<string, unknown>)[list];
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      if (typeof rule === 'object' && rule !== null)
        keys.push(ruleContentKey(rule as Record<string, unknown>));
    }
  }
  return keys;
}

function isUnmanaged(properties: Record<string, unknown> | undefined): boolean {
  const managed = properties?.['Managed'];
  return managed === false || (typeof managed === 'string' && managed.toLowerCase() !== 'true');
}

export async function planBucketNotificationReleases(
  phase2Creates: readonly Phase2CreateEntry[],
  records: Record<string, ResourceState>,
  region: string,
  accountInfo: typeof getAccountInfo = getAccountInfo
): Promise<BucketNotificationRelease[]> {
  const out: BucketNotificationRelease[] = [];
  for (const p of phase2Creates) {
    if (p.resourceType !== BUCKET_NOTIFICATIONS_TYPE) continue;
    const record = records[p.logicalId];
    if (!record || !isUnmanaged(record.properties)) continue;
    const bucket = record.properties?.['BucketName'];
    if (typeof bucket !== 'string' || bucket.length === 0) {
      throw new Error(
        `${plainOrNotShown(p.logicalId)} (${BUCKET_NOTIFICATIONS_TYPE}) records no bucket name, so ` +
          'cdkd cannot take the notification rules it wrote off the bucket before phase 2 re-creates ' +
          'them. Deploy the stack once with cdkd to refresh the record, then export again.'
      );
    }
    const recorded = recordedCustomResourceStackIdOf(record.customResourceStackId);
    if (recorded !== undefined) {
      out.push({ logicalId: p.logicalId, bucket, region, idPrefix: `${recorded}-` });
      continue;
    }
    const legacy = syntheticStackId(p.logicalId, await accountInfo(region));
    out.push({
      logicalId: p.logicalId,
      bucket,
      region,
      idPrefix: `${legacy}-`,
      contentKeys: recordedContentKeys(record.properties),
    });
  }
  return out;
}

const WINDOW =
  'For a few seconds to about a minute, S3 events matching those rules are NOT delivered ' +
  '(an event in that window is not delivered later).';

export function bucketNotificationPlanLines(
  releases: readonly BucketNotificationRelease[]
): string[] {
  if (releases.length === 0) return [];
  return [
    `Right before phase 2, cdkd takes the notification rules ${releases.length} custom resource(s) ` +
      'wrote off their bucket, so that phase 2 re-creates them (S3 refuses a duplicate):',
    ...releases.map(
      (r) =>
        `  ${plainOrNotShown(r.logicalId)}: bucket ${recordValueOrNotShown(r.bucket)}, rules whose Id ` +
        `starts with ${recordValueOrNotShown(r.idPrefix)}`
    ),
    `  ${WINDOW} A failed or interrupted phase 2 puts them back.`,
  ];
}

export function bucketNotificationConfirmNote(count: number): string {
  return count === 0
    ? ''
    : ` The notification rules ${count} custom resource(s) wrote on their bucket are taken off ` +
        `right before phase 2, which re-creates them: ${WINDOW}`;
}

export function bucketRulesBeforeRerunLines(
  releases: readonly BucketNotificationRelease[] | undefined,
  indent: string
): string {
  let text = '';
  for (const r of releases ?? []) {
    text +=
      `${indent}Right before the phase-2 UPDATE, take every notification rule whose Id starts with ` +
      `${recordValueOrNotShown(r.idPrefix)} off bucket ${recordValueOrNotShown(r.bucket)}, keeping ` +
      `the other rules and any EventBridge setting: phase 2's CREATE of ` +
      `${plainOrNotShown(r.logicalId)} writes its own, and S3 refuses the duplicate.\n`;
  }
  return text;
}

async function s3Client(region: string, injected?: S3Client): Promise<S3Client> {
  if (injected) return injected;
  const s3 = await import('@aws-sdk/client-s3');
  return new s3.S3Client({
    ...ambientClientDefaults(),
    ...s3ClientDefaults(),
    region,
    followRegionRedirects: true,
  });
}

type Config = Partial<
  Record<(typeof BUCKET_NOTIFICATION_RULE_LISTS)[number], BucketNotificationRule[]>
> & {
  EventBridgeConfiguration?: Record<string, unknown>;
};

async function readConfig(client: S3Client, bucket: string): Promise<Config> {
  const s3 = await import('@aws-sdk/client-s3');
  const out = await client.send(
    new s3.GetBucketNotificationConfigurationCommand({ Bucket: bucket })
  );
  const config: Config = {};
  const raw = out as unknown as Record<string, unknown>;
  for (const list of BUCKET_NOTIFICATION_RULE_LISTS) {
    const rules = raw[list];
    if (Array.isArray(rules) && rules.length > 0) config[list] = rules as BucketNotificationRule[];
  }
  if (raw['EventBridgeConfiguration'] !== undefined) {
    config.EventBridgeConfiguration = raw['EventBridgeConfiguration'] as Record<string, unknown>;
  }
  return config;
}

async function writeConfig(client: S3Client, bucket: string, config: Config): Promise<void> {
  const s3 = await import('@aws-sdk/client-s3');
  // Skip destination validation: destinations may still be settling, and other stacks' rules are
  // not ours to validate.
  await client.send(
    new s3.PutBucketNotificationConfigurationCommand({
      Bucket: bucket,
      NotificationConfiguration: config as never,
      SkipDestinationValidation: true,
    })
  );
}

/** Journal before the write: a write can land yet return an error. */
export async function releaseBucketNotificationRules(args: {
  releases: readonly BucketNotificationRelease[];
  journal: PreDeleteJournal;
  stop?: () => boolean;
  onBucket?: (release: BucketNotificationRelease) => void;
  client?: S3Client;
}): Promise<void> {
  const logger = getLogger();
  for (const r of args.releases) {
    if (args.stop?.()) return;
    args.onBucket?.(r);
    const client = await s3Client(r.region, args.client);
    const config = await readConfig(client, r.bucket);
    const taken: ReleasedBucketNotificationRules['rules'] = {};
    const kept: Config = { ...config };
    let count = 0;
    for (const list of BUCKET_NOTIFICATION_RULE_LISTS) {
      const rules = config[list] ?? [];
      const own = rules.filter(
        (n) =>
          typeof n.Id === 'string' &&
          n.Id.startsWith(r.idPrefix) &&
          (r.contentKeys === undefined || r.contentKeys.includes(ruleContentKey(n)))
      );
      if (own.length === 0) continue;
      taken[list] = own;
      count += own.length;
      const rest = rules.filter((n) => !own.includes(n));
      if (rest.length > 0) kept[list] = rest;
      else delete kept[list];
    }
    if (count === 0) {
      logger.info(
        safeMsg`  ${plainOrNotShown(r.logicalId)}: bucket ${recordValueOrNotShown(r.bucket)} holds none of its notification rules.`
      );
      continue;
    }
    args.journal.push({
      logicalId: r.logicalId,
      kind: 'bucket-notification',
      bucket: r.bucket,
      region: r.region,
      idPrefix: r.idPrefix,
      rules: taken,
    });
    await writeConfig(client, r.bucket, kept);
    logger.info(
      safeMsg`  ✓ ${count} notification rule(s) of ${plainOrNotShown(r.logicalId)} taken off bucket ` +
        safeMsg`${recordValueOrNotShown(r.bucket)} until phase 2 re-creates them.`
    );
  }
}

export interface BucketRulesPutBackOutcome {
  restored: ReleasedBucketNotificationRules[];
  unchanged: ReleasedBucketNotificationRules[];
  failed: Array<{ entry: ReleasedBucketNotificationRules; reason: string }>;
}

/**
 * Merge into the CURRENT configuration, never a stale snapshot: other stacks write rules on a
 * shared bucket.
 */
export async function putBackBucketNotificationRules(
  entries: readonly ReleasedBucketNotificationRules[],
  opts: { client?: S3Client } = {}
): Promise<BucketRulesPutBackOutcome> {
  const outcome: BucketRulesPutBackOutcome = { restored: [], unchanged: [], failed: [] };
  for (const entry of entries) {
    try {
      const client = await s3Client(entry.region, opts.client);
      const config = await readConfig(client, entry.bucket);
      const current = BUCKET_NOTIFICATION_RULE_LISTS.flatMap((l) => config[l] ?? []);
      const ids = new Set(current.map((n) => n.Id));
      const contents = new Set(current.map(ruleContentKey));
      let added = 0;
      for (const list of BUCKET_NOTIFICATION_RULE_LISTS) {
        const missing = (entry.rules[list] ?? []).filter(
          (n) => !ids.has(n.Id) && !contents.has(ruleContentKey(n))
        );
        if (missing.length === 0) continue;
        config[list] = [...(config[list] ?? []), ...missing];
        added += missing.length;
      }
      if (added === 0) {
        outcome.unchanged.push(entry);
        continue;
      }
      await writeConfig(client, entry.bucket, config);
      outcome.restored.push(entry);
    } catch (err) {
      const failure = describeAwsFailure(err);
      if (failure.redacted)
        getLogger().debug(safeMsg`Put-back of bucket notification rules failed: ${failure.detail}`);
      outcome.failed.push({ entry, reason: failure.summary });
    }
  }
  return outcome;
}

export async function bucketsHoldPrefix(
  entries: readonly ReleasedBucketNotificationRules[],
  prefix: string,
  injected?: S3Client
): Promise<boolean | undefined> {
  try {
    for (const entry of entries) {
      const config = await readConfig(await s3Client(entry.region, injected), entry.bucket);
      const current = BUCKET_NOTIFICATION_RULE_LISTS.flatMap((l) => config[l] ?? []);
      if (!current.some((n) => n.Id?.startsWith(prefix) === true)) return false;
    }
    return true;
  } catch {
    return undefined;
  }
}

export function releasedRulesLabel(e: ReleasedBucketNotificationRules): string {
  return `the notification rules of ${plainOrNotShown(e.logicalId)} on bucket ${recordValueOrNotShown(e.bucket)}`;
}

function describeRules(e: ReleasedBucketNotificationRules): string {
  const parts: string[] = [];
  for (const list of BUCKET_NOTIFICATION_RULE_LISTS) {
    for (const n of e.rules[list] ?? []) {
      const destination = n['LambdaFunctionArn'] ?? n['QueueArn'] ?? n['TopicArn'];
      let part = `${recordValueOrNotShown(destination)} on `;
      part += Array.isArray(n['Events'])
        ? (n['Events'] as unknown[]).map(eventName).join(' and ')
        : NO_EVENTS;
      const filter = (n['Filter'] as { Key?: { FilterRules?: unknown } } | undefined)?.Key
        ?.FilterRules;
      for (const f of Array.isArray(filter)
        ? (filter as Array<{ Name?: unknown; Value?: unknown }>)
        : []) {
        part += `, ${recordValueOrNotShown(f.Name)} ${recordValueOrNotShown(f.Value)}`;
      }
      parts.push(part);
    }
  }
  return parts.join('; ');
}
const NO_EVENTS = '(no events)';
function eventName(e: unknown): string {
  return typeof e === 'string' && /^s3:[A-Za-z]+(?::[A-Za-z*]+)*$/.test(e)
    ? e
    : recordValueOrNotShown(e);
}

export function bucketRulesPutBackText(outcome: BucketRulesPutBackOutcome): string {
  let text = '';
  if (outcome.restored.length > 0) {
    text +=
      `  - cdkd put back ${outcome.restored.map(releasedRulesLabel).join(', ')}, so S3 delivers ` +
      'their events again. Phase 2 re-creates them under the CloudFormation stack, so take them ' +
      'off again right before re-running it by hand (see below).\n';
  }
  for (const f of outcome.failed) {
    text +=
      `  - cdkd could NOT put back ${releasedRulesLabel(f.entry)} (${displayAwsMessage(f.reason)}). ` +
      'Unless the bucket still holds rules phase 2 wrote for the same events, S3 does not deliver ' +
      'them until phase 2, run by hand (below), writes them again, or until they are put back by ' +
      `hand: ${describeRules(f.entry)}.\n`;
  }
  return text;
}

export function bucketRulesNotPutBackText(
  entries: readonly ReleasedBucketNotificationRules[]
): string {
  let text = '';
  for (const e of entries) {
    text +=
      `  - cdkd did NOT put back ${releasedRulesLabel(e)}: CloudFormation was still changing the ` +
      'stack (or it could not be read) when cdkd stopped waiting. The bucket may be WITHOUT the ' +
      'rules now, and S3 does not deliver the events they match until phase 2 completes, by ' +
      `CloudFormation or run by hand, or until they are put back by hand: ${describeRules(e)}.\n`;
  }
  return text;
}

export function bucketReleaseFailureError(args: {
  release: BucketNotificationRelease;
  err: unknown;
  stackLabel: string;
  releases: readonly BucketNotificationRelease[];
  putBackText: string;
  recreate: readonly RecreateBeforePhase2Entry[];
  policiesPutBack: number;
  phase2Step: string;
  finish: string;
}): Error {
  const msg = describeAwsFailure(args.err).detail;
  let deletes = '';
  if (args.policiesPutBack > 0 && recreateSplit(args.recreate).deleted > 0) {
    for (const line of preDeleteManualCommands(args.recreate)) deletes += `       ${line}\n`;
  }
  const steps = [
    'Fix the failure cause (typically S3 permissions: s3:GetBucketNotification and ' +
      's3:PutBucketNotification on the bucket).\n',
    ...(deletes.length > 0 ? [`Delete the inline IAM policies by hand:\n${deletes}`] : []),
    args.phase2Step + bucketRulesBeforeRerunLines(args.releases, '     '),
    args.finish,
  ];
  return new Error(
    `Phase 1 (IMPORT) succeeded${args.stackLabel}; taking the notification rules of ` +
      `${plainOrNotShown(args.release.logicalId)} off bucket ${recordValueOrNotShown(args.release.bucket)} ` +
      `before phase 2 failed: ${displayAwsMessage(msg)}\n\n` +
      `Phase 2 was not started, and cdkd state is UNCHANGED. Re-running \`cdkd export\` does NOT ` +
      `work — the existing-stack check rejects it.\n` +
      args.putBackText +
      `To recover manually:\n` +
      steps.map((step, n) => `  ${n + 1}. ${step}`).join(''),
    { cause: args.err instanceof Error ? args.err : undefined }
  );
}
