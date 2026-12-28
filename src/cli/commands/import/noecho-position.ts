import { getLogger } from '../../../utils/logger.js';
import {
  noEchoAttributeNamesOf,
  noEchoParameterNamesOf,
} from '../../../deployment/deploy-engine/noecho.js';
import {
  canonicalCoordinates,
  maskAtCoordinates,
  maskWholeValue,
  noEchoCoordinatesOf,
  readsNoEchoSource,
  type NoEchoPositionSources,
  echoesNoEchoLeaf,
  valueAtCoordinate,
  type NoEchoCoordinate,
} from '../../../deployment/secret-redaction.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import type { ObservedBaselineRefusals } from './types.js';

export interface NoEchoImportInput {
  readonly template: Record<string, unknown>;
  readonly resolved: Record<string, unknown>;
  readonly attributes: Record<string, unknown> | undefined;
  readonly numbers?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Iterate to a fixed point: a producer's NoEcho declaration positions consumers in any record
 * order.
 */
export function positionImportedNoEcho(
  stackState: StackState,
  inputs: ReadonlyMap<string, NoEchoImportInput>,
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>,
  refusals: ObservedBaselineRefusals,
  logger: ReturnType<typeof getLogger>,
  inheritedNoEchoParameters: ReadonlySet<string> = new Set()
): void {
  if (inputs.size === 0) return;
  const resources = stackState.resources ?? {};
  const declared = new Map<string, Set<string>>();
  for (const [id, record] of Object.entries(resources)) {
    const names = noEchoAttributeNamesOf(record);
    if (names !== undefined) declared.set(id, new Set(names));
  }
  const sources = {
    parameters: new Set([...noEchoParametersOrAll(template), ...inheritedNoEchoParameters]),
    attributeIsNoEcho: (id: string, attribute: string): boolean =>
      declared.get(id)?.has(attribute) === true,
    ...(Object.keys(conditions).length > 0 && { conditions }),
  };
  const leavesOf = new Map<string, NoEchoCoordinate[]>();
  const failed = new Set<string>();
  for (let round = 0; round <= inputs.size; round++) {
    let grew = false;
    for (const [id, input] of inputs) {
      let leaves: NoEchoCoordinate[];
      if (failed.has(id)) {
        // Cache only that the walk failed, never old coordinates: a later producer may declare
        // another secret attribute.
        leaves = topLevelNoEchoProperties(input.template, sources);
      } else {
        try {
          leaves = canonicalCoordinates(
            noEchoCoordinatesOf(input.template, input.resolved, {
              ...sources,
              ...(Object.hasOwn(resources, id) && { resourceType: resources[id]!.resourceType }),
              resolverOrder: true,
            })
          );
        } catch (err) {
          logger.debug(
            safeMsg`NoEcho position walk failed for imported ${id}: ${err instanceof Error ? err.name : typeof err} — masking each property that reads a NoEcho source whole and refusing its baseline, fail-closed.`
          );
          leaves = topLevelNoEchoProperties(input.template, sources);
          failed.add(id);
          refusals.add(id);
        }
      }
      leavesOf.set(id, leaves);
      const physicalId = Object.hasOwn(resources, id) ? resources[id]!.physicalId : undefined;
      for (const [name, attribute] of Object.entries(input.attributes ?? {})) {
        if (attribute === physicalId) continue;
        const echoes = leaves.some(
          (coordinate) =>
            coordinate[0] === name &&
            echoesNoEchoLeaf(
              { coordinate, value: valueAtCoordinate(input.resolved, coordinate) },
              name,
              attribute,
              input.numbers
            )
        );
        if (!echoes) continue;
        let names = declared.get(id);
        if (names === undefined) {
          names = new Set();
          declared.set(id, names);
        }
        if (!names.has(name)) {
          names.add(name);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  for (const [id, leaves] of leavesOf) {
    if (!Object.hasOwn(resources, id)) continue;
    const resource = resources[id]!;
    if (leaves.length > 0) {
      resource.properties = maskAtCoordinates(resource.properties, leaves);
    }
    // An empty noEchoLeaves is meaningful: the record was positioned and holds none.
    resource.noEchoLeaves = leaves.map((coordinate) => [...coordinate]);
    const names = declared.get(id);
    const echoed = [...(names ?? [])].filter(
      (name) => resource.attributes !== undefined && Object.hasOwn(resource.attributes, name)
    );
    if (echoed.length > 0 && resource.attributes !== undefined) {
      const attributes = { ...resource.attributes };
      for (const name of echoed) attributes[name] = maskWholeValue(attributes[name]);
      resource.attributes = attributes;
      resource.noEchoAttributeNames = [
        ...new Set([...(noEchoAttributeNamesOf(resource) ?? []), ...echoed]),
      ].sort();
    }
  }
}

function topLevelNoEchoProperties(
  template: Record<string, unknown>,
  sources: NoEchoPositionSources
): NoEchoCoordinate[] {
  const leaves: NoEchoCoordinate[] = [];
  for (const [key, value] of Object.entries(template)) {
    let reads: boolean;
    try {
      reads = readsNoEchoSource(value, sources);
    } catch {
      reads = true;
    }
    if (reads) leaves.push([key]);
  }
  return canonicalCoordinates(leaves);
}

function noEchoParametersOrAll(template: CloudFormationTemplate): Set<string> {
  try {
    return noEchoParameterNamesOf(template);
  } catch {
    try {
      return new Set(Object.keys((template.Parameters ?? {}) as object));
    } catch {
      return new Set();
    }
  }
}
