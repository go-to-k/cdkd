/**
 * go-to-k/cdkd#8605: the records of the OTHER stacks of the state bucket, in
 * the drifted stack's region, as sibling writers.
 *
 * A resource in another stack can write a member of this stack's resource:
 * an `AWS::IAM::Policy` or `ManagedPolicy` attached to a role imported with
 * `Role.fromRoleArn`, an `AWS::EC2::SecurityGroupIngress` on a group from
 * another stack (CDK places a cross-stack `connections.allowFrom` rule there),
 * an Application Auto Scaling target on a table, a nested child's writer on
 * its parent's resource. The sibling rules (`provisioning/sibling-owned-members.ts`,
 * the IAM and security-group helpers) match a writer by the physical id it
 * names, never by which stack holds it, so the same rules apply to these
 * records once the context carries them: drift does not report the member on
 * the parent, and `--revert` neither removes nor rewrites it.
 *
 * Read only for a stack holding a type some writer can write into, once per
 * other stack per run, read-only. A record that cannot be read is named, never
 * guessed: detection warns, and `--revert` refuses each resource of such a type
 * (`unreadableWriterStacks`).
 */
import { SIBLING_WRITE_PAIRS } from '../../../provisioning/sibling-owned-members.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../../../provisioning/unreviewed-sibling-writers.generated.js';
import { isReadableResourceEntry } from '../../../state/malformed-resources-bag.js';
import { injectiveKey, producerRecordKey } from '../../../state/record-keys.js';
import type { S3StateBackend, StackStateRef } from '../../../state/s3-state-backend.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState, StackState } from '../../../types/state.js';

export type WriterRecord = NonNullable<ReadCurrentStateContext['siblings']>[string];

/** What the other stacks of a region contribute to one stack's drift. */
export interface CrossStackWriters {
  /** Keyed `injectiveKey(stackName, logicalId)`: never a logical id of the drifted stack. */
  siblings: Record<string, WriterRecord>;
  /** Other stacks of the region whose record could not be read. */
  unreadableWriterStacks: string[];
}

export const NO_CROSS_STACK_WRITERS: CrossStackWriters = Object.freeze({
  siblings: Object.freeze({}) as Record<string, WriterRecord>,
  unreadableWriterStacks: Object.freeze([]) as unknown as string[],
});

/**
 * A sibling key as a person reads it: a logical id of this stack as is,
 * another stack's writer as `<stack>/<logicalId>`.
 */
export function writerLabel(key: string): string {
  if (!key.startsWith('[')) return key;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 2 && parts.every((p) => typeof p === 'string')
      ? `${parts[0]}/${parts[1]}`
      : key;
  } catch {
    return key;
  }
}

/** Other stacks' records read at once (each a `GetObject`). */
const LOAD_CONCURRENCY = 8;

/** Every type some recorded writer may write a member of. */
const WRITABLE_PARENT_TYPES: ReadonlySet<string> = new Set([
  ...SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none').map((p) => p.parent),
  ...UNREVIEWED_SIBLING_WRITERS.keys(),
]);

/** Whether a resource of `resourceType` may hold a member another resource writes. */
export function isWritableParentType(resourceType: string): boolean {
  return WRITABLE_PARENT_TYPES.has(resourceType);
}

export type CrossStackWriterLoader = (
  stackName: string,
  region: string,
  state: Pick<StackState, 'resources'>
) => Promise<CrossStackWriters>;

type Loaded = { ok: true; resources: Record<string, unknown> } | { ok: false };

/**
 * One loader per command run. `refs` is the run's listing of the bucket;
 * each other stack's record is read at most once, however many stacks of the
 * region are drifted.
 */
export function createCrossStackWriterLoader(
  stateBackend: Pick<S3StateBackend, 'getState'>,
  refs: readonly StackStateRef[]
): CrossStackWriterLoader {
  const cache = new Map<string, Promise<Loaded>>();
  const load = (ref: { stackName: string; region: string }): Promise<Loaded> => {
    const key = producerRecordKey(ref.stackName, ref.region);
    let pending = cache.get(key);
    if (pending === undefined) {
      pending = stateBackend.getState(ref.stackName, ref.region, { readOnly: true }).then(
        (result): Loaded => {
          const resources: unknown = result?.state?.resources;
          if (result === null || result === undefined) return { ok: true, resources: {} };
          return typeof resources === 'object' && resources !== null && !Array.isArray(resources)
            ? { ok: true, resources: resources as Record<string, unknown> }
            : { ok: false };
        },
        (): Loaded => ({ ok: false })
      );
      cache.set(key, pending);
    }
    return pending;
  };
  return async (stackName, region, state) => {
    const holdsParent = Object.values(state.resources ?? {}).some(
      (r) => isReadableResourceEntry(r) && isWritableParentType((r as ResourceState).resourceType)
    );
    if (!holdsParent) return NO_CROSS_STACK_WRITERS;
    const others = refs.filter(
      (r): r is { stackName: string; region: string } =>
        r.region === region && r.stackName !== stackName
    );
    // A legacy `version: 1` record names no region, so it may be this one's,
    // and drift cannot read it: named, never guessed.
    // One whose stack also has a region-scoped record was migrated and is read
    // through that record.
    const migrated = new Set(refs.filter((r) => r.region !== undefined).map((r) => r.stackName));
    const unreadableWriterStacks: string[] = refs
      .filter(
        (r) => r.region === undefined && r.stackName !== stackName && !migrated.has(r.stackName)
      )
      .map((r) => r.stackName);
    const loaded: Array<{ ref: { stackName: string; region: string }; rec: Loaded }> = [];
    for (let i = 0; i < others.length; i += LOAD_CONCURRENCY) {
      const batch = others.slice(i, i + LOAD_CONCURRENCY);
      loaded.push(
        ...(await Promise.all(batch.map(async (ref) => ({ ref, rec: await load(ref) }))))
      );
    }
    const siblings: Record<string, WriterRecord> = {};
    for (const { ref, rec } of loaded) {
      if (!rec.ok) {
        unreadableWriterStacks.push(ref.stackName);
        continue;
      }
      let damaged = false;
      for (const [lid, res] of Object.entries(rec.resources)) {
        // A damaged entry may be a writer: the stack is named, never guessed.
        if (!isReadableResourceEntry(res)) {
          damaged = true;
          continue;
        }
        const entry = res as ResourceState;
        siblings[injectiveKey(ref.stackName, lid)] = {
          resourceType: entry.resourceType,
          physicalId: entry.physicalId,
          properties: entry.properties ?? {},
          attributes: entry.attributes ?? {},
        };
      }
      if (damaged) unreadableWriterStacks.push(ref.stackName);
    }
    return { siblings, unreadableWriterStacks: [...new Set(unreadableWriterStacks)].sort() };
  };
}
