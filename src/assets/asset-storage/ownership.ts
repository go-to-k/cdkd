import {
  GetBucketTaggingCommand,
  PutBucketTaggingCommand,
  type S3Client,
  type Tag,
} from '@aws-sdk/client-s3';
import {
  DescribeRepositoriesCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  type ECRClient,
} from '@aws-sdk/client-ecr';
import {
  DescribeStackResourcesCommand,
  type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { CdkdError, normalizeAwsError } from '../../utils/error-handler.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ASSET_STORAGE_OWNERSHIP_TAG_KEY, ASSET_STORAGE_OWNERSHIP_TAG_VALUE } from './names.js';
import { quotedIfPlain, type BootstrapMarker } from './marker.js';

export const ADOPT_EXISTING_ASSET_STORAGE_FLAG = '--adopt-existing-asset-storage';

const OWNERSHIP_TAG = `${ASSET_STORAGE_OWNERSHIP_TAG_KEY}=${ASSET_STORAGE_OWNERSHIP_TAG_VALUE}`;

const gcCommand = (): string => proseQuoted(cdkdRemedy('cdkd gc'));
const destroyCommand = (): string => proseQuoted(cdkdRemedy('cdkd bootstrap', '--destroy'));
const bootstrapCommand = (): string => proseQuoted(cdkdRemedy('cdkd bootstrap'));
/** `command` is a verb such as `cdkd gc` or `cdkd bootstrap --destroy`. */
const commandShown = (command: string): string => proseQuoted(cdkdRemedy(command));

/** S3's per-bucket tag cap: a full tag set cannot take the ownership tag. */
const S3_MAX_BUCKET_TAGS = 50;

/**
 * The CDK bootstrap template's Qualifier allows `[A-Za-z0-9_-]{1,10}`; a bucket name narrows it to
 * lowercase without `_`. `cdktoolkit-stagingbucket-` is the legacy (v1) bootstrap bucket.
 */
const CDK_BOOTSTRAP_BUCKET_NAMES = [
  /^cdk-hnb659fds-/,
  /^cdk-[a-z0-9-]{1,10}-assets-/,
  /^cdktoolkit-stagingbucket-/,
];
const CDK_BOOTSTRAP_REPO_NAMES = [/^cdk-hnb659fds-/, /^cdk-[a-z0-9_-]{1,10}-container-assets-/];

export function isCdkBootstrapBucketName(name: string): boolean {
  return CDK_BOOTSTRAP_BUCKET_NAMES.some((re) => re.test(name));
}

export function isCdkBootstrapRepoName(name: string): boolean {
  return CDK_BOOTSTRAP_REPO_NAMES.some((re) => re.test(name));
}

/** Called before any AWS call; `flag` names where the value came from. */
export function refuseCdkBootstrapName(kind: 'bucket' | 'repo', name: string, flag: string): void {
  const cdkShaped = kind === 'repo' ? isCdkBootstrapRepoName(name) : isCdkBootstrapBucketName(name);
  if (!cdkShaped) return;
  const what = kind === 'repo' ? 'the container-asset repository' : 'the asset bucket';
  throw new CdkdError(
    `${flag} ${quotedIfPlain(name, 'value')} has the shape of AWS CDK bootstrap storage, which the ` +
      `CDKToolkit CloudFormation stack owns. cdkd refuses to use it as ${what}: ${gcCommand()} and ` +
      `${destroyCommand()} delete what cdkd owns, and would delete CDK assets. Choose a ` +
      `name that does not start with 'cdk-<qualifier>-'. To keep publishing to the CDK ` +
      `bootstrap storage, bootstrap with --no-assets.`,
    'ASSET_STORAGE_CDK_BOOTSTRAP_NAME'
  );
}

export type OwnershipTagRead =
  | { status: 'tagged' }
  | { status: 'untagged'; tagSet: Tag[] }
  | { status: 'absent' };

/** Errors other than "no tags" and "no bucket" are thrown: the caller decides whether to fail. */
export async function readBucketOwnershipTag(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string
): Promise<OwnershipTagRead> {
  try {
    const out = await s3.send(
      new GetBucketTaggingCommand({ Bucket: bucket, ExpectedBucketOwner: accountId })
    );
    const tagSet = out.TagSet ?? [];
    return hasOwnershipTag(tagSet) ? { status: 'tagged' } : { status: 'untagged', tagSet };
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === 'NoSuchTagSet') return { status: 'untagged', tagSet: [] };
    if (name === 'NoSuchBucket' || name === 'NotFound') return { status: 'absent' };
    throw error;
  }
}

export async function readRepoOwnershipTag(
  ecr: Pick<ECRClient, 'send'>,
  repositoryName: string
): Promise<OwnershipTagRead & { arn?: string }> {
  let arn: string | undefined;
  try {
    const out = await ecr.send(
      new DescribeRepositoriesCommand({ repositoryNames: [repositoryName] })
    );
    arn = out.repositories?.[0]?.repositoryArn;
  } catch (error) {
    if ((error as { name?: string }).name === 'RepositoryNotFoundException') {
      return { status: 'absent' };
    }
    throw error;
  }
  if (arn === undefined) {
    throw new CdkdError(
      `ECR returned no ARN for the container-asset repository ${quotedIfPlain(repositoryName, 'named by the marker')}.`,
      'ASSET_STORAGE_OWNERSHIP_UNREAD'
    );
  }
  return readRepoOwnershipTagByArn(ecr, arn);
}

export async function readRepoOwnershipTagByArn(
  ecr: Pick<ECRClient, 'send'>,
  arn: string
): Promise<OwnershipTagRead & { arn: string }> {
  const out = await ecr.send(new ListTagsForResourceCommand({ resourceArn: arn }));
  const tags = out.tags ?? [];
  return hasOwnershipTag(tags)
    ? { status: 'tagged', arn }
    : { status: 'untagged', tagSet: tags.map((t) => ({ Key: t.Key, Value: t.Value })), arn };
}

function hasOwnershipTag(
  tags: ReadonlyArray<{ Key?: string | undefined; Value?: string | undefined }>
): boolean {
  return tags.some(
    (t) =>
      t.Key === ASSET_STORAGE_OWNERSHIP_TAG_KEY && t.Value === ASSET_STORAGE_OWNERSHIP_TAG_VALUE
  );
}

export type TagWrite = { ok: true } | { ok: false; reason: string };

/** PutBucketTagging replaces the whole set, so read and merge; never throws. */
export async function writeBucketOwnershipTag(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  accountId: string
): Promise<TagWrite> {
  try {
    const read = await readBucketOwnershipTag(s3, bucket, accountId);
    if (read.status === 'tagged') return { ok: true };
    if (read.status === 'absent') return { ok: false, reason: 'the bucket does not exist' };
    const kept = read.tagSet.filter((t) => t.Key !== ASSET_STORAGE_OWNERSHIP_TAG_KEY);
    if (kept.length >= S3_MAX_BUCKET_TAGS) {
      return { ok: false, reason: `the bucket already has ${S3_MAX_BUCKET_TAGS} tags` };
    }
    await s3.send(
      new PutBucketTaggingCommand({
        Bucket: bucket,
        ExpectedBucketOwner: accountId,
        Tagging: {
          TagSet: [
            ...kept,
            { Key: ASSET_STORAGE_OWNERSHIP_TAG_KEY, Value: ASSET_STORAGE_OWNERSHIP_TAG_VALUE },
          ],
        },
      })
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: describeAwsFailure(error).detail };
  }
}

/** TagResource merges by key; never throws. */
export async function writeRepoOwnershipTag(
  ecr: Pick<ECRClient, 'send'>,
  arn: string
): Promise<TagWrite> {
  try {
    await ecr.send(
      new TagResourceCommand({
        resourceArn: arn,
        tags: [{ Key: ASSET_STORAGE_OWNERSHIP_TAG_KEY, Value: ASSET_STORAGE_OWNERSHIP_TAG_VALUE }],
      })
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: describeAwsFailure(error).detail };
  }
}

export function isAccessDeniedName(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'AccessDenied' || name === 'AccessDeniedException' || status === 403;
}

export function notOwnedAtBootstrapError(
  kind: 'bucket' | 'repo',
  name: string,
  cause: 'untagged' | 'tag-lost' | 'unreadable',
  error?: Error
): CdkdError {
  const subject =
    kind === 'bucket'
      ? `Asset bucket ${quotedIfPlain(name, 'named by --asset-bucket')}`
      : `Container-asset repository ${quotedIfPlain(name, 'named by --container-repo')}`;
  const permission = kind === 'bucket' ? 's3:GetBucketTagging' : 'ecr:ListTagsForResource';
  const why =
    cause === 'untagged'
      ? `already exists in this account, but cdkd did not create it: it has no ${OWNERSHIP_TAG} tag ` +
        `and no bootstrap marker for this region names it.`
      : cause === 'tag-lost'
        ? `is named by this region's bootstrap marker but no longer carries the ${OWNERSHIP_TAG} ` +
          `tag cdkd put on it, so it may not be the one cdkd created.`
        : `already exists in this account, and its tags cannot be read (${permission} was denied), ` +
          `so cdkd cannot tell whether it created it.`;
  const consequence =
    kind === 'bucket'
      ? `${gcCommand()} deletes every object in it that no cdkd stack references, and ` +
        `${destroyCommand()} deletes the whole bucket`
      : `${gcCommand()} deletes every image in it that no cdkd stack references, and ` +
        `${destroyCommand()} deletes the whole repository`;
  return new CdkdError(
    `${subject} ${why} Refusing to adopt it: ${consequence}. ` +
      (cause === 'unreadable'
        ? `Use a name nothing uses yet, or grant ${permission} and re-run (${ADOPT_EXISTING_ASSET_STORAGE_FLAG} ` +
          `needs the tags too, to rule out a CloudFormation-managed resource).`
        : `Use a name nothing uses yet, or, if it holds only cdkd assets, re-run with ` +
          `${ADOPT_EXISTING_ASSET_STORAGE_FLAG} (cdkd then tags it as its own; with --force its ` +
          `policy and public access block are replaced).`),
    'ASSET_STORAGE_NOT_OWNED',
    error
  );
}

/**
 * Why bootstrap may take an EXISTING bucket / repo. `exempt`: the name is cdkd's own default, or
 * the region's marker already names it without claiming the tag (an earlier cdkd's record).
 */
export type AdoptionBasis = 'created' | 'exempt' | 'tagged' | 'flag';

export async function adoptionBasis(args: {
  kind: 'bucket' | 'repo';
  name: string;
  isDefaultName: boolean;
  markerNamesIt: boolean;
  markerClaimsTag: boolean;
  adopt: boolean;
  readTag: () => Promise<OwnershipTagRead>;
}): Promise<AdoptionBasis> {
  if (args.isDefaultName || (args.markerNamesIt && !args.markerClaimsTag)) return 'exempt';
  let read: OwnershipTagRead;
  try {
    read = await args.readTag();
  } catch (error) {
    if (!isAccessDeniedName(error)) {
      throw normalizeAwsError(error, {
        ...(args.kind === 'bucket' && { bucket: args.name }),
        operation: args.kind === 'bucket' ? 'GetBucketTagging' : 'ListTagsForResource',
      });
    }
    // Even with the flag: unread tags cannot rule out a CloudFormation-managed resource.
    throw notOwnedAtBootstrapError(args.kind, args.name, 'unreadable', error as Error);
  }
  if (read.status === 'tagged') return 'tagged';
  if (args.adopt) {
    // The flag vouches for leftover cdkd storage, never for a stack's resource.
    const stack = cloudFormationTagOwner(read.status === 'untagged' ? read.tagSet : []);
    if (stack !== undefined) throw stackManagedAtAdoptError(args.kind, args.name, stack);
    return 'flag';
  }
  throw notOwnedAtBootstrapError(
    args.kind,
    args.name,
    args.markerNamesIt && args.markerClaimsTag ? 'tag-lost' : 'untagged'
  );
}

/** Whether the marker may claim the tag: only when it is known to be on the resource now. */
export function recordsOwnershipTag(
  basis: AdoptionBasis,
  markerClaimsTag: boolean,
  write: TagWrite | undefined
): boolean {
  if (basis === 'tagged') return true;
  if (write?.ok !== true) return false;
  return basis === 'exempt' ? markerClaimsTag : true;
}

export interface OwnershipCheckArgs {
  marker: BootstrapMarker;
  markerKey: string;
  stateBucket: string;
  accountId: string;
  s3: Pick<S3Client, 'send'>;
  ecr: Pick<ECRClient, 'send'>;
  /** Built only when the marker names a CDK-shaped bucket or repo; destroyed after use. */
  cloudFormation: CloudFormationFactory;
  /** The command being refused, e.g. `cdkd gc`. */
  command: string;
}

export type CloudFormationFactory = () => Pick<CloudFormationClient, 'send' | 'destroy'>;

export interface OwnershipCheckResult {
  /** True only when the marker claims the tag and the resource is gone: skip that arm. */
  bucketAbsent: boolean;
  repoAbsent: boolean;
}

/**
 * Run by `cdkd gc` and `cdkd bootstrap --destroy` before anything is planned or deleted. A marker
 * without the `*Tagged` fields (written by an earlier cdkd, or when tagging failed) is trusted as
 * the record bootstrap made, and costs no AWS call.
 */
export async function assertAssetStorageOwned(
  args: OwnershipCheckArgs
): Promise<OwnershipCheckResult> {
  const { marker, accountId, command } = args;
  await refuseUnownableMarker(args);

  const result: OwnershipCheckResult = { bucketAbsent: false, repoAbsent: false };
  if (marker.assetBucketTagged === true) {
    let read: OwnershipTagRead;
    try {
      read = await readBucketOwnershipTag(args.s3, marker.assetBucket, accountId);
    } catch (error) {
      throw unverifiedError('bucket', marker.assetBucket, command, error);
    }
    if (read.status === 'untagged') throw untaggedAtUseError('bucket', marker, command);
    result.bucketAbsent = read.status === 'absent';
  }
  if (marker.containerRepoTagged === true) {
    let read: OwnershipTagRead;
    try {
      read = await readRepoOwnershipTag(args.ecr, marker.containerRepo);
    } catch (error) {
      throw unverifiedError('repo', marker.containerRepo, command, error);
    }
    if (read.status === 'untagged') throw untaggedAtUseError('repo', marker, command);
    result.repoAbsent = read.status === 'absent';
  }
  return result;
}

/**
 * A marker naming the state bucket is never cdkd's asset storage (no AWS call). A marker naming a
 * CDK-shaped bucket or repo is refused only when CloudFormation owns it: an earlier cdkd could
 * have created storage under such a custom name, and that marker stays trusted.
 */
export async function refuseUnownableMarker(
  args: Pick<
    OwnershipCheckArgs,
    'marker' | 'markerKey' | 'stateBucket' | 'command' | 's3' | 'accountId' | 'cloudFormation'
  >
): Promise<void> {
  const { marker, markerKey, stateBucket, command } = args;
  const dropMarker = `\nDelete the marker with: ${
    pasteableCommand('aws s3api delete-object', [
      { flag: '--bucket', value: stateBucket, hole: 'state-bucket' },
      { flag: '--key', value: markerKey, hole: 'marker-key' },
    ]).command
  }`;
  if (marker.assetBucket === stateBucket) {
    throw new CdkdError(
      `The bootstrap marker ${quotedIfPlain(markerKey, 'for this region')} names the state ` +
        `bucket itself as the asset bucket. Refusing to run ${commandShown(command)} on it: that ` +
        `would delete state files and bootstrap markers. Delete the marker object, then run ` +
        `${bootstrapCommand()} with --asset-bucket naming a bucket of its own.` +
        dropMarker,
      'ASSET_STORAGE_NOT_OWNED'
    );
  }

  const cdkBucket = isCdkBootstrapBucketName(marker.assetBucket);
  const cdkRepo = isCdkBootstrapRepoName(marker.containerRepo);
  if (!cdkBucket && !cdkRepo) return;
  const cfn = args.cloudFormation();
  try {
    const owners: string[] = [];
    if (cdkBucket) {
      const stack = await cloudFormationOwner(cfn, args, 'bucket', marker.assetBucket);
      if (stack !== undefined) {
        owners.push(
          `asset bucket ${quotedIfPlain(marker.assetBucket, '(not a plain name)')} (${stack})`
        );
      }
    }
    if (cdkRepo) {
      const stack = await cloudFormationOwner(cfn, args, 'repo', marker.containerRepo);
      if (stack !== undefined) {
        owners.push(
          `repository ${quotedIfPlain(marker.containerRepo, '(not a plain name)')} (${stack})`
        );
      }
    }
    if (owners.length === 0) return;
    throw new CdkdError(
      `The bootstrap marker ${quotedIfPlain(markerKey, 'for this region')} names storage a ` +
        `CloudFormation stack owns: ${owners.join(' and ')}. Refusing to run ` +
        `${commandShown(command)} on it: that would delete what the stack manages, such as CDK ` +
        `assets. Delete the marker object itself (not with ${destroyCommand()}); deploys then ` +
        `publish to the CDK bootstrap storage, and ${bootstrapCommand()} can create cdkd-owned ` +
        `storage under another name. This holds after the stack is deleted with the storage ` +
        `retained too: CloudFormation keeps listing the resource for 90 days and its ` +
        `aws:cloudformation:* tags stay; empty and delete the retained storage yourself if it is ` +
        `no longer needed.` +
        dropMarker,
      'ASSET_STORAGE_NOT_OWNED'
    );
  } finally {
    cfn.destroy();
  }
}

/**
 * The owning stack, described for the message, or undefined when CloudFormation does not own the
 * resource. Any read that cannot answer refuses (fail closed).
 */
async function cloudFormationOwner(
  cfn: Pick<CloudFormationClient, 'send'>,
  args: Pick<OwnershipCheckArgs, 's3' | 'accountId' | 'command'>,
  kind: 'bucket' | 'repo',
  name: string
): Promise<string | undefined> {
  try {
    const out = await cfn.send(new DescribeStackResourcesCommand({ PhysicalResourceId: name }));
    // Any listed resource means a stack manages it, whatever the reply leaves out.
    if ((out.StackResources ?? []).length > 0) {
      const stack = out.StackResources![0]!.StackName;
      return stack === undefined
        ? 'a CloudFormation stack'
        : `stack ${quotedIfPlain(stack, 'with a name that is not plain')}`;
    }
  } catch (error) {
    const err = error as { name?: string; message?: string };
    const notManaged = err.name === 'ValidationError' && /does not exist/i.test(err.message ?? '');
    if (!notManaged)
      throw cfnUnreadError(
        kind,
        name,
        args.command,
        'cloudformation:DescribeStackResources',
        error
      );
  }
  if (kind === 'repo') return undefined;
  let tags: Tag[];
  try {
    const out = await args.s3.send(
      new GetBucketTaggingCommand({ Bucket: name, ExpectedBucketOwner: args.accountId })
    );
    tags = out.TagSet ?? [];
  } catch (error) {
    const errName = (error as { name?: string }).name;
    if (errName === 'NoSuchTagSet' || errName === 'NoSuchBucket' || errName === 'NotFound') {
      return undefined;
    }
    throw cfnUnreadError(kind, name, args.command, 's3:GetBucketTagging', error);
  }
  return cloudFormationTagOwner(tags);
}

/** The stack the resource's `aws:cloudformation:*` tags name, described for a message. */
function cloudFormationTagOwner(
  tags: ReadonlyArray<{ Key?: string | undefined; Value?: string | undefined }>
): string | undefined {
  const stackName = tags.find((t) => t.Key === 'aws:cloudformation:stack-name')?.Value;
  if (stackName !== undefined) {
    return `stack ${quotedIfPlain(stackName, 'with a name that is not plain')}`;
  }
  return tags.some((t) => t.Key === 'aws:cloudformation:logical-id')
    ? 'tagged by a CloudFormation stack'
    : undefined;
}

function stackManagedAtAdoptError(kind: 'bucket' | 'repo', name: string, stack: string): CdkdError {
  const subject =
    kind === 'bucket'
      ? `Asset bucket ${quotedIfPlain(name, 'named by --asset-bucket')}`
      : `Container-asset repository ${quotedIfPlain(name, 'named by --container-repo')}`;
  return new CdkdError(
    `${subject} carries CloudFormation's aws:cloudformation:* tags (${stack}), so a stack ` +
      `manages it. Refusing to adopt it, even with ${ADOPT_EXISTING_ASSET_STORAGE_FLAG}: ` +
      `${gcCommand()} and ${destroyCommand()} would delete what the stack manages. Use a ` +
      `name nothing uses yet. These tags stay on a resource the stack deleted with a retain ` +
      `policy, so a retained bucket or repository is refused too; empty and delete it yourself if ` +
      `it is no longer needed.`,
    'ASSET_STORAGE_NOT_OWNED'
  );
}

function cfnUnreadError(
  kind: 'bucket' | 'repo',
  name: string,
  command: string,
  permission: string,
  error: unknown
): Error {
  if (!isAccessDeniedName(error)) {
    return normalizeAwsError(error, {
      ...(kind === 'bucket' && { bucket: name }),
      operation: permission.split(':')[1]!,
    });
  }
  const subject =
    kind === 'bucket'
      ? `asset bucket ${quotedIfPlain(name, 'named by the marker')}`
      : `container-asset repository ${quotedIfPlain(name, 'named by the marker')}`;
  return new CdkdError(
    `The ${subject} has the shape of AWS CDK bootstrap storage, and cdkd cannot check whether a ` +
      `CloudFormation stack owns it: ${permission} was denied. Refusing to run ` +
      `${commandShown(command)} on it. Grant ${permission} to the identity running it and re-run.`,
    'ASSET_STORAGE_OWNERSHIP_UNREAD',
    error as Error
  );
}

function unverifiedError(
  kind: 'bucket' | 'repo',
  name: string,
  command: string,
  error: unknown
): Error {
  const subject =
    kind === 'bucket'
      ? `asset bucket ${quotedIfPlain(name, 'named by the marker')}`
      : `container-asset repository ${quotedIfPlain(name, 'named by the marker')}`;
  if (isAccessDeniedName(error)) {
    const permission =
      kind === 'bucket'
        ? 's3:GetBucketTagging'
        : 'ecr:DescribeRepositories and ecr:ListTagsForResource';
    const denied =
      kind === 'bucket'
        ? `${permission} was denied (or the bucket is not this account's)`
        : `${permission} were denied`;
    return new CdkdError(
      `Cannot verify that cdkd owns the ${subject}: ${denied}. Refusing to run ` +
        `${commandShown(command)} on it. Grant ${permission} to the identity running it and re-run.`,
      'ASSET_STORAGE_OWNERSHIP_UNREAD',
      error as Error
    );
  }
  return normalizeAwsError(error, {
    ...(kind === 'bucket' && { bucket: name }),
    operation: kind === 'bucket' ? 'GetBucketTagging' : 'ListTagsForResource',
  });
}

function untaggedAtUseError(
  kind: 'bucket' | 'repo',
  marker: BootstrapMarker,
  command: string
): CdkdError {
  const subject =
    kind === 'bucket'
      ? `asset bucket ${quotedIfPlain(marker.assetBucket, 'named by the marker')}`
      : `container-asset repository ${quotedIfPlain(marker.containerRepo, 'named by the marker')}`;
  return new CdkdError(
    `The ${subject} no longer carries the ${OWNERSHIP_TAG} tag cdkd put on it, so it may not be ` +
      `the one cdkd created. Refusing to run ${commandShown(command)} on it. If it holds only cdkd ` +
      `assets, re-run ${bootstrapCommand()} for this region with ` +
      `${ADOPT_EXISTING_ASSET_STORAGE_FLAG} to tag it again.`,
    'ASSET_STORAGE_NOT_OWNED'
  );
}
