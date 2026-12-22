import type { ClassicElbAttachments } from './elb-classic-policy-detach.js';

/** What ELB attached just before a forward update wrote, for its automatic rollback in this process. */
const preWriteAttachments = new Map<string, ClassicElbAttachments>();

export function notePreWriteAttachments(
  region: string | undefined,
  name: string,
  live: ClassicElbAttachments
): void {
  preWriteAttachments.set(`${region ?? ''}\u0000${name}`, live);
}

/** Read once: a later update of the same load balancer records its own. */
export function takePreWriteAttachments(
  region: string | undefined,
  name: string
): ClassicElbAttachments | undefined {
  const key = `${region ?? ''}\u0000${name}`;
  const live = preWriteAttachments.get(key);
  preWriteAttachments.delete(key);
  return live;
}
