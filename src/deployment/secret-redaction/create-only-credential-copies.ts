import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { carriesSecretMask } from './mask-only.js';
import { SECRET_MASK } from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';

/**
 * go-to-k/cdkd#8832: the last pass of a state save. Every create-only
 * credential (`create-only-credential-attributes.ts`) the in-memory records
 * hold in the clear is a needle, and every string leaf of the saved state
 * (records, orphans, superseded copies, outputs) containing one becomes `***`
 * whole.
 *
 * The positional `NoEcho` arms mask what today's template reads. This pass
 * catches the copies they cannot position: a reader record an older cdkd
 * wrote with the value embedded in a longer string, which no needle of this
 * deploy names because the producer did not run. It reads nothing and writes
 * nothing when no record holds such a credential in the clear.
 */
export function maskCreateOnlyCredentialCopies<S extends Partial<StackState>>(
  sources: Readonly<Record<string, ResourceState>>,
  state: S
): S {
  const needles = new Set<string>();
  for (const record of Object.values(sources)) {
    for (const name of createOnlyCredentialAttributesOf(record?.resourceType)) {
      const value = record.attributes?.[name];
      if (
        typeof value === 'string' &&
        value.length >= MIN_NEEDLE_LENGTH &&
        !carriesSecretMask(value)
      ) {
        needles.add(value);
      }
    }
  }
  if (needles.size === 0) return state;
  const all = [...needles];
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return all.some((needle) => node.includes(needle)) ? SECRET_MASK : node;
    }
    if (Array.isArray(node)) {
      const out = node.map(walk);
      return out.some((item, i) => item !== node[i]) ? out : node;
    }
    if (node !== null && typeof node === 'object') {
      let out: Record<string, unknown> | undefined;
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        const next = walk(child);
        if (next !== child) {
          out ??= { ...(node as Record<string, unknown>) };
          out[key] = next;
        }
      }
      return out ?? node;
    }
    return node;
  };
  return walk(state) as S;
}
