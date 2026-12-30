import type { DeployEngine } from '../../deploy-engine.js';
import type { ResourceState } from '../../../types/state.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { withRebaselinedFingerprints } from '../../masked-property-fingerprints.js';
import {
  type NoEchoCoordinate,
  noEchoLeavesOf,
  valueAtCoordinate,
} from '../../secret-redaction.js';
import { setAtCoordinate } from './helpers.js';

/** Records, unmasked, the leaves of a removed `NoEcho` that AWS confirmed on an unsent update. */
export function settleStaleHeldLeaves(
  engine: DeployEngine,
  input: {
    logicalId: string;
    stateResources: Record<string, ResourceState>;
    currentResource: ResourceState;
    resolvedProps: Record<string, unknown>;
    staleCoordinates: readonly NoEchoCoordinate[];
    staleUnmovedKeys: ReadonlySet<string>;
    staleUnprovableKeys: ReadonlySet<string>;
    heldKeys: ReadonlySet<string>;
  }
): void {
  const { logicalId, stateResources, currentResource, resolvedProps, heldKeys } = input;
  const { staleCoordinates, staleUnmovedKeys, staleUnprovableKeys } = input;
  // Keys in `staleUnprovableKeys` keep stale leaves, or every later deploy reads them as moved
  // and refuses.
  const staleHeld = staleCoordinates.filter(
    (coordinate) =>
      typeof coordinate[0] === 'string' &&
      heldKeys.has(coordinate[0]) &&
      !staleUnprovableKeys.has(coordinate[0])
  );
  if (staleHeld.length === 0) return;
  let properties = currentResource.properties;
  for (const coordinate of staleHeld) {
    properties = setAtCoordinate(
      properties,
      coordinate,
      valueAtCoordinate(resolvedProps, coordinate)
    );
  }
  const remaining = (noEchoLeavesOf(currentResource) ?? []).filter(
    (coordinate) =>
      !staleHeld.some((stale) => keyOrderFreeJson(stale) === keyOrderFreeJson(coordinate))
  );
  const { noEchoLeaves: _dropped, ...rest } = currentResource;
  const today = engine.secretsRun.perResourceInputFingerprints.get(logicalId) ?? {};
  const restamped = Object.fromEntries(
    [...staleUnmovedKeys]
      .filter((key) => heldKeys.has(key) && Object.hasOwn(today, key))
      .map((key) => [key, today[key]!])
  );
  stateResources[logicalId] = withRebaselinedFingerprints(
    {
      ...rest,
      properties,
      ...(remaining.length > 0 && { noEchoLeaves: remaining.map((c) => [...c]) }),
    },
    restamped
  );
}
