import type { PseudoParameterName } from '../../intrinsic-resolver/pseudo-parameter-values.js';
import { mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import type { ResourceState } from '../../../types/state.js';
import {
  noEchoLeavesOf,
  valueAtCoordinate,
  type FreshNoEchoLeaf,
  type NoEchoPositionSources,
} from '../../secret-redaction.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { setAtCoordinate } from './helpers.js';
import {
  maskedPropertyFingerprintsOf,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import { subPlaceholders } from '../../masked-property-fingerprints/input-walk.js';
import { tryGetTopLevelWriteOnlyProperties } from '../../../provisioning/write-only-properties.js';
import {
  noEchoMacInputBindingsOf,
  noEchoMacParametersOf,
  noEchoMacVerdict,
  noEchoValueMacsOf,
  type NoEchoMac,
} from '../../noecho-value-macs.js';

type Coordinate = readonly (string | number)[];

function covers(coordinate: Coordinate, key: string, leafPath: readonly (string | number)[]) {
  if (coordinate[0] !== key) return false;
  const rest = coordinate.slice(1);
  return rest.length <= leafPath.length && rest.every((segment, i) => segment === leafPath[i]);
}

export type MacWriteOnlyLookups = Map<string, Promise<ReadonlySet<string> | undefined>>;

export function macWriteOnlyKeys(
  resourceType: string,
  lookups: MacWriteOnlyLookups
): Promise<ReadonlySet<string> | undefined> {
  let lookup = lookups.get(resourceType);
  if (lookup === undefined) {
    lookup = tryGetTopLevelWriteOnlyProperties(resourceType);
    lookups.set(resourceType, lookup);
  }
  return lookup;
}

const PURE_INTRINSICS = new Set([
  'Fn::Join',
  'Fn::Select',
  'Fn::Split',
  'Fn::Base64',
  'Fn::ToJsonString',
  'Fn::Length',
]);

const STACK_CONSTANT_PSEUDO_PARAMETERS = new Set<string>([
  'AWS::AccountId',
  'AWS::Region',
  'AWS::Partition',
  'AWS::URLSuffix',
  'AWS::StackName',
  'AWS::StackId',
  'AWS::NoValue',
] satisfies PseudoParameterName[]);

/**
 * Only pure inputs qualify: anything else can move while the template text and NoEcho MACs stay
 * equal.
 */
export function readsOnlyNoEchoParameters(value: unknown, noEcho: ReadonlySet<string>): boolean {
  const named = (name: string, locals?: ReadonlySet<string>): boolean =>
    noEcho.has(name) || STACK_CONSTANT_PSEUDO_PARAMETERS.has(name) || locals?.has(name) === true;
  // A `{{resolve:` token joined into a NoEcho leaf is masked with it, so a newer secret version
  // would hide behind an equal MAC.
  const token = (text: string): boolean => mentionsDynamicReference(text);
  const walk = (node: unknown, joined: boolean): boolean => {
    if (typeof node === 'string') return !(joined && token(node));
    if (node === null || typeof node !== 'object') return true;
    if (Array.isArray(node)) return node.every((item) => walk(item, joined));
    const record = node as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1) {
      const key = keys[0]!;
      const operand = record[key];
      if (key === 'Ref') return typeof operand === 'string' && named(operand);
      if (key === 'Fn::Sub') {
        const [text, map] = Array.isArray(operand) ? operand : [operand, undefined];
        if (typeof text !== 'string' || token(text)) return false;
        const locals =
          map !== null && typeof map === 'object' && !Array.isArray(map)
            ? new Set(Object.keys(map as object))
            : undefined;
        if (map !== undefined && locals === undefined) return false;
        if (locals !== undefined && !Object.values(map as object).every((v) => walk(v, true))) {
          return false;
        }
        return subPlaceholders(text).every((name) => named(name, locals));
      }
      if (PURE_INTRINSICS.has(key)) return walk(operand, true);
      if (key.startsWith('Fn::') || key === 'Condition') return false;
    }
    if (keys.some((key) => key === 'Ref' || key === 'Condition' || key.startsWith('Fn::'))) {
      return false;
    }
    return Object.values(record).every((child) => walk(child, joined));
  };
  return walk(value, false);
}

function boundAndEqual(recorded: string | undefined, today: string | undefined): boolean {
  return recorded !== undefined && today !== undefined && recorded === today;
}

export function noEchoMacVerdicts(args: {
  candidates: ReadonlySet<string>;
  record: ResourceState;
  templateProperties: Record<string, unknown>;
  sources: NoEchoPositionSources | undefined;
  pendingParameterLeaves: ReadonlyMap<string, readonly FreshNoEchoLeaf[]>;
  parameterCoordinates: readonly Coordinate[];
  staleCoordinates: readonly Coordinate[];
  movedAsWritten: (key: string) => boolean;
  unsettledNames: ReadonlySet<string>;
  current: ReadonlyMap<string, NoEchoMac> | undefined;
  inputBindings?: ReadonlyMap<string, string> | undefined;
}): { confirmed: Set<string>; changed: Set<string>; readsOther: Set<string> } {
  const confirmed = new Set<string>();
  const changed = new Set<string>();
  const readsOther = new Set<string>();
  const none = { confirmed, changed, readsOther };
  if (args.current === undefined || args.candidates.size === 0) return none;
  const recorded = noEchoValueMacsOf(args.record);
  if (recorded.size === 0) return none;
  const fingerprinted = maskedPropertyFingerprintsOf(args.record);
  const bound = noEchoMacInputBindingsOf(args.record);
  for (const key of args.candidates) {
    if (!recorded.has(key) || !fingerprinted.has(key)) continue;
    if (args.movedAsWritten(key) || args.unsettledNames.has(key)) continue;
    if (!Object.hasOwn(args.templateProperties, key)) continue;
    if (args.staleCoordinates.some((coordinate) => coordinate[0] === key)) continue;
    const leaves = args.pendingParameterLeaves.get(key) ?? [];
    if (leaves.length === 0) continue;
    const positioned = leaves.every((leaf) =>
      args.parameterCoordinates.some((coordinate) => covers(coordinate, key, leaf.path))
    );
    if (!positioned) continue;
    const parameters = noEchoMacParametersOf(args.templateProperties[key], args.sources);
    const verdict = noEchoMacVerdict(recorded.get(key), parameters, args.current);
    if (verdict === 'confirmed') {
      const noEcho = args.sources?.parameters ?? new Set<string>();
      if (readsOnlyNoEchoParameters(args.templateProperties[key], noEcho)) confirmed.add(key);
      else if (boundAndEqual(bound.get(key), args.inputBindings?.get(key))) confirmed.add(key);
      else readsOther.add(key);
    } else if (verdict === 'changed') changed.add(key);
  }
  return none;
}

/** `record` with the value AWS holds at each of `coordinates`; `undefined` where there are none. */
export function withStaleHeldValues(
  record: ResourceState,
  resolvedProps: Record<string, unknown>,
  held: {
    coordinates: readonly (readonly (string | number)[])[];
    unmovedKeys: readonly string[];
    inputs: Readonly<Record<string, string>>;
  }
): ResourceState | undefined {
  if (held.coordinates.length === 0) return undefined;
  let properties = record.properties;
  for (const coordinate of held.coordinates) {
    properties = setAtCoordinate(
      properties,
      coordinate,
      valueAtCoordinate(resolvedProps, coordinate)
    );
  }
  const remaining = (noEchoLeavesOf(record) ?? []).filter(
    (coordinate) =>
      !held.coordinates.some((stale) => keyOrderFreeJson(stale) === keyOrderFreeJson(coordinate))
  );
  const { noEchoLeaves: _dropped, ...rest } = record;
  return withRebaselinedFingerprints(
    {
      ...rest,
      properties,
      ...(remaining.length > 0 && { noEchoLeaves: remaining.map((c) => [...c]) }),
    },
    Object.fromEntries(
      held.unmovedKeys
        .filter((key) => Object.hasOwn(held.inputs, key))
        .map((key) => [key, held.inputs[key]!])
    )
  );
}
