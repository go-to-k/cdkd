/**
 * Write-only values must never reach state: this relies on Cloud Control update() returning no
 * effectiveProperties on a revert.
 */
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  sameScalarTextAt,
  scalarChildNode,
  scalarItemNode,
  type ScalarNode,
} from '../../../analyzer/drift-scalar-text.js';
import type { ScalarTypeTree } from '../../../provisioning/schema-scalar-coerce.js';
import { readsThroughAlias } from '../../../provisioning/readback-key-aliases.js';
import { hasOwnKey, defineOwnKey } from '../../../utils/own-keys.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
} from '../../../provisioning/write-only-properties.js';
import type { DriftedOutcome } from './outcome.js';
import { isPlainRecord } from './revert-merge.js';
import { deepEqualUnordered } from './revert-payload.js';
import { withDeclaredTunnelKeys } from './revert-vpn-tunnel-keys.js';

export function revertWriteOnlyResendNames(
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  writeOnlyNames: ReadonlySet<string> | undefined,
  outcome: Pick<DriftedOutcome, 'awsProperties' | 'changes'>
): string[] {
  if (!writeOnlyNames || writeOnlyNames.size === 0 || !isPlainRecord(properties)) return [];
  const unreadableCreateOnly = getTopLevelKeysHoldingUnreadableCreateOnly(resourceType, properties);
  const changedKeys = new Set(outcome.changes.map((d) => d.path.split('.', 1)[0]!));
  const keptWhenOmitted = getWriteOnlyKeysKeptWhenOmittedOnRevert(
    resourceType,
    properties,
    outcome.awsProperties,
    changedKeys,
    writeOnlyNames
  );
  const names: string[] = [];
  for (const name of writeOnlyNames) {
    if (!hasOwnKey(properties, name) || unreadableCreateOnly.has(name)) continue;
    if (keptWhenOmitted.has(name)) continue;
    // The template's block would undo a value `--accept` recorded.
    if (readsThroughAlias(resourceType, name) && hasOwnKey(outcome.awsProperties ?? {}, name)) {
      continue;
    }
    const value = properties[name];
    if (value === undefined || value === null) continue;
    if (holdsMaskLeaf(value) || carriesIntrinsicObject(value)) continue;
    names.push(name);
  }
  return names;
}

/** Paths only, never a value. */
export function maskedMemberRevertRefusal(
  paths: readonly string[],
  cause: 'masked' | 'unresolved'
): string {
  const remedy =
    cause === 'masked'
      ? `the record holds only a redaction mask or an unresolved intrinsic there, so cdkd has no ` +
        `value to send. For a NoEcho parameter, deploy the stack with its value and a change to ` +
        `this resource; for an intrinsic, deploy a change to this resource (a deploy that leaves ` +
        `it unchanged sends it nothing). Then re-run the revert.`
      : `the template's reference there could not be resolved, so cdkd has no value to send. ` +
        `Make the reference resolvable, then re-run the revert.`;
  return `AWS reads ${paths.join(', ')} back as a placeholder, and ${remedy}`;
}

export function writeOnlyLookupFailedReason(resourceType: string): string {
  return (
    `NOT reverted — cdkd could not read the ${resourceType} schema ` +
    `(cloudformation:DescribeType failed twice), and its committed registry schema ` +
    `snapshot does not carry the type, so it cannot tell which properties ` +
    `AWS never returns on a read. An update built from the read would leave the ` +
    `template's values of those out: AWS may refuse it, or apply defaults there. ` +
    `Re-run the revert; if this persists, grant cloudformation:DescribeType.`
  );
}

export interface DeclaredWriteOnlyResult {
  properties: Record<string, unknown>;
  skipped: string[];
  wholesale: string[];
}

export function withDeclaredWriteOnlyValues(
  send: Record<string, unknown>,
  resolvedProperties: Record<string, unknown> | undefined,
  names: readonly string[],
  paths: ReadonlyArray<readonly string[]>,
  scalarTypes?: ScalarTypeTree,
  resourceType = ''
): DeclaredWriteOnlyResult {
  const skipped: string[] = [];
  const wholesale: string[] = [];
  if (names.length === 0 || !isPlainRecord(resolvedProperties)) {
    return { properties: send, skipped, wholesale };
  }
  let out = send;
  for (const name of names) {
    if (!hasOwnKey(resolvedProperties, name)) continue;
    const declared = resolvedProperties[name];
    if (declared === undefined || declared === null) continue;
    let next: unknown;
    const tunnels = withDeclaredTunnelKeys(resourceType, name, send[name], declared);
    if (!hasOwnKey(send, name)) {
      next = declared;
    } else if (tunnels !== undefined) {
      next = tunnels;
    } else {
      const own = paths.filter((p) => p[0] === name).map((p) => p.slice(1));
      let value: unknown = send[name];
      let matched = true;
      for (const rest of own) {
        const grafted = graftAt(value, declared, rest, own, scalarChildNode(scalarTypes, name));
        if (!grafted.ok) matched = false;
        value = grafted.value;
      }
      if (matched) {
        next = value;
      } else {
        next = declared;
        wholesale.push(name);
      }
    }
    if (carriesDynamicReference(next) || holdsMaskLeaf(next)) {
      skipped.push(name);
      const at = wholesale.indexOf(name);
      if (at !== -1) wholesale.splice(at, 1);
      continue;
    }
    if (out === send) out = { ...send };
    defineOwnKey(out, name, next);
  }
  return { properties: out, skipped, wholesale };
}

function graftAt(
  send: unknown,
  declared: unknown,
  path: readonly string[],
  writeOnly: ReadonlyArray<readonly string[]>,
  node: ScalarNode = undefined
): { value: unknown; ok: boolean } {
  if (path.length === 0 || send === undefined || send === null) {
    return { value: declared, ok: true };
  }
  const [segment, ...rest] = path;
  const below = writeOnly.filter((p) => p[0] === segment).map((p) => p.slice(1));
  if (segment === '*') {
    if (!Array.isArray(declared)) return { value: send, ok: true };
    if (!Array.isArray(send)) return { value: send, ok: false };
    const items = scalarItemNode(node);
    const partners = pairListItems(send, declared, below, items);
    if (!partners) return { value: send, ok: false };
    let ok = true;
    const value = send.map((element, index) => {
      const grafted = graftAt(element, partners[index], rest, below, items);
      if (!grafted.ok) ok = false;
      return grafted.value;
    });
    return { value, ok };
  }
  if (!isPlainRecord(declared) || !hasOwnKey(declared, segment!)) return { value: send, ok: true };
  if (!isPlainRecord(send)) return { value: send, ok: false };
  const base: Record<string, unknown> = { ...send };
  const grafted = graftAt(
    hasOwnKey(base, segment!) ? base[segment!] : undefined,
    declared[segment!],
    rest,
    below,
    scalarChildNode(node, segment!)
  );
  defineOwnKey(base, segment!, grafted.value);
  return { value: base, ok: grafted.ok };
}

/** Require a unique partner on both sides; never guess a list match by index. */
function pairListItems(
  send: readonly unknown[],
  declared: readonly unknown[],
  writeOnly: ReadonlyArray<readonly string[]>,
  node: ScalarNode
): unknown[] | undefined {
  if (send.length !== declared.length) return undefined;
  const templates = declared.map((item) => withoutPaths(item, writeOnly));
  const partners: unknown[] = [];
  const used = new Set<number>();
  for (const item of send) {
    const candidates = templates
      .map((t, index) => (covers(t, item, node) ? index : -1))
      .filter((index) => index !== -1);
    if (candidates.length !== 1 || used.has(candidates[0]!)) return undefined;
    used.add(candidates[0]!);
    partners.push(declared[candidates[0]!]);
  }
  return partners;
}

function withoutPaths(value: unknown, paths: ReadonlyArray<readonly string[]>): unknown {
  if (paths.length === 0) return value;
  if (Array.isArray(value)) {
    const inner = paths.filter((p) => p[0] === '*').map((p) => p.slice(1));
    return value.map((item) => withoutPaths(item, inner));
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const inner = paths.filter((p) => p[0] === key).map((p) => p.slice(1));
    if (inner.some((p) => p.length === 0)) continue;
    defineOwnKey(out, key, withoutPaths(child, inner));
  }
  return out;
}

function covers(template: unknown, actual: unknown, node: ScalarNode): boolean {
  if (isPlainRecord(template)) {
    if (!isPlainRecord(actual)) return false;
    return Object.entries(template).every(
      ([key, child]) =>
        hasOwnKey(actual, key) && covers(child, actual[key], scalarChildNode(node, key))
    );
  }
  if (Array.isArray(template)) {
    if (!Array.isArray(actual) || template.length !== actual.length) return false;
    const items = scalarItemNode(node);
    if (template.every((child, index) => covers(child, actual[index], items))) return true;
    // Needs an exact matching, not greedy: a greedy miss could hide that a read item fits two
    // template items.
    const fits: boolean[][] = [];
    for (const child of template) {
      const row = actual.map((element) => covers(child, element, items));
      if (!row.includes(true)) return false;
      fits.push(row);
    }
    return hasPerfectMatching(fits);
  }
  return deepEqualUnordered(template, actual) || sameScalarTextAt(template, actual, node);
}

function hasPerfectMatching(fits: readonly (readonly boolean[])[]): boolean {
  const owner: number[] = fits.map(() => -1);
  const augment = (row: number, seen: boolean[]): boolean => {
    for (let column = 0; column < fits.length; column++) {
      if (!fits[row]![column] || seen[column]) continue;
      seen[column] = true;
      if (owner[column] === -1 || augment(owner[column]!, seen)) {
        owner[column] = row;
        return true;
      }
    }
    return false;
  };
  return fits.every((_, row) =>
    augment(
      row,
      fits.map(() => false)
    )
  );
}

function carriesIntrinsicObject(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(carriesIntrinsicObject);
  if (value === null || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) return true;
  return Object.values(value as Record<string, unknown>).some(carriesIntrinsicObject);
}
