import { dispatchedIntrinsicKeyOf } from './secret-redaction/dispatched-intrinsic.js';
import { updateReplacesForCertain } from '../analyzer/replacement-certainty.js';
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import {
  cachedCreateOnlyPropertyPaths,
  getCreateOnlyPropertyPaths,
} from '../provisioning/create-only-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { isRunAgainKey, secretResendOf } from './secret-resends.js';
import { isOwedRow } from './owed-public-parts.js';
import { displayIdent } from '../utils/display-safe.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
} from './masked-property-fingerprints.js';
import { holdsMaskLeaf, mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { containsCreateOnlyCredential } from './secret-redaction/create-only-credential-copies.js';
import type { RedactedAttributeRead } from './intrinsic-resolver/context/refusals.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { eachAttributeRead } from './nested-output-reads.js';

export interface CreateOnlyCredentialRead {
  consumer: string;
  producer: string;
  producerType: string;
  attribute: string;
  property: string;
}

export interface CreateOnlyCredentialFindings {
  unavailable: CreateOnlyCredentialRead[];
  identity: CreateOnlyCredentialRead[];
  /**
   * Reader UPDATEs allowed without the credential: the property is proven unchanged and the route
   * never sends it.
   */
  unsentUpdates: Map<string, ReadonlySet<string>>;
}

const UNSENT_WHEN_UNCHANGED: Readonly<Record<string, string>> = {
  // `changedSecretValue` omits an unchanged `SecretString`, and `UpdateSecret` merges.
  'AWS::SecretsManager::Secret': 'SecretString',
};

/**
 * A ceiling ("may") replacement doesn't count as recreating the producer; `***` == `***` is not
 * proof that a property is unchanged.
 */
export async function findCreateOnlyCredentialReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  resources: Readonly<Record<string, ResourceState>>;
  template: CloudFormationTemplate;
  recreateTargets?: ReadonlySet<string> | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  parameters?: Readonly<Record<string, unknown>> | undefined;
  routesToSdk?: ((consumer: string) => boolean) | undefined;
  createOnlyPaths?: (resourceType: string) => Promise<ReadonlyArray<readonly string[]>>;
}): Promise<CreateOnlyCredentialFindings> {
  const findings: CreateOnlyCredentialFindings = {
    unavailable: [],
    identity: [],
    unsentUpdates: new Map(),
  };
  const definitions = input.template.Resources ?? {};
  const credentialsOf = (logicalId: string): readonly string[] => {
    const type =
      (Object.hasOwn(definitions, logicalId) ? definitions[logicalId]?.Type : undefined) ??
      (Object.hasOwn(input.resources, logicalId)
        ? input.resources[logicalId]?.resourceType
        : undefined);
    return createOnlyCredentialAttributesOf(type);
  };
  if (
    !Object.keys(definitions).some((id) => credentialsOf(id).length > 0) &&
    !Object.keys(input.resources).some((id) => credentialsOf(id).length > 0)
  ) {
    return findings;
  }
  const pathsOf = input.createOnlyPaths ?? defaultCreateOnlyPaths;
  for (const [consumer, change] of input.changes) {
    const recreated = input.recreateTargets?.has(consumer) === true;
    if (
      change.changeType !== 'CREATE' &&
      change.changeType !== 'UPDATE' &&
      !(recreated && change.changeType === 'NO_CHANGE')
    ) {
      continue;
    }
    const definition = Object.hasOwn(definitions, consumer) ? definitions[consumer] : undefined;
    if (definition === undefined) continue;
    const sites = credentialReadSites(definition.Properties, {
      conditions: input.conditions,
      parameters: input.parameters,
      credentialsOf,
    });
    if (sites.length === 0) continue;
    const readOf = (site: CredentialReadSite): CreateOnlyCredentialRead => ({
      consumer,
      producer: site.producer,
      producerType: producerTypeOf(site.producer, definitions, input.resources),
      attribute: site.attribute,
      property: site.path[0] ?? '',
    });

    const createOnly = await pathsOf(change.resourceType);
    for (const site of sites) {
      if (createOnly.some((path) => pathsOverlap(path, site.path))) {
        pushOnce(findings.identity, readOf(site));
      }
    }

    const masked = sites.filter((site) => producerHoldsOnlyMask(site, input));
    if (masked.length === 0) continue;
    const record = Object.hasOwn(input.resources, consumer) ? input.resources[consumer] : undefined;
    const unsentKey = UNSENT_WHEN_UNCHANGED[change.resourceType];
    // Nothing but a mark asks to send these: the update leaves them and warns.
    const own =
      recreated || record === undefined ? change : withoutOwedRows(change, record, definition);
    if (own !== change && own.propertyChanges?.length === 0) continue;
    const allowed =
      change.changeType === 'UPDATE' &&
      !recreated &&
      record !== undefined &&
      unsentKey !== undefined &&
      readerUpdateLeavesUnsent({
        consumer,
        change: own,
        record,
        unsentKey,
        templateValue: isPlainRecord(definition.Properties)
          ? definition.Properties[unsentKey]
          : undefined,
        sites,
        masked,
        routesToSdk: input.routesToSdk,
      });
    if (allowed) {
      findings.unsentUpdates.set(consumer, new Set([unsentKey]));
      continue;
    }
    for (const site of masked) pushOnce(findings.unavailable, readOf(site));
  }
  return findings;
}

function withoutOwedRows(
  change: ResourceChange,
  record: ResourceState,
  definition: { Properties?: Record<string, unknown> }
): ResourceChange {
  if (change.changeType !== 'UPDATE' || change.providerReplacement !== undefined) return change;
  const rows = change.propertyChanges ?? [];
  const left = rows.filter(
    (pc) =>
      !isOwedOnly(pc, record, definition.Properties) &&
      !(pc.unsettled === true && isRunAgainKey(record.resourceType, pc.path))
  );
  return left.length === rows.length ? change : { ...change, propertyChanges: left };
}

/** Whether only a mark says that `pc` may have to be sent: all else in it is the recorded value. */
export function isOwedOnly(
  pc: PropertyChange,
  record: ResourceState,
  properties: Readonly<Record<string, unknown>> | undefined
): boolean {
  return (
    isOwedRow(pc) &&
    !pc.requiresReplacement &&
    mentionsMask(pc.oldValue) &&
    secretResendOf(record, pc.path) !== undefined &&
    maskedPropertyFingerprintsOf(record).get(pc.path) ===
      maskedPropertyFingerprint(properties?.[pc.path])
  );
}

async function defaultCreateOnlyPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]>> {
  return (
    (await cachedCreateOnlyPropertyPaths(resourceType)) ?? getCreateOnlyPropertyPaths(resourceType)
  );
}

function producerTypeOf(
  producer: string,
  definitions: NonNullable<CloudFormationTemplate['Resources']>,
  resources: Readonly<Record<string, ResourceState>>
): string {
  return (
    (Object.hasOwn(definitions, producer) ? definitions[producer]?.Type : undefined) ??
    (Object.hasOwn(resources, producer) ? resources[producer]?.resourceType : undefined) ??
    ''
  );
}

function pushOnce(list: CreateOnlyCredentialRead[], read: CreateOnlyCredentialRead): void {
  if (
    list.some(
      (r) =>
        r.consumer === read.consumer &&
        r.producer === read.producer &&
        r.attribute === read.attribute &&
        r.property === read.property
    )
  ) {
    return;
  }
  list.push(read);
}

function producerHoldsOnlyMask(
  site: CredentialReadSite,
  input: {
    changes: ReadonlyMap<string, ResourceChange>;
    resources: Readonly<Record<string, ResourceState>>;
    recreateTargets?: ReadonlySet<string> | undefined;
  }
): boolean {
  const record = Object.hasOwn(input.resources, site.producer)
    ? input.resources[site.producer]
    : undefined;
  if (record === undefined) return false;
  if (createOnlyCredentialAttributesOf(record.resourceType).length === 0) return false;
  const producerChange = input.changes.get(site.producer);
  if (producerChange?.changeType === 'CREATE') return false;
  if (input.recreateTargets?.has(site.producer) === true) return false;
  if (updateReplacesForCertain(producerChange, record.resourceType)) return false;
  const recorded = record.attributes?.[site.attribute];
  return recorded === undefined || holdsMaskLeaf(recorded);
}

function readerUpdateLeavesUnsent(args: {
  consumer: string;
  change: ResourceChange;
  record: ResourceState;
  unsentKey: string;
  templateValue: unknown;
  sites: readonly CredentialReadSite[];
  masked: readonly CredentialReadSite[];
  routesToSdk: ((consumer: string) => boolean) | undefined;
}): boolean {
  const { change, record, unsentKey } = args;
  if (record.resourceType !== change.resourceType) return false;
  if (record.provisionedBy === 'cc-api') return false;
  if (args.routesToSdk?.(args.consumer) !== true) return false;
  if (change.providerReplacement !== undefined) return false;
  const rows = change.propertyChanges ?? [];
  if (rows.some((pc) => pc.requiresReplacement)) return false;
  if (args.masked.some((site) => site.path[0] !== unsentKey)) return false;
  // Only the WHOLE value may be left unsent: a value built around the mask compares as changed and
  // is refused mid-deploy.
  if (!isWholeCredentialRead(args.templateValue, args.masked)) return false;
  if (args.sites.some((site) => site.path[0] === unsentKey && !args.masked.includes(site))) {
    return false;
  }
  if (rows.some((pc) => topLevelKeyOf(pc.path) === unsentKey)) return false;
  const recorded = record.properties?.[unsentKey];
  if (recorded === undefined || !holdsMaskLeaf(recorded)) return false;
  return (
    maskedPropertyFingerprintsOf(record).has(unsentKey) &&
    maskedPropertyInputFingerprintsOf(record).has(unsentKey)
  );
}

function isWholeCredentialRead(value: unknown, masked: readonly CredentialReadSite[]): boolean {
  if (!isPlainRecord(value) || Object.keys(value).length !== 1) return false;
  const read = getAttOperand(value['Fn::GetAtt'], undefined);
  return (
    read !== undefined &&
    read.attribute !== undefined &&
    masked.some((site) => site.producer === read.producer && site.attribute === read.attribute)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function topLevelKeyOf(path: string): string {
  const cut = path.search(/[.[]/);
  return cut < 0 ? path : path.slice(0, cut);
}

function pathsOverlap(createOnly: readonly string[], read: readonly string[]): boolean {
  const n = Math.min(createOnly.length, read.length);
  if (n === 0) return false;
  for (let i = 0; i < n; i++) {
    const a = createOnly[i]!;
    const b = read[i]!;
    if (a === '*' || b === '*' || a === b) continue;
    return false;
  }
  return true;
}

export function renderCreateOnlyCredentialReads(
  reads: readonly CreateOnlyCredentialRead[]
): string {
  const lines = reads.map(
    (read) =>
      `  - ${displayIdent(read.consumer)} reads ${displayIdent(read.producer)}.${read.attribute} (${read.producerType})`
  );
  return (
    `Cannot create, replace or update a resource that needs a credential AWS returns ` +
    `only when it is created:\n${lines.join('\n')}\n` +
    `cdkd keeps that value out of state, so after the deploy that created the credential ` +
    `it cannot supply it again. Only an update of an AWS::SecretsManager::Secret whose ` +
    `SecretString is exactly that credential and stays unchanged (changing its Description ` +
    `or Tags, for example) can go ahead without it. Create a new credential in the same ` +
    `deploy instead: for an ` +
    `AWS::IAM::AccessKey, change its Serial property (for example, increment it). The old ` +
    `key is then deleted, so everything that uses it must switch to the new one.`
  );
}

export function renderCredentialIdentityReads(reads: readonly CreateOnlyCredentialRead[]): string {
  const lines = reads.map(
    (read) =>
      `  - ${displayIdent(read.consumer)}.${displayIdent(read.property)} reads ${displayIdent(read.producer)}.${read.attribute} (${read.producerType})`
  );
  return (
    `Cannot create or update a resource whose create-only property is built from a ` +
    `credential AWS returns only when it is created:\n${lines.join('\n')}\n` +
    `A create-only property identifies the resource (it becomes part of its physical id ` +
    `or ARN), and cdkd keeps that credential out of state, so the resource could no ` +
    `longer be addressed or deleted. Do not name a resource from the secret: use a fixed ` +
    `value, or one built from the key's Ref (its access key id).`
  );
}

/** Weakly keyed by engine so a run holds nothing afterwards. */
const unsentApprovals = new WeakMap<
  object,
  Map<string, ReadonlyMap<string, ReadonlySet<string>>>
>();

export function recordUnsentCredentialUpdates(
  engine: object,
  stackName: string,
  approvals: ReadonlyMap<string, ReadonlySet<string>>
): void {
  let byStack = unsentApprovals.get(engine);
  if (byStack === undefined) {
    byStack = new Map();
    unsentApprovals.set(engine, byStack);
  }
  byStack.set(stackName, approvals);
}

export function unsentCredentialKeysOf(
  engine: object,
  stackName: string,
  logicalId: string
): ReadonlySet<string> | undefined {
  return unsentApprovals.get(engine)?.get(stackName)?.get(logicalId);
}

interface CredentialReadSite {
  producer: string;
  attribute: string;
  /** `*` stands for an array index; `path[0]` is the top-level property. */
  path: string[];
}

/** An unresolvable attribute name counts as reading every credential of the producer. */
export function credentialReadSites(
  properties: unknown,
  ctx: {
    conditions: Readonly<Record<string, boolean>> | undefined;
    parameters: Readonly<Record<string, unknown>> | undefined;
    credentialsOf: (logicalId: string) => readonly string[];
  }
): CredentialReadSite[] {
  const out: CredentialReadSite[] = [];
  const add = (producer: string, attribute: string | undefined, path: string[]): void => {
    const credentials = ctx.credentialsOf(producer);
    if (credentials.length === 0) return;
    for (const name of attribute === undefined ? credentials : [attribute]) {
      if (!credentials.includes(name)) continue;
      if (
        out.some(
          (s) =>
            s.producer === producer &&
            s.attribute === name &&
            s.path.length === path.length &&
            s.path.every((segment, i) => segment === path[i])
        )
      ) {
        continue;
      }
      out.push({ producer, attribute: name, path });
    }
  };
  const walk = (value: unknown, path: string[], plain: boolean): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, plain ? [...path, '*'] : path, plain));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    // The resolver's dispatch rule: a multi-key object is an intrinsic too.
    const name = dispatchedIntrinsicKeyOf(value);
    if (name !== undefined) {
      const operand = (value as Record<string, unknown>)[name];
      if (name === 'Fn::If') {
        walkIf(operand, ctx.conditions, (branch) => walk(branch, path, false));
        return;
      }
      if (name === 'Fn::GetAtt') {
        const read = getAttOperand(operand, ctx.parameters);
        if (read !== undefined) add(read.producer, read.attribute, path);
        return;
      }
      if (name === 'Fn::Sub') {
        for (const [producer, attribute] of subPlaceholderReads(operand)) {
          add(producer, attribute, path);
        }
        if (Array.isArray(operand)) walkSubVariables(operand[1], (v) => walk(v, path, false));
        return;
      }
      if (name === 'Ref' || name.startsWith('Fn::')) {
        walk(operand, path, false);
        return;
      }
    }
    for (const [key, child] of entries) walk(child, plain ? [...path, key] : path, plain);
  };
  if (properties !== null && typeof properties === 'object' && !Array.isArray(properties)) {
    for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
      walk(child, [key], true);
    }
  }
  return out;
}

function walkIf(
  operand: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  visit: (branch: unknown) => void
): void {
  if (!Array.isArray(operand) || operand.length !== 3) {
    visit(operand);
    return;
  }
  const [condition, whenTrue, whenFalse] = operand as [unknown, unknown, unknown];
  if (
    typeof condition === 'string' &&
    conditions !== undefined &&
    Object.hasOwn(conditions, condition)
  ) {
    visit(conditions[condition] ? whenTrue : whenFalse);
    return;
  }
  visit(whenTrue);
  visit(whenFalse);
}

function getAttOperand(
  operand: unknown,
  parameters: Readonly<Record<string, unknown>> | undefined
): { producer: string; attribute: string | undefined } | undefined {
  if (typeof operand === 'string') {
    const read = dottedRead(operand);
    return read && { producer: read[0], attribute: read[1] };
  }
  if (!Array.isArray(operand) || operand.length !== 2 || typeof operand[0] !== 'string') {
    return undefined;
  }
  const attribute = operand[1] as unknown;
  if (typeof attribute === 'string') return { producer: operand[0], attribute };
  const ref =
    attribute !== null &&
    typeof attribute === 'object' &&
    dispatchedIntrinsicKeyOf(attribute) === 'Ref'
      ? (attribute as Record<string, unknown>)['Ref']
      : undefined;
  if (typeof ref === 'string' && parameters !== undefined && Object.hasOwn(parameters, ref)) {
    const bound = parameters[ref];
    if (typeof bound === 'string') return { producer: operand[0], attribute: bound };
  }
  return { producer: operand[0], attribute: undefined };
}

/** The resolver resolves each variable-map value on its own: a key named `Ref` is a variable. */
function walkSubVariables(variables: unknown, walk: (value: unknown) => void): void {
  if (variables === null || typeof variables !== 'object') return;
  if (Array.isArray(variables)) walk(variables);
  else for (const value of Object.values(variables)) walk(value);
}

function subPlaceholderReads(operand: unknown): Array<[string, string]> {
  const text = Array.isArray(operand) ? operand[0] : operand;
  if (typeof text !== 'string') return [];
  const variables =
    Array.isArray(operand) &&
    operand[1] !== null &&
    typeof operand[1] === 'object' &&
    !Array.isArray(operand[1])
      ? (operand[1] as Record<string, unknown>)
      : undefined;
  const out: Array<[string, string]> = [];
  for (const match of text.matchAll(/\$\{([^!}][^}]*)\}/g)) {
    const name = match[1]!.trim();
    if (variables !== undefined && Object.hasOwn(variables, name)) continue;
    const read = dottedRead(name);
    if (read !== undefined) out.push(read);
  }
  return out;
}

function dottedRead(text: string): [string, string] | undefined {
  const dot = text.indexOf('.');
  if (dot <= 0 || dot === text.length - 1) return undefined;
  return [text.slice(0, dot), text.slice(dot + 1)];
}

export interface MaskedCrossStackRead {
  consumer: string;
  display: string;
  nestedRow?: string;
  identity?: true;
  crossAccount?: true;
}

export async function findMaskedCrossStackReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  resolve: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  recreateTargets?: ReadonlySet<string> | undefined;
  createOnlyPaths?: (resourceType: string) => Promise<ReadonlyArray<readonly string[]>>;
  /** A masked output whose value the deploy has is no finding. */
  gives?: ((row: string, attribute: string) => boolean) | undefined;
}): Promise<MaskedCrossStackRead[]> {
  const found: MaskedCrossStackRead[] = [];
  const definitions = input.template.Resources ?? {};
  const pathsOf = input.createOnlyPaths ?? defaultCreateOnlyPaths;
  for (const [consumer, change] of input.changes) {
    if (
      change.changeType !== 'CREATE' &&
      change.changeType !== 'UPDATE' &&
      !(input.recreateTargets?.has(consumer) === true && change.changeType === 'NO_CHANGE')
    ) {
      continue;
    }
    const definition = Object.hasOwn(definitions, consumer) ? definitions[consumer] : undefined;
    if (definition === undefined) continue;
    const rows = change.changeType === 'UPDATE' ? (change.propertyChanges ?? []) : [];
    // Only marks ask for it: the update goes without the read and warns.
    if (rows.length > 0 && rows.every(isOwedRow) && !input.recreateTargets?.has(consumer)) continue;
    for (const { node, path } of crossStackReadNodes(definition.Properties, input.conditions)) {
      const reads: RedactedAttributeRead[] = [];
      let value: unknown;
      try {
        value = await input.resolve(node, reads);
      } catch {
        continue;
      }
      for (const read of reads) {
        if (read.kind !== 'cross-stack') continue;
        found.push({
          consumer,
          display: read.display,
          ...(read.crossAccount === true && { crossAccount: true as const }),
        });
      }
      // A credential served by this run must not feed a create-only property: the secret would end
      // up in the physical id/ARN.
      if (
        reads.length === 0 &&
        containsCreateOnlyCredential(JSON.stringify(value) ?? '') &&
        (await pathsOf(change.resourceType)).some((createOnly) => pathsOverlap(createOnly, path))
      ) {
        found.push({ consumer, display: path.join('.'), identity: true });
      }
    }
    // Only CREATE or recreate: an UPDATE may be a speculative promotion that the provision skips
    // unchanged.
    if (change.changeType !== 'CREATE' && !(input.recreateTargets?.has(consumer) === true)) {
      continue;
    }
    for (const node of nestedOutputReadNodes(definition.Properties, input.conditions, (id) =>
      isUntouchedNestedRow(id, definitions, input.changes)
    )) {
      const reads: RedactedAttributeRead[] = [];
      try {
        await input.resolve(node, reads);
      } catch {
        continue;
      }
      const supplied =
        reads.length > 0 && input.gives !== undefined
          ? suppliedRows(node, input.gives)
          : new Set<string>();
      for (const read of reads) {
        if (
          read.kind === 'attribute' &&
          read.logicalId !== undefined &&
          !supplied.has(read.logicalId)
        ) {
          found.push({ consumer, display: read.display, nestedRow: read.logicalId });
        }
      }
    }
  }
  return found;
}

function suppliedRows(
  node: unknown,
  gives: (row: string, attribute: string) => boolean
): Set<string> {
  const reads: Array<[string, string | undefined]> = [];
  eachAttributeRead(node, (target, attribute) => reads.push([target, attribute]));
  const rows = new Set(reads.map(([target]) => target));
  for (const [target, attribute] of reads) {
    if (attribute === undefined || !gives(target, attribute)) rows.delete(target);
  }
  return rows;
}

function isUntouchedNestedRow(
  id: string,
  definitions: NonNullable<CloudFormationTemplate['Resources']>,
  changes: ReadonlyMap<string, ResourceChange>
): boolean {
  const definition = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
  if (definition?.Type !== 'AWS::CloudFormation::Stack') return false;
  const change = changes.get(id);
  return change === undefined || change.changeType === 'NO_CHANGE';
}

function nestedOutputReadNodes(
  node: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  isRow: (logicalId: string) => boolean
): unknown[] {
  const out: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    // The resolver's dispatch rule: a multi-key object is an intrinsic too.
    const name = dispatchedIntrinsicKeyOf(value);
    if (name !== undefined) {
      const operand = (value as Record<string, unknown>)[name];
      if (name === 'Fn::If') {
        walkIf(operand, conditions, walk);
        return;
      }
      if (name === 'Fn::Sub') {
        const [text, variables] =
          typeof operand === 'string'
            ? [operand, {}]
            : Array.isArray(operand) && typeof operand[0] === 'string'
              ? [operand[0], operand[1]]
              : [undefined, undefined];
        if (text !== undefined) {
          const shadowed =
            variables !== null && typeof variables === 'object' ? (variables as object) : {};
          for (const match of text.matchAll(/\$\{([^!}.][^}.]*)\.(Outputs\.[^}]+)\}/g)) {
            const [, target, attribute] = match;
            if (Object.hasOwn(shadowed, `${target}.${attribute}`) || !isRow(target!)) continue;
            out.push({ 'Fn::GetAtt': [target, attribute] });
          }
        }
        walkSubVariables(variables, walk);
        return;
      }
      if (name === 'Fn::GetAtt') {
        const [target, attribute] =
          typeof operand === 'string'
            ? [operand.split('.')[0], operand.split('.').slice(1).join('.')]
            : Array.isArray(operand)
              ? [operand[0], operand[1]]
              : [undefined, undefined];
        if (
          typeof target === 'string' &&
          typeof attribute === 'string' &&
          attribute.startsWith('Outputs.') &&
          isRow(target)
        ) {
          out.push(value);
        }
        return;
      }
    }
    for (const [, child] of entries) walk(child);
  };
  walk(node);
  return out;
}

export function renderMaskedCrossStackReads(reads: readonly MaskedCrossStackRead[]): string {
  const nested = reads.filter((read) => read.nestedRow !== undefined);
  const identity = reads.filter((read) => read.identity === true);
  const crossAccount = reads.filter((read) => read.crossAccount === true);
  const crossStack = reads.filter(
    (read) => read.nestedRow === undefined && read.identity !== true && read.crossAccount !== true
  );
  return [
    ...(identity.length > 0 ? [renderCrossStackIdentityReads(identity)] : []),
    ...(crossAccount.length > 0 ? [renderCrossAccountReads(crossAccount)] : []),
    ...(crossStack.length > 0 ? [renderCrossStackReads(crossStack)] : []),
    ...(nested.length > 0 ? [renderNestedOutputReads(nested)] : []),
  ].join('\n');
}

function renderCrossStackIdentityReads(reads: readonly MaskedCrossStackRead[]): string {
  const lines = reads.map((read) => `  - ${displayIdent(read.consumer)}.${read.display}`);
  return (
    `Cannot name a resource from a credential another stack produces in this run:\n` +
    `${lines.join('\n')}\n` +
    `The value is a credential AWS returns only when it is created (an AWS::IAM::AccessKey's ` +
    `SecretAccessKey), and a create-only property puts it into the resource's physical id or ` +
    `ARN, where cdkd cannot keep it out of state. Do not name a resource from the secret.`
  );
}

function renderNestedOutputReads(reads: readonly MaskedCrossStackRead[]): string {
  const lines = reads.map((read) => `  - ${displayIdent(read.consumer)} reads ${read.display}`);
  return (
    `Cannot create a resource that reads a nested stack output its row holds only as ***:\n` +
    `${lines.join('\n')}\n` +
    `The nested stack keeps the value out of state (a credential AWS returns only when it is ` +
    `created, such as an AWS::IAM::AccessKey's SecretAccessKey, or a NoEcho value), and this ` +
    `deploy does not run the nested stack, so nothing produces it again. Produce it again in ` +
    `the same deploy: for an access key, change its Serial property inside the nested stack. ` +
    `The old key is then deleted, so everything that uses it must switch to the new one. For ` +
    `another value, change a property of the resource inside the nested stack that supplies it.`
  );
}

function renderCrossAccountReads(reads: readonly MaskedCrossStackRead[]): string {
  const lines = reads.map((read) => `  - ${displayIdent(read.consumer)} reads ${read.display}`);
  return (
    `Cannot create or update a resource that reads a value the state of a stack in another ` +
    `account holds only as ***:\n${lines.join('\n')}\n` +
    `The value is a secret or made from one, and cdkd does not read another account's secret ` +
    `with these credentials. Output a value that is not secret instead (for example the ` +
    `secret's ARN), let this account read the secret, and use its {{resolve:...}} reference in ` +
    `this stack. Until then AWS keeps what it holds.`
  );
}

function renderCrossStackReads(reads: readonly MaskedCrossStackRead[]): string {
  const lines = reads.map((read) => `  - ${displayIdent(read.consumer)} reads ${read.display}`);
  return (
    `Cannot create or update a resource that reads a value another stack's state holds ` +
    `only as ***:\n${lines.join('\n')}\n` +
    `The producing stack keeps the value out of state (a credential AWS returns only when ` +
    `it is created, such as an AWS::IAM::AccessKey's SecretAccessKey, or a NoEcho value), ` +
    `and this run did not produce it again. Produce it again in the same run as this ` +
    `stack: for an access key, change its Serial property and deploy both stacks together ` +
    `(${cdkdRemedy('cdkd deploy', '--all')}). The old key is then deleted, so everything ` +
    `that uses it must switch to the new one.`
  );
}

function crossStackReadNodes(
  node: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): Array<{ node: unknown; path: string[] }> {
  const out: Array<{ node: unknown; path: string[] }> = [];
  const walk = (value: unknown, path: string[], frozen = false): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, frozen ? path : [...path, String(index)], frozen));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    // The resolver's dispatch rule: a multi-key object is an intrinsic too.
    const name = dispatchedIntrinsicKeyOf(value);
    if (name !== undefined) {
      const operand = (value as Record<string, unknown>)[name];
      if (name === 'Fn::If') {
        walkIf(operand, conditions, (branch) => walk(branch, path, frozen));
        return;
      }
      if (name === 'Fn::ImportValue' || name === 'Fn::GetStackOutput') {
        out.push({ node: value, path });
        return;
      }
      if (name === 'Fn::Sub') {
        if (Array.isArray(operand)) walkSubVariables(operand[1], (v) => walk(v, path, true));
        return;
      }
      if (name.startsWith('Fn::')) {
        walk(operand, path, true);
        return;
      }
    }
    for (const [key, child] of entries) walk(child, frozen ? path : [...path, key], frozen);
  };
  walk(node, []);
  return out;
}
