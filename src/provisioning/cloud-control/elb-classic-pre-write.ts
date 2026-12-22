import { injectiveKey } from '../../state/record-keys.js';

export interface ClassicElbAttachments {
  backend: Map<string, string[]>;
  listener: Map<string, string[]>;
  stickiness?: Set<string>;
  /** Every policy the load balancer holds, attached or not. */
  policies?: Set<string>;
  /** Each stickiness policy's definition, spelled as `spellingOf` spells a template entry. */
  stickinessDefinitions?: Map<string, string>;
}

/** What ELB attached just before a forward update wrote, for its automatic rollback in this process. */
const preWriteAttachments = new Map<string, ClassicElbAttachments>();

export function notePreWriteAttachments(
  region: string | undefined,
  name: string,
  live: ClassicElbAttachments
): void {
  preWriteAttachments.set(injectiveKey(region ?? '', name), live);
}

/** Read once: a later update of the same load balancer records its own. */
export function takePreWriteAttachments(
  region: string | undefined,
  name: string
): ClassicElbAttachments | undefined {
  const key = injectiveKey(region ?? '', name);
  const live = preWriteAttachments.get(key);
  preWriteAttachments.delete(key);
  return live;
}
