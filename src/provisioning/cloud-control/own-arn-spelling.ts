type Bag = Readonly<Record<string, unknown>>;

const OWNED_ARN = /^arn:[^:]+:([^:]+:[^:]+:\d+):(?:.*[:/])?([^:/]+)$/;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * For comparing only: `sent` with a bare name spelled as the ARN `read` holds there. The two are one
 * value only in the service, Region and account of the resource's own ARN.
 */
export function namesAsRead<T extends Bag>(
  physicalId: string | undefined,
  sent: T,
  read: Bag | undefined
): T {
  const owners = [physicalId, read?.['Arn']].flatMap((id) => OWNED_ARN.exec(String(id))?.[1] ?? []);
  if (owners.length === 0) return sent;
  const spelled = (value: unknown, shown: unknown): unknown => {
    if (typeof value === 'string' && typeof shown === 'string') {
      const [, owner, name] = OWNED_ARN.exec(shown) ?? [];
      return name === value && owners.includes(owner!) ? shown : value;
    }
    if (Array.isArray(value) && Array.isArray(shown)) {
      const next = value.map((item, at) => spelled(item, shown[at]));
      return next.some((item, at) => item !== value[at]) ? next : value;
    }
    if (!isBag(value) || !isBag(shown)) return value;
    let next = value;
    for (const [key, member] of Object.entries(value)) {
      const as = Object.hasOwn(shown, key) ? spelled(member, shown[key]) : member;
      if (as !== member) next = { ...next, [key]: as };
    }
    return next;
  };
  return spelled(sent, read) as T;
}
