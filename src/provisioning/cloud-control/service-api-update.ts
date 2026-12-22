/** Updates a resource through its service's API, once Cloud Control refused the model it reads back. */
import { enclosingDeadlineSignal } from '../../deployment/resource-deadline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import type { TypeTagsInput } from './service-tag-types.js';
import {
  applyServiceTags,
  desiredServiceTags,
  watchAttempts,
  type SdkClient,
  type ServiceTagClient,
} from './service-tags.js';

type Model = Record<string, unknown>;

export interface ServiceField {
  readonly input: string;
  /** What CloudFormation sends for a removal. Without it, it sends nothing and AWS keeps the value. */
  readonly cleared?: unknown;
  /**
   * CloudFormation fails a removal, so Cloud Control's refusal of it stays.
   * cfn-verdict: scn-dataset-description-removal
   */
  readonly removalFails?: true;
  /** The value in the shape of the call; undefined when it cannot hold every member. */
  readonly shape?: (value: unknown) => unknown;
  /** Holds a secret of a type whose every update Cloud Control refuses, so no mask is ever sent. */
  readonly secret?: true;
  /** Members inside the property that AWS keeps when the template drops them, as measured. */
  readonly keptMembers?: readonly (readonly string[])[];
}

export interface ServiceUpdate {
  readonly resourceType: string;
  readonly noun: string;
  readonly service: string;
  /** Every property the type can update beside `Tags`. */
  readonly fields: ReadonlyMap<string, ServiceField>;
  /** Whether AWS holds the sent value, or the end state of a removal. */
  readonly shows: (name: string, desired: unknown, live: unknown) => boolean;
  /** For a service that can finish an update after it answered. */
  readonly progress?: (model: Model) => 'done' | 'running' | 'failed';
  /** The model `progress` reads, from the call's own answer: a read right after it can be older. */
  readonly answer?: (response: unknown) => Model;
  readonly open: (
    region: string,
    arn: string
  ) => Promise<{ client: SdkClient; send: (fields: Model) => Promise<unknown> }>;
}

/** The error of an update the service reports as failed after it accepted it. */
export function failedUpdate(
  { resourceType, noun, service }: ServiceUpdate,
  names: readonly string[],
  { logicalId, physicalId }: { logicalId: string; physicalId?: string | undefined }
): ProvisioningError {
  return new ProvisioningError(
    `${service} reports that the update of the ${noun} failed. Check its status and the new ${names.join(', ')} before retrying the deploy.`,
    resourceType,
    logicalId,
    physicalId
  );
}

/** A property AWS never reads back is held only once the service finished the update. */
export function serviceHolds(
  update: ServiceUpdate,
  name: string,
  desired: unknown,
  model: Model
): boolean {
  return (
    (update.progress?.(model) ?? 'done') === 'done' && update.shows(name, desired, model[name])
  );
}

function memberAt(value: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (node, name) => (typeof node === 'object' && node !== null ? (node as Model)[name] : undefined),
    value
  );
}

/** The kept members this update drops, which the update cannot remove. */
function droppedMembers(update: ServiceUpdate, names: readonly string[], input: TypeTagsInput) {
  return names.flatMap((name) =>
    (update.fields.get(name)?.keptMembers ?? [])
      .filter(
        (path) =>
          memberAt(input.previous[name], path) !== undefined &&
          memberAt(input.desired[name], path) === undefined
      )
      .map((path) => path.at(-1)!)
  );
}

/** How long to wait for a service that is still updating, without the time of the reads. */
const POLL_MS = 5_000;
const MAX_POLLS = 12;

interface ServiceUpdatePlan {
  readonly fields: Model;
  /** The properties `fields` sets or clears. */
  readonly names: readonly string[];
  readonly tags: boolean;
}

/** Undefined when the patch changes anything the call cannot carry. */
export function planServiceUpdate(
  update: Pick<ServiceUpdate, 'fields'>,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Model>
): ServiceUpdatePlan | undefined {
  const fields: Model = {};
  const names: string[] = [];
  const changed = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  const tags = changed.delete('Tags');
  for (const name of changed) {
    const field = name === undefined ? undefined : update.fields.get(name);
    if (name === undefined || field === undefined) return undefined;
    const value = desired[name];
    const removed = value === undefined || value === null;
    if (removed && field.removalFails) return undefined;
    if (removed && field.cleared === undefined) continue;
    const sent = removed ? field.cleared : field.shape ? field.shape(value) : value;
    if (sent === undefined) return undefined;
    fields[field.input] = sent;
    names.push(name);
  }
  return { fields, names, tags };
}

function refuseMasked(names: readonly string[], input: TypeTagsInput, resourceType: string): void {
  const { logicalId, physicalId, desired } = input;
  const masked = names.filter(
    (name) => mentionsMask(desired[name]) || valueMentionsDynamicReference(desired[name])
  );
  if (masked.length === 0) return;
  throw new ProvisioningError(
    `Refusing to update ${logicalId}: cdkd holds only a masked or unresolved value for ${masked.join(', ')}, so nothing was changed. Deploy again with the real value in the template.`,
    resourceType,
    logicalId,
    physicalId
  );
}

/** Before Cloud Control gets the update: a secret cdkd no longer holds is not worth the refusal. */
export function refuseMaskedSecrets(update: ServiceUpdate, input: TypeTagsInput): void {
  const names = new Set(input.patch.map((op) => parsePointer(op.path)?.[0] ?? ''));
  refuseMasked(
    [...names].filter((name) => update.fields.get(name)?.secret),
    input,
    update.resourceType
  );
}

/** Undefined leaves Cloud Control's refusal as it is. Nothing was applied before this. */
export async function applyServiceUpdate(
  update: ServiceUpdate,
  input: TypeTagsInput,
  region: string | undefined,
  openTags: (region: string) => Promise<ServiceTagClient>
): Promise<ServiceStepResult | undefined> {
  const { resourceType, noun, service } = update;
  const { logicalId, physicalId, desired, live, context } = input;
  const plan = planServiceUpdate(update, input.patch, desired);
  if (plan === undefined) return undefined;
  const fail = (message: string): never => {
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  };
  refuseMasked(plan.names, input, resourceType);
  if (!region || !physicalId.startsWith('arn:')) {
    return fail(
      `Cannot identify the ${noun} to update. Check its ARN and stack region before retrying.`
    );
  }
  // Before the first call, so that tags AWS cannot take do not leave the update half applied.
  if (plan.tags) desiredServiceTags({ ...input, resourceType, noun });
  const before = plan.tags
    ? await live.readRequired(`find the current ${noun} tags`, true)
    : undefined;

  let answered: Model | undefined;
  if (plan.names.length > 0) {
    const response = await sendUpdate(update, input, region, plan);
    answered = update.answer?.(response);
    if (answered && update.progress?.(answered) === 'failed') {
      throw failedUpdate(update, plan.names, input);
    }
  }
  const tagged =
    before === undefined
      ? undefined
      : await applyServiceTags({
          ...input,
          resourceType,
          noun,
          service,
          before,
          open: () => openTags(region),
        });

  let after = tagged?.sent ? tagged.model : await live.readRequired(`confirm the ${noun} update`);
  if (plan.names.length === 0) {
    return { ...(after && { model: after }), sent: false, ...tagged };
  }
  const answer = answered && update.progress?.(answered);
  if (answer !== 'done' && update.progress) {
    let running = answer === 'running';
    for (let polls = 0; polls < MAX_POLLS; polls++) {
      if (after && update.progress(after) === 'running') running = true;
      if (!running) break;
      if (!(await waitUnlessInterrupted(input.sleep, POLL_MS, `the ${noun} update`))) {
        throw new InterruptedWaitError(`the ${noun} update`);
      }
      live.invalidate();
      after = await live.readRequired(`confirm the ${noun} update`);
      running = false;
    }
  }
  if (after && answer !== 'done' && update.progress?.(after) === 'failed') {
    throw failedUpdate(update, plan.names, input);
  }
  const missing = plan.names.filter(
    (name) =>
      !after ||
      !(answer === 'done'
        ? update.shows(name, desired[name], after[name])
        : serviceHolds(update, name, desired[name], after))
  );
  const unsettled = [...missing, ...(tagged?.unsettled ?? [])];
  if (missing.length > 0) {
    const message = `${service} did not confirm the ${noun}'s new ${missing.join(', ')}. Check the current values and retry the deploy.`;
    if (!after || context?.desiredFromAwsReadback || context?.replayingState) return fail(message);
    input.warn(message);
    input.unapplied.push(...missing.map((name) => [name]));
  }
  const kept = droppedMembers(update, plan.names, input);
  if (kept.length > 0) {
    input.warn(
      `${logicalId}: ${service} keeps the previous ${kept.join(', ')}, which this update no longer declares, as with CloudFormation. To change it, declare the value you want.`
    );
  }
  return { model: after!, sent: true, ...(unsettled.length > 0 && { unsettled }) };
}

async function sendUpdate(
  update: ServiceUpdate,
  { physicalId, context, live }: TypeTagsInput,
  region: string,
  plan: ServiceUpdatePlan
): Promise<unknown> {
  const { client, send } = await update.open(region, physicalId);
  const maySet = watchAttempts(client);
  const mark = (): void => {
    if (maySet()) for (const name of plan.names) context?.markUnsettled?.(name);
  };
  // At --resource-timeout the engine saves the marks at once, not when this call ends.
  const deadline = enclosingDeadlineSignal();
  deadline?.addEventListener('abort', mark);
  try {
    const response = await send(plan.fields);
    // Applied, and a later tag call can still fail this update.
    for (const name of plan.names) context?.markUnsettled?.(name);
    return response;
  } catch (error) {
    mark();
    throw error;
  } finally {
    deadline?.removeEventListener('abort', mark);
    live.invalidate();
    client.destroy();
  }
}
