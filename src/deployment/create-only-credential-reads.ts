import { updateReplacesForCertain } from '../analyzer/replacement-certainty.js';
import { createOnlyCredentialAttributesOf } from '../provisioning/create-only-credential-attributes.js';
import {
  cachedCreateOnlyPropertyPaths,
  getCreateOnlyPropertyPaths,
} from '../provisioning/create-only-properties.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent } from '../utils/display-safe.js';
import {
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
} from './masked-property-fingerprints.js';
import { holdsMaskLeaf } from './secret-redaction/recorded-secrecy.js';
import { containsCreateOnlyCredential } from './secret-redaction/create-only-credential-copies.js';
import type { RedactedAttributeRead } from './intrinsic-resolver/context/refusals.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';

/**
 * A read of a create-only credential (`create-only-credential-attributes.ts`)
 * by a resource this deploy creates or updates (go-to-k/cdkd#8832). In
 * {@link CreateOnlyCredentialFindings.unavailable}, its producer's record holds
 * only the mask and this deploy does not create the credential again: the
 * provision would read the mask and refuse, after earlier resources were
 * written. In {@link CreateOnlyCredentialFindings.identity}, the read feeds a
 * create-only property of its consumer (whatever the producer's state).
 */
export interface CreateOnlyCredentialRead {
  consumer: string;
  producer: string;
  producerType: string;
  attribute: string;
  /** The consumer's top-level property the read sits in. */
  property: string;
}

/** What {@link findCreateOnlyCredentialReads} found in one plan. */
export interface CreateOnlyCredentialFindings {
  /** Reads that need a value no one holds: refused. */
  unavailable: CreateOnlyCredentialRead[];
  /** Reads feeding a create-only property of the consumer: refused. */
  identity: CreateOnlyCredentialRead[];
  /**
   * Reader UPDATEs allowed with the credential unread: consumer -> the
   * top-level properties holding the read, each proven unchanged and never
   * sent by the route (today only an `AWS::SecretsManager::Secret`'s
   * `SecretString` on the SDK provider, which skips an unchanged value).
   */
  unsentUpdates: Map<string, ReadonlySet<string>>;
}

/** The one consumer type and property whose unchanged value a route never re-sends. */
const UNSENT_WHEN_UNCHANGED: Readonly<Record<string, string>> = {
  // `changedSecretValue` (providers/secretsmanager-secret/secret-value.ts)
  // omits `SecretString` equal to the previous value; `UpdateSecret` merges.
  'AWS::SecretsManager::Secret': 'SecretString',
};

/**
 * Every create-only credential read of the plan, from state and the template
 * only. A reference under an `Fn::If` follows the branch its evaluated
 * condition selects (both branches when the condition is not known). A
 * producer the plan creates or certainly replaces (its new credential is in
 * hand) is no unavailable read, nor is a record still holding the plaintext
 * (written before go-to-k/cdkd#8832; this deploy's save masks it). A producer
 * replacement the plan only MAY make (a ceiling) is not counted as made.
 *
 * A reader CREATE or replacement needs the value; so does an UPDATE, unless
 * the read is the WHOLE value of the one property its route leaves unsent
 * when unchanged (`UNSENT_WHEN_UNCHANGED`), that property is unchanged (no diff
 * row, and the record holds it masked with both its text and input
 * fingerprints, go-to-k/cdkd#4451/#4543, so `***` == `***` is not the proof),
 * the record is on the SDK route, and `routesToSdk` says the update is too.
 */
export async function findCreateOnlyCredentialReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  resources: Readonly<Record<string, ResourceState>>;
  template: CloudFormationTemplate;
  /** `--recreate-via-*` targets: re-created, so each is a replacement. */
  recreateTargets?: ReadonlySet<string> | undefined;
  /** The evaluated conditions; a name absent here is not known. */
  conditions?: Readonly<Record<string, boolean>> | undefined;
  /** Bound parameter values, for an attribute name spelled as a `Ref`. */
  parameters?: Readonly<Record<string, unknown>> | undefined;
  /** Whether the consumer's update goes to its SDK provider; absent: not proven. */
  routesToSdk?: ((consumer: string) => boolean) | undefined;
  /** Create-only paths of a type (default: cache or committed snapshot, else a lookup). */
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
  // Performance: no credential producer anywhere, nothing to walk.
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

    // Item 9: a create-only property names the resource; built from the
    // secret, it puts the secret into the physical id / ARN.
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
    const allowed =
      change.changeType === 'UPDATE' &&
      !recreated &&
      record !== undefined &&
      unsentKey !== undefined &&
      readerUpdateLeavesUnsent({
        consumer,
        change,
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

async function defaultCreateOnlyPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]>> {
  // The diff's own lookup settled the cache for every changed type, and the
  // committed snapshot covers every registry type: a live lookup happens
  // only for a type newer than both, and only for a credential reader.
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

/**
 * Whether the producer's record holds the credential only masked and the plan
 * does not create it again. A CEILING replacement is not a replacement here
 * (go-to-k/cdkd#8832 review): only {@link updateReplacesForCertain}, the
 * verdict the engine's label and `cdkd diff` share, is.
 */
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

/**
 * The allowed reader UPDATE (maintainer decision on go-to-k/cdkd#8832): every
 * masked read sits in `unsentKey`, nothing else in it reads a credential the
 * plan supplies afresh, the property is unchanged by proof rather than by an
 * equal mask, the update replaces nothing, and it goes to the SDK provider.
 */
function readerUpdateLeavesUnsent(args: {
  consumer: string;
  change: ResourceChange;
  record: ResourceState;
  unsentKey: string;
  /** The template's value of `unsentKey`. */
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
  // Any replacement row, a ceiling included: a replacement re-sends the bag.
  if (rows.some((pc) => pc.requiresReplacement)) return false;
  if (args.masked.some((site) => site.path[0] !== unsentKey)) return false;
  // Only the WHOLE value read from the key: the provision compares the value
  // it resolves (the mask) with the record's (the mask) and leaves it unsent.
  // A value built around the read (an `Fn::Join` JSON) resolves to a string
  // embedding the mask, which the record holds masked whole, so the provision
  // would see it moved and refuse mid-deploy: refused here instead.
  if (!isWholeCredentialRead(args.templateValue, args.masked)) return false;
  // A credential supplied afresh in the same property changes its value.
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

/** Whether `value` is exactly one `Fn::GetAtt` of a masked credential read. */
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

/**
 * Whether a schema create-only path and a read's property path meet: one is a
 * prefix of the other (a read inside the create-only property, or a value
 * built around it). `*` and array indexes match any segment.
 */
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

/** The refusal text for {@link CreateOnlyCredentialFindings.unavailable}. */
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

/** The refusal text for {@link CreateOnlyCredentialFindings.identity}. */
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

/**
 * The reader UPDATEs a plan allowed without the credential
 * ({@link CreateOnlyCredentialFindings.unsentUpdates}), per engine and stack,
 * for the provision's backstop (`refuseRedactedAttributeReads`). Weakly keyed
 * by the engine, so a run holds nothing after it.
 */
const unsentApprovals = new WeakMap<
  object,
  Map<string, ReadonlyMap<string, ReadonlySet<string>>>
>();

/** Records the plan's allowed reader UPDATEs, replacing the stack's previous ones. */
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

/** The properties the plan allowed `logicalId`'s update to leave unsent, if any. */
export function unsentCredentialKeysOf(
  engine: object,
  stackName: string,
  logicalId: string
): ReadonlySet<string> | undefined {
  return unsentApprovals.get(engine)?.get(stackName)?.get(logicalId);
}

/** One credential read in a resource's properties. */
export interface CredentialReadSite {
  producer: string;
  attribute: string;
  /**
   * The property path down to the first intrinsic (`*` for an array index);
   * `path[0]` is the top-level property.
   */
  path: string[];
  /** The value at `path` is exactly the credential: a `Fn::GetAtt` under plain objects only. */
  bare: boolean;
}

/**
 * Every create-only credential read in `properties`: `Fn::GetAtt` in either
 * spelling, an `Fn::Sub` placeholder the variable map does not shadow, and an
 * attribute name given by a `Ref` to a bound parameter. An attribute name the
 * plan cannot resolve counts as a read of every credential of the producer.
 */
export function credentialReadSites(
  properties: unknown,
  ctx: {
    conditions: Readonly<Record<string, boolean>> | undefined;
    parameters: Readonly<Record<string, unknown>> | undefined;
    credentialsOf: (logicalId: string) => readonly string[];
  }
): CredentialReadSite[] {
  const out: CredentialReadSite[] = [];
  const add = (
    producer: string,
    attribute: string | undefined,
    path: string[],
    bare = false
  ): void => {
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
      out.push({ producer, attribute: name, path, bare: bare && !path.includes('*') });
    }
  };
  const walk = (value: unknown, path: string[], plain: boolean): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, plain ? [...path, '*'] : path, plain));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [name, operand] = entries[0]!;
      if (name === 'Fn::If') {
        walkIf(operand, ctx.conditions, (branch) => walk(branch, path, false));
        return;
      }
      if (name === 'Fn::GetAtt') {
        const read = getAttOperand(operand, ctx.parameters);
        if (read !== undefined) add(read.producer, read.attribute, path, plain);
        return;
      }
      if (name === 'Fn::Sub') {
        for (const [producer, attribute] of subPlaceholderReads(operand)) {
          add(producer, attribute, path);
        }
        if (Array.isArray(operand)) walk(operand[1], path, false);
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

/**
 * The branches of `Fn::If [cond, a, b]` the plan takes: the one an evaluated
 * condition selects, else both.
 */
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

/**
 * The `[producer, attribute]` of an `Fn::GetAtt` operand; `attribute`
 * undefined when it is an intrinsic the plan cannot bind (every credential of
 * the producer is then assumed read).
 */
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
    !Array.isArray(attribute) &&
    Object.keys(attribute).length === 1
      ? (attribute as Record<string, unknown>)['Ref']
      : undefined;
  if (typeof ref === 'string' && parameters !== undefined && Object.hasOwn(parameters, ref)) {
    const bound = parameters[ref];
    if (typeof bound === 'string') return { producer: operand[0], attribute: bound };
  }
  return { producer: operand[0], attribute: undefined };
}

/**
 * The dotted `${A.B}` placeholders of an `Fn::Sub` that read an attribute: a
 * name the variable map defines is that variable (CloudFormation's
 * precedence), and `${!...}` is a literal.
 */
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

/** A cross-stack read this plan would serve only the mask (go-to-k/cdkd#8832). */
export interface MaskedCrossStackRead {
  consumer: string;
  /** The read's masked description, as the provision's refusal renders it. */
  display: string;
  /** The nested stack row whose `Outputs.<Key>` it reads, for that read. */
  nestedRow?: string;
  /** A credential this run serves feeding a create-only property (`display` is its path). */
  identity?: true;
}

/**
 * Every `Fn::ImportValue` / `Fn::GetStackOutput` of a resource this plan
 * creates or updates that would resolve to the mask: the producing stack
 * recorded only `***` (an access key's secret, a `NoEcho` value) and this
 * process did not produce the value again. Resolved through the deploy's own
 * resolver, so a value a producer deployed earlier in this run recovers as it
 * does at provision. A read under `Fn::If` follows the evaluated branch (both
 * when the condition is not known). A `--recreate-via-*` target the diff
 * calls NO_CHANGE is checked too: it is re-created.
 */
export async function findMaskedCrossStackReads(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  template: CloudFormationTemplate;
  /** Resolves `node` with `reads` as the context's redacted-read bag. */
  resolve: (node: unknown, reads: RedactedAttributeRead[]) => Promise<unknown>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  recreateTargets?: ReadonlySet<string> | undefined;
  /** Create-only paths of a type (default: cache or committed snapshot, else a lookup). */
  createOnlyPaths?: (resourceType: string) => Promise<ReadonlyArray<readonly string[]>>;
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
    for (const { node, path } of crossStackReadNodes(definition.Properties, input.conditions)) {
      const reads: RedactedAttributeRead[] = [];
      let value: unknown;
      try {
        value = await input.resolve(node, reads);
      } catch {
        // Any other failure is the provision's to report.
        continue;
      }
      for (const read of reads) {
        if (read.kind === 'cross-stack') found.push({ consumer, display: read.display });
      }
      // The run that creates the key serves the value (recovered in memory):
      // feeding a create-only property it would name the resource from the
      // secret, as a same-stack read is refused for (`identity`). Known by
      // this process's needles, which the producer's save just noted.
      if (
        reads.length === 0 &&
        containsCreateOnlyCredential(JSON.stringify(value) ?? '') &&
        (await pathsOf(change.resourceType)).some((createOnly) => pathsOverlap(createOnly, path))
      ) {
        found.push({ consumer, display: path.join('.'), identity: true });
      }
    }
    // A nested stack's `Outputs.<Key>` its row records only as `***`, read by
    // a resource this plan creates while the row itself is left alone: the
    // child does not run, so nothing produces the value again. Only a CREATE
    // (or a re-created target): an UPDATE of such a reader may be a
    // speculative promotion its provision skips unchanged (#3631), so the
    // provision's refusal stays its judge.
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
      for (const read of reads) {
        if (read.kind === 'attribute' && read.logicalId !== undefined) {
          found.push({ consumer, display: read.display, nestedRow: read.logicalId });
        }
      }
    }
  }
  return found;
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

/** Every `Fn::GetAtt` of a nested row's `Outputs.<Key>` (`isRow`), on the evaluated `Fn::If` branch. */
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
    if (entries.length === 1) {
      const [name, operand] = entries[0]!;
      if (name === 'Fn::If') {
        walkIf(operand, conditions, walk);
        return;
      }
      if (name === 'Fn::Sub') {
        // `${Row.Outputs.Key}` placeholders the variable map does not shadow.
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
        if (variables !== null && typeof variables === 'object') walk(variables);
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

/** The refusal text for {@link findMaskedCrossStackReads}'s findings. */
export function renderMaskedCrossStackReads(reads: readonly MaskedCrossStackRead[]): string {
  const nested = reads.filter((read) => read.nestedRow !== undefined);
  const identity = reads.filter((read) => read.identity === true);
  const crossStack = reads.filter((read) => read.nestedRow === undefined && read.identity !== true);
  return [
    ...(identity.length > 0 ? [renderCrossStackIdentityReads(identity)] : []),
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
    `The old key is then deleted, so everything that uses it must switch to the new one.`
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

/**
 * Every `Fn::ImportValue` / `Fn::GetStackOutput` node the plan resolves: under
 * an `Fn::If`, the evaluated branch (both when the condition is not known).
 */
function crossStackReadNodes(
  node: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): Array<{ node: unknown; path: string[] }> {
  const out: Array<{ node: unknown; path: string[] }> = [];
  // `frozen`: inside an intrinsic, whose operands are not property paths.
  const walk = (value: unknown, path: string[], frozen = false): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, frozen ? path : [...path, String(index)], frozen));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [name, operand] = entries[0]!;
      if (name === 'Fn::If') {
        walkIf(operand, conditions, (branch) => walk(branch, path, frozen));
        return;
      }
      if (name === 'Fn::ImportValue' || name === 'Fn::GetStackOutput') {
        out.push({ node: value, path });
        return;
      }
      if (name.startsWith('Fn::')) {
        // Inside an intrinsic the property path stays the leaf's.
        walk(operand, path, true);
        return;
      }
    }
    for (const [key, child] of entries) walk(child, frozen ? path : [...path, key], frozen);
  };
  walk(node, []);
  return out;
}
