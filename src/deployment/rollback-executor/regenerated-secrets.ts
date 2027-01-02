import { dynamicReferenceBody } from '../secret-redaction/recorded-secrecy.js';
import type { ResourceState } from '../../types/state.js';
import { graphQLSchemaApiId, resolverApiId } from '../../provisioning/providers/appsync/shared.js';
import { type CompletedOperation, type FailedOperation } from './types.js';
import { deepEqual, isReplacementOp } from './plan/classify.js';
import { dynamicReferenceTokens } from '../secret-redaction.js';
import { referenceProvenanceOf } from '../reference-provenance-record.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';

const SECRET_TYPE = 'AWS::SecretsManager::Secret';

export function revertRegeneratesSecret(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>
): boolean {
  if (op.changeType !== 'UPDATE' || op.resourceType !== SECRET_TYPE) return false;
  if (isReplacementOp(op)) return false;
  const current = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  const previousGenerate = op.previousState?.properties?.['GenerateSecretString'];
  if (previousGenerate === undefined || previousGenerate === null) return false;
  // Prefer the journaled forward bag: on a resumed rollback the record is already back to the old
  // value.
  const forward = op.properties ?? current?.properties;
  return !deepEqual(previousGenerate, forward?.['GenerateSecretString']);
}

/** The same for a failed update, whose attempt is its forward bag. */
export function regeneratesOnRevert(op: FailedOperation): boolean {
  const { attemptedProperties: properties, ...rest } = op;
  return revertRegeneratesSecret(
    { ...rest, ...(properties && { properties }) } as CompletedOperation,
    {}
  );
}

export function regeneratedSecretAddresses(
  op: Pick<CompletedOperation, 'previousState'>
): Set<string> {
  const out = new Set<string>();
  const id = op.previousState?.physicalId;
  if (typeof id === 'string' && id !== '') {
    out.add(id);
    // Its partial ARN, which Secrets Manager also takes.
    const partial = /^(arn:[^:]+:secretsmanager:[^:]+:\d{12}:secret:.+)-[A-Za-z0-9]{6}$/.exec(
      id
    )?.[1];
    if (partial !== undefined) out.add(partial);
  }
  const name = op.previousState?.properties?.['Name'];
  if (typeof name === 'string' && name !== '') out.add(name);
  return out;
}

/**
 * The secret id may be an ARN containing colons; it ends at the :SecretString / :SecretBinary
 * segment.
 */
export function secretsManagerTokenSecretId(token: string): string | undefined {
  const body = dynamicReferenceBody(token, 'secretsmanager');
  if (body === undefined) return undefined;
  const cut = [':SecretString', ':SecretBinary']
    .map((segment) => {
      const mid = body.indexOf(`${segment}:`);
      if (mid >= 0) return mid;
      return body.endsWith(segment) ? body.length - segment.length : -1;
    })
    .filter((at) => at >= 0);
  const id = cut.length === 0 ? body : body.slice(0, Math.min(...cut));
  return id === '' ? undefined : id;
}

export function leafReadsSecret(leaf: string, addresses: ReadonlySet<string>): boolean {
  return dynamicReferenceTokens(leaf).some((token) => {
    const id = secretsManagerTokenSecretId(token);
    return id !== undefined && addresses.has(id);
  });
}

/** A secret named without its ARN is another secret in another region. */
export function namesSecretOf(
  token: string,
  recordedRegion: string | undefined,
  region: string
): boolean {
  return (
    secretsManagerTokenSecretId(token)?.startsWith('arn:') === true ||
    recordedRegion === undefined ||
    canonicalizeRegion(recordedRegion) === canonicalizeRegion(region)
  );
}

/** `...:SecretString:<key>:<stage>:<version id>`, or `SecretBinary`: a new value of the secret changes nothing for it. */
function namesVersionId(token: string): boolean {
  const tail = dynamicReferenceBody(token, 'secretsmanager')?.split(/:Secret(?:String|Binary):/)[1];
  return (tail?.split(':')[2] ?? '') !== '';
}

export function recordReadsSecret(
  record: ResourceState,
  addresses: ReadonlySet<string>,
  region: string
): boolean {
  const provenance = referenceProvenanceOf(record);
  return dynamicReferenceTokens(JSON.stringify(record.properties ?? {})).some(
    (token) =>
      leafReadsSecret(token, addresses) &&
      !namesVersionId(token) &&
      namesSecretOf(token, provenance?.[token]?.region, region)
  );
}

export function leafReadsSomeSecret(leaf: string): boolean {
  return dynamicReferenceTokens(leaf).some((t) => secretsManagerTokenSecretId(t) !== undefined);
}

export function readsRegeneratingSecret(
  logicalId: string,
  stateResources: Record<string, ResourceState>,
  completedOps: readonly CompletedOperation[]
): boolean {
  const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
  if (record === undefined) return false;
  const read = [record];
  if (
    record.resourceType === 'AWS::AppSync::GraphQLSchema' &&
    typeof record.physicalId === 'string'
  ) {
    // Its revert re-creates the resolvers AWS deleted with a field.
    const api = graphQLSchemaApiId(record.physicalId);
    read.push(
      ...Object.values(stateResources).filter(
        (r) =>
          r.resourceType === 'AWS::AppSync::Resolver' &&
          typeof r.physicalId === 'string' &&
          resolverApiId(r.physicalId) === api
      )
    );
    // The re-create sends a completed update's pre-deploy record.
    read.push(
      ...completedOps.flatMap((op) =>
        op.resourceType === 'AWS::AppSync::Resolver' &&
        typeof op.previousState?.physicalId === 'string' &&
        resolverApiId(op.previousState.physicalId) === api
          ? [op.previousState]
          : []
      )
    );
  }
  const text = JSON.stringify(read.map((r) => r.properties ?? {}));
  return completedOps.some(
    (op) =>
      revertRegeneratesSecret(op, stateResources) &&
      leafReadsSecret(text, regeneratedSecretAddresses(op))
  );
}

/** A failed op whose bag uses a completed CREATE's resource must run before that CREATE is deleted. */
export function attemptUsesCompletedCreate(
  attemptedProperties: Record<string, unknown> | undefined,
  completedOps: readonly CompletedOperation[]
): boolean {
  const text = JSON.stringify(attemptedProperties ?? {});
  return completedOps.some(
    (op) =>
      op.changeType === 'CREATE' &&
      typeof op.physicalId === 'string' &&
      op.physicalId !== '' &&
      text.includes(op.physicalId)
  );
}
