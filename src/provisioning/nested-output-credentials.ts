/** Keys only, never values. Import no provider module: CLI commands load this without that graph. */
import { displaySecretSegmentsOfState } from './secret-physical-id.js';

export const EMBEDDED_CREDENTIAL_FLOOR = 16;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const OUTPUT_PREFIX = 'Outputs.';
/**
 * Copy of the resolver's NESTED_STACK_LOCAL_ARN; keep in sync.
 * A nested row's `arn:cdkd-local:<region>:...` physical id; the same pattern
 * as the resolver's `NESTED_STACK_LOCAL_ARN`, copied: this module stays free
 * of the resolver graph.
 */
const LOCAL_ARN_REGION = /^arn:cdkd-local:([a-z0-9-]+):[^:]*:nested-stack\//i;

export function nestedChildRegionOf(physicalId: unknown, fallback: string): string {
  return (
    (typeof physicalId === 'string' ? LOCAL_ARN_REGION.exec(physicalId)?.[1] : undefined) ??
    fallback
  );
}

export function holdsCredential(leaf: string, needle: string): boolean {
  return leaf === needle || (needle.length >= EMBEDDED_CREDENTIAL_FLOOR && leaf.includes(needle));
}

function stringLeavesOf(value: unknown): string[] {
  const out: string[] = [];
  const pending: unknown[] = [value];
  for (let next = pending.pop(); next !== undefined || pending.length > 0; next = pending.pop()) {
    if (typeof next === 'string') out.push(next);
    else if (Array.isArray(next)) pending.push(...next);
    else if (next !== null && typeof next === 'object') pending.push(...Object.values(next));
  }
  return out;
}

export function credentialValueJudgeOf(
  state: unknown,
  alsoHeld: Iterable<string> = []
): (value: unknown) => boolean {
  const needles = [...new Set([...displaySecretSegmentsOfState(state), ...alsoHeld])].filter(
    (needle) => needle !== ''
  );
  if (needles.length === 0) return () => false;
  return (value) =>
    stringLeavesOf(value).some((leaf) => needles.some((needle) => holdsCredential(leaf, needle)));
}

export function credentialOutputAttributeNamesOf(
  attributes: Readonly<Record<string, unknown>>,
  childState: unknown
): string[] {
  const needles = [...new Set(displaySecretSegmentsOfState(childState))].filter(
    (needle) => needle !== ''
  );
  if (needles.length === 0) return [];
  const names: string[] = [];
  for (const [name, value] of Object.entries(attributes)) {
    const leaves = stringLeavesOf(value);
    if (leaves.some((leaf) => needles.some((needle) => holdsCredential(leaf, needle)))) {
      names.push(name);
    }
  }
  return names;
}

/** An empty secretNamedAttributes means judged; a non-empty one may be an older, partial list. */
export function mayCarryUnjudgedCredential(record: unknown, attribute: string): boolean {
  if (record === null || typeof record !== 'object') return false;
  const r = record as { resourceType?: unknown; secretNamedAttributes?: unknown };
  if (r.resourceType !== NESTED_STACK_TYPE || !attribute.startsWith(OUTPUT_PREFIX)) return false;
  const names = r.secretNamedAttributes;
  if (!Array.isArray(names)) return true;
  return names.length > 0 && !names.includes(attribute);
}

export interface UnjudgedNestedRow {
  logicalId: string;
  attributes: Record<string, unknown>;
}

export function unjudgedNestedRowsOf(state: unknown): UnjudgedNestedRow[] {
  if (state === null || typeof state !== 'object') return [];
  const resources = (state as { resources?: unknown }).resources;
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) return [];
  const rows: UnjudgedNestedRow[] = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    const attributes = (record as { attributes?: unknown } | null)?.attributes;
    if (attributes === null || typeof attributes !== 'object' || Array.isArray(attributes)) {
      continue;
    }
    const open: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(attributes)) {
      if (mayCarryUnjudgedCredential(record, name)) open[name] = value;
    }
    if (Object.keys(open).length > 0) rows.push({ logicalId, attributes: open });
  }
  return rows;
}

export async function judgeUnjudgedNestedOutputs(
  state: unknown,
  parentStackName: string,
  readChild: (childStackName: string) => Promise<unknown>,
  onFailure: (childStackName: string) => void
): Promise<Map<string, string[]>> {
  const judged = new Map<string, string[]>();
  const rows = unjudgedNestedRowsOf(state);
  await Promise.all(
    rows.map(async (row) => {
      const childStackName = `${parentStackName}~${row.logicalId}`;
      let child: unknown;
      try {
        child = await readChild(childStackName);
      } catch {
        onFailure(childStackName);
        return;
      }
      if (child === undefined || child === null) return;
      const names = credentialOutputAttributeNamesOf(row.attributes, child);
      if (names.length > 0) judged.set(row.logicalId, names);
    })
  );
  return judged;
}

export function judgedOutputLeavesOf(
  state: unknown,
  judged: ReadonlyMap<string, string[]>
): string[] {
  const resources = (state as { resources?: Record<string, unknown> } | null)?.resources;
  if (resources === null || typeof resources !== 'object') return [];
  const leaves: string[] = [];
  for (const [logicalId, names] of judged) {
    const attributes = (
      resources[logicalId] as { attributes?: Record<string, unknown> } | undefined
    )?.attributes;
    if (attributes === null || typeof attributes !== 'object') continue;
    for (const name of names) {
      for (const leaf of stringLeavesOf(attributes[name])) {
        if (leaf !== '' && leaf !== '***' && !leaf.includes('{{resolve:')) leaves.push(leaf);
      }
    }
  }
  return leaves;
}

/**
 * Mutates `state`; the caller must never save it.
 * row's child region is read off its `arn:cdkd-local:<region>:...` id, else
 * the parent's.
 */
export async function markUnjudgedNestedCredentialOutputs(
  state: unknown,
  parentStackName: string,
  parentRegion: string,
  readState: (stackName: string, region: string) => Promise<{ state: unknown } | null>,
  onFailure: (childStackName: string) => void
): Promise<void> {
  const resources = (state as { resources?: Record<string, unknown> } | null)?.resources;
  if (resources === null || typeof resources !== 'object') return;
  const judged = await judgeUnjudgedNestedOutputs(
    state,
    parentStackName,
    async (childStackName) => {
      const logicalId = childStackName.slice(parentStackName.length + 1);
      const physicalId = (resources[logicalId] as { physicalId?: unknown } | undefined)?.physicalId;
      return (await readState(childStackName, nestedChildRegionOf(physicalId, parentRegion)))
        ?.state;
    },
    onFailure
  );
  for (const [logicalId, names] of judged) {
    const record = resources[logicalId] as { secretNamedAttributes?: unknown };
    const existing = Array.isArray(record.secretNamedAttributes)
      ? record.secretNamedAttributes.filter((n): n is string => typeof n === 'string')
      : [];
    record.secretNamedAttributes = [...new Set([...existing, ...names])].sort();
  }
}
