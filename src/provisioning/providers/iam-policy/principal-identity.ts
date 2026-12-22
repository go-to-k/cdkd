import {
  GetGroupCommand,
  GetRoleCommand,
  GetUserCommand,
  NoSuchEntityException,
  type IAMClient,
} from '@aws-sdk/client-iam';
import { getStackRecords, verifiedIdentityCache } from '../../../deployment/stack-records-scope.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { InlinePolicyPrincipalKind } from '../../../types/resource.js';
import { isPermissionDenial } from '../../identity-read-denied.js';
import { markNotGone } from '../../not-gone.js';
import {
  assertRecordedIdentity,
  reAdoptRemedy,
  recordedIdentityId,
  RecordedIdentityError,
  RecordedIdentityMismatchError,
} from '../../recorded-identity.js';
import type { DeleteContext } from '../../region-check.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { injectiveKey } from '../../../state/record-keys.js';

/**
 * Deleting by name can strip a same-named foreign principal, so in-stack principals' recorded ids
 * are compared first.
 */
const PRINCIPAL_SPECS: Readonly<
  Record<
    InlinePolicyPrincipalKind,
    {
      resourceType: string;
      label: string;
      attribute: string;
      permission: string;
      read: (client: IAMClient, name: string) => Promise<string | undefined>;
    }
  >
> = {
  role: {
    resourceType: 'AWS::IAM::Role',
    label: 'IAM role',
    attribute: 'RoleId',
    permission: 'iam:GetRole',
    read: async (client, name) =>
      (await client.send(new GetRoleCommand({ RoleName: name }))).Role?.RoleId,
  },
  group: {
    resourceType: 'AWS::IAM::Group',
    label: 'IAM group',
    attribute: 'GroupId',
    permission: 'iam:GetGroup',
    read: async (client, name) =>
      (await client.send(new GetGroupCommand({ GroupName: name, MaxItems: 1 }))).Group?.GroupId,
  },
  user: {
    resourceType: 'AWS::IAM::User',
    label: 'IAM user',
    attribute: 'UserId',
    permission: 'iam:GetUser',
    read: async (client, name) =>
      (await client.send(new GetUserCommand({ UserName: name }))).User?.UserId,
  },
};

export const INLINE_POLICY_PRINCIPAL_SPECS = PRINCIPAL_SPECS;

export type InlinePolicyOperation = 'delete' | 'update' | 'attach';

export interface PolicyOwner {
  readonly label: string;
  readonly resourceType: string;
  readonly membership?: boolean;
}
export const INLINE_POLICY_OWNER: PolicyOwner = {
  label: 'IAM policy',
  resourceType: 'AWS::IAM::Policy',
};
export const MANAGED_POLICY_OWNER: PolicyOwner = {
  label: 'IAM managed policy',
  resourceType: 'AWS::IAM::ManagedPolicy',
};

export type PrincipalVerdict =
  | { kind: 'unchecked' }
  | { kind: 'verified' }
  | { kind: 'gone' }
  | { kind: 'mismatch'; principalLogicalId: string; label: string; attribute: string };

/**
 * skipFresh skips the read only if EVERY usable record was written fresh this deploy; an in-place
 * update must still be read.
 */
function inStackRecordedIds(
  kind: InlinePolicyPrincipalKind,
  name: string,
  skipFresh: boolean
): { logicalId: string; key: string; values: string[] } | undefined {
  const view = getStackRecords();
  if (view === undefined) return undefined;
  const { resourceType } = PRINCIPAL_SPECS[kind];
  let found: { logicalId: string; key: string; values: string[] } | undefined;
  let allFresh = true;
  for (const [logicalId, record] of view.live()) {
    if (
      record.resourceType !== resourceType ||
      typeof record.physicalId !== 'string' ||
      record.physicalId.toLowerCase() !== name.toLowerCase()
    ) {
      continue;
    }
    const recorded = recordedIdentityId(resourceType, { recordedAttributes: record.attributes });
    if (recorded === undefined) continue;
    if (!(skipFresh && view.writtenFreshThisRun?.(logicalId) === true)) allFresh = false;
    if (found === undefined) found = { logicalId, key: recorded.key, values: [] };
    if (!found.values.includes(recorded.value)) found.values.push(recorded.value);
  }
  return found === undefined || allFresh ? undefined : found;
}

export async function verifyInlinePolicyPrincipal(params: {
  client: IAMClient;
  kind: InlinePolicyPrincipalKind;
  name: string;
  policyLogicalId: string;
  physicalId: string;
  operation: InlinePolicyOperation;
  owner?: PolicyOwner;
}): Promise<PrincipalVerdict> {
  const { client, kind, name, policyLogicalId, physicalId, operation } = params;
  const owner = params.owner ?? INLINE_POLICY_OWNER;
  const recorded = inStackRecordedIds(kind, name, operation === 'attach');
  if (recorded === undefined) return { kind: 'unchecked' };
  const spec = PRINCIPAL_SPECS[kind];
  // Stale duplicate records: the holder is ours if it carries any of their ids, on first read and
  // re-read alike.
  const value = recorded.values[0]!;
  const read = async (): Promise<string | undefined> => {
    const id = await spec.read(client, name);
    return id !== undefined && recorded.values.includes(id) ? value : id;
  };
  const cache = verifiedIdentityCache(getStackRecords());
  const cacheKey = injectiveKey(
    spec.resourceType,
    recorded.logicalId,
    name,
    ...[...recorded.values].sort()
  );
  let compare = cache?.get(cacheKey);
  if (compare === undefined) {
    const started = (async () => {
      await assertRecordedIdentity({
        label: spec.label,
        resourceType: spec.resourceType,
        logicalId: recorded.logicalId,
        physicalId: name,
        liveId: await read(),
        reread: read,
        context: { recordedAttributes: { [recorded.key]: value } },
      });
    })();
    compare = started;
    if (cache !== undefined) {
      cache.set(cacheKey, started);
      started.catch(() => {
        if (cache.get(cacheKey) === started) cache.delete(cacheKey);
      });
    }
  }
  try {
    await compare;
    return { kind: 'verified' };
  } catch (error) {
    if (error instanceof NoSuchEntityException) return { kind: 'gone' };
    if (error instanceof RecordedIdentityMismatchError) {
      return {
        kind: 'mismatch',
        principalLogicalId: recorded.logicalId,
        label: spec.label,
        attribute: error.attribute,
      };
    }
    if (error instanceof RecordedIdentityError) {
      throw new InlinePolicyPrincipalUnconfirmedError(
        policyLogicalId,
        physicalId,
        `${spec.label} ${recorded.logicalId}`,
        recorded.key,
        operation,
        owner
      );
    }
    if (isPermissionDenial(error)) {
      throw new InlinePolicyPrincipalReadDeniedError({
        policyLogicalId,
        physicalId,
        principal: `${spec.label} ${recorded.logicalId}`,
        permission: spec.permission,
        error,
        operation,
        owner,
      });
    }
    throw error;
  }
}

export const PRINCIPAL_READ_CONCURRENCY = 5;

/**
 * Every read must settle before the first failure is thrown, so no re-read wait leaks into the
 * runner's retry.
 */
export async function verifyInlinePolicyPrincipals(params: {
  client: IAMClient;
  principals: ReadonlyArray<readonly [InlinePolicyPrincipalKind, string]>;
  policyLogicalId: string;
  physicalId: string;
  operation: InlinePolicyOperation;
  owner?: PolicyOwner;
}): Promise<Map<string, PrincipalVerdict>> {
  const { client, principals, policyLogicalId, physicalId, operation, owner } = params;
  const distinct = principals.filter(
    ([kind, name], i) =>
      principals.findIndex(([k, n]) => injectiveKey(k, n) === injectiveKey(kind, name)) === i
  );
  const results: Array<PromiseSettledResult<PrincipalVerdict>> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < distinct.length) {
      const index = next++;
      const [kind, name] = distinct[index]!;
      try {
        results[index] = {
          status: 'fulfilled',
          value: await verifyInlinePolicyPrincipal({
            client,
            kind,
            name,
            policyLogicalId,
            physicalId,
            operation,
            ...(owner && { owner }),
          }),
        };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PRINCIPAL_READ_CONCURRENCY, distinct.length) }, worker)
  );
  const verdicts = new Map<string, PrincipalVerdict>();
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') throw result.reason;
    const [kind, name] = distinct[index]!;
    verdicts.set(injectiveKey(kind, name), result.value);
  }
  return verdicts;
}

function operationPrefix(
  operation: InlinePolicyOperation,
  owner: PolicyOwner,
  policyLogicalId: string,
  principal: string
): string {
  const policy = `${owner.label} ${policyLogicalId}`;
  switch (operation) {
    case 'update':
      return `Cannot remove ${policy} from ${principal} during an update: `;
    case 'attach':
      return `Cannot attach ${policy} to ${principal}: `;
    default:
      return `Cannot delete ${policy} from ${principal}: `;
  }
}

/** No cause: AWS's text can name the caller and would reach persisted deployment events. */
export class InlinePolicyPrincipalReadDeniedError extends RecordedIdentityError {
  constructor(params: {
    policyLogicalId: string;
    physicalId: string;
    principal: string;
    permission: string;
    error: unknown;
    operation: InlinePolicyOperation;
    owner: PolicyOwner;
  }) {
    const { policyLogicalId, physicalId, principal, permission, error, operation, owner } = params;
    const name = (error as { name?: unknown } | null)?.name;
    const errorClass =
      typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'a 403';
    super(
      operationPrefix(operation, owner, policyLogicalId, principal) +
        `AWS refused the ${permission} read cdkd makes to confirm it is the one cdkd created ` +
        `(${errorClass}), so cdkd sent nothing to it and kept the record. Allow ${permission} ` +
        `for the identity running cdkd (an IAM policy, permission boundary, SCP or VPC endpoint ` +
        `policy may deny it) and re-run.`,
      owner.resourceType,
      policyLogicalId,
      physicalId
    );
    Object.setPrototypeOf(this, InlinePolicyPrincipalReadDeniedError.prototype);
    this.name = 'InlinePolicyPrincipalReadDeniedError';
    markNonRetryable(this);
    markNotGone(this);
  }
}

export class InlinePolicyPrincipalUnconfirmedError extends RecordedIdentityError {
  constructor(
    policyLogicalId: string,
    physicalId: string,
    principal: string,
    attribute: string,
    operation: InlinePolicyOperation,
    owner: PolicyOwner = INLINE_POLICY_OWNER
  ) {
    super(
      operationPrefix(operation, owner, policyLogicalId, principal) +
        `AWS answered without its ` +
        `${attribute}, so cdkd cannot confirm it is the one cdkd created; nothing was sent to it ` +
        `and the record is kept. Re-run the operation.`,
      owner.resourceType,
      policyLogicalId,
      physicalId
    );
    Object.setPrototypeOf(this, InlinePolicyPrincipalUnconfirmedError.prototype);
    this.name = 'InlinePolicyPrincipalUnconfirmedError';
    markNotGone(this);
  }
}

export class InlinePolicyPrincipalMismatchError extends RecordedIdentityError {
  constructor(params: {
    policyLogicalId: string;
    physicalId: string;
    mismatches: ReadonlyArray<Extract<PrincipalVerdict, { kind: 'mismatch' }>>;
    context: DeleteContext | undefined;
    owner?: PolicyOwner;
  }) {
    const { policyLogicalId, physicalId, mismatches, context } = params;
    const owner = params.owner ?? INLINE_POLICY_OWNER;
    const named = mismatches
      .map((m) => `${m.label} ${m.principalLogicalId} (its ${m.attribute} differs)`)
      .join(', ');
    super(
      `Cannot delete ${owner.label} ${policyLogicalId} from ${named}: the principal holding the ` +
        `name cdkd recorded is not the one cdkd created, so cdkd sent it no delete and kept the ` +
        `record (the principal's own record refuses its delete the same way). Leave that ` +
        `principal alone; if the one cdkd created is gone (its ` +
        `${owner.membership === true ? 'membership' : 'inline policy'} went with it), drop the ` +
        `record with ${stateOrphanRecordRemedy(context, policyLogicalId)}.`,
      owner.resourceType,
      policyLogicalId,
      physicalId
    );
    Object.setPrototypeOf(this, InlinePolicyPrincipalMismatchError.prototype);
    this.name = 'InlinePolicyPrincipalMismatchError';
    markNonRetryable(this);
    markNotGone(this);
  }
}

/**
 * A mismatch refuses the whole write: a skipped put silently drops a permission, and a put would
 * grant it to a stranger.
 */
export async function assertInlinePolicyAttachTargets(params: {
  client: IAMClient;
  principals: ReadonlyArray<readonly [InlinePolicyPrincipalKind, string]>;
  policyLogicalId: string;
  physicalId: string;
  owner?: PolicyOwner;
}): Promise<void> {
  const { client, principals, policyLogicalId, physicalId } = params;
  const owner = params.owner ?? INLINE_POLICY_OWNER;
  const verdicts = await verifyInlinePolicyPrincipals({
    client,
    principals,
    policyLogicalId,
    physicalId,
    operation: 'attach',
    owner,
  });
  const mismatches = [...verdicts.values()].filter(
    (verdict): verdict is Extract<PrincipalVerdict, { kind: 'mismatch' }> =>
      verdict.kind === 'mismatch'
  );
  if (mismatches.length > 0) {
    throw new InlinePolicyAttachMismatchError({
      policyLogicalId,
      physicalId,
      mismatches,
      owner,
    });
  }
}

export class InlinePolicyAttachMismatchError extends RecordedIdentityError {
  constructor(params: {
    policyLogicalId: string;
    physicalId: string;
    mismatches: ReadonlyArray<Extract<PrincipalVerdict, { kind: 'mismatch' }>>;
    owner: PolicyOwner;
  }) {
    const { policyLogicalId, physicalId, mismatches, owner } = params;
    const named = mismatches
      .map((m) => `${m.label} ${m.principalLogicalId} (its ${m.attribute} differs)`)
      .join(', ');
    const remedies = mismatches
      .map(
        (m) =>
          `For ${m.principalLogicalId}: if you replaced it yourself, adopt the new one with ` +
          `${reAdoptRemedy(m.principalLogicalId)} and re-run; otherwise leave that ${m.label} ` +
          `alone, and if the one cdkd created is gone, drop its record with ` +
          `${stateOrphanRecordRemedy(undefined, m.principalLogicalId)}`
      )
      .join('. ');
    super(
      `Cannot attach ${owner.label} ${policyLogicalId} to ${named}: the principal holding the name ` +
        `cdkd recorded is not the one cdkd created, so cdkd ` +
        (owner.membership === true
          ? `added no membership (granting nothing)`
          : `sent the policy to no principal (granting nothing)`) +
        ` and kept the principals' records. ${remedies}.`,
      owner.resourceType,
      policyLogicalId,
      physicalId
    );
    Object.setPrototypeOf(this, InlinePolicyAttachMismatchError.prototype);
    this.name = 'InlinePolicyAttachMismatchError';
    markNonRetryable(this);
    markNotGone(this);
  }
}

export type MembershipPrincipals = ReadonlyArray<readonly [InlinePolicyPrincipalKind, string]>;

export async function compareMembershipWrites(params: {
  client: IAMClient;
  owner: PolicyOwner;
  logicalId: string;
  physicalId: string;
  adds: readonly MembershipPrincipals[];
  removes: readonly MembershipPrincipals[];
  operation: 'update' | 'delete';
  context?: DeleteContext | undefined;
  warn: (message: string) => void;
}): Promise<(principals: MembershipPrincipals) => boolean> {
  const { client, owner, logicalId, physicalId, operation } = params;
  const verdicts = await verifyInlinePolicyPrincipals({
    client,
    principals: params.removes.flat(),
    policyLogicalId: logicalId,
    physicalId,
    operation,
    owner,
  });
  const mismatches = [...verdicts.values()].filter(
    (verdict): verdict is Extract<PrincipalVerdict, { kind: 'mismatch' }> =>
      verdict.kind === 'mismatch'
  );
  if (operation === 'delete' && mismatches.length > 0) {
    throw new InlinePolicyPrincipalMismatchError({
      policyLogicalId: logicalId,
      physicalId,
      mismatches,
      context: params.context,
      owner,
    });
  }
  await assertInlinePolicyAttachTargets({
    client,
    principals: params.adds.flat(),
    policyLogicalId: logicalId,
    physicalId,
    owner,
  });
  for (const m of mismatches) {
    params.warn(
      `${owner.label} ${logicalId}: the ${m.label} ${m.principalLogicalId} leaving it is not the ` +
        `one cdkd created (its ${m.attribute} differs from the recorded one), so cdkd sent no ` +
        `membership removal naming it. Leave that ${m.label} alone.`
    );
  }
  return (principals) =>
    principals.some(([kind, name]) => verdicts.get(injectiveKey(kind, name))?.kind === 'mismatch');
}

export async function verifyOwnIdentityBeforeUpdate<T>(params: {
  label: string;
  resourceType: string;
  permission: string;
  logicalId: string;
  physicalId: string;
  recordedAttributes: Record<string, unknown> | undefined;
  read: () => Promise<T>;
  idOf: (response: T) => string | undefined;
}): Promise<T | undefined> {
  const { label, resourceType, permission, logicalId, physicalId } = params;
  const recorded = recordedIdentityId(resourceType, {
    ...(params.recordedAttributes && { recordedAttributes: params.recordedAttributes }),
  });
  if (recorded === undefined) return undefined;
  const view = getStackRecords();
  if (view?.writtenFreshThisRun?.(logicalId) === true) return undefined;
  const cache = verifiedIdentityCache(view);
  const cacheKey = injectiveKey(resourceType, logicalId, physicalId, recorded.value);
  const earlier = cache?.get(cacheKey);
  if (earlier !== undefined) {
    const matched = await earlier.then(
      () => true,
      () => false
    );
    if (matched) return undefined;
  }
  let latest: T | undefined;
  const readId = async (): Promise<string | undefined> => {
    latest = await params.read();
    return params.idOf(latest);
  };
  const compare = (async () => {
    await assertRecordedIdentity({
      label,
      resourceType,
      logicalId,
      physicalId,
      liveId: await readId(),
      reread: readId,
      context: { recordedAttributes: { [recorded.key]: recorded.value } },
    });
  })();
  if (cache !== undefined) {
    cache.set(cacheKey, compare);
    compare.catch(() => {
      if (cache.get(cacheKey) === compare) cache.delete(cacheKey);
    });
  }
  try {
    await compare;
    return latest;
  } catch (error) {
    if (error instanceof RecordedIdentityMismatchError) {
      throw new OwnIdentityUpdateRefusal(
        `Cannot update ${label} ${logicalId}: the ${label} holding the name cdkd recorded is not ` +
          `the one cdkd created (its ${error.attribute} differs from the recorded one), so cdkd ` +
          `sent it no change and kept the record. If you replaced it yourself, adopt the new one ` +
          `with ${reAdoptRemedy(logicalId)} and re-run; otherwise leave that ${label} alone, and ` +
          `if the one cdkd created is gone, drop the record with ` +
          `${stateOrphanRecordRemedy(undefined, logicalId)}.`,
        resourceType,
        logicalId,
        physicalId,
        true
      );
    }
    if (error instanceof RecordedIdentityError) {
      throw new OwnIdentityUpdateRefusal(
        `Cannot update ${label} ${logicalId}: AWS answered without its ${recorded.key}, so cdkd ` +
          `cannot confirm it is the one cdkd created; nothing was sent and the record is kept. ` +
          `Re-run the operation.`,
        resourceType,
        logicalId,
        physicalId,
        false
      );
    }
    if (isPermissionDenial(error)) {
      const name = (error as { name?: unknown } | null)?.name;
      const errorClass =
        typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'a 403';
      throw new OwnIdentityUpdateRefusal(
        `Cannot update ${label} ${logicalId}: AWS refused the ${permission} read cdkd makes to ` +
          `confirm it is the one cdkd created (${errorClass}), so cdkd sent it no change and kept ` +
          `the record. Allow ${permission} for the identity running cdkd (an IAM policy, ` +
          `permission boundary, SCP or VPC endpoint policy may deny it) and re-run.`,
        resourceType,
        logicalId,
        physicalId,
        true
      );
    }
    throw error;
  }
}

export class OwnIdentityUpdateRefusal extends RecordedIdentityError {
  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId: string,
    nonRetryable: boolean
  ) {
    super(message, resourceType, logicalId, physicalId);
    Object.setPrototypeOf(this, OwnIdentityUpdateRefusal.prototype);
    this.name = 'OwnIdentityUpdateRefusal';
    if (nonRetryable) markNonRetryable(this);
    markNotGone(this);
  }
}
