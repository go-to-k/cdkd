import { isDeepStrictEqual } from 'node:util';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { declaresNoEcho } from '../deployment/noecho-declared.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { computedGetAttOwners, extractGetAttRefs } from './diff-calculator/in-place-promotion.js';
import { REF_READ } from './diff-calculator/shared.js';
import { isScrutinizedProperty, SecurityChanges } from './security-changes.js';

type Records = Readonly<Record<string, ResourceState>>;

/** What one deploy makes of a value another resource of the stack reads. */
export type SettledRead =
  | { kind: 'unmoved' }
  /** `secret`: it must not be printed by a stack that cannot mask it. */
  | { kind: 'known'; value: unknown; secret?: true }
  /** Moved to a value that is masked or still a dynamic reference. */
  | { kind: 'hidden' }
  /** Only the deploy knows whether and where it moves. */
  | { kind: 'unknown' };

/** A permission the plan judged without a value only the deploy knows. */
export interface UnjudgedGrant {
  readonly path: string;
  readonly template: unknown;
  readonly judged: unknown;
  readonly readsUnknown: (value: unknown) => boolean;
  /** Whether a new ARN in the value is only the new name of a resource the stack replaced. */
  readonly namesOwnResource: (value: unknown) => boolean;
  /** Whether the value can be more than a new name, so the grant may widen. */
  readonly mayWiden: boolean;
}

export interface MovedGrantsInput {
  readonly changes: ReadonlyMap<string, ResourceChange>;
  readonly records: Records;
  readonly template: CloudFormationTemplate;
  /** `inputs`: the new values of parameters the parent's deploy moves. */
  readonly resolve: (
    value: unknown,
    records: Records,
    inputs?: Readonly<Record<string, unknown>>
  ) => Promise<unknown>;
  readonly nestedOutput?: SettledNestedOutput;
  /** A nested stack's template and its records from before this deploy. */
  readonly child?: ChildStack['child'] | undefined;
  /** Whether a value holds, or its template reads, a secret of this stack. */
  readonly holdsSecret?: ((raw: unknown, value: unknown) => boolean) | undefined;
  /** What the parent's deploy makes of a parameter; undefined for one it does not move. */
  readonly movedInput?: ((name: string) => Promise<SettledRead> | undefined) | undefined;
  /** Whether a value reads a condition only the parent's deploy settles. */
  readonly readsUnknownCondition?: ((value: unknown) => boolean) | undefined;
}

export interface ChildStack {
  readonly template: CloudFormationTemplate;
  readonly records: Records;
  readonly resolve: (value: unknown) => Promise<unknown>;
  readonly child: (logicalId: string) => Promise<ChildStack | undefined>;
}

export type SettledNestedOutput = (
  logicalId: string,
  output: string
) => Promise<SettledRead | undefined>;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const OUTPUT_PREFIX = 'Outputs.';

function isCustomResource(type: string): boolean {
  return type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';
}

function isPropagated(pc: PropertyChange): boolean {
  return pc.inPlacePropagated === true || pc.replacementPropagated === true;
}

function isHidden(value: unknown): boolean {
  return mentionsMask(value) || valueMentionsDynamicReference(value);
}

function isIntrinsic(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function holdsUnresolved(value: unknown): boolean {
  if (value === undefined || typeof value === 'symbol') return true;
  if (value === null || typeof value !== 'object') return false;
  return isIntrinsic(value) || Object.values(value).some(holdsUnresolved);
}

/** The values the plan's own changes give to the attributes other resources read. */
export class MovedReads {
  private readonly reads = new Map<string, Promise<SettledRead>>();

  private readonly input: MovedGrantsInput;

  constructor(input: MovedGrantsInput) {
    this.input = input;
  }

  /** The value with every read this deploy moves to a known value answered by that value. */
  async settle(raw: unknown): Promise<{
    value: unknown;
    moved: ReadonlySet<string>;
    hidden: boolean;
    unknown: ReadonlySet<string>;
  }> {
    return this.settleWithin(raw, new Set());
  }

  private async settleWithin(raw: unknown, within: ReadonlySet<string>) {
    const moved = new Set<string>();
    const unknown = new Set<string>();
    let hidden = false;
    const inputs: Record<string, unknown> = {};
    const overlay: Record<string, ResourceState> = { ...this.input.records };
    for (const id of computedGetAttOwners(raw)) {
      if (this.input.changes.get(id)?.changeType === 'UPDATE') unknown.add(id);
    }
    for (const [id, attributes] of extractGetAttRefs(raw)) {
      for (const attribute of attributes) {
        const read = await this.read(id, attribute, within);
        if (read.kind === 'unmoved') continue;
        if (read.kind === 'unknown') {
          unknown.add(readKey(id, attribute));
          continue;
        }
        moved.add(readKey(id, attribute));
        if (read.kind === 'hidden') {
          hidden = true;
          continue;
        }
        if (attribute === REF_READ) {
          inputs[id] = read.value;
          continue;
        }
        const record = overlay[id] ?? {
          resourceType: this.input.changes.get(id)!.resourceType,
          physicalId: '',
          properties: {},
        };
        overlay[id] = {
          ...record,
          attributes: { ...record.attributes, [attribute]: read.value },
          ...(Object.hasOwn(record.properties, attribute) && {
            properties: { ...record.properties, [attribute]: read.value },
          }),
        };
      }
    }
    const value =
      moved.size === 0 || hidden
        ? undefined
        : await this.input.resolve(structuredClone(raw), overlay, inputs).catch(() => undefined);
    return { value, moved, hidden, unknown };
  }

  private read(
    id: string,
    attribute: string,
    within: ReadonlySet<string>
  ): Promise<SettledRead> | SettledRead {
    const key = readKey(id, attribute);
    if (within.has(key)) return { kind: 'unknown' };
    const held = this.reads.get(key);
    if (held !== undefined) return held;
    const read = this.settleRead(id, attribute, new Set([...within, key]));
    this.reads.set(key, read);
    return read;
  }

  private async settleRead(
    id: string,
    attribute: string,
    within: ReadonlySet<string>
  ): Promise<SettledRead> {
    const { changes, records, resolve, nestedOutput } = this.input;
    if (attribute === REF_READ) {
      // A new physical id names the same resource to a reader, so it moves no permission.
      const read = await this.input.movedInput?.(id);
      if (read === undefined) {
        return isCustomResource(changes.get(id)?.resourceType ?? '') &&
          changes.get(id)?.changeType === 'UPDATE'
          ? { kind: 'unknown' }
          : { kind: 'unmoved' };
      }
      return read.kind === 'known' && (read.secret === true || isHidden(read.value))
        ? { kind: 'hidden' }
        : read;
    }
    const change = changes.get(id);
    const record = Object.hasOwn(records, id) ? records[id] : undefined;
    if (change?.changeType === 'CREATE') {
      const declared = ownValue(change.desiredProperties, attribute);
      if (declared === undefined || isCustomResource(change.resourceType)) {
        return { kind: 'unmoved' };
      }
      const read = await this.valueOf(
        declared,
        () => resolve(structuredClone(declared), records).catch(() => undefined),
        within
      );
      return read.kind === 'known' && (read.secret === true || isHidden(read.value))
        ? { kind: 'hidden' }
        : read;
    }
    if (change?.changeType !== 'UPDATE' || record === undefined) return { kind: 'unmoved' };
    if (change.resourceType === NESTED_STACK_TYPE) {
      if (!attribute.startsWith(OUTPUT_PREFIX)) return { kind: 'unmoved' };
      const read = await nestedOutput?.(id, attribute.slice(OUTPUT_PREFIX.length));
      if (read === undefined) return { kind: 'unknown' };
      return comparedWith(read, record.attributes?.[attribute]);
    }
    if (isCustomResource(change.resourceType)) return { kind: 'unknown' };
    const rows = change.propertyChanges ?? [];
    const row = rows.find((pc) => pc.path === attribute);
    if (row === undefined) {
      return rows.some((pc) => pc.requiresReplacement) ? { kind: 'unmoved' } : { kind: 'unknown' };
    }
    if (row.noEchoPromoted === true || row.unsettled === true) return { kind: 'unmoved' };
    const recorded = record.properties?.[attribute];
    if (row.requiresReplacement && isNameOf(record.physicalId, recorded)) {
      return { kind: 'unmoved' };
    }
    const served = await resolve({ 'Fn::GetAtt': [id, attribute] }, records).catch(() => undefined);
    // Only an attribute that serves the property's own value takes the property's new value.
    if (!isDeepStrictEqual(served, recorded) && !isHidden(recorded)) return { kind: 'unknown' };
    const raw = change.desiredProperties?.[attribute];
    if (row.maskedExpressionChanged === true) return { kind: 'hidden' };
    const read = await this.valueOf(
      raw,
      async () =>
        isPropagated(row)
          ? recorded
          : await resolve(structuredClone(raw), records).catch(() => undefined),
      within
    );
    // The row itself says the value changed, which a masked record cannot.
    if (read.kind === 'known' && read.secret && !isDeepStrictEqual(read.value, recorded)) {
      return { kind: 'hidden' };
    }
    return comparedWith(read, recorded);
  }

  /** What this deploy makes of a template value; `unchanged` answers one no moved read feeds. */
  async valueOf(
    raw: unknown,
    unchanged: () => Promise<unknown>,
    within: ReadonlySet<string> = new Set()
  ): Promise<SettledRead> {
    const settled = await this.settleWithin(raw, within);
    if (settled.unknown.size > 0 || this.input.readsUnknownCondition?.(raw) === true) {
      return { kind: 'unknown' };
    }
    if (settled.hidden) return { kind: 'hidden' };
    const value = settled.moved.size > 0 ? settled.value : await unchanged();
    if (holdsUnresolved(value)) return { kind: 'unknown' };
    if (!this.input.holdsSecret?.(raw, value)) return { kind: 'known', value };
    return settled.moved.size > 0 ? { kind: 'hidden' } : { kind: 'known', value, secret: true };
  }
}

/** Whether a property is the resource's own name: its id, or the end of its ARN or URL. */
function isNameOf(physicalId: string, property: unknown): boolean {
  return (
    typeof property === 'string' &&
    property !== '' &&
    (physicalId === property ||
      physicalId.endsWith(`:${property}`) ||
      physicalId.endsWith(`/${property}`))
  );
}

function readKey(id: string, attribute: string): string {
  return JSON.stringify([id, attribute]);
}

function comparedWith(read: SettledRead, recorded: unknown): SettledRead {
  if (read.kind !== 'known') return read;
  if (isDeepStrictEqual(read.value, recorded)) return { kind: 'unmoved' };
  if (read.secret !== true) return isHidden(read.value) ? { kind: 'hidden' } : read;
  // A masked record cannot show whether the value moved, and no change of the plan feeds it.
  return mentionsMask(recorded) ? { kind: 'unmoved' } : { kind: 'hidden' };
}

/**
 * Whether a new value of this read is only the new name of a resource the stack replaced: it named
 * that resource before the deploy too, and is no value the template declares.
 */
async function namesSameResource(
  read: { id: string; attribute: string; recorded: unknown },
  within: ChildStack
): Promise<boolean> {
  const { id, attribute, recorded } = read;
  const resource = ownValue(within.template.Resources, id);
  if (resource === undefined || isCustomResource(resource.Type)) return false;
  if (resource.Type !== NESTED_STACK_TYPE) {
    if (attribute.startsWith(OUTPUT_PREFIX)) return false;
    return (
      attribute === REF_READ ||
      /Name$/.test(attribute) ||
      ownValue(resource.Properties, attribute) === undefined
    );
  }
  const child = await within.child(id);
  const value = ownValue(child?.template.Outputs, attribute.slice(OUTPUT_PREFIX.length))?.Value;
  if (child === undefined || value === undefined || computedGetAttOwners(value).length > 0) {
    return false;
  }
  // The child's conditions of before the deploy are not known here.
  if (hasIntrinsic(value, 'Fn::If')) return false;
  const reads = readsOf(value);
  if (reads.length === 0) return false;
  const before = await child.resolve(structuredClone(value)).catch(() => undefined);
  if (before === undefined || !isDeepStrictEqual(before, recorded)) return false;
  const verdicts = await Promise.all(
    reads.map(([inner, innerAttribute]) =>
      namesSameResource(
        {
          id: inner,
          attribute: innerAttribute,
          recorded: child.records[inner]?.attributes?.[innerAttribute],
        },
        child
      )
    )
  );
  return verdicts.every(Boolean);
}

function hasIntrinsic(value: unknown, name: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasIntrinsic(item, name));
  if (!isBag(value)) return false;
  return Object.entries(value).some(([key, item]) => key === name || hasIntrinsic(item, name));
}

function readsOf(value: unknown): Array<[id: string, attribute: string]> {
  return [...extractGetAttRefs(value)].flatMap(([id, attributes]) =>
    [...attributes].map((attribute): [string, string] => [id, attribute])
  );
}

function ownValue<T>(bag: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return bag !== undefined && Object.hasOwn(bag, key) ? bag[key] : undefined;
}

/** `inherited`: parameters the parent fills with a secret. */
export function readsNoEchoParameter(
  template: CloudFormationTemplate,
  value: unknown,
  inherited?: ReadonlySet<string>
): boolean {
  const seen = new Set<string>();
  const reads = (node: unknown): boolean =>
    readsOf(node).some(([id, attribute]) => {
      if (attribute === REF_READ) {
        return inherited?.has(id) === true || declaresNoEcho(ownValue(template.Parameters, id));
      }
      const key = readKey(id, attribute);
      if (seen.has(key)) return false;
      seen.add(key);
      return reads(ownValue(ownValue(template.Resources, id)?.Properties, attribute));
    });
  return reads(value);
}

function readsAny(keys: ReadonlySet<string>): (value: unknown) => boolean {
  return (value) =>
    computedGetAttOwners(value).some((id) => keys.has(id)) ||
    [...extractGetAttRefs(value)].some(([id, attributes]) =>
      [...attributes].some((attribute) => keys.has(readKey(id, attribute)))
    );
}

/** `judged`, taking `resolved` only where the template reads a moved value. */
function withMovedReads(
  template: unknown,
  judged: unknown,
  resolved: unknown,
  reads: (value: unknown) => boolean,
  settle: (judged: unknown, resolved: unknown, template: unknown) => unknown = (_, value) => value
): unknown {
  if (!reads(template)) return judged;
  if (!isIntrinsic(template)) {
    if (
      Array.isArray(template) &&
      Array.isArray(judged) &&
      Array.isArray(resolved) &&
      template.length === judged.length &&
      template.length === resolved.length
    ) {
      return template.map((item, i) => withMovedReads(item, judged[i], resolved[i], reads, settle));
    }
    if (isBag(template) && isBag(judged) && isBag(resolved)) {
      const keys = Object.keys(template);
      if (keys.every((key) => Object.hasOwn(judged, key) && Object.hasOwn(resolved, key))) {
        return {
          ...judged,
          ...Object.fromEntries(
            keys.map((key) => [
              key,
              withMovedReads(template[key], judged[key], resolved[key], reads, settle),
            ])
          ),
        };
      }
    }
  }
  return settle(judged, resolved, template);
}

function isBag(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The plan with each permission row judged by the value the deploy will write, and what is left
 * for the deploy to judge. For the `broadening` check only.
 */
export async function settleMovedGrants(
  input: MovedGrantsInput
): Promise<{ changes: ResourceChange[]; unjudged: Map<string, UnjudgedGrant[]> }> {
  const reads = new MovedReads(input);
  const unjudged = new Map<string, UnjudgedGrant[]>();
  const changes: ResourceChange[] = [];
  const stack: ChildStack = {
    template: input.template,
    records: input.records,
    resolve: (value) => input.resolve(value, input.records),
    child: input.child ?? (() => Promise.resolve(undefined)),
  };
  for (const change of input.changes.values()) {
    const rows = change.propertyChanges ?? [];
    if (
      change.changeType !== 'UPDATE' ||
      !rows.some((pc) => isScrutinizedProperty(change.resourceType, pc.path))
    ) {
      changes.push(change);
      continue;
    }
    const settledRows: PropertyChange[] = [];
    for (const pc of rows) {
      const template = change.desiredProperties?.[pc.path];
      if (
        !isScrutinizedProperty(change.resourceType, pc.path) ||
        pc.noEchoPromoted === true ||
        pc.unsettled === true ||
        pc.maskedExpressionChanged === true
      ) {
        settledRows.push(pc);
        continue;
      }
      const settled = await reads.settle(template);
      const before = isPropagated(pc) ? pc.oldValue : pc.newValue;
      const {
        inPlacePropagated: _inPlace,
        replacementPropagated: _replacement,
        newValueTemplate: _template,
        ...own
      } = pc;
      let judged = before;
      if (settled.hidden) {
        settledRows.push({ ...own, newValue: before, maskedExpressionChanged: true });
      } else if (settled.moved.size > 0 && settled.value !== undefined) {
        judged = withMovedReads(template, before, settled.value, readsAny(settled.moved));
        settledRows.push({ ...own, newValue: judged, newValueKnownAfterDeploy: true });
      } else {
        settledRows.push(pc);
      }
      const left = new Set(settled.unknown);
      if (settled.moved.size > 0 && settled.value === undefined && !settled.hidden) {
        for (const key of settled.moved) left.add(key);
      }
      if (left.size === 0) continue;
      const sameResource = new Set<string>();
      const onlyRenamed = new Set<string>();
      for (const [id, attribute] of readsOf(template)) {
        const key = readKey(id, attribute);
        const recorded = ownValue(input.records, id)?.attributes?.[attribute];
        if (left.has(key) && (await namesSameResource({ id, attribute, recorded }, stack))) {
          sameResource.add(key);
          if (attribute === REF_READ || (typeof recorded === 'string' && isNameLike(recorded)))
            onlyRenamed.add(key);
        }
      }
      const namesOwnResource = (value: unknown): boolean =>
        computedGetAttOwners(value).length === 0 &&
        readsOf(value).every(([id, attribute]) => {
          const key = readKey(id, attribute);
          return !left.has(key) || sameResource.has(key);
        });
      const open = unjudged.get(change.logicalId) ?? [];
      open.push({
        path: pc.path,
        template,
        judged,
        readsUnknown: readsAny(left),
        namesOwnResource,
        mayWiden: [...left].some((key) => !onlyRenamed.has(key)),
      });
      unjudged.set(change.logicalId, open);
    }
    changes.push({ ...change, propertyChanges: settledRows });
  }
  return { changes, unjudged };
}

/** The properties whose resolved values grant more than the plan judged. */
export function grantsBeyondPlan(
  resourceType: string,
  current: Readonly<Record<string, unknown>>,
  resolved: Readonly<Record<string, unknown>>,
  unjudged: readonly UnjudgedGrant[]
): string[] {
  return unjudged
    .filter(({ path, template, judged, readsUnknown, namesOwnResource }) => {
      const written = withMovedReads(
        template,
        judged,
        resolved[path],
        readsUnknown,
        (before, after, read) =>
          namesOwnResource(read) ? withoutRenamedResources(before, after) : after
      );
      if (isDeepStrictEqual(written, judged)) return false;
      const templateWith = (value: unknown) => ({
        Resources: {
          Grant: {
            Type: resourceType,
            Properties: structuredClone({ ...current, [path]: value }),
          },
        },
      });
      const after = templateWith(written);
      return [judged, current[path]].every(
        (before) => new SecurityChanges(templateWith(before), after).permissionsBroadened
      );
    })
    .map(({ path }) => path);
}

function withoutRenamedResources(judged: unknown, resolved: unknown): unknown {
  if (Array.isArray(judged) && Array.isArray(resolved) && judged.length === resolved.length) {
    return resolved.map((item, i) => withoutRenamedResources(judged[i], item));
  }
  if (isBag(judged) && isBag(resolved)) {
    return Object.fromEntries(
      Object.entries(resolved).map(([key, value]) => [
        key,
        Object.hasOwn(judged, key) ? withoutRenamedResources(judged[key], value) : value,
      ])
    );
  }
  return typeof judged === 'string' &&
    typeof resolved === 'string' &&
    namesResourceOfSameKind(judged, resolved)
    ? judged
    : resolved;
}

const PLAIN_NAME = /^[A-Za-z][\w+=,.@-]*$/;
const AWS_MINTED_ID = /^([a-z]+-)[0-9a-f]{8,17}$/;

function isNameLike(text: string): boolean {
  return AWS_MINTED_ID.test(text) || PLAIN_NAME.test(text) || arnShape(text) !== undefined;
}

/** A replaced resource's new id or ARN is the same grant, as in the AWS CDK CLI. */
export function namesResourceOfSameKind(before: string, after: string): boolean {
  if (before === after) return true;
  const mintedBefore = AWS_MINTED_ID.exec(before)?.[1];
  const mintedAfter = AWS_MINTED_ID.exec(after)?.[1];
  if (mintedBefore !== undefined || mintedAfter !== undefined) return mintedBefore === mintedAfter;
  if (PLAIN_NAME.test(before) && PLAIN_NAME.test(after)) return true;
  const a = arnShape(before);
  return a !== undefined && a === arnShape(after);
}

/** Services whose ARN starts with a name or an id, not with a resource type. */
const NAME_FIRST_ARNS: ReadonlySet<string> = new Set(['s3', 'execute-api']);

function arnShape(text: string): string | undefined {
  const arn = /^(arn:[^:]+:[^:]+:[^:]*:[^:]*):(.+)$/s.exec(text);
  if (arn === null) return undefined;
  const [, scope, resource] = arn as unknown as [string, string, string];
  const kind = NAME_FIRST_ARNS.has(scope.split(':')[2]!)
    ? ''
    : (/^[a-z-]+[/:]/.exec(resource)?.[0] ?? '');
  // Where the wildcards sit decides how much an ARN covers.
  return JSON.stringify([scope, kind, resource.slice(kind.length).replace(/[^*?/:]+/g, 'x')]);
}
