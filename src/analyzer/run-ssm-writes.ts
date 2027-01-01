/** Display only: nothing here may be persisted or sent. */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { boundParameterText, isSsmParameterType } from '../utils/parameter-types.js';
import {
  mentionsDynamicReference,
  mentionsMask,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import { dynamicReferenceTokens } from '../deployment/secret-redaction.js';
import type { SsmWrite, SsmWriteLookup } from '../deployment/intrinsic-resolver/previewed-ssm.js';
import { referencedLogicalIds } from './refactor-pairing.js';

const SSM_PARAMETER_TYPE = 'AWS::SSM::Parameter';
/** CDK's `crossRegionReferences`. */
const EXPORT_WRITER_TYPE = 'Custom::CrossRegionExportWriter';

/** A custom resource names no parameter cdkd can list, only paths it may write. */
interface CustomSsmWriter {
  readonly mayWrite: (path: string) => boolean;
  readonly writerStack: string;
}

export interface SsmWrites {
  readonly parameters: ReadonlyMap<string, SsmWrite>;
  readonly custom: readonly CustomSsmWriter[];
}

export const NO_SSM_WRITES: SsmWrites = { parameters: new Map(), custom: [] };

interface SsmTarget {
  readonly region: string | undefined;
  readonly account: string | undefined;
  readonly name: string;
  readonly selector: boolean;
}

function targetOf(path: string): SsmTarget {
  const arn = /^arn:[^:]*:ssm:([^:]*):([^:]*):parameter\/(.*)$/s.exec(path);
  const text = arn ? arn[3]! : path;
  const colon = text.indexOf(':');
  const bare = colon === -1 ? text : text.slice(0, colon);
  // An ARN drops the leading slash, and SSM takes `x` and `/x` as one parameter.
  return {
    region: arn?.[1],
    account: arn?.[2],
    name: bare.replace(/^\//, ''),
    selector: colon !== -1,
  };
}

function keyOf(region: string, name: string): string {
  return JSON.stringify([canonicalizeRegion(region), targetOf(name).name]);
}

/** Later writes win, but a removal never hides a value another stack of the run writes. */
export function mergeSsmWrites(all: Iterable<SsmWrites>): SsmWrites {
  const parameters = new Map<string, SsmWrite>();
  const custom: CustomSsmWriter[] = [];
  for (const writes of all) {
    for (const [key, write] of writes.parameters) {
      const held = parameters.get(key);
      if (write.kind === 'removed' && held !== undefined && held.kind !== 'removed') continue;
      parameters.set(key, write);
    }
    custom.push(...writes.custom);
  }
  return { parameters, custom };
}

export interface SsmReader {
  readonly region: string;
  /** The reader's account, which every write in its scope shares. */
  readonly account: string | undefined;
  /** Whether the reader's own stack may write the path before a resource reads it. */
  readonly mayWriteItself?: (path: string) => boolean;
}

export function isAccountId(account: string | undefined): account is string {
  return account !== undefined && /^\d{12}$/.test(account);
}

export function ssmWriteLookup(reader: SsmReader, writes: SsmWrites): SsmWriteLookup | undefined {
  if (writes.parameters.size === 0 && writes.custom.length === 0) return undefined;
  const find = (path: string, target: SsmTarget): SsmWrite | undefined => {
    const written = writes.parameters.get(keyOf(target.region ?? reader.region, target.name));
    if (written !== undefined && written.kind !== 'removed') return written;
    const writer = writes.custom.find(({ mayWrite }) => mayWrite(path));
    return writer ? { kind: 'unknown', writerStack: writer.writerStack } : written;
  };
  return (path, boundBeforeDeploy = false) => {
    const target = targetOf(path);
    // A version or label keeps naming the value it named before the write.
    if (target.selector) return undefined;
    const sameAccount = target.account === undefined || target.account === reader.account;
    if (!sameAccount && isAccountId(reader.account)) return undefined;
    const write = find(path, target);
    if (write === undefined) return undefined;
    // The ARN may name another account's parameter, so neither value can be trusted.
    if (!sameAccount) return { kind: 'unknown', writerStack: write.writerStack };
    if (write.kind === 'removed' && !boundBeforeDeploy && reader.mayWriteItself?.(path)) {
      return undefined;
    }
    return write;
  };
}

export interface PlannedSsmWritesInput {
  stackName: string;
  region: string;
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  resources: Readonly<Record<string, ResourceState>>;
  resolve: (value: unknown) => Promise<unknown>;
  /** Whether only the deploy knows what this template value resolves to. */
  readsUnknown: (value: unknown) => boolean;
  holdsSecret: (text: string) => boolean;
  /** The logical ids the deploy may leave without a resource. */
  gated: ReadonlySet<string>;
  mayWriteFrom: (template: CloudFormationTemplate) => (path: string) => boolean;
}

/** The writes of each changed resource, by logical ID. */
export async function plannedSsmWrites(
  input: PlannedSsmWritesInput
): Promise<Map<string, SsmWrites>> {
  const planned = new Map<string, SsmWrites>();
  for (const [logicalId, change] of input.changes) {
    if (change.changeType === 'NO_CHANGE') continue;
    if (change.resourceType === SSM_PARAMETER_TYPE) {
      const parameters = await parameterWrites(input, logicalId, change);
      if (parameters.size > 0) planned.set(logicalId, { parameters, custom: [] });
    } else if (change.resourceType === EXPORT_WRITER_TYPE) {
      const parameters = await exportWriterWrites(input, logicalId, change);
      if (parameters.size > 0) planned.set(logicalId, { parameters, custom: [] });
    } else if (isCustomResource(change.resourceType) && runsHandler(change)) {
      const row = input.template.Resources?.[logicalId];
      if (row === undefined || onlyReadsSsm(row)) continue;
      const mayWrite = input.mayWriteFrom({ Resources: { [logicalId]: row } });
      planned.set(logicalId, {
        parameters: new Map(),
        custom: [{ mayWrite, writerStack: input.stackName }],
      });
    }
  }
  for (const id of input.gated) {
    const writes = planned.get(id);
    if (writes === undefined) continue;
    const parameters = new Map<string, SsmWrite>();
    for (const [key, { writerStack }] of writes.parameters) {
      parameters.set(key, { kind: 'unknown', writerStack });
    }
    planned.set(id, { ...writes, parameters });
  }
  return planned;
}

interface WriterProps {
  readonly region?: unknown;
  readonly exports?: unknown;
}

/** CDK's handler puts only the names its last run did not have, and deletes the dropped ones. */
async function exportWriterWrites(
  input: PlannedSsmWritesInput,
  logicalId: string,
  change: ResourceChange
): Promise<Map<string, SsmWrite>> {
  const writes = new Map<string, SsmWrite>();
  const { stackName: writerStack } = input;
  const record = Object.hasOwn(input.resources, logicalId) ? input.resources[logicalId] : undefined;
  const propsOf = (properties: Record<string, unknown> | undefined): WriterProps =>
    (properties?.['WriterProps'] ?? {}) as WriterProps;
  const before = propsOf(record?.properties);
  const after =
    change.changeType === 'DELETE'
      ? {}
      : propsOf(input.template.Resources?.[logicalId]?.Properties);
  const namesOf = ({ exports }: WriterProps): string[] =>
    exports !== null && typeof exports === 'object' ? Object.keys(exports) : [];
  const region = [after.region, before.region].find((r) => typeof r === 'string');
  if (typeof region !== 'string') return writes;
  const kept = new Set(namesOf(before));
  const wanted = new Set(namesOf(after));
  for (const name of kept) {
    if (!wanted.has(name)) writes.set(keyOf(region, name), { kind: 'removed', writerStack });
  }
  for (const name of wanted) {
    if (kept.has(name)) continue;
    const raw = (after.exports as Record<string, unknown>)[name];
    writes.set(keyOf(region, name), await previewedWrite(input, raw, 'String'));
  }
  return writes;
}

/** The value as the reader may be shown it: known only when it is proven public. */
async function previewedWrite(
  input: PlannedSsmWritesInput,
  raw: unknown,
  type: unknown
): Promise<SsmWrite> {
  const writerStack = input.stackName;
  const value = await resolved(input, raw);
  const known =
    (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') &&
    (type === 'String' || type === 'StringList') &&
    !mentionsMask(value) &&
    !mentionsDynamicReference(String(value)) &&
    !input.holdsSecret(String(value)) &&
    !input.readsUnknown(raw);
  return known
    ? { kind: 'known', value: String(value), writerStack }
    : { kind: 'unknown', writerStack };
}

function resolved(input: PlannedSsmWritesInput, raw: unknown): Promise<unknown> {
  return raw === undefined || typeof raw === 'number' || typeof raw === 'boolean'
    ? Promise.resolve(raw)
    : input.resolve(structuredClone(raw)).catch(() => undefined);
}

function isCustomResource(type: string): boolean {
  return type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';
}

function runsHandler(change: ResourceChange): boolean {
  return (
    change.changeType === 'CREATE' ||
    (change.changeType === 'UPDATE' && (change.propertyChanges?.length ?? 0) > 0)
  );
}

function onlyReadsSsm(row: unknown): boolean {
  const text = JSON.stringify(row) ?? '';
  return /getParameter/i.test(text) && !/putParameter/i.test(text);
}

async function parameterWrites(
  input: PlannedSsmWritesInput,
  logicalId: string,
  change: ResourceChange
): Promise<Map<string, SsmWrite>> {
  const { region, stackName: writerStack } = input;
  const writes = new Map<string, SsmWrite>();
  const record = Object.hasOwn(input.resources, logicalId) ? input.resources[logicalId] : undefined;
  const oldName =
    record?.resourceType === SSM_PARAMETER_TYPE && typeof record.physicalId === 'string'
      ? record.physicalId
      : undefined;
  if (change.changeType === 'DELETE') {
    if (oldName !== undefined && !(record?.deletionPolicy ?? '').startsWith('Retain')) {
      writes.set(keyOf(region, oldName), { kind: 'removed', writerStack });
    }
    return writes;
  }
  const row = input.template.Resources?.[logicalId];
  const desired = (key: string): Promise<unknown> => resolved(input, row?.Properties?.[key]);
  const name = (await desired('Name')) ?? (change.changeType === 'UPDATE' ? oldName : undefined);
  if (typeof name !== 'string' || input.readsUnknown(row?.Properties?.['Name'])) {
    // The write may leave either path, or give it a new value.
    for (const path of [oldName, name]) {
      if (typeof path === 'string') {
        writes.set(keyOf(region, path), { kind: 'unknown', writerStack });
      }
    }
    return writes;
  }
  const renamed = oldName !== undefined && keyOf(region, oldName) !== keyOf(region, name);
  const policy: unknown = row?.UpdateReplacePolicy;
  if (renamed && !(typeof policy === 'string' && policy.startsWith('Retain'))) {
    // An intrinsic is still here when only the deploy knows its value.
    const kind = typeof policy === 'object' && policy !== null ? 'unknown' : 'removed';
    writes.set(keyOf(region, oldName), { kind, writerStack });
  }
  const rewritten =
    change.changeType === 'CREATE' ||
    renamed ||
    (change.propertyChanges ?? []).some(({ path }) => path === 'Value' || path === 'Type');
  if (!rewritten) return writes;
  writes.set(
    keyOf(region, name),
    await previewedWrite(input, row?.Properties?.['Value'], await desired('Type'))
  );
  return writes;
}

/** The writes as a stack of `reader` sees them: another account's parameter is another parameter. */
export function ssmWritesAcross(
  writes: SsmWrites,
  writer: string | undefined,
  reader: string | undefined
): SsmWrites {
  if (writer === reader || (!isAccountId(writer) && !isAccountId(reader))) return writes;
  if (isAccountId(writer) && isAccountId(reader)) return NO_SSM_WRITES;
  // Only one account is known, so the two may differ: trust neither value.
  return {
    parameters: new Map(
      [...writes.parameters].map(([key, { writerStack }]) => [
        key,
        { kind: 'unknown', writerStack },
      ])
    ),
    custom: writes.custom,
  };
}

/** The template's SSM parameters and custom resources: what can write a path. */
export function ssmWritersOf(template: CloudFormationTemplate): CloudFormationTemplate {
  return {
    Resources: Object.fromEntries(
      Object.entries(template.Resources ?? {}).filter(
        ([, row]) =>
          row?.Type === SSM_PARAMETER_TYPE ||
          (isCustomResource(String(row?.Type)) && !onlyReadsSsm(row))
      )
    ),
  };
}

/** A template's own removals run after every nested stack, so a nested reader still finds them. */
export function withoutSsmRemovals(
  writes: SsmWrites,
  of: (path: string) => boolean = () => true
): SsmWrites {
  const dropped = (key: string): boolean => {
    const [, name] = JSON.parse(key) as [string, string];
    return of(name) || of(`/${name}`);
  };
  return {
    parameters: new Map(
      [...writes.parameters].filter(([key, write]) => write.kind !== 'removed' || !dropped(key))
    ),
    custom: writes.custom,
  };
}

/** Every resource the deploy finishes before it starts this one. */
export function precedingLogicalIds(
  template: CloudFormationTemplate,
  logicalId: string
): Set<string> {
  const found = new Set<string>();
  const pending = [logicalId];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const id of referencedLogicalIds(template, next)) {
      if (found.has(id) || id === logicalId) continue;
      found.add(id);
      pending.push(id);
    }
  }
  return found;
}

/** The template parameters whose SSM value, at the supplied key or else the Default, this run writes. */
export function ssmFedParameters(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, unknown>> | undefined,
  lookup: SsmWriteLookup | undefined
): { previewed: Set<string>; unknown: Set<string> } {
  const previewed = new Set<string>();
  const unknown = new Set<string>();
  if (lookup === undefined) return { previewed, unknown };
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const { Type: type, Default: declared } = (definition ?? {}) as unknown as Record<
      string,
      unknown
    >;
    if (!isSsmParameterType(type)) continue;
    const path = supplied && Object.hasOwn(supplied, name) ? supplied[name] : declared;
    if (typeof path !== 'string') continue;
    const write = lookup(boundParameterText(path), true);
    if (write === undefined) continue;
    previewed.add(name);
    if (write.kind === 'unknown') unknown.add(name);
  }
  return { previewed, unknown };
}

/** Whether a template value holds an `ssm` reference to a parameter this run writes. */
export function readsWrittenSsm(
  value: unknown,
  lookup: SsmWriteLookup | undefined,
  matches: (write: SsmWrite) => boolean = () => true
): boolean {
  if (lookup === undefined) return false;
  const text = JSON.stringify(joinedLiterals(value)) ?? '';
  const opening = '{{resolve:ssm:';
  const paths = dynamicReferenceTokens(text)
    .filter((token) => token.startsWith(opening) && !/["$]/.test(token))
    .map((token) => token.slice(opening.length, -2));
  // A name with a computed part is known only once resolved.
  if (text.split(opening).length - 1 > paths.length) return true;
  return paths.some((path) => {
    const write = lookup(path);
    return write !== undefined && matches(write);
  });
}

/** The value with each `Fn::Join` or `Fn::Sub` of literals alone replaced by its text. */
function joinedLiterals(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(joinedLiterals);
  const { 'Fn::Join': join, 'Fn::Sub': sub } = value as Record<string, unknown>;
  if (typeof sub === 'string') return sub;
  if (Array.isArray(join) && typeof join[0] === 'string' && Array.isArray(join[1])) {
    const parts = join[1].map(joinedLiterals);
    if (parts.every((part) => typeof part === 'string')) return parts.join(join[0]);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, member]) => [key, joinedLiterals(member)])
  );
}

export function holdsUnknownSsmWrite(writes: SsmWrites): boolean {
  return (
    writes.custom.length > 0 || [...writes.parameters.values()].some((w) => w.kind !== 'known')
  );
}
