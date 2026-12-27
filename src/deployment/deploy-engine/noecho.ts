import type { ChildTemplateLoader } from '../masked-property-fingerprints/input-walk.js';
import { derivedSecretTextOf, isPublicPiece } from '../secret-redaction/consumed-references.js';
import {
  isMaskLeaf,
  holdsMaskLeaf,
  type RecordedSecrecySource,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { isNestedNameAttribute } from '../secret-redaction/physical-name-copies.js';
import { withRepeatedPropertiesMasked } from '../secret-redaction/repeated-property.js';
import {
  derivedSecretCoordinatesOf,
  withAddedMasksListed,
} from '../secret-redaction/derived-secret-leaves.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { SecretsRunState } from './masking.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { NoEchoCompareFn } from '../../analyzer/diff-calculator.js';
import {
  MIN_NEEDLE_LENGTH,
  noEchoComparison,
  canonicalCoordinates,
  isSameGenerationBag,
  maskAtCoordinates,
  maskObservedAtCoordinates,
  maskWholeValue,
  noEchoCoordinatesOf,
  noEchoLeavesOf,
  readsNoEchoSource,
  noEchoParameterPlaintextsOf,
  valueAtCoordinate,
  type NoEchoCoordinate,
  type NoEchoPositionSources,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { isWrittenFromDeployedTemplate } from '../masked-property-fingerprints.js';
import { readRecordAttributes } from '../read-only-attribute-healer.js';
import { type FreshNoEchoReadback, keyOrderFreeJson } from '../deploy-value-equality.js';
import { safeMsg } from '../../utils/display-safe.js';
import { NO_HELD_NOECHO, type HeldNoEchoReferences } from '../held-noecho-references.js';
import { declaresNoEcho } from '../noecho-declared.js';
import type { NoEchoMac, NoEchoValueMacs, PassedSecretMacsMember } from '../noecho-value-macs.js';
import { noEchoExactEchoLeavesOf } from './noecho/echo-fidelity.js';
import {
  earlierGenerationEvidence,
  readsBeyondPlainParameters,
  withoutEarlierPublicLeaves,
} from './noecho/earlier-public-leaves.js';
import { echoesPublicProperty } from '../secret-redaction/public-provenance.js';
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';

/**
 * One deploy's NoEcho state; replaced per run, never module-global (--stack-concurrency runs
 * several engines).
 */
export class NoEchoRunState {
  /** In-run only; true = whole attributes bag is sensitive, a Set = only the named members. */
  noEchoAttributeResources = new Map<string, true | ReadonlySet<string>>();
  /** In-run only: reads that served a NoEcho value below the needle floor (#9447). */
  subFloorNoEchoReads = new Set<string>();
  /**
   * Previous state's declared NoEcho attributes: read-only evidence, never a needle source (values
   * are the mask).
   */
  persistedNoEchoAttributes = new Map<string, ReadonlySet<string>>();
  noEchoConditions: Record<string, boolean> | undefined = undefined;
  inheritedNoEchoParameters: ReadonlySet<string> = new Set();
  heldReferences: HeldNoEchoReferences = NO_HELD_NOECHO;
  /** Keys left as they are because nothing tells whether AWS holds the reference's value. */
  unprovenHeldKeys = new Set<string>();
  noEchoPhysicalIdWarned = new Set<string>();
  /** Canonical JSON of leaves a NoEcho parameter served per resource; never persisted. */
  noEchoPositionedValues = new Map<string, Set<string>>();
  /** Coordinates only, never values; bound to the physical id the readback judged. */
  noEchoExactEchoes = new Map<string, { physicalId: string; coordinates: string[][] }>();
  noEchoAttributeReads = new Map<string, Promise<Record<string, unknown> | undefined>>();
  witnessConfirmedLeaves = new Map<string, (string | number)[][]>();
  constructPathTemplate: CloudFormationTemplate | undefined = undefined;
  noEchoMacs: NoEchoValueMacs | undefined = undefined;
  /** MACs of the reference texts an earlier cdkd passed to this nested stack. */
  passedTextMacs:
    | ((names: readonly string[]) => Promise<ReadonlyMap<string, NoEchoMac> | undefined>)
    | undefined = undefined;
  noEchoMacKept = new Map<string, Set<string>>();
  /**
   * Keys handed to an in-flight update; on failure AWS may hold either value, so their MAC entries
   * are dropped.
   */
  noEchoMacSent = new Map<string, Set<string>>();

  /**
   * The planned readers of each nested stack that takes a `NoEcho` value. Until all are sent, its
   * record gets no MACs, so a later deploy does not take the value as delivered.
   */
  readersToSend = new Map<string, Set<string>>();
  noEchoMacInputBindings = new Map<string, ReadonlyMap<string, string>>();
  passedSecretParameters: ReadonlySet<string> = new Set();
  passedSecretMacEntries = new Map<string, ReadonlyMap<string, PassedSecretMacsMember>>();
  macWriteOnlyLookups = new Map<string, Promise<ReadonlySet<string> | undefined>>();
}

/**
 * Getters for members deploy() reassigns must stay live; forwarded methods must stay bound to the
 * engine.
 */
export interface NoEchoDeps {
  stackRegion: DeployEngine['stackRegion'];
  logger: Pick<DeployEngine['logger'], 'warn'>;
  providerRegistry: Pick<DeployEngine['providerRegistry'], 'getProviderFor'>;
  perResourceSecrets: () => SecretsRunState['perResourceSecrets'];
  perResourceTemplateProps: () => SecretsRunState['perResourceTemplateProps'];
  perResourceResolvedType: () => SecretsRunState['perResourceResolvedType'];
  /** Every NoEcho value and split piece this run holds; absent, an earlier bag is masked whole. */
  noEchoValueTexts?: () => Iterable<string> | undefined;
  attemptedPropertiesOf?: (logicalId: string) => unknown;
  outputsRun: () => DeployEngine['outputsRun'];
  readReaderForFreshNoEchoCeiling: (
    logicalId: string,
    currentResource: ResourceState,
    secrets: RecordedSecretValues
  ) => Promise<FreshNoEchoReadback>;
  maskForResource: (logicalId: string, text: string) => string;
  pinnedToCcApi?: (stackName: string, logicalId: string) => boolean;
  /** The properties this run left with what AWS holds. */
  keptKeysOf?: (logicalId: string) => ReadonlySet<string> | undefined;
  childTemplate?: ChildTemplateLoader;
}

export type NoEchoPositionSourcesFn = (
  resources?: Record<string, ResourceState>,
  template?: CloudFormationTemplate,
  conditions?: Record<string, boolean>
) => NoEchoPositionSources | undefined;

export {
  noEchoExactEchoLeavesOf,
  echoFidelityCandidates,
  echoesExactlyAt,
  provesEchoChangeAt,
  noteNoEchoExactEchoes,
  establishNoEchoEchoFidelity,
  withNoEchoExactEchoes,
} from './noecho/echo-fidelity.js';
export type { EchoFidelityCandidate } from './noecho/echo-fidelity.js';
/** CloudFormation accepts NoEcho as the string 'true' as well as the boolean. */
export function noEchoParameterNamesOf(
  template: Pick<CloudFormationTemplate, 'Parameters'> | undefined
): Set<string> {
  const names = new Set<string>();
  const declared = template?.Parameters;
  if (declared === null || typeof declared !== 'object') return names;
  for (const [name, definition] of Object.entries(declared)) {
    if (declaresNoEcho(definition)) names.add(name);
  }
  return names;
}

export function noEchoAttributeNamesOf(record: ResourceState | undefined): string[] | undefined {
  const field = record?.noEchoAttributeNames as unknown;
  const recorded =
    Array.isArray(field) && field.every((name) => typeof name === 'string')
      ? (field as string[])
      : undefined;
  // Create-only credentials count as declared by resource type: legacy records hold plaintext with
  // no field.
  const byType = createOnlyCredentialAttributesOf(record?.resourceType).filter(
    (name) =>
      record?.attributes !== undefined &&
      Object.hasOwn(record.attributes, name) &&
      recorded?.includes(name) !== true
  );
  if (byType.length === 0) return recorded;
  return [...(recorded ?? []), ...byType];
}

export function noEchoPositionSources(
  run: NoEchoRunState,
  resources: Record<string, ResourceState> = {},
  template: CloudFormationTemplate | undefined = run.constructPathTemplate,
  conditions: Record<string, boolean> | undefined = run.noEchoConditions
): NoEchoPositionSources | undefined {
  if (template === undefined) return undefined;
  const declared = run.noEchoAttributeResources;
  return {
    parameters: new Set([...noEchoParameterNamesOf(template), ...run.inheritedNoEchoParameters]),
    hidesReferences: new Set(run.heldReferences.texts.keys()),
    subFloorReads: run.subFloorNoEchoReads,
    attributeIsNoEcho: (logicalId, attribute) => {
      const live = declared.get(logicalId);
      if (live === true || (live !== undefined && live.has(attribute))) return true;
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      if (noEchoAttributeNamesOf(record)?.includes(attribute) === true) return true;
      return run.persistedNoEchoAttributes.get(logicalId)?.has(attribute) === true;
    },
    ...(conditions !== undefined && { conditions }),
  };
}

/**
 * Empty noEchoLeaves is recomputed like a missing one, less an earlier bag's provably public leaves
 * (over-masking a create-only one replaces it); under-masking keeps plaintext.
 */
export function noEchoLeavesFor(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState,
  templateProps: Record<string, unknown> | undefined,
  sources: NoEchoPositionSources,
  persisted?: unknown
): (string | number)[][] | undefined {
  const positionsOf = (
    template: unknown,
    only = false,
    onCoordinate?: (coordinate: NoEchoCoordinate, node: unknown) => void
  ): NoEchoCoordinate[] =>
    noEchoCoordinatesOf(
      template,
      record.properties,
      {
        ...sources,
        resourceType: record.resourceType,
        resolverOrder: isSameGenerationBag(record.properties),
      },
      onCoordinate,
      persisted === undefined ? undefined : { maskedAt: persisted, only }
    );
  if (templateProps !== undefined && isWrittenFromDeployedTemplate(record.properties)) {
    return canonicalCoordinates(positionsOf(templateProps));
  }
  const existing = noEchoLeavesOf(record);
  if (existing !== undefined && existing.length > 0) {
    const confirmed = run.witnessConfirmedLeaves.get(logicalId) ?? [];
    const template = templatePropertiesFor(run, logicalId, record.resourceType);
    const keys =
      template === undefined || persisted === undefined
        ? new Set<string>()
        : uncoveredMaskKeysOf(persisted, [...existing, ...confirmed]);
    const embedded =
      keys.size === 0
        ? []
        : positionsOf(
            Object.fromEntries(
              [...keys]
                .filter((key) => Object.hasOwn(template!, key))
                .map((key) => [key, template![key]])
            ),
            true
          );
    return canonicalCoordinates([...existing, ...confirmed, ...embedded]);
  }
  // Use this deploy's template bag only if resolved as the record's type (a failed Type change did
  // not write it).
  const resolvedAsSame = deps.perResourceResolvedType().get(logicalId) === record.resourceType;
  const source =
    (templateProps !== undefined && resolvedAsSame ? templateProps : undefined) ??
    templatePropertiesFor(run, logicalId, record.resourceType);
  if (source === undefined) return undefined;
  const sticky: NoEchoCoordinate[] = [];
  const positions = canonicalCoordinates(
    positionsOf(source, false, (coordinate, node) => {
      if (readsBeyondPlainParameters(node, sources)) sticky.push(coordinate);
    })
  );
  const evidence = earlierGenerationEvidence(deps, logicalId, record);
  if (evidence === undefined || positions.length === 0) return positions;
  return canonicalCoordinates(
    withoutEarlierPublicLeaves(record, positions, sticky, evidence, persisted)
  );
}

function uncoveredMaskKeysOf(bag: unknown, covered: readonly NoEchoCoordinate[]): Set<string> {
  const keys = new Set<string>();
  if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return keys;
  const path: (string | number)[] = [];
  const seen = new Set<object>();
  const isCovered = (): boolean =>
    covered.some(
      (marked) =>
        marked.length <= path.length &&
        marked.every((segment, i) => String(segment) === String(path[i]))
    );
  const walk = (node: unknown): boolean => {
    if (isMaskLeaf(node)) return !isCovered();
    if (node === null || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    const step = (segment: string | number, child: unknown): boolean => {
      path.push(segment);
      const found = walk(child);
      path.pop();
      return found;
    };
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index++) if (step(index, node[index])) return true;
      return false;
    }
    for (const key of Object.keys(node)) {
      if (step(key, (node as Record<string, unknown>)[key])) return true;
    }
    return false;
  };
  for (const [key, value] of Object.entries(bag)) {
    path.push(key);
    if (walk(value)) keys.add(key);
    path.pop();
  }
  return keys;
}

function templatePropertiesFor(
  run: NoEchoRunState,
  logicalId: string,
  resourceType: string
): Record<string, unknown> | undefined {
  const resources = run.constructPathTemplate?.Resources;
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return undefined;
  const definition = resources[logicalId];
  if (definition?.Type !== resourceType) return undefined;
  const properties = definition.Properties as unknown;
  return properties !== null && typeof properties === 'object' && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : undefined;
}

/**
 * A nested stack's row a rollback put back: its outputs came from the earlier secret, so a mask
 * could never be rebuilt. One that takes a `NoEcho` parameter keeps the mask.
 */
function isRestoredSecretRow(deps: NoEchoDeps, logicalId: string, record: ResourceState): boolean {
  if (record.resourceType !== 'AWS::CloudFormation::Stack') return false;
  if (isWrittenFromDeployedTemplate(record.properties)) return false;
  if (!valueMentionsDynamicReference(record.properties)) return false;
  const child = deps.childTemplate?.(logicalId)?.template;
  return child !== undefined && noEchoParameterNamesOf(child).size === 0;
}

function noEchoAttributeNamesFor(
  run: NoEchoRunState,
  logicalId: string,
  record: ResourceState,
  carried: boolean,
  leaves: readonly NoEchoCoordinate[] | undefined,
  persisted: ResourceState,
  secrets: RecordedSecretValues | undefined
): string[] | undefined {
  const attributes = record.attributes ?? {};
  // A public property echoed by a same-named attribute is not secret, but a mask already saved is
  // kept.
  let asPersisted: RecordedSecrecySource | undefined;
  const names = new Set<string>();
  const publicEcho = (name: string): boolean => {
    asPersisted ??= {
      ...persisted,
      properties:
        leaves === undefined
          ? persisted.properties
          : maskAtCoordinates(persisted.properties, leaves),
      noEchoLeaves: leaves ?? persisted.noEchoLeaves,
    };
    return echoesPublicProperty(name, persisted.attributes?.[name], asPersisted);
  };
  let echoed = false;
  for (const coordinate of leaves ?? []) {
    const value = valueAtCoordinate(record.properties, coordinate);
    if (value === undefined || holdsMaskLeaf(value)) continue;
    for (const [name, attribute] of Object.entries(attributes)) {
      if (holdsMaskLeaf(attribute)) continue;
      // The physical id stays in the clear, as does an ARN that merely contains the value; an ARN
      // equal to the value is the value.
      if (typeof attribute === 'string' && attribute === record.physicalId) continue;
      if (isNestedNameAttribute(name, attribute, secrets, record)) continue;
      const sameName =
        coordinate[0] === name && keyOrderFreeJson(attribute) === keyOrderFreeJson(value);
      const embeds =
        typeof value === 'string' &&
        typeof attribute === 'string' &&
        !attribute.startsWith('arn:') &&
        value.length >= MIN_NEEDLE_LENGTH &&
        typeof attribute === 'string' &&
        attribute.includes(value);
      if ((sameName || embeds) && !publicEcho(name)) {
        names.add(name);
        echoed = true;
      }
    }
  }
  // A carried record predates this run's declaration, so the declaration does not apply to it.
  const declared = carried ? undefined : run.noEchoAttributeResources.get(logicalId);
  if (declared === true) {
    for (const name of Object.keys(attributes)) if (!publicEcho(name)) names.add(name);
  } else if (declared !== undefined) {
    for (const name of declared) {
      if (Object.hasOwn(attributes, name) && !publicEcho(name)) names.add(name);
    }
  }
  const prior = noEchoAttributeNamesOf(record);
  for (const name of prior ?? []) {
    if (Object.hasOwn(attributes, name) && holdsMaskLeaf(attributes[name])) names.add(name);
  }
  for (const name of createOnlyCredentialAttributesOf(record.resourceType)) {
    if (Object.hasOwn(attributes, name)) names.add(name);
  }
  if (declared === undefined && prior === undefined && !echoed) return undefined;
  return [...names].sort();
}

/**
 * Attempted item names are masked by value; a *** name never matches a live item, so that item is
 * kept, not removed.
 */
function withNoEchoItemsMasked(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const items = (record as { unsettledItems?: unknown }).unsettledItems;
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return record;
  const secrets = deps.perResourceSecrets().get(logicalId);
  const plaintexts =
    secrets === undefined
      ? []
      : noEchoParameterPlaintextsOf(secrets).filter((plaintext) => plaintext !== '');
  const positioned = new Set<string>();
  for (const json of run.noEchoPositionedValues.get(logicalId) ?? []) {
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      continue;
    }
    if (typeof value === 'string' && value !== '') positioned.add(value);
  }
  if (plaintexts.length === 0 && positioned.size === 0) return record;
  return withAttemptedItemsMasked(record, [...positioned, ...plaintexts]);
}

export function withAttemptedItemsMasked<R extends ResourceState>(
  record: R,
  needles: readonly string[]
): R {
  const items = (record as { unsettledItems?: unknown }).unsettledItems;
  if (typeof items !== 'object' || items === null || Array.isArray(items)) return record;
  const usable = needles.filter((needle) => needle !== '' && !isMaskLeaf(needle));
  if (usable.length === 0) return record;
  let changed = false;
  const masked: Record<string, unknown> = {};
  for (const [path, entries] of Object.entries(items as Record<string, unknown>)) {
    if (!Array.isArray(entries)) {
      masked[path] = entries;
      continue;
    }
    masked[path] = [
      ...new Set(
        entries.map((entry) => {
          if (typeof entry !== 'string') return entry;
          const served = usable.some((needle) => entry.includes(needle));
          if (served) changed = true;
          return served ? '***' : entry;
        })
      ),
    ];
  }
  return changed ? { ...record, unsettledItems: masked } : record;
}

/**
 * An empty noEchoLeaves means positioned, none found: add it only for a bag this deploy wrote from
 * today's template; any other bag only keeps one it had.
 */
export function applyNoEchoPersist(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState,
  scrubbed: ResourceState,
  templateProps: Record<string, unknown> | undefined,
  resources: Record<string, ResourceState>,
  secrets?: RecordedSecretValues,
  carried = false,
  markEmpty = false
): ResourceState {
  const itemsMasked = withNoEchoItemsMasked(run, deps, logicalId, scrubbed);
  const written =
    templateProps !== undefined &&
    secrets !== undefined &&
    isWrittenFromDeployedTemplate(record.properties);
  return withDerivedSecretLeaves(
    record,
    withNoEchoMasked(
      run,
      deps,
      logicalId,
      record,
      written
        ? withRepeatedPropertiesMasked(
            record,
            itemsMasked,
            (key) => deps.keptKeysOf?.(logicalId)?.has(key) === true
          )
        : itemsMasked,
      templateProps,
      resources,
      secrets,
      carried,
      markEmpty
    ),
    templateProps,
    secrets
  );
}

function withNoEchoMasked(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState,
  scrubbed: ResourceState,
  templateProps: Record<string, unknown> | undefined,
  resources: Record<string, ResourceState>,
  secrets: RecordedSecretValues | undefined,
  carried: boolean,
  markEmpty: boolean
): ResourceState {
  const sources = noEchoPositionSources(run, resources);
  if (sources === undefined) return scrubbed;
  const leaves = noEchoLeavesFor(
    run,
    deps,
    logicalId,
    record,
    templateProps,
    secrets === undefined
      ? sources
      : { ...sources, isPublicPiece: (node) => isPublicPiece(secrets, node) },
    scrubbed.properties
  );
  const names = noEchoAttributeNamesFor(
    run,
    logicalId,
    record,
    carried || isRestoredSecretRow(deps, logicalId, record),
    leaves,
    scrubbed,
    secrets
  );
  if (leaves === undefined && names === undefined) return scrubbed;
  const next: ResourceState = { ...scrubbed };
  if (leaves !== undefined) {
    next.properties = maskAtCoordinates(scrubbed.properties, leaves);
    if (scrubbed.observedProperties !== undefined && leaves.length > 0) {
      Object.assign(next, {
        observedProperties: maskObservedAtCoordinates(
          scrubbed.observedProperties,
          record.properties,
          leaves,
          record.resourceType
        ),
      });
    }
    const sameGeneration = isWrittenFromDeployedTemplate(record.properties);
    if (leaves.length > 0 || (markEmpty && sameGeneration)) next.noEchoLeaves = leaves;
    else if (noEchoLeavesOf(scrubbed)?.length !== 0) delete next.noEchoLeaves;
    const marked = new Set(leaves.map((coordinate) => JSON.stringify(coordinate)));
    const exact = (noEchoExactEchoLeavesOf(scrubbed) ?? []).filter((coordinate) =>
      marked.has(JSON.stringify(coordinate))
    );
    if (exact.length > 0) next.noEchoExactEchoLeaves = exact;
    else delete next.noEchoExactEchoLeaves;
  }
  if (names !== undefined) {
    if (scrubbed.attributes !== undefined && names.length > 0) {
      const attributes = { ...scrubbed.attributes };
      for (const name of names) {
        if (Object.hasOwn(attributes, name)) attributes[name] = maskWholeValue(attributes[name]);
      }
      next.attributes = attributes;
    }
    if (names.length > 0) next.noEchoAttributeNames = names;
    else delete next.noEchoAttributeNames;
  }
  warnNoEchoPhysicalId(run, deps, logicalId, record, secrets);
  return next;
}

function withDerivedSecretLeaves(
  record: ResourceState,
  scrubbed: ResourceState,
  templateProps: Record<string, unknown> | undefined,
  secrets: RecordedSecretValues | undefined
): ResourceState {
  if (
    templateProps === undefined ||
    secrets === undefined ||
    !isWrittenFromDeployedTemplate(record.properties)
  ) {
    return withAddedMasksListed(record, scrubbed);
  }
  const { derivedSecretLeaves: _dropped, ...rest } = scrubbed;
  const leaves = derivedSecretCoordinatesOf(templateProps, record.properties, secrets);
  return withAddedMasksListed(
    record,
    leaves.length > 0 ? { ...rest, derivedSecretLeaves: leaves } : rest
  );
}

export function warnNoEchoPhysicalId(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState,
  secrets: RecordedSecretValues | undefined
): void {
  if (secrets === undefined || run.noEchoPhysicalIdWarned.has(logicalId)) return;
  const values = noEchoParameterPlaintextsOf(secrets);
  if (values.length === 0 || typeof record.physicalId !== 'string') return;
  if (!values.some((value) => record.physicalId.includes(value))) return;
  run.noEchoPhysicalIdWarned.add(logicalId);
  deps.logger.warn(
    deps.maskForResource(
      logicalId,
      safeMsg`${logicalId}: its physical id contains a NoEcho parameter value. AWS publishes a resource's name, so cdkd keeps the physical id in state as AWS returns it.`
    )
  );
}

export function seedPersistedNoEchoAttributes(
  run: NoEchoRunState,
  resources: Record<string, ResourceState>
): void {
  run.persistedNoEchoAttributes = new Map();
  for (const [logicalId, record] of Object.entries(resources)) {
    const names = noEchoAttributeNamesOf(record);
    if (names !== undefined && names.length > 0) {
      run.persistedNoEchoAttributes.set(logicalId, new Set(names));
    }
  }
}

export function maskOutputsByPosition(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  outputs: Record<string, unknown>
): Record<string, unknown> {
  const sources = noEchoPositionSources(run);
  if (sources === undefined) return outputs;
  // Template Outputs position every save: partial saves before the outputs pass carry the
  // previous, possibly clear, bag.
  const templateValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, definition] of Object.entries(run.constructPathTemplate?.Outputs ?? {})) {
    templateValues[name] = (definition as { Value?: unknown } | undefined)?.Value;
  }
  if (deps.outputsRun().outputsSourceUsable) {
    for (const [name, value] of Object.entries(deps.outputsRun().outputsTemplateSource)) {
      templateValues[name] = value;
    }
  }
  const coordinates: NoEchoCoordinate[] = noEchoCoordinatesOf(templateValues, outputs, sources);
  // An output derived from a masked attribute (prefix-*** or base64 Kioq) must persist as ***
  // whole, never be sent as a value.
  const attributesOnly: NoEchoPositionSources = { ...sources, parameters: new Set() };
  for (const [name, value] of Object.entries(outputs)) {
    if (
      typeof value === 'string' &&
      !isMaskLeaf(value) &&
      Object.hasOwn(templateValues, name) &&
      readsNoEchoSource(templateValues[name], attributesOnly) &&
      !coordinates.some((c) => c.length === 1 && c[0] === name)
    ) {
      coordinates.push([name]);
    }
  }
  if (coordinates.length === 0) return outputs;
  const maskedValues = new Set(
    coordinates
      .filter((coordinate) => coordinate.length === 1 && typeof coordinate[0] === 'string')
      .map((coordinate) => keyOrderFreeJson(outputs[coordinate[0] as string]))
  );
  const aliasCoordinates: NoEchoCoordinate[] = Object.keys(outputs)
    .filter(
      (key) =>
        !Object.hasOwn(templateValues, key) &&
        outputs[key] !== undefined &&
        !holdsMaskLeaf(outputs[key]) &&
        maskedValues.has(keyOrderFreeJson(outputs[key]))
    )
    .map((key) => [key]);
  return maskAtCoordinates(outputs, [...coordinates, ...aliasCoordinates]);
}

function getAttTargetsOf(node: unknown): [string, string][] {
  const targets: [string, string][] = [];
  const seen = new Set<object>();
  const subVariable = /\$\{([^}!][^}]*)\}/g;
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const record = value as Record<string, unknown>;
    const getAtt = record['Fn::GetAtt'];
    if (typeof getAtt === 'string' && getAtt.indexOf('.') > 0) {
      const dot = getAtt.indexOf('.');
      targets.push([getAtt.slice(0, dot), getAtt.slice(dot + 1)]);
    } else if (
      Array.isArray(getAtt) &&
      typeof getAtt[0] === 'string' &&
      typeof getAtt[1] === 'string'
    ) {
      targets.push([getAtt[0], getAtt[1]]);
    }
    const sub = record['Fn::Sub'];
    const text = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
    if (typeof text === 'string') {
      for (const match of text.matchAll(subVariable)) {
        const name = match[1]!.trim();
        const dot = name.indexOf('.');
        if (dot > 0) targets.push([name.slice(0, dot), name.slice(dot + 1)]);
      }
    }
    for (const child of Object.values(record)) walk(child);
  };
  walk(node);
  return targets;
}

/**
 * Overrides served from the readback are never written to any record; the producer's record keeps
 * its mask.
 */
export async function noEchoAttributeOverridesFor(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  desiredProps: Record<string, unknown>,
  stateResources: Record<string, ResourceState>,
  stackName: string
): Promise<Map<string, Record<string, unknown>> | undefined> {
  const wanted = new Map<string, Set<string>>();
  for (const [logicalId, attribute] of getAttTargetsOf(desiredProps)) {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    if (record === undefined) continue;
    if (noEchoAttributeNamesOf(record)?.includes(attribute) !== true) continue;
    if (!holdsMaskLeaf(record.attributes?.[attribute])) continue;
    if (!deps.perResourceSecrets().has(logicalId)) continue;
    const set = wanted.get(logicalId) ?? new Set<string>();
    set.add(attribute);
    wanted.set(logicalId, set);
  }
  if (wanted.size === 0) return undefined;
  const overrides = new Map<string, Record<string, unknown>>();
  for (const [logicalId, attributes] of wanted) {
    const record = stateResources[logicalId]!;
    let read = run.noEchoAttributeReads.get(logicalId);
    if (read === undefined) {
      read = (async () => {
        try {
          const { provider } = deps.providerRegistry.getProviderFor({
            resourceType: record.resourceType,
            properties: record.properties,
            provisionedBy: record.provisionedBy,
            previousProperties: record.properties,
            ...(deps.pinnedToCcApi?.(stackName, logicalId) === true && { forceCcApi: true }),
          });
          const outcome = await readRecordAttributes({
            provider,
            logicalId,
            resource: record,
            stackName,
            region: deps.stackRegion,
          });
          return outcome.kind === 'read' ? outcome.attributes : undefined;
        } catch {
          return undefined;
        }
      })();
      run.noEchoAttributeReads.set(logicalId, read);
    }
    const live = await read;
    if (live === undefined) continue;
    const secrets = deps.perResourceSecrets().get(logicalId)!;
    const fresh = noEchoParameterPlaintextsOf(secrets);
    const positioned = run.noEchoPositionedValues.get(logicalId) ?? new Set<string>();
    // A piece the producer was sent, which its own pass knows as secret text.
    const pieces = [...derivedSecretTextOf(secrets)].filter(
      (piece) => piece.length >= MIN_NEEDLE_LENGTH && positioned.has(keyOrderFreeJson(piece))
    );
    const served: Record<string, unknown> = {};
    for (const attribute of attributes) {
      if (!Object.hasOwn(live, attribute)) continue;
      const value = live[attribute];
      const matches =
        (typeof value === 'string' &&
          (fresh.some((needle) => value === needle || value.includes(needle)) ||
            pieces.some((piece) => value.includes(piece)))) ||
        (value !== undefined && positioned.has(keyOrderFreeJson(value)));
      if (matches) served[attribute] = value;
    }
    if (Object.keys(served).length > 0) overrides.set(logicalId, served);
  }
  return overrides.size > 0 ? overrides : undefined;
}

export function noEchoDiffComparison(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>,
  parameterValues: Record<string, unknown>,
  stackName?: string
): NoEchoCompareFn | undefined {
  const sources = noEchoPositionSources(run, resources, template, conditions);
  if (sources === undefined) return undefined;
  const compare = noEchoComparison({
    sources,
    values: parameterValues,
    minNeedleLength: MIN_NEEDLE_LENGTH,
    publicTokens: new Set([deps.stackRegion, ...(stackName === undefined ? [] : [stackName])]),
  });
  return (input) => compare(input);
}

export function freshNoEchoParametersWithDeclared(
  inherited: ReadonlySet<string> | undefined,
  template: Pick<CloudFormationTemplate, 'Parameters'>
): ReadonlySet<string> | undefined {
  const all = new Set([...(inherited ?? []), ...noEchoParameterNamesOf(template)]);
  return all.size > 0 ? all : undefined;
}

export function noEchoSourcesOf(
  template: CloudFormationTemplate,
  knownConditions: Record<string, boolean> | undefined,
  resources: Record<string, ResourceState>,
  inheritedNoEchoParameters?: ReadonlySet<string>
): NoEchoPositionSources {
  return {
    parameters: new Set([
      ...noEchoParameterNamesOf(template),
      ...(inheritedNoEchoParameters ?? []),
    ]),
    attributeIsNoEcho: (logicalId, attribute) =>
      noEchoAttributeNamesOf(
        Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined
      )?.includes(attribute) === true,
    ...(knownConditions !== undefined && { conditions: knownConditions }),
  };
}

export function noEchoComparisonForTemplate(
  template: CloudFormationTemplate,
  knownConditions: Record<string, boolean> | undefined,
  values: Record<string, unknown> | undefined,
  resources: Record<string, ResourceState>,
  publicTokens?: ReadonlySet<string>,
  inheritedNoEchoParameters?: ReadonlySet<string>
): NoEchoCompareFn | undefined {
  const sources = noEchoSourcesOf(template, knownConditions, resources, inheritedNoEchoParameters);
  const compare = noEchoComparison({
    sources,
    values: values ?? {},
    minNeedleLength: MIN_NEEDLE_LENGTH,
    ...(publicTokens !== undefined && { publicTokens }),
  });
  return (input) => compare(input);
}
