/**
 * Region and account for a repository image come from where its state record was read (real or
 * emulator side), not from where this run points.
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
const ACCOUNT_ATTRS = new Set(['RepositoryUri', 'Arn']);

function recordedAttr(record: StateResources[string] | undefined, attr: string): boolean {
  const v = record?.attributes?.[attr];
  return typeof v === 'string' && v.length > 0;
}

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
  if (mentionsAccountId(root)) needsAccount = true;
  return repo === undefined ? undefined : { repoLogicalId: repo, needsAccount };
}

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
  const own = context?.imagePseudoParameters?.[ref.repoLogicalId];
  if (!own?.region || (ref.needsAccount && !own.accountId)) return undefined;
  return own;
}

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

export async function buildImageRepoPseudoParameters(args: {
  images: readonly unknown[];
  resources: Record<string, TemplateResource>;
  stateResources: StateResources;
  recordRegion: string;
  realAwsFor: (repoLogicalId: string) => boolean;
  run: { pseudo: PseudoParameters | undefined; side: boolean };
  lookupAccount: (realAws: boolean, region: string) => Promise<string | undefined>;
  stackName?: string | undefined;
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
