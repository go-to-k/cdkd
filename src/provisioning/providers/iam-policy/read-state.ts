import type { IAMPolicyProvider } from '../iam-policy-provider.js';
import {
  GetRolePolicyCommand,
  GetGroupPolicyCommand,
  GetUserPolicyCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import type {
  ReadCurrentStateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { DriftReadRefusedError, RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { logicalIdShown } from '../../composite-id.js';
import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import { verbatimEchoDriftKeys } from '../../../analyzer/drift-verbatim-paths.js';
import { IAM_POLICY_NAME, readPolicyTargetLists } from './shared.js';
import { markCopiesAgreed } from './agreeing-copies.js';
import { isStoredExpression } from '../../iam-sibling-managed-policies.js';
import {
  type MemberRead,
  declaredMemberDocument,
  memberReadFailure,
  policyDocumentMatchesDeclared,
  settleDeclaredMember,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';

type PolicyTarget = { kind: 'role' | 'group' | 'user'; name: string };

const TARGET_READ_CONCURRENCY = 5;

/** Every principal holds its own copy, so read all; the post-write capture reads only the first. */
export async function readCurrentState(
  this: IAMPolicyProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (!properties) return undefined;

  const policyDocument = properties['PolicyDocument'];
  if (!policyDocument) return undefined;

  const policyName = physicalId.includes(':') ? physicalId.split(':')[0]! : physicalId;

  // Never read a malformed list: its first "name" would be another principal's same-named policy.
  const targets = readPolicyTargetLists(properties);
  if ('malformed' in targets) return undefined;
  const { roles, groups, users } = targets;

  const allTargets: PolicyTarget[] = [
    ...(roles ?? []).map((name) => ({ kind: 'role' as const, name })),
    ...(groups ?? []).map((name) => ({ kind: 'group' as const, name })),
    ...(users ?? []).map((name) => ({ kind: 'user' as const, name })),
  ];
  if (allTargets.length === 0) return undefined;
  const readTargets = context?.afterOwnWrite === true ? allTargets.slice(0, 1) : allTargets;

  const readOne = async (
    target: PolicyTarget
  ): Promise<
    { target: PolicyTarget; document: unknown } | { target: PolicyTarget; missing: true }
  > => {
    try {
      const raw = await getTargetPolicyDocument.call(this, target, policyName);
      return { target, document: this.decodePolicyDocument(raw) };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return { target, missing: true };
      throw err;
    }
  };
  const declared =
    context?.afterOwnWrite === true ? declaredMemberDocument(policyDocument) : undefined;
  const reads: Awaited<ReturnType<typeof readOne>>[] = [];
  if (declared !== undefined) {
    const unsettled = (): void =>
      warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::Policy', 'PolicyDocument');
    reads.push(
      ...(await Promise.all(
        readTargets.map((target) =>
          settleTargetCopy.call(this, target, policyName, declared, unsettled)
        )
      ))
    );
  } else {
    for (let i = 0; i < readTargets.length; i += TARGET_READ_CONCURRENCY) {
      reads.push(
        ...(await Promise.all(readTargets.slice(i, i + TARGET_READ_CONCURRENCY).map(readOne)))
      );
    }
  }

  const documents = reads.flatMap((r) => ('document' in r ? [r.document] : []));
  if (documents.length === 0) return RESOURCE_NOT_FOUND;
  const anyMissing = reads.some((r) => 'missing' in r);
  if (!anyMissing && documents.every((d) => d === undefined)) return undefined;

  // Judge equality only with the drift comparator: a stricter check could surface a clean copy and
  // hide an edited one.
  const union = context?.driftBaseline !== undefined;
  const unionWalkPaths = verbatimEchoDriftKeys('AWS::IAM::Policy');
  const comparatorEqual = (a: unknown, b: unknown): boolean =>
    calculateResourceDrift(
      { PolicyDocument: a },
      { PolicyDocument: b },
      { unionWalkObjects: union, unionWalkPaths }
    ).length === 0;
  const baseline =
    context?.driftBaseline?.['PolicyDocument'] !== undefined
      ? context.driftBaseline['PolicyDocument']
      : parseRecordedDocument(policyDocument);

  let liveDocument = documents[0];
  const copiesDiffer = documents.some(
    (d) => !comparatorEqual(liveDocument, d) || !comparatorEqual(d, liveDocument)
  );
  if (copiesDiffer) {
    // Must throw, not return undefined: drift then reports not fully compared, not unsupported on
    // a green stack.
    if (holdsSecretLeaf(baseline)) {
      throw new DriftReadRefusedError(
        `the copies of inline policy ${policyName} differ across its principals and its ` +
          `recorded document holds a secret reference, so cdkd cannot tell which copy was ` +
          `edited — inspect each principal's copy by hand`
      );
    }
    // Use the index: an empty copy (undefined) is a valid pick that ?? would drop.
    const edited = documents.findIndex((d) => !comparatorEqual(baseline, d));
    if (edited !== -1) liveDocument = documents[edited];
  }

  const result: Record<string, unknown> = {
    PolicyName: policyName,
    PolicyDocument: liveDocument,
  };
  const echo = (kind: PolicyTarget['kind'], names: string[]): string[] => {
    const missing = new Set(
      reads.flatMap((r) => ('missing' in r && r.target.kind === kind ? [r.target.name] : []))
    );
    return names.filter((name) => !missing.has(name));
  };
  if (roles) result['Roles'] = echo('role', roles);
  if (groups) result['Groups'] = echo('group', groups);
  if (users) result['Users'] = echo('user', users);
  if (!copiesDiffer && readTargets.length === allTargets.length) markCopiesAgreed(result);
  return result;
}

async function settleTargetCopy(
  this: IAMPolicyProvider,
  target: PolicyTarget,
  policyName: string,
  declared: unknown,
  unsettled: () => void
): Promise<{ target: PolicyTarget; document: unknown }> {
  const read = async (): Promise<MemberRead<unknown>> => {
    try {
      return {
        value: this.decodePolicyDocument(
          await getTargetPolicyDocument.call(this, target, policyName)
        ),
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return 'absent';
      throw err;
    }
  };
  let first: MemberRead<unknown>;
  let firstError: unknown;
  try {
    first = await read();
  } catch (err) {
    firstError = err;
    first = memberReadFailure(err);
  }
  const settled = await settleDeclaredMember(
    first,
    read,
    (value) => policyDocumentMatchesDeclared(value, declared),
    declared,
    this.ownWriteRereadDelaysMs,
    unsettled
  );
  if (typeof settled !== 'object') throw firstError;
  return { target, document: settled.value };
}

async function getTargetPolicyDocument(
  this: IAMPolicyProvider,
  target: PolicyTarget,
  policyName: string
): Promise<string | undefined> {
  switch (target.kind) {
    case 'role':
      return (
        await this.iamClient.send(
          new GetRolePolicyCommand({ RoleName: target.name, PolicyName: policyName })
        )
      ).PolicyDocument;
    case 'group':
      return (
        await this.iamClient.send(
          new GetGroupPolicyCommand({ GroupName: target.name, PolicyName: policyName })
        )
      ).PolicyDocument;
    case 'user':
      return (
        await this.iamClient.send(
          new GetUserPolicyCommand({ UserName: target.name, PolicyName: policyName })
        )
      ).PolicyDocument;
  }
}

function holdsSecretLeaf(value: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (typeof value === 'string') return isStoredExpression(value);
  if (Array.isArray(value)) return value.some((v) => holdsSecretLeaf(v, depth + 1));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(
      ([k, v]) => holdsSecretLeaf(k, depth + 1) || holdsSecretLeaf(v, depth + 1)
    );
  }
  return false;
}

function parseRecordedDocument(recorded: unknown): unknown {
  if (typeof recorded !== 'string') return recorded;
  try {
    return JSON.parse(recorded) as unknown;
  } catch {
    return recorded;
  }
}

export function decodePolicyDocument(this: IAMPolicyProvider, raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(decodeURIComponent(raw));
  } catch {
    return raw;
  }
}

/**
 * CFn's PhysicalResourceId names no IAM object; adopt PolicyName only if the deployed template
 * names it AND a principal holds it.
 */
export async function importImpl(
  this: IAMPolicyProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    const policyName = input.properties['PolicyName'];
    if (
      input.knownPhysicalIdFromCloudFormation === true &&
      typeof policyName === 'string' &&
      IAM_POLICY_NAME.test(policyName) &&
      policyName !== input.knownPhysicalId
    ) {
      if (
        input.cloudFormationDeployedProperties?.['PolicyName'] === policyName &&
        (await inlinePolicyIsAttached.call(this, policyName, input.properties))
      ) {
        this.logger.debug(
          safeMsg`Import of ${input.logicalId}: recording the template's PolicyName as the physical id ` +
            `(an inline policy is addressed by its name; the id handed to the import is not it)`
        );
        return { physicalId: policyName, attributes: {} };
      }
      this.logger.warn(
        safeMsg`Import of ${logicalIdShown(input.logicalId)}: the template's PolicyName could not be ` +
          `confirmed as the inline policy CloudFormation deployed (its deployed template names another ` +
          `or none, or none of the policy's roles, groups or users holds it), so the id CloudFormation ` +
          `supplied is recorded as it is; 'cdkd drift' may report it missing until the next ` +
          `'cdkd deploy' writes the policy.`
      );
    }
    return { physicalId: input.knownPhysicalId, attributes: {} };
  }
  return null;
}

async function inlinePolicyIsAttached(
  this: IAMPolicyProvider,
  policyName: string,
  properties: Record<string, unknown>
): Promise<boolean> {
  const targets = readPolicyTargetLists(properties);
  if ('malformed' in targets) return false;
  const all: PolicyTarget[] = [
    ...(targets.roles ?? []).map((name) => ({ kind: 'role' as const, name })),
    ...(targets.groups ?? []).map((name) => ({ kind: 'group' as const, name })),
    ...(targets.users ?? []).map((name) => ({ kind: 'user' as const, name })),
  ];
  for (const target of all) {
    try {
      await getTargetPolicyDocument.call(this, target, policyName);
      return true;
    } catch (err) {
      if (err instanceof NoSuchEntityException) continue;
      this.logger.debug(
        safeMsg`Inline policy lookup on a ${target.kind} failed (${err instanceof Error ? err.name : typeof err}).`
      );
      return false;
    }
  }
  return false;
}
