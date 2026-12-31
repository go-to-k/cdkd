/** Updates a resource through its service's API, once Cloud Control refused the model it reads back. */
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { isDeepStrictEqual } from 'node:util';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';
import { sdkWaitPolls } from '../resource-timeout-registry.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { parsePointer } from '../cc-patch-model.js';
import { pascalToCamelCaseKeys } from '../providers/agentcore-case-convert.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { isTransientReadFailure } from '../status-read-again.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import type { ServiceStepResult } from './omics-workflow-update.js';
import type { TypeTagsInput } from './service-tag-types.js';
import {
  applyServiceTags,
  desiredServiceTags,
  sendMarked,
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
  /** Write-only and slow to apply: an update of another property leaves it out, unless it changed. */
  readonly skipUnchanged?: true;
  /** Members inside the property that AWS keeps when the template drops them, as measured. */
  readonly keptMembers?: readonly (readonly string[])[];
}

export interface ServiceUpdate {
  readonly resourceType: string;
  readonly noun: string;
  readonly service: string;
  /** Every property the type can update beside `Tags`. */
  readonly fields: ReadonlyMap<string, ServiceField>;
  /**
   * Properties no call can change, which Cloud Control's patch can still name while unchanged: it
   * re-sends every write-only one.
   */
  readonly fixed?: readonly string[];
  /**
   * Whether AWS holds the sent value, or the end state of a removal. With `previous`, a member it
   * declared and `desired` drops must be gone too: a read from before the update still shows it.
   */
  readonly shows: (name: string, desired: unknown, live: unknown, previous?: unknown) => boolean;
  /** For a service that can finish an update after it answered. */
  readonly progress?: (model: Model) => 'done' | 'running' | 'failed';
  /** The model `progress` reads, from the call's own answer: a read right after it can be older. */
  readonly answer?: (response: unknown) => Model;
  /**
   * For a service that refuses an update while another one runs: reads the resource from the
   * service, with what Cloud Control's read never shows. Each property then goes in its own call,
   * once the one before it ended.
   */
  readonly openRead?: (
    region: string,
    arn: string
  ) => Promise<{ client: SdkClient; read: () => Promise<Model> }>;
  /** The list that a call replaces as a whole, camel case, with entries set outside the stack. */
  readonly namedList?: string;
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
/** For `openRead`: the deadline of the resource normally ends the wait first. */
const MAX_SETTLE_POLLS = 360;
/** Reads that may still show the state from before an accepted update. */
const STALE_READS = 6;

interface ServiceUpdatePlan {
  readonly fields: Model;
  /** The properties `fields` sets or clears. */
  readonly names: readonly string[];
  readonly tags: boolean;
  /** What the patch names although it did not change. */
  readonly skipped: readonly string[];
}

/** Undefined when the patch changes anything the call cannot carry. */
export function planServiceUpdate(
  update: Pick<ServiceUpdate, 'fields'>,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Model>,
  unchanged: (name: string) => boolean = () => false
): ServiceUpdatePlan | undefined {
  const fields: Model = {};
  const names: string[] = [];
  const skipped: string[] = [];
  const changed = new Set(patch.map((op) => parsePointer(op.path)?.[0]));
  const tags = changed.delete('Tags');
  for (const name of changed) {
    if (name !== undefined && unchanged(name)) {
      skipped.push(name);
      continue;
    }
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
  return { fields, names, tags, skipped };
}

export function refuseMasked(
  names: readonly string[],
  input: TypeTagsInput,
  resourceType: string
): void {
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

function unchangedIn(
  { fields, fixed, namedList }: ServiceUpdate,
  { previous, desired, context }: TypeTagsInput
): (name: string) => boolean {
  return (name) => {
    const unsettled = context?.unsettledProperties?.has(name) === true;
    // A failed update that marked no change of the list sent none: there is nothing to put back.
    if (name === namedList && !unsettled && context?.previousIsAttempted === true) return true;
    const isFixed = fixed?.includes(name) === true;
    // A drift revert sends the record's own value, over a read-back that does not show it.
    if (isFixed && context?.desiredFromAwsReadback === true && previous[name] === undefined) {
      return true;
    }
    if (!unsettled) {
      const skips = isFixed || fields.get(name)?.skipUnchanged === true;
      return (
        skips &&
        (isDeepStrictEqual(previous[name], desired[name]) ||
          // A reference resolved to its value is no change, unless the engine names the key changed.
          (context?.changedProperties?.has(name) === false &&
            onlySecretReferencesDiffer(desired[name], previous[name], context.maskSecrets)))
      );
    }
    if (!isFixed) return false;
    // For an unsettled property `previous` can hold AWS's own value, so the recorded one decides.
    const recorded = context.unsettledRecordedValues?.[name];
    return (
      isDeepStrictEqual(recorded, desired[name]) ||
      (recorded === undefined && isDeepStrictEqual(previous[name], desired[name]))
    );
  };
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
  const plan = planServiceUpdate(update, input.patch, desired, unchangedIn(update, input));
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
  let unconfirmed: string[] = [];
  if (plan.names.length > 0 && update.openRead) {
    unconfirmed = await sendOneByOne(update, update.openRead, input, region, plan);
  } else if (plan.names.length > 0) {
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

  // Once the update is sent, a read AWS did not answer is sent again below.
  let after = tagged?.sent
    ? tagged.model
    : plan.names.length === 0
      ? await live.readRequired(`compare the ${noun} tags`)
      : await live.read();
  const written = [...plan.names, ...(plan.tags ? ['Tags'] : [])];
  const skipped = plan.skipped.length > 0 && { written, leftOut: plan.skipped };
  if (plan.names.length === 0) {
    return { ...(after && { model: after }), sent: false, ...tagged, ...skipped };
  }
  const answer = answered && update.progress?.(answered);
  let unread: string | undefined;
  for (let polls = 0; ; polls++) {
    unread = after ? undefined : await live.unanswered?.();
    const running =
      answer !== 'done' &&
      ((polls === 0 && answer === 'running') || (after && update.progress?.(after) === 'running'));
    if ((!running && unread === undefined) || polls === MAX_POLLS) break;
    if (!(await waitUnlessInterrupted(input.sleep, POLL_MS, `the ${noun} update`))) {
      throw new InterruptedWaitError(`the ${noun} update`);
    }
    live.invalidate();
    after = await live.read();
  }
  if (after && answer !== 'done' && update.progress?.(after) === 'failed') {
    throw failedUpdate(update, plan.names, input);
  }
  const missing = plan.names.filter(
    (name) =>
      !after ||
      // Cloud Control's read can leave out what `openRead` shows.
      (update.openRead
        ? unconfirmed.includes(name)
        : !(answer === 'done'
            ? update.shows(name, desired[name], after[name])
            : serviceHolds(update, name, desired[name], after)))
  );
  const unsettled = [...missing, ...(tagged?.unsettled ?? [])];
  if (missing.length > 0) {
    const message = `${service} did not confirm the ${noun}'s new ${missing.join(', ')}${unread === undefined ? '' : ` (${unread})`}. Check the current values and retry the deploy.`;
    if (unread !== undefined) {
      throw markNonRetryable(new ProvisioningError(message, resourceType, logicalId, physicalId));
    }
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
  return {
    model: after!,
    sent: true,
    ...skipped,
    ...(unsettled.length > 0 && { unsettled }),
  };
}

/** Reads until the service ends the update that runs, which it refuses another one beside. */
async function waitForEnd(
  update: ServiceUpdate,
  input: TypeTagsInput,
  read: () => Promise<Model>,
  shown: (model: Model) => boolean,
  staleReads: number
): Promise<{ readonly model: Model; readonly ran: boolean } | undefined> {
  const maxPolls = sdkWaitPolls(update.resourceType, MAX_SETTLE_POLLS, POLL_MS);
  let ran = false;
  let stale = 0;
  for (let polls = 0; polls < maxPolls; polls++) {
    if (
      polls > 0 &&
      !(await waitUnlessInterrupted(input.sleep, POLL_MS, `the ${update.noun} update`))
    ) {
      throw new InterruptedWaitError(`the ${update.noun} update`);
    }
    throwIfDeadlineExpired();
    let model: Model;
    try {
      model = await read();
    } catch (error) {
      if (!isTransientReadFailure(error)) throw error;
      continue;
    }
    if (update.progress?.(model) === 'running') ran = true;
    else if (ran || shown(model) || ++stale >= staleReads) return { model, ran };
  }
  return undefined;
}

const namesIn = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((entry) => String((entry as Model | null)?.['Name'])) : [];

/**
 * The entries of the live list that are not the stack's. After a failed update only its record of
 * what it added proves an entry the stack's: the entry it named can have been there before.
 */
export function outsideEntries(
  update: ServiceUpdate,
  name: string,
  { previous, desired, context }: Partial<Pick<TypeTagsInput, 'previous' | 'desired' | 'context'>>,
  model: Model
): string[] {
  if (update.namedList !== name) return [];
  const attempted = context?.previousIsAttempted !== undefined;
  const recovers = attempted || context?.unsettledProperties?.has(name) === true;
  const own = new Set([
    ...namesIn(desired?.[name]),
    ...(recovers ? (context?.unsettledItems?.get(name) ?? []) : namesIn(previous?.[name])),
    ...(recovers && !attempted ? namesIn(context?.unsettledRecordedValues?.[name]) : []),
  ]);
  return namesIn(model[name]).filter((entry) => !own.has(entry));
}

/** A replay, like a removal of the whole list, leaves what it cannot prove to be the stack's. */
export function keepsOutside(
  name: string,
  { desired, context }: Partial<Pick<TypeTagsInput, 'desired' | 'context'>>
): boolean {
  return desired?.[name] == null || context?.replayingState === true;
}

/** The desired entries, with the entries to keep where the live list has them. */
function withKept(desired: unknown, live: unknown, keep: readonly string[]): Model[] {
  const wanted = Array.isArray(desired) ? (desired as Model[]) : [];
  const rest = [...wanted];
  const names = namesIn(wanted);
  const merged = ((live ?? []) as Model[]).flatMap((entry) => {
    const entryName = String(entry['Name']);
    if (keep.includes(entryName)) return [entry];
    return names.includes(entryName) ? rest.splice(0, 1) : [];
  });
  return [...merged, ...rest];
}

function warnKept(
  update: ServiceUpdate,
  { logicalId, previous, context, warn }: TypeTagsInput,
  name: string,
  outside: readonly string[]
): void {
  const bags = [
    ...(context?.previousIsAttempted ? [previous] : []),
    context?.unsettledForwardValues,
    ...(context?.sentByFailedUpdates ?? []),
  ];
  const sent = new Set(bags.flatMap((bag) => namesIn(bag?.[name])));
  const overwritten = outside.filter((entry) => sent.has(entry));
  warn(
    `${logicalId}: the ${update.noun} keeps ${outside.join(', ')} in its ${name}: cdkd has no record that it added it, so it can have been set outside this stack. ` +
      (overwritten.length > 0
        ? `A failed update sent ${overwritten.join(', ')} too and can have replaced its settings: check them. `
        : '') +
      'If nothing else needs it, remove it yourself.'
  );
}

/** Answers the properties the service does not show as sent. */
async function sendOneByOne(
  update: ServiceUpdate,
  openRead: NonNullable<ServiceUpdate['openRead']>,
  input: TypeTagsInput,
  region: string,
  plan: ServiceUpdatePlan
): Promise<string[]> {
  const { context, desired, previous, logicalId, physicalId } = input;
  const unconfirmed: string[] = [];
  const stillUpdating = (unsent: string): ProvisioningError =>
    new ProvisioningError(
      `${update.service} is still updating the ${update.noun}, or cdkd cannot read it, so the new ${unsent} was not sent. Wait until its update ends, then retry the deploy.`,
      update.resourceType,
      logicalId,
      physicalId
    );
  const { client, read } = await openRead(region, physicalId);
  try {
    for (const name of plan.names) {
      const { input: member } = update.fields.get(name)!;
      const settled = await waitForEnd(update, input, read, () => true, 0);
      if (!settled) throw stillUpdating(name);
      const live = settled.model[name];
      let value = plan.fields[member];
      let sent = desired[name];
      let added: string[] = [];
      if (update.namedList === name) {
        const outside = outsideEntries(update, name, input, settled.model);
        const held = namesIn(live);
        if (keepsOutside(name, input)) {
          if (outside.length > 0) warnKept(update, input, name, outside);
          sent = withKept(sent, live, outside);
          // An entry AWS took and does not show yet can still land: another send, even of the same
          // list, comes after it.
          const late = [...(context?.unsettledItems?.get(name) ?? [])].some(
            (entry) => !held.includes(entry)
          );
          // The live list as its own previous side: a member it shows and `sent` lacks is a change.
          if (!late && update.shows(name, sent, live ?? [], live ?? [])) continue;
          value = pascalToCamelCaseKeys(sent);
        } else if (outside.length > 0) {
          input.warn(
            `${logicalId}: this update replaces the whole ${name} of the ${update.noun}, so it takes out ${outside.join(', ')}, which was set outside this stack. To keep it, declare it in the template.`
          );
        }
        added = namesIn(desired[name]).filter((entry) => !held.includes(entry));
      }
      throwIfDeadlineExpired();
      await sendUpdate(
        update,
        input,
        region,
        { ...plan, fields: { [member]: value }, names: [name] },
        () => {
          if (added.length > 0) context?.markAttempted?.(name, added);
        }
      );
      const shown = (model: Model, before?: unknown): boolean =>
        update.shows(name, sent, model[name], before);
      const ended = await waitForEnd(
        update,
        input,
        read,
        (model) => shown(model, previous[name]),
        STALE_READS
      );
      if (ended && update.progress?.(ended.model) === 'failed') {
        throw failedUpdate(update, [name], input);
      }
      // A link that still updates says nothing about whether it takes tags beside that.
      if (!ended && plan.tags) throw stillUpdating('Tags');
      // Once an update ran and ended, a member it dropped shows what AWS put in its place.
      if (!ended || !shown(ended.model, ended.ran ? undefined : previous[name])) {
        unconfirmed.push(name);
      }
    }
  } finally {
    input.live.invalidate();
    client.destroy();
  }
  return unconfirmed;
}

async function sendUpdate(
  update: ServiceUpdate,
  { physicalId, context, live }: TypeTagsInput,
  region: string,
  plan: ServiceUpdatePlan,
  applied: () => void = () => undefined
): Promise<unknown> {
  const { client, send } = await update.open(region, physicalId);
  try {
    return await sendMarked(
      client,
      `the ${update.noun} update`,
      () => {
        throwIfDeadlineExpired();
        return send(plan.fields);
      },
      () => {
        plan.names.forEach((name) => context?.markUnsettled?.(name));
        applied();
      }
    );
  } finally {
    live.invalidate();
    client.destroy();
  }
}
