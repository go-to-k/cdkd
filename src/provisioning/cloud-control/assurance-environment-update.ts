/** Updates an environment through Assurance, once Cloud Control refused the model it reads back. */
import { isDeepStrictEqual } from 'node:util';
import { enclosingDeadlineSignal } from '../../deployment/resource-deadline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import { showsMeasuredRemovedShape } from '../cc-read-only-removal-proof.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import type { TypeTagsInput } from './service-tag-types.js';
import {
  applyServiceTags,
  desiredServiceTags,
  watchAttempts,
  type ServiceTagClient,
} from './service-tags.js';

type Model = Record<string, unknown>;

export const ENVIRONMENT_TYPE = 'AWS::Assurance::Environment';

interface Field {
  readonly input: string;
  /** What CloudFormation sends for a removal. Without it, it sends nothing and AWS keeps the value. */
  readonly cleared?: unknown;
  /** The value in the shape of the call; undefined when it cannot hold every member. */
  readonly shape?: (value: unknown) => unknown;
}

/**
 * CloudFormation's own calls, read from CloudTrail on us-east-1. A successful update of
 * IdentityStore, of OrganizationalUnitIds and to `ORGANIZATION`, their removals included, was not
 * measured: the account has no organization and no Identity Center.
 */
export const ENVIRONMENT_FIELDS: ReadonlyMap<string, Field> = new Map<string, Field>([
  ['Description', { input: 'description' }],
  ['EnvironmentScope', { input: 'environmentScope', cleared: 'SINGLE_ACCOUNT' }],
  ['IdentityStore', { input: 'identityStore', cleared: { disabled: true }, shape: identityStore }],
  ['KmsKeyArn', { input: 'kmsKeyArn', cleared: '' }],
  ['OperatorRole', { input: 'operatorRole' }],
  [
    'OrganizationalUnitIds',
    {
      input: 'organizationalUnitIds',
      cleared: { cleared: true },
      shape: (organizationalUnitIds) => ({ organizationalUnitIds }),
    },
  ],
  ['Regions', { input: 'regions' }],
]);

/** A value read back from AWS also has the two read-only members. */
const IDENTITY_STORE_READ_ONLY: ReadonlySet<string> = new Set(['ApplicationArn', 'Region']);

function identityStore(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { InstanceArn, IdentityCenterRole, ...rest } = value as Model;
  if (Object.keys(rest).some((name) => !IDENTITY_STORE_READ_ONLY.has(name))) return undefined;
  return { config: { instanceArn: InstanceArn, identityCenterRole: IdentityCenterRole } };
}

interface EnvironmentPlan {
  readonly fields: Record<string, unknown>;
  /** The properties `fields` sets or clears. */
  readonly names: readonly string[];
  readonly tags: boolean;
}

/** Undefined when the patch changes anything the call cannot carry. */
export function planEnvironmentUpdate(
  patch: readonly JsonPatchOp[],
  desired: Readonly<Model>
): EnvironmentPlan | undefined {
  const fields: Record<string, unknown> = {};
  const names: string[] = [];
  const changed = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  const tags = changed.delete('Tags');
  for (const name of changed) {
    const field = name === undefined ? undefined : ENVIRONMENT_FIELDS.get(name);
    if (name === undefined || field === undefined) return undefined;
    const value = desired[name];
    const removed = value === undefined || value === null;
    if (removed && field.cleared === undefined) continue;
    const sent = removed ? field.cleared : field.shape ? field.shape(value) : value;
    if (sent === undefined) return undefined;
    fields[field.input] = sent;
    names.push(name);
  }
  return { fields, names, tags };
}

function holdsNothing(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** Exact, as every value is an identifier or free text; the lists have no order. */
function sameValue(sent: unknown, live: unknown): boolean {
  if (Array.isArray(sent) && Array.isArray(live)) {
    return isDeepStrictEqual([...sent].sort(), [...live].sort());
  }
  if (typeof sent === 'object' && sent !== null && typeof live === 'object' && live !== null) {
    return Object.entries(sent)
      .filter(([name]) => !IDENTITY_STORE_READ_ONLY.has(name))
      .every(([name, value]) => (live as Model)[name] === value);
  }
  return sent === live;
}

/** Assurance returns text exactly as sent, so a value in another case is not the sent one. */
export function environmentShows(name: string, desired: unknown, live: unknown): boolean {
  if (holdsNothing(live)) return holdsNothing(desired);
  if (desired === undefined || desired === null) {
    return showsMeasuredRemovedShape(ENVIRONMENT_TYPE, name, live);
  }
  return sameValue(desired, live);
}

/** Undefined leaves Cloud Control's refusal as it is. Nothing was applied before this. */
export async function applyEnvironmentUpdate(
  input: TypeTagsInput,
  region: string | undefined,
  openTags: (region: string) => Promise<ServiceTagClient>
): Promise<ServiceStepResult | undefined> {
  const { logicalId, physicalId, desired, live, context } = input;
  const plan = planEnvironmentUpdate(input.patch, desired);
  if (plan === undefined) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, ENVIRONMENT_TYPE, logicalId, physicalId);
  };
  const masked = plan.names.filter(
    (name) => mentionsMask(desired[name]) || valueMentionsDynamicReference(desired[name])
  );
  if (masked.length > 0) {
    return fail(
      `Refusing to update ${logicalId}: cdkd holds only a masked or unresolved value for ${masked.join(', ')}, so nothing was changed. Deploy again with the real value in the template.`
    );
  }
  if (!region || !physicalId.startsWith('arn:')) {
    return fail(
      'Cannot identify the environment to update. Check its ARN and stack region before retrying.'
    );
  }
  // Before the first call, so that tags AWS cannot take do not leave the update half applied.
  if (plan.tags) desiredServiceTags({ ...input, resourceType: ENVIRONMENT_TYPE, noun: 'environment' }); // prettier-ignore
  const before = plan.tags
    ? await live.readRequired('find the current environment tags', true)
    : undefined;

  if (plan.names.length > 0) await sendEnvironment(input, region, plan);
  const tagged =
    before === undefined
      ? undefined
      : await applyServiceTags({
          ...input,
          resourceType: ENVIRONMENT_TYPE,
          noun: 'environment',
          service: 'Assurance',
          before,
          open: () => openTags(region),
        });

  const after = tagged?.sent
    ? tagged.model
    : await live.readRequired('confirm the environment update');
  if (plan.names.length === 0) {
    return { ...(after && { model: after }), sent: false, ...tagged };
  }
  const missing = plan.names.filter(
    (name) => !after || !environmentShows(name, desired[name], after[name])
  );
  const unsettled = [...missing, ...(tagged?.unsettled ?? [])];
  if (missing.length > 0) {
    const message = `Assurance did not confirm the environment's new ${missing.join(', ')}. Check the current values and retry the deploy.`;
    if (!after || context?.desiredFromAwsReadback || context?.replayingState) return fail(message);
    input.warn(message);
    input.unapplied.push(...missing.map((name) => [name]));
  }
  return { model: after!, sent: true, ...(unsettled.length > 0 && { unsettled }) };
}

async function sendEnvironment(
  { physicalId, context, live }: TypeTagsInput,
  region: string,
  plan: EnvironmentPlan
): Promise<void> {
  const { AssuranceClient, UpdateEnvironmentCommand } = await import('@aws-sdk/client-assurance');
  const client = new AssuranceClient({ ...ambientClientDefaults(), region });
  const maySet = watchAttempts(client);
  const mark = (): void => {
    if (maySet()) for (const name of plan.names) context?.markUnsettled?.(name);
  };
  // At --resource-timeout the engine saves the marks at once, not when this call ends.
  const deadline = enclosingDeadlineSignal();
  deadline?.addEventListener('abort', mark);
  try {
    await client.send(new UpdateEnvironmentCommand({ environmentArn: physicalId, ...plan.fields }));
    // Applied, and a later tag call can still fail this update.
    for (const name of plan.names) context?.markUnsettled?.(name);
  } catch (error) {
    mark();
    throw error;
  } finally {
    deadline?.removeEventListener('abort', mark);
    live.invalidate();
    client.destroy();
  }
}
