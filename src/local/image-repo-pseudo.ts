/**
 * The pseudo parameters a same-stack ECR repository IMAGE is built with
 * (go-to-k/cdkd#8440). A repository record without the `RepositoryUri` / `Arn`
 * attribute (every `--from-cfn-stack` record) builds the URI from its physical
 * id plus `${AWS::AccountId}` / `${AWS::Region}` / `${AWS::URLSuffix}`, on the
 * `Fn::GetAtt` and `Fn::Sub` shapes (`recordedRepositoryAttribute` in
 * `ecs-task-resolver/image.ts`) and cdk-local's `Fn::Join` walk alike.
 *
 * Those values name WHERE THE RECORD WAS READ, not where this run points:
 * - the region is the state record's (`--stack-region cn-north-1` with
 *   `--region us-east-1` names a China repository), partition and URL suffix
 *   derived from it;
 * - the account is the one of the side the record came from, asked through
 *   that side's STS: in AWS Emulator mixed mode a record from the real copy
 *   (`realSideLogicalIds`) names a real repository in the real account, any
 *   other the emulator's. Within a side the rule of
 *   `.claude/rules/local-engine-role-leak.md` holds (caller under
 *   `--from-cfn-stack`, deploy account under `--from-state`).
 *
 * The account is asked only when an image needs it: an attribute the record
 * lacks, or an explicit `${AWS::AccountId}`. A recorded URI needs no STS call.
 * Env / secret substitution keeps its own pseudo parameters.
 */

import type { TemplateResource } from '../types/resource.js';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { injectiveKey } from '../state/record-keys.js';
import {
  type ImageConsumer,
  imageIntrinsicRoot,
  mentionsAccountId,
  walkImageIntrinsic,
} from './image-intrinsic-walk.js';
import {
  derivePseudoParametersFromRegion,
  type ImageResolutionContext,
} from './intrinsic-image.js';

type PseudoParameters = NonNullable<ImageResolutionContext['pseudoParameters']>;
type StateResources = NonNullable<ImageResolutionContext['stateResources']>;

const REPO_TYPE = 'AWS::ECR::Repository';
/** The attributes an image builds from the account when the record lacks them. */
const ACCOUNT_ATTRS = new Set(['RepositoryUri', 'Arn']);

function recordedAttr(record: StateResources[string] | undefined, attr: string): boolean {
  const v = record?.attributes?.[attr];
  return typeof v === 'string' && v.length > 0;
}

/**
 * The same-stack repository an image references and whether building it asks
 * for the account, or `undefined` when the image references none. Reads the
 * three shapes the resolvers build (`Fn::GetAtt`, `Fn::Sub`, `Fn::Join` at any
 * depth, a nested `Fn::Sub` included) through the shared walk, which skips
 * an arm the resolver never selects (`image-intrinsic-walk.ts`).
 */
export function imageRepositoryReference(
  image: unknown,
  resources: Record<string, TemplateResource>,
  consumer: ImageConsumer,
  stateResources?: StateResources
): { repoLogicalId: string; needsAccount: boolean } | undefined {
  const root = imageIntrinsicRoot(image, consumer);
  if (root === undefined) return undefined;
  const isRepo = (lid: string) => resources[lid]?.Type === REPO_TYPE;
  const attrNeedsAccount = (lid: string, attr: string) =>
    ACCOUNT_ATTRS.has(attr) && !recordedAttr(stateResources?.[lid], attr);
  let repo: string | undefined;
  let needsAccount = false;
  const name = (key: string) => {
    if (key === 'AWS::AccountId') {
      needsAccount = true;
      return;
    }
    const dot = key.indexOf('.');
    const lid = dot === -1 ? key : key.slice(0, dot);
    if (!isRepo(lid)) return;
    repo ??= lid;
    if (dot !== -1 && attrNeedsAccount(lid, key.slice(dot + 1))) needsAccount = true;
  };
  walkImageIntrinsic(root, {
    ref: name,
    placeholder: name,
    getAtt: (lid, attr) => {
      if (!isRepo(lid)) return;
      repo ??= lid;
      if (attrNeedsAccount(lid, attr)) needsAccount = true;
    },
  });
  // The account need over-approximates (`mentionsAccountId`): a missing
  // account breaks the image, an extra STS call only costs time.
  if (mentionsAccountId(root)) needsAccount = true;
  return repo === undefined ? undefined : { repoLogicalId: repo, needsAccount };
}

/**
 * The repository's own record-sourced pseudo parameters for `image`, or
 * `undefined` to keep the run's own set exactly as before go-to-k/cdkd#8440.
 * The own set is used only when it does strictly better: the image references
 * a same-stack repository whose record exists, and the set holds every value
 * the image needs (the account when it asks for one).
 */
export function ownImagePseudoParameters(
  image: unknown,
  resources: Record<string, TemplateResource>,
  consumer: ImageConsumer,
  context:
    | (Pick<ImageResolutionContext, 'stateResources'> & {
        imagePseudoParameters?: Record<string, PseudoParameters>;
      })
    | undefined
): PseudoParameters | undefined {
  const ref = imageRepositoryReference(image, resources, consumer, context?.stateResources);
  if (!ref) return undefined;
  // An entry exists only for a repository the record holds (`buildImageRepoPseudoParameters`).
  const own = context?.imagePseudoParameters?.[ref.repoLogicalId];
  if (!own?.region || (ref.needsAccount && !own.accountId)) return undefined;
  return own;
}

/**
 * Why a same-stack repository image that did not reduce cannot be built
 * (go-to-k/cdkd#8440), or `undefined` when its repository is not the cause:
 * - `no-state`: no state record loaded at all;
 * - `no-record`: a state loaded without the repository's record;
 * - `no-account`: the record is there, the image needs the account, and none
 *   was resolved (STS failed).
 * Shared by `run-task` and `invoke-agentcore`, so a `Fn::Join` whose account
 * element precedes the repository names the same cause on both.
 */
export function repositoryImageGap(
  image: unknown,
  resources: Record<string, TemplateResource>,
  context: Pick<ImageResolutionContext, 'stateResources' | 'pseudoParameters'> | undefined,
  consumer: ImageConsumer
): { repoLogicalId: string; cause: 'no-state' | 'no-record' | 'no-account' } | undefined {
  const records = context?.stateResources;
  const ref = imageRepositoryReference(image, resources, consumer, records);
  if (!ref) return undefined;
  const at = (cause: 'no-state' | 'no-record' | 'no-account') => ({
    repoLogicalId: ref.repoLogicalId,
    cause,
  });
  if (!records) return at('no-state');
  if (!Object.hasOwn(records, ref.repoLogicalId)) return at('no-record');
  if (ref.needsAccount && !context?.pseudoParameters?.accountId) return at('no-account');
  return undefined;
}

/**
 * The image pseudo parameters per referenced repository with a record, for
 * the images given. Per repository, the account is the run's own (already
 * asked on that side, in the record's partition) or, only when an image needs it,
 * `lookupAccount(side, region)`, which the caller memoizes per (side, partition).
 */
export async function buildImageRepoPseudoParameters(args: {
  images: readonly unknown[];
  resources: Record<string, TemplateResource>;
  stateResources: StateResources;
  recordRegion: string;
  /** Whether `repoLogicalId`'s record was read from real AWS (`imageRecordIsRealSide`). */
  realAwsFor: (repoLogicalId: string) => boolean;
  /**
   * The run's own pseudo parameters and the STS side they were asked on: the
   * run's account is reused for a record on that side in the same partition.
   */
  run: { pseudo: PseudoParameters | undefined; side: boolean };
  lookupAccount: (realAws: boolean, region: string) => Promise<string | undefined>;
  /** `${AWS::StackName}`, as the run's pseudo parameters carry it. */
  stackName?: string | undefined;
  /** Which command resolves these images (`imageIntrinsicRoot`). */
  consumer: ImageConsumer;
}): Promise<Record<string, PseudoParameters>> {
  const needs = new Map<string, boolean>();
  for (const image of args.images) {
    const ref = imageRepositoryReference(image, args.resources, args.consumer, args.stateResources);
    if (!ref || !Object.hasOwn(args.stateResources, ref.repoLogicalId)) continue;
    needs.set(ref.repoLogicalId, (needs.get(ref.repoLogicalId) ?? false) || ref.needsAccount);
  }
  const out: Record<string, PseudoParameters> = {};
  for (const [lid, needsAccount] of needs) {
    const realAws = args.realAwsFor(lid);
    const runAccount =
      realAws === args.run.side && samePartition(args.run.pseudo?.region, args.recordRegion)
        ? args.run.pseudo?.accountId
        : undefined;
    const accountId =
      runAccount ??
      (needsAccount ? await args.lookupAccount(realAws, args.recordRegion) : undefined);
    const p = derivePseudoParametersFromRegion(args.recordRegion, accountId);
    if (p) out[lid] = { ...p, ...(args.stackName !== undefined && { stackName: args.stackName }) };
  }
  return out;
}

function samePartition(a: string | undefined, b: string): boolean {
  return (
    a !== undefined &&
    derivePartitionAndUrlSuffix(a).partition === derivePartitionAndUrlSuffix(b).partition
  );
}

/**
 * Memoize an account lookup per (side, region) (go-to-k/cdkd#8440): each
 * region is asked once, and a failure in one region never stands for another
 * (the run's own region is still asked after the record's failed, as main
 * asked it). A success is shared across a partition by the image builder's
 * reuse of the run's own account (`buildImageRepoPseudoParameters`).
 */
export function memoizeAccountLookup(
  lookup: (realAws: boolean, region: string | undefined) => Promise<string | undefined>
): (realAws: boolean, region: string | undefined) => Promise<string | undefined> {
  const asked = new Map<string, Promise<string | undefined>>();
  return (realAws, region) => {
    const key = injectiveKey(String(realAws), region ?? '');
    let pending = asked.get(key);
    if (!pending) asked.set(key, (pending = lookup(realAws, region)));
    return pending;
  };
}

/**
 * Every container `Image` of the template's task definitions, or of `only`
 * (the task being run) when it names one of them.
 */
export function templateTaskImages(
  resources: Record<string, TemplateResource>,
  only?: string
): unknown[] {
  const images: unknown[] = [];
  const pick =
    only !== undefined && resources[only]?.Type === 'AWS::ECS::TaskDefinition' ? only : undefined;
  for (const [lid, res] of Object.entries(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition' || (pick !== undefined && lid !== pick)) continue;
    const defs = res.Properties?.['ContainerDefinitions'];
    if (!Array.isArray(defs)) continue;
    for (const c of defs) {
      if (c && typeof c === 'object') images.push((c as Record<string, unknown>)['Image']);
    }
  }
  return images;
}
