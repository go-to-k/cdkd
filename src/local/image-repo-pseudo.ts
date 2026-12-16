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
import {
  derivePseudoParametersFromRegion,
  type ImageResolutionContext,
} from './intrinsic-image.js';

type PseudoParameters = NonNullable<ImageResolutionContext['pseudoParameters']>;
type StateResources = NonNullable<ImageResolutionContext['stateResources']>;

const REPO_TYPE = 'AWS::ECR::Repository';
/** The attributes an image builds from the account when the record lacks them. */
const ACCOUNT_ATTRS = new Set(['RepositoryUri', 'Arn']);

function getAttTarget(arg: unknown): { lid: string; attr: string } | undefined {
  if (Array.isArray(arg) && typeof arg[0] === 'string' && typeof arg[1] === 'string') {
    return { lid: arg[0], attr: arg[1] };
  }
  if (typeof arg === 'string') {
    const dot = arg.indexOf('.');
    if (dot > 0) return { lid: arg.slice(0, dot), attr: arg.slice(dot + 1) };
  }
  return undefined;
}

function subBody(image: Record<string, unknown>): string | undefined {
  const sub = image['Fn::Sub'];
  if (typeof sub === 'string') return sub;
  if (Array.isArray(sub) && typeof sub[0] === 'string') return sub[0];
  return undefined;
}

function recordedAttr(record: StateResources[string] | undefined, attr: string): boolean {
  const v = record?.attributes?.[attr];
  return typeof v === 'string' && v.length > 0;
}

/**
 * The same-stack repository an image references and whether building it asks
 * for the account, or `undefined` when the image references none. Walks the
 * three shapes the resolvers build: `Fn::GetAtt`, `Fn::Sub`, and `Fn::Join`
 * (any depth, as cdk-local's walk does).
 */
export function imageRepositoryReference(
  image: unknown,
  resources: Record<string, TemplateResource>,
  stateResources?: StateResources
): { repoLogicalId: string; needsAccount: boolean } | undefined {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return undefined;
  const obj = image as Record<string, unknown>;
  const isRepo = (lid: string) => resources[lid]?.Type === REPO_TYPE;
  const attrNeedsAccount = (lid: string, attr: string) =>
    ACCOUNT_ATTRS.has(attr) && !recordedAttr(stateResources?.[lid], attr);

  if ('Fn::GetAtt' in obj) {
    const t = getAttTarget(obj['Fn::GetAtt']);
    return t && isRepo(t.lid)
      ? { repoLogicalId: t.lid, needsAccount: attrNeedsAccount(t.lid, t.attr) }
      : undefined;
  }
  const sub = subBody(obj);
  if (sub !== undefined) {
    let repo: string | undefined;
    let needsAccount = false;
    for (const m of sub.matchAll(/\$\{([^}]+)\}/g)) {
      const key = m[1]!;
      if (key === 'AWS::AccountId') needsAccount = true;
      const dot = key.indexOf('.');
      const lid = dot === -1 ? key : key.slice(0, dot);
      if (!isRepo(lid)) continue;
      repo ??= lid;
      if (dot !== -1 && attrNeedsAccount(lid, key.slice(dot + 1))) needsAccount = true;
    }
    return repo === undefined ? undefined : { repoLogicalId: repo, needsAccount };
  }
  if ('Fn::Join' in obj) {
    const scan = { repo: undefined as string | undefined, needsAccount: false };
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      const o = node as Record<string, unknown>;
      if (typeof o['Ref'] === 'string') {
        if (o['Ref'] === 'AWS::AccountId') scan.needsAccount = true;
        else if (isRepo(o['Ref'])) scan.repo ??= o['Ref'];
        return;
      }
      if ('Fn::GetAtt' in o) {
        const t = getAttTarget(o['Fn::GetAtt']);
        if (t && isRepo(t.lid)) {
          scan.repo ??= t.lid;
          if (attrNeedsAccount(t.lid, t.attr)) scan.needsAccount = true;
        }
        return;
      }
      Object.values(o).forEach(walk);
    };
    walk(obj['Fn::Join']);
    return scan.repo === undefined
      ? undefined
      : { repoLogicalId: scan.repo, needsAccount: scan.needsAccount };
  }
  return undefined;
}

/**
 * The image pseudo parameters per referenced repository with a record, for
 * the images given. `lookupAccount(realAws, region)` asks the account of that
 * side; it is called at most once per side, and only when an image needs it.
 */
export async function buildImageRepoPseudoParameters(args: {
  images: readonly unknown[];
  resources: Record<string, TemplateResource>;
  stateResources: StateResources;
  recordRegion: string;
  /** Whether `repoLogicalId`'s record was read from real AWS (`imageRecordIsRealSide`). */
  realAwsFor: (repoLogicalId: string) => boolean;
  lookupAccount: (realAws: boolean, region: string) => Promise<string | undefined>;
}): Promise<Record<string, PseudoParameters>> {
  const needs = new Map<string, boolean>();
  for (const image of args.images) {
    const ref = imageRepositoryReference(image, args.resources, args.stateResources);
    if (!ref || !Object.hasOwn(args.stateResources, ref.repoLogicalId)) continue;
    needs.set(ref.repoLogicalId, (needs.get(ref.repoLogicalId) ?? false) || ref.needsAccount);
  }
  const accounts = new Map<boolean, Promise<string | undefined>>();
  const out: Record<string, PseudoParameters> = {};
  for (const [lid, needsAccount] of needs) {
    let accountId: string | undefined;
    if (needsAccount) {
      const realAws = args.realAwsFor(lid);
      if (!accounts.has(realAws))
        accounts.set(realAws, args.lookupAccount(realAws, args.recordRegion));
      accountId = await accounts.get(realAws);
    }
    const p = derivePseudoParametersFromRegion(args.recordRegion, accountId);
    if (p) out[lid] = p;
  }
  return out;
}

/** Every container `Image` of the template's task definitions. */
export function templateTaskImages(resources: Record<string, TemplateResource>): unknown[] {
  const images: unknown[] = [];
  for (const res of Object.values(resources)) {
    if (res.Type !== 'AWS::ECS::TaskDefinition') continue;
    const defs = res.Properties?.['ContainerDefinitions'];
    if (!Array.isArray(defs)) continue;
    for (const c of defs) {
      if (c && typeof c === 'object') images.push((c as Record<string, unknown>)['Image']);
    }
  }
  return images;
}
