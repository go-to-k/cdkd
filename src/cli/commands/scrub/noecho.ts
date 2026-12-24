import {
  holdsMaskLeaf,
  isMaskLeaf,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import {
  canonicalCoordinates,
  isSameGenerationBag,
  maskAtCoordinates,
  maskObservedAtCoordinates,
  maskWholeValue,
  noEchoCoordinatesOf,
  noEchoLeavesOf,
  readsNoEchoSource,
  statusCodeKeyedListAt,
  type NoEchoPositionSources,
  isSingleDynamicReferenceToken,
  recordNoEchoParameterFreshValue,
  valueAtCoordinate,
  type NoEchoCoordinate,
  physicalNameCopiesOf,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import {
  noEchoAttributeNamesOf,
  noEchoExactEchoLeavesOf,
  noEchoParameterNamesOf,
  withAttemptedItemsMasked,
} from '../../../deployment/deploy-engine/noecho.js';
import type { StackState } from '../../../types/state.js';
import { exactNoEchoOutputMask } from './noecho-output-exact.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';

export interface ScrubNoEchoPlan {
  readonly leaves: NoEchoCoordinate[];
  readonly stored: ReadonlyArray<{ coordinate: NoEchoCoordinate; value: unknown; needle: boolean }>;
  readonly attributeNames: readonly string[];
}

function holdsMaskedAttribute(
  resources: StackState['resources'],
  logicalId: string,
  attribute: string
): boolean {
  const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  const attributes = record?.attributes;
  return (
    attributes !== undefined &&
    // The record says why it is masked.
    [record?.noEchoLeaves, record?.derivedSecretLeaves].some((leaves) => !!leaves?.length) &&
    Object.hasOwn(attributes, attribute) &&
    isMaskLeaf(attributes[attribute])
  );
}

/**
 * A stored plaintext is a needle only for its own record, never stack-wide: it must not rewrite
 * another record's literal.
 */
export function planScrubNoEcho(
  state: StackState,
  template: CloudFormationTemplate,
  templateProps: ReadonlyMap<string, Record<string, unknown>>,
  conditions: Record<string, boolean>,
  passedParameters: readonly string[] = [],
  conditionalParameters: readonly string[] = [],
  pseudo: ReadonlyMap<string, string> = new Map()
): {
  byLogicalId: Map<string, ScrubNoEchoPlan>;
  outputKeys: string[];
  changesAny: boolean;
  parameters: ReadonlySet<string>;
  sources: NoEchoPositionSources;
  needleSources: NoEchoPositionSources;
} {
  const byLogicalId = new Map<string, ScrubNoEchoPlan>();
  const parameters = new Set([...noEchoParameterNamesOf(template), ...passedParameters]);
  const resources = state.resources ?? {};
  const declared = new Map<string, Set<string>>();
  for (const [id, record] of Object.entries(resources)) {
    declared.set(id, new Set(noEchoAttributeNamesOf(record) ?? []));
  }
  const sources = {
    parameters,
    attributeIsNoEcho: (id: string, attribute: string): boolean =>
      declared.get(id)?.has(attribute) === true,
    ...(Object.keys(conditions).length > 0 && { conditions }),
  };
  const persisted = (value: unknown): boolean =>
    holdsMaskLeaf(value) || (typeof value === 'string' && isSingleDynamicReferenceToken(value));
  const templateResources = template.Resources ?? {};
  const eligible = Object.entries(resources).filter(
    ([logicalId, record]) =>
      templateProps.has(logicalId) &&
      Object.hasOwn(templateResources, logicalId) &&
      templateResources[logicalId]?.Type === record.resourceType
  );
  const positionFrom = (
    params: ReadonlySet<string>,
    names: Map<string, Set<string>>
  ): Map<string, NoEchoCoordinate[]> => {
    const from = {
      ...sources,
      parameters: params,
      attributeIsNoEcho: (id: string, attribute: string): boolean =>
        names.get(id)?.has(attribute) === true || holdsMaskedAttribute(resources, id, attribute),
    };
    const leavesOf = new Map<string, NoEchoCoordinate[]>();
    for (let round = 0; round <= eligible.length; round++) {
      let grew = false;
      for (const [logicalId, record] of eligible) {
        // An empty `noEchoLeaves` is positioned from the template like an absent one, so a later
        // NoEcho declaration counts.
        const own = noEchoLeavesOf(record);
        const leaves = canonicalCoordinates(
          (own !== undefined && own.length > 0 ? own : undefined) ??
            noEchoCoordinatesOf(
              templateProps.get(logicalId),
              record.properties,
              {
                ...from,
                resourceType: record.resourceType,
                resolverOrder: isSameGenerationBag(record.properties),
              },
              undefined,
              {
                // Text built from a masked attribute is as secret as a whole copy of it.
                maskedAt: maskWholeValue(record.properties),
              }
            )
        );
        leavesOf.set(logicalId, leaves);
        for (const [name, attribute] of Object.entries(record.attributes ?? {})) {
          if (attribute === record.physicalId || persisted(attribute)) continue;
          const echoes = leaves.some(
            (coordinate) =>
              coordinate[0] === name &&
              JSON.stringify(valueAtCoordinate(record.properties, coordinate)) ===
                JSON.stringify(attribute)
          );
          const recordNames = names.get(logicalId)!;
          if (echoes && !recordNames.has(name)) {
            recordNames.add(name);
            grew = true;
          }
        }
      }
      if (!grew) break;
    }
    return leavesOf;
  };
  const leavesOf = positionFrom(parameters, declared);
  const conditional = new Set(conditionalParameters);
  const needleParameters = new Set([...parameters].filter((name) => !conditional.has(name)));
  const needleDeclared =
    conditional.size === 0
      ? declared
      : new Map(
          Object.entries(resources).map(([id, record]) => [
            id,
            new Set(noEchoAttributeNamesOf(record) ?? []),
          ])
        );
  const needleLeavesOf =
    conditional.size === 0 ? leavesOf : positionFrom(needleParameters, needleDeclared);
  let changesAny = false;
  for (const [logicalId, record] of eligible) {
    const leaves = leavesOf.get(logicalId) ?? [];
    const attributeNames = [...(declared.get(logicalId) ?? [])].sort();
    if (leaves.length === 0 && attributeNames.length === 0) continue;
    const stored: Array<{ coordinate: NoEchoCoordinate; value: unknown; needle: boolean }> = [];
    const needleCoordinates = new Set(
      (needleLeavesOf.get(logicalId) ?? []).map((coordinate) => JSON.stringify(coordinate))
    );
    for (const coordinate of leaves) {
      const value = valueAtCoordinate(record.properties, coordinate);
      if (value === undefined || value === null || persisted(value)) continue;
      stored.push({
        coordinate,
        value,
        needle:
          !statusCodeKeyedListAt(record.resourceType, coordinate).length &&
          needleCoordinates.has(JSON.stringify(coordinate)),
      });
    }
    byLogicalId.set(logicalId, { leaves, stored, attributeNames });
    const unmaskedAttribute = attributeNames.some(
      (name) => Object.hasOwn(record.attributes ?? {}, name) && !persisted(record.attributes![name])
    );
    if (
      stored.length > 0 ||
      unmaskedAttribute ||
      (leaves.length > 0 && JSON.stringify(record.noEchoLeaves) !== JSON.stringify(leaves))
    ) {
      changesAny = true;
    }
  }
  const outputSources = { parameters, attributeIsNoEcho: sources.attributeIsNoEcho };
  const outputKeys: string[] = [];
  const stored = state.outputs as unknown;
  if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [key, output] of Object.entries(template.Outputs ?? {})) {
      if (!Object.hasOwn(stored, key)) continue;
      const value = (stored as Record<string, unknown>)[key];
      if (value === undefined || value === null || persisted(value)) continue;
      const outputValue = (output as { Value?: unknown } | undefined)?.Value;
      if (!readsNoEchoSource(outputValue, outputSources)) continue;
      const exact = exactNoEchoOutputMask(value, outputValue, outputSources, pseudo);
      if (JSON.stringify(exact) === JSON.stringify(value)) continue;
      outputKeys.push(key);
    }
  }
  if (outputKeys.length > 0) changesAny = true;
  return {
    byLogicalId,
    outputKeys,
    changesAny,
    parameters,
    sources: outputSources,
    needleSources: {
      parameters: needleParameters,
      attributeIsNoEcho: (id: string, attribute: string): boolean =>
        needleDeclared.get(id)?.has(attribute) === true,
    },
  };
}

export function scrubMigrationNeedles(
  plan: ScrubNoEchoPlan | undefined,
  publicTokens: ReadonlySet<string>
): RecordedSecretValues | undefined {
  if (plan === undefined || plan.stored.length === 0) return undefined;
  const needles: RecordedSecretValues = new Map();
  for (const { value, needle } of plan.stored) {
    if (needle) recordNoEchoParameterFreshValue(value, needles, publicTokens);
  }
  return needles.size > 0 ? needles : undefined;
}

export function maskScrubNoEchoOutputs(
  outputs: Record<string, unknown> | undefined,
  keys: readonly string[],
  declared: ReadonlySet<string>,
  aliasOf: ReadonlyMap<string, string>,
  exact?: {
    templateOutputs: Record<string, unknown>;
    sources: NoEchoPositionSources;
    pseudo: ReadonlyMap<string, string>;
  }
): Record<string, unknown> | undefined {
  if (outputs === undefined || keys.length === 0) return outputs;
  const ownAliases = new Set(keys.flatMap((key) => (aliasOf.has(key) ? [aliasOf.get(key)!] : [])));
  const otherAliases = new Set(
    [...aliasOf].filter(([key]) => !keys.includes(key)).map(([, alias]) => alias)
  );
  // An alias with the same stored value takes that key's form, or is masked whole if such keys'
  // forms differ. An output's own alias is always masked whole.
  const formOfKey = new Map<string, unknown>();
  const formOfSpelling = new Map<string, unknown>();
  for (const key of keys) {
    if (!Object.hasOwn(outputs, key)) continue;
    const templateValue = (exact?.templateOutputs[key] as { Value?: unknown } | undefined)?.Value;
    const form =
      exact === undefined
        ? maskWholeValue(outputs[key])
        : exactNoEchoOutputMask(outputs[key], templateValue, exact.sources, exact.pseudo);
    formOfKey.set(key, form);
    const spelling = JSON.stringify(outputs[key]);
    const seen = formOfSpelling.get(spelling);
    formOfSpelling.set(
      spelling,
      formOfSpelling.has(spelling) && JSON.stringify(seen) !== JSON.stringify(form)
        ? maskWholeValue(outputs[key])
        : form
    );
  }
  const masked: Record<string, unknown> = nullPrototypeRecord();
  for (const [key, value] of Object.entries(outputs)) {
    const spelling = JSON.stringify(value);
    const byValue = !declared.has(key) && !otherAliases.has(key) && formOfSpelling.has(spelling);
    if (formOfKey.has(key)) masked[key] = formOfKey.get(key);
    else if (keys.includes(key)) masked[key] = maskWholeValue(value);
    else if (ownAliases.has(key)) masked[key] = maskWholeValue(value);
    else if (byValue) masked[key] = formOfSpelling.get(spelling);
    else masked[key] = value;
  }
  return masked;
}

export function applyScrubNoEcho(
  scrubbed: StackState['resources'][string],
  record: StackState['resources'][string],
  plan: ScrubNoEchoPlan | undefined
): StackState['resources'][string] {
  if (plan === undefined) return scrubbed;
  const { leaves, attributeNames } = plan;
  const next: StackState['resources'][string] = {
    ...scrubbed,
    properties: maskAtCoordinates(scrubbed.properties, leaves),
    ...(leaves.length > 0 && { noEchoLeaves: leaves.map((coordinate) => [...coordinate]) }),
    ...(scrubbed.observedProperties !== undefined && {
      observedProperties: maskObservedAtCoordinates(
        scrubbed.observedProperties,
        record.properties,
        leaves,
        record.resourceType
      ),
    }),
  };
  const marked = new Set(leaves.map((coordinate) => JSON.stringify(coordinate)));
  const exact = noEchoExactEchoLeavesOf(scrubbed);
  if (exact !== undefined) {
    const kept = exact.filter((coordinate) => marked.has(JSON.stringify(coordinate)));
    if (kept.length > 0) next.noEchoExactEchoLeaves = kept;
    else delete next.noEchoExactEchoLeaves;
  }
  const attributes = next.attributes;
  if (attributes !== undefined && attributes !== null && attributeNames.length > 0) {
    const masked = { ...attributes };
    for (const name of attributeNames) {
      if (Object.hasOwn(masked, name)) masked[name] = maskWholeValue(masked[name]);
    }
    next.attributes = masked;
    next.noEchoAttributeNames = [...attributeNames];
  }
  const needles = leaves.flatMap((coordinate) => {
    const value = valueAtCoordinate(record.properties, coordinate);
    return typeof value === 'string' && value !== '' ? [value] : [];
  });
  return withAttemptedItemsMasked(next, needles);
}

export function withoutFnIf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutFnIf);
  if (value === null || typeof value !== 'object') return value;
  if (Object.hasOwn(value, 'Fn::If')) return null;
  const out: Record<string, unknown> = nullPrototypeRecord();
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = withoutFnIf(inner);
  }
  return out;
}

export function noEchoFilledRowParameters(
  rowProperties: unknown,
  sources: NoEchoPositionSources,
  needleSources: NoEchoPositionSources
): { names: string[]; conditional: string[] } {
  const names: string[] = [];
  const conditional: string[] = [];
  if (rowProperties === null || typeof rowProperties !== 'object') return { names, conditional };
  const passed = (rowProperties as Record<string, unknown>)['Parameters'];
  if (passed === null || typeof passed !== 'object' || Array.isArray(passed)) {
    return { names, conditional };
  }
  const unconditioned: NoEchoPositionSources = {
    parameters: sources.parameters,
    ...(sources.attributeIsNoEcho !== undefined && {
      attributeIsNoEcho: sources.attributeIsNoEcho,
    }),
  };
  for (const [name, value] of Object.entries(passed as Record<string, unknown>)) {
    if (!readsNoEchoSource(value, unconditioned)) continue;
    names.push(name);
    if (!readsNoEchoSource(withoutFnIf(value), needleSources)) conditional.push(name);
  }
  return { names, conditional };
}

export function copiesOfParentRow(bag: RecordedSecretValues): {
  inheritedPhysicalNameCopies?: ReadonlySet<string>;
} {
  const copies = physicalNameCopiesOf.get(bag);
  return copies === undefined || copies.size === 0 ? {} : { inheritedPhysicalNameCopies: copies };
}
