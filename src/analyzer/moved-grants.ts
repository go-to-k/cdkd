import { isDeepStrictEqual } from 'node:util';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import type { ChildTemplateLoader } from '../deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { computedGetAttOwners, extractGetAttRefs } from './diff-calculator/in-place-promotion.js';
import { REF_READ } from './diff-calculator/shared.js';
import { isScrutinizedProperty, SecurityChanges } from './security-changes.js';

type Records = Readonly<Record<string, ResourceState>>;

/** What one deploy makes of a value another resource of the stack reads. */
export type SettledRead =
  | { kind: 'unmoved' }
  | { kind: 'known'; value: unknown }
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
}

export interface MovedGrantsInput {
  readonly changes: ReadonlyMap<string, ResourceChange>;
  readonly records: Records;
  readonly template: CloudFormationTemplate;
  readonly resolve: (value: unknown, records: Records) => Promise<unknown>;
  readonly nestedOutput?: SettledNestedOutput;
  readonly childTemplate?: ChildTemplateLoader | undefined;
  /** Whether a value reads an input of this stack that only its parent's deploy settles. */
  readonly readsUnknownInput?: ((value: unknown) => boolean) | undefined;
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
        const record = overlay[id]!;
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
        : await this.input.resolve(structuredClone(raw), overlay).catch(() => undefined);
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
    const change = changes.get(id);
    const record = Object.hasOwn(records, id) ? records[id] : undefined;
    if (change?.changeType !== 'UPDATE' || record === undefined) return { kind: 'unmoved' };
    if (change.resourceType === NESTED_STACK_TYPE) {
      if (!attribute.startsWith(OUTPUT_PREFIX)) return { kind: 'unmoved' };
      const read = await nestedOutput?.(id, attribute.slice(OUTPUT_PREFIX.length));
      if (read === undefined) return { kind: 'unknown' };
      return comparedWith(read, record.attributes?.[attribute]);
    }
    if (isCustomResource(change.resourceType)) return { kind: 'unknown' };
    // A new physical id names the same resource to a reader, so it moves no permission.
    if (attribute === REF_READ) return { kind: 'unmoved' };
    const rows = change.propertyChanges ?? [];
    const row = rows.find((pc) => pc.path === attribute);
    if (row === undefined) {
      return rows.some((pc) => pc.requiresReplacement) ? { kind: 'unmoved' } : { kind: 'unknown' };
    }
    if (row.noEchoPromoted === true || row.unsettled === true) return { kind: 'unmoved' };
    const recorded = record.properties?.[attribute];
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
    return comparedWith(read, recorded);
  }

  /** What this deploy makes of a template value; `unchanged` answers one no moved read feeds. */
  async valueOf(
    raw: unknown,
    unchanged: () => Promise<unknown>,
    within: ReadonlySet<string> = new Set()
  ): Promise<SettledRead> {
    const settled = await this.settleWithin(raw, within);
    if (settled.unknown.size > 0 || this.input.readsUnknownInput?.(raw) === true) {
      return { kind: 'unknown' };
    }
    if (settled.hidden) return { kind: 'hidden' };
    const value = settled.moved.size > 0 ? settled.value : await unchanged();
    return holdsUnresolved(value) ? { kind: 'unknown' } : { kind: 'known', value };
  }
}

function readKey(id: string, attribute: string): string {
  return JSON.stringify([id, attribute]);
}

function comparedWith(read: SettledRead, recorded: unknown): SettledRead {
  if (read.kind !== 'known') return read;
  if (isDeepStrictEqual(read.value, recorded)) return { kind: 'unmoved' };
  return isHidden(read.value) ? { kind: 'hidden' } : read;
}

/** Whether every read names a resource, by its id or by an attribute it does not declare. */
function namesOnlyResources(
  template: CloudFormationTemplate,
  value: unknown,
  childTemplate: ChildTemplateLoader | undefined
): boolean {
  const reads = [...extractGetAttRefs(value)];
  if (reads.length === 0 || computedGetAttOwners(value).length > 0) return false;
  return reads.every(([id, attributes]) => {
    const resource = ownValue(template.Resources, id);
    if (resource === undefined || isCustomResource(resource.Type)) return false;
    return [...attributes].every((attribute) => {
      if (attribute === REF_READ) return true;
      if (resource.Type !== NESTED_STACK_TYPE) {
        return ownValue(resource.Properties, attribute) === undefined;
      }
      const child = childTemplate?.(id);
      const output = ownValue(child?.template.Outputs, attribute.slice(OUTPUT_PREFIX.length));
      return (
        child !== undefined &&
        output !== undefined &&
        namesOnlyResources(child.template, output.Value, child.childTemplate)
      );
    });
  });
}

function ownValue<T>(bag: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return bag !== undefined && Object.hasOwn(bag, key) ? bag[key] : undefined;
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
      const open = unjudged.get(change.logicalId) ?? [];
      open.push({
        path: pc.path,
        template,
        judged,
        readsUnknown: readsAny(left),
        namesOwnResource: (value) => namesOnlyResources(input.template, value, input.childTemplate),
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
      return new SecurityChanges(templateWith(judged), templateWith(written)).permissionsBroadened;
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

const AWS_MINTED_ID = /^([a-z]+-)[0-9a-f]{8,17}$/;

/** A replaced resource's new id or ARN is the same grant, as in the AWS CDK CLI. */
export function namesResourceOfSameKind(before: string, after: string): boolean {
  if (before === after) return true;
  const mintedBefore = AWS_MINTED_ID.exec(before)?.[1];
  if (mintedBefore !== undefined) return mintedBefore === AWS_MINTED_ID.exec(after)?.[1];
  const a = arnShape(before);
  return a !== undefined && a === arnShape(after);
}

function arnShape(text: string): string | undefined {
  const arn = /^(arn:[^:]+:[^:]+:[^:]*:[^:]*):(.+)$/s.exec(text);
  if (arn === null) return undefined;
  const [, scope, resource] = arn as unknown as [string, string, string];
  // An S3 ARN starts with the bucket name, not with a resource type.
  const kind = scope.split(':')[2] === 's3' ? '' : (/^[a-z-]+[/:]/.exec(resource)?.[0] ?? '');
  // Where the wildcards sit decides how much an ARN covers.
  return JSON.stringify([scope, kind, resource.slice(kind.length).replace(/[^*?/:]+/g, 'x')]);
}
