/**
 * Which `Outputs.<Key>` of a nested-stack row carry one of the CHILD's
 * credentials (go-to-k/cdkd#7409), for the row's `secretNamedAttributes`
 * (written by a deploy) and for the readers healing a row recorded before a
 * deploy judged that (`cdkd state`, `cdkd local`, `cdkd diff`). KEYS only,
 * never a value. Imports nothing from a provider module, so a CLI command can
 * load it without the provider graph.
 */
import { displaySecretSegmentsOfState } from './secret-physical-id.js';

/**
 * Shortest credential an output value is judged to EMBED; a shorter one counts
 * only as the whole value. The cut keeps a short typed credential from marking
 * every output that happens to contain its text.
 */
export const EMBEDDED_CREDENTIAL_FLOOR = 16;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const OUTPUT_PREFIX = 'Outputs.';
/**
 * A nested row's `arn:cdkd-local:<region>:...` physical id; the same pattern
 * as the resolver's `NESTED_STACK_LOCAL_ARN`, copied: this module stays free
 * of the resolver graph.
 */
const LOCAL_ARN_REGION = /^arn:cdkd-local:([a-z0-9-]+):[^:]*:nested-stack\//i;

/** The region a nested row's child lives in: its physical id's, else `fallback`. */
export function nestedChildRegionOf(physicalId: unknown, fallback: string): string {
  return (
    (typeof physicalId === 'string' ? LOCAL_ARN_REGION.exec(physicalId)?.[1] : undefined) ??
    fallback
  );
}

/** Whether `leaf` holds `needle`: equal, or embedding one from the floor. */
export function holdsCredential(leaf: string, needle: string): boolean {
  return leaf === needle || (needle.length >= EMBEDDED_CREDENTIAL_FLOOR && leaf.includes(needle));
}

/** Every string leaf of `value`, walked depth-first with an explicit stack. */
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

/**
 * A judge of output VALUES against one stack state's credentials
 * ({@link displaySecretSegmentsOfState}): whether a value has a string leaf
 * equal to one, or embedding one of at least {@link EMBEDDED_CREDENTIAL_FLOOR}
 * characters. The state's needles are computed once, so a caller judging every
 * export of a record walks the record once (go-to-k/cdkd#7831).
 *
 * `alsoHeld` adds credentials the record does not hold but its outputs may
 * carry: what the stack's outputs pass read from ANOTHER stack and recorded
 * as log-only needles (a re-exported `Fn::ImportValue` of a credential,
 * go-to-k/cdkd#7831 review).
 */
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

/**
 * Which of `attributes` (a nested row's `Outputs.<Key>`) carry one of the
 * child state's credentials ({@link displaySecretSegmentsOfState}): a string
 * leaf equal to one, or embedding one of at least
 * {@link EMBEDDED_CREDENTIAL_FLOOR} characters.
 */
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

/**
 * Whether a nested row's `Outputs.<attribute>` may carry a child credential
 * its record does not name: the row has no `secretNamedAttributes` list, or a
 * non-empty one that does not name the attribute. A deploy since
 * go-to-k/cdkd#7409 always writes the list, an empty one included, so an EMPTY
 * list is a judged row and reads nothing. A non-empty list is either a judged
 * row with a credential (or secret-named) output or one go-to-k/cdkd#3869
 * wrote, which cannot be told apart, so the attributes outside it are read
 * from the child: one read of that child per reader pass.
 */
export function mayCarryUnjudgedCredential(record: unknown, attribute: string): boolean {
  if (record === null || typeof record !== 'object') return false;
  const r = record as { resourceType?: unknown; secretNamedAttributes?: unknown };
  if (r.resourceType !== NESTED_STACK_TYPE || !attribute.startsWith(OUTPUT_PREFIX)) return false;
  const names = r.secretNamedAttributes;
  if (!Array.isArray(names)) return true;
  return names.length > 0 && !names.includes(attribute);
}

/** A nested row of a record whose outputs a reader must judge from the child. */
export interface UnjudgedNestedRow {
  logicalId: string;
  /** The `Outputs.<Key>` attributes the row's record does not judge. */
  attributes: Record<string, unknown>;
}

/** The nested rows of `state` holding an output attribute no deploy judged. */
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

/**
 * For each unjudged nested row of `state` ({@link unjudgedNestedRowsOf}), the
 * `Outputs.<Key>` names carrying a child credential, judged from the child's
 * state (`<parentStackName>~<logicalId>`, read once per row through
 * `readChild`). A child with no record (`readChild` answers `undefined` /
 * `null`) judges nothing, silently; a read that THROWS judges nothing and is
 * reported through `onFailure` (the child's name). Bounded by the record's
 * own rows.
 */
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

/** The string leaves of the judged outputs of `state`'s rows, for a display mask. */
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
 * {@link judgeUnjudgedNestedOutputs} for a reader that serves the record
 * itself (`cdkd local`): each judged output is added to its row's in-memory
 * `secretNamedAttributes`, so the reader's guard refuses it as it refuses a
 * row a deploy marked. Mutates `state`, which the caller must never save. A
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
