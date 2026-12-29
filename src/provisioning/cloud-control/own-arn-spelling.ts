type Bag = Readonly<Record<string, unknown>>;

const OWNER = /^arn:[^:]+:([^:]+:[^:]+:\d+):/;
const NAMED_ARN = /^arn:[^:]+:([^:]+:[^:]+:\d+):([^:/]+)[:/]([^:/]+)$/;

/** Whether a property refers to that kind of resource, as `Queue` or `QueueArn` does `queues/<name>`. */
const names = (key: string, kind: string): boolean =>
  /^[A-Z][A-Za-z]*$/.test(key) &&
  key
    .replace(/(?:Arn|Name|Id|Identifier)$/, '')
    .toLowerCase()
    .endsWith(kind.toLowerCase().replace(/s$/, ''));

/** Maps and documents whose keys and values are the user's own text. */
const FREE_FORM =
  /(?:tags|variables|environment|parameters|arguments|labels|metadata|attributes|pattern|document|definition|body|payload|input)$/i;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * For comparing only: `sent` with a bare name spelled as the ARN `read` holds there, and an ARN as
 * the bare name. The two are one value only in the service, Region and account of the resource's
 * own ARN.
 */
export function namesAsRead<T extends Bag>(
  physicalId: string | undefined,
  sent: T,
  read: Bag | undefined
): T {
  const owners = [physicalId, read?.['Arn']].flatMap((id) => OWNER.exec(String(id))?.[1] ?? []);
  if (owners.length === 0) return sent;
  const spelled = (value: unknown, shown: unknown, key: string): unknown => {
    if (typeof value === 'string' && typeof shown === 'string') {
      const same = (arn: string, bare: string): boolean => {
        const [, owner, kind, name] = NAMED_ARN.exec(arn) ?? [];
        return name === bare && owners.includes(owner!) && names(key, kind!);
      };
      return same(shown, value) || same(value, shown) ? shown : value;
    }
    if (Array.isArray(value) && Array.isArray(shown)) {
      const next = value.map((item, at) => spelled(item, shown[at], key));
      return next.some((item, at) => item !== value[at]) ? next : value;
    }
    if (!isBag(value) || !isBag(shown)) return value;
    let next = value;
    for (const [name, member] of Object.entries(value)) {
      const as =
        Object.hasOwn(shown, name) &&
        !(isBag(member) && FREE_FORM.test(name)) &&
        !/tags$/i.test(name)
          ? spelled(member, shown[name], name)
          : member;
      if (as !== member) next = { ...next, [name]: as };
    }
    return next;
  };
  return spelled(sent, read, '') as T;
}
