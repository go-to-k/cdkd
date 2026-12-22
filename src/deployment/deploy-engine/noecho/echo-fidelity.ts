import type { ResourceState } from '../../../types/state.js';
import {
  canonicalCoordinates,
  carriesSecretMask,
  maskAtCoordinates,
  noEchoCoordinatesOf,
  SECRET_MASK,
  valueAtCoordinate,
  type NoEchoCoordinate,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import type { FreshNoEchoReadback } from '../../deploy-value-equality.js';
import { getCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import { noEchoPositionSources, type NoEchoDeps, type NoEchoRunState } from '../noecho.js';

export function noEchoExactEchoLeavesOf(
  record: { noEchoExactEchoLeaves?: unknown } | undefined
): string[][] | undefined {
  const field = record?.noEchoExactEchoLeaves;
  if (!Array.isArray(field)) return undefined;
  const out: string[][] = [];
  for (const entry of field) {
    if (!Array.isArray(entry) || entry.length === 0) return undefined;
    if (!entry.every((segment) => typeof segment === 'string')) return undefined;
    out.push([...(entry as string[])]);
  }
  return out;
}

export interface EchoFidelityCandidate {
  readonly coordinate: readonly string[];
  readonly plaintext: string;
}

export function echoFidelityCandidates(
  coordinates: readonly NoEchoCoordinate[],
  resolved: Record<string, unknown>,
  createOnly: ReadonlyArray<readonly string[]>
): EchoFidelityCandidate[] {
  const out: EchoFidelityCandidate[] = [];
  for (const coordinate of coordinates) {
    if (!coordinate.every((segment): segment is string => typeof segment === 'string')) continue;
    const keys = coordinate as readonly string[];
    if (
      !createOnly.some((path) => path.length <= keys.length && path.every((s, i) => s === keys[i]))
    )
      continue;
    const plaintext = valueAtCoordinate(resolved, keys);
    if (typeof plaintext !== 'string' || carriesSecretMask(plaintext)) continue;
    out.push({ coordinate: keys, plaintext });
  }
  return out;
}

/**
 * Count only a readback handed the mask there: a provider projecting from the record reports the
 * mask, not AWS's value.
 */
function reportedLeafAt(
  live: Record<string, unknown>,
  handed: Record<string, unknown>,
  candidate: EchoFidelityCandidate
): string | undefined {
  if (valueAtCoordinate(handed, candidate.coordinate) !== SECRET_MASK) return undefined;
  const leaf = valueAtCoordinate(live, candidate.coordinate);
  return typeof leaf === 'string' && !carriesSecretMask(leaf) ? leaf : undefined;
}

export function echoesExactlyAt(
  live: Record<string, unknown>,
  handed: Record<string, unknown>,
  candidate: EchoFidelityCandidate
): boolean {
  return reportedLeafAt(live, handed, candidate) === candidate.plaintext;
}

export function provesEchoChangeAt(
  live: Record<string, unknown>,
  handed: Record<string, unknown>,
  candidate: EchoFidelityCandidate
): boolean {
  const reported = reportedLeafAt(live, handed, candidate);
  return reported !== undefined && reported !== candidate.plaintext;
}

export function noteNoEchoExactEchoes(
  run: NoEchoRunState,
  logicalId: string,
  physicalId: string,
  read: FreshNoEchoReadback,
  handed: Record<string, unknown>,
  candidates: readonly EchoFidelityCandidate[],
  mode: 'set' | 'add'
): void {
  const exact =
    'failure' in read
      ? []
      : candidates
          .filter((candidate) => echoesExactlyAt(read.live, handed, candidate))
          .map((candidate) => [...candidate.coordinate]);
  const noted = run.noEchoExactEchoes.get(logicalId);
  const previous = mode === 'add' && noted?.physicalId === physicalId ? noted.coordinates : [];
  run.noEchoExactEchoes.set(logicalId, {
    physicalId,
    coordinates: sortedCoordinates([...previous, ...exact]),
  });
}

function sortedCoordinates(coordinates: readonly (readonly string[])[]): string[][] {
  const keyed = new Map<string, string[]>();
  for (const coordinate of coordinates) keyed.set(JSON.stringify(coordinate), [...coordinate]);
  return [...keyed.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, c]) => c);
}

/**
 * Hand the provider a masked copy of the record, never the resolved bag, so only what AWS reports
 * can match.
 */
export async function establishNoEchoEchoFidelity(
  run: NoEchoRunState,
  deps: NoEchoDeps,
  logicalId: string,
  record: ResourceState,
  resolvedProps: Record<string, unknown>,
  stateResources: Record<string, ResourceState>,
  secrets: RecordedSecretValues
): Promise<void> {
  run.noEchoExactEchoes.delete(logicalId);
  const templateProps = deps.perResourceTemplateProps().get(logicalId);
  const sources = noEchoPositionSources(run, stateResources);
  if (templateProps === undefined || sources === undefined || sources.parameters.size === 0) {
    return;
  }
  const coordinates = canonicalCoordinates(
    noEchoCoordinatesOf(templateProps, resolvedProps, {
      parameters: sources.parameters,
      ...(sources.conditions !== undefined && { conditions: sources.conditions }),
    })
  );
  if (coordinates.length === 0) return;
  const createOnly = await getCreateOnlyPropertyPaths(record.resourceType).catch(
    () => [] as ReadonlyArray<readonly string[]>
  );
  const candidates = echoFidelityCandidates(coordinates, resolvedProps, createOnly);
  if (candidates.length === 0) return;
  const handed = { ...record, properties: maskAtCoordinates(record.properties, coordinates) };
  const read = await deps.readReaderForFreshNoEchoCeiling(logicalId, handed, secrets);
  noteNoEchoExactEchoes(
    run,
    logicalId,
    record.physicalId,
    read,
    handed.properties,
    candidates,
    'set'
  );
}

export function withNoEchoExactEchoes(
  run: NoEchoRunState,
  logicalId: string,
  record: ResourceState
): ResourceState {
  const noted = run.noEchoExactEchoes.get(logicalId);
  if (noted === undefined || noted.coordinates.length === 0) return record;
  if (noted.physicalId !== record.physicalId) return record;
  const merged = sortedCoordinates([
    ...(noEchoExactEchoLeavesOf(record) ?? []),
    ...noted.coordinates,
  ]);
  return { ...record, noEchoExactEchoLeaves: merged };
}
