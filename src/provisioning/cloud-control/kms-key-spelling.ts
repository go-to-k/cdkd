import { withClassicElbMirrors } from './elb-classic-mirrors.js';
import { withUnsetListMember } from '../late-read-list-members.js';
import { emptyListsAsRead } from '../refused-empty-lists.js';
import { namesAsRead } from './own-arn-spelling.js';

type Bag = Readonly<Record<string, unknown>>;

/**
 * Members whose handler was measured to read a declared key ARN back as the bare key id. Elsewhere
 * the two are different settings: S3 keeps whichever spelling it was given.
 */
const READS_KEY_AS_ID: ReadonlyMap<string, ReadonlyArray<readonly string[]>> = new Map([
  ['AWS::SecurityLake::DataLake', [['EncryptionConfiguration', 'KmsKeyId']]],
]);

const KEY_ARN = /^(arn:[^:]+:)kms(:[^:]*:[^:]*:)key\/([^/:\s]+)$/;
const OWNER_ARN = /^(arn:[^:]+:)[^:]+(:[^:]*:[^:]*:)/;

/**
 * For comparing only: `sent` with a key ARN spelled as the id `read` holds, when it is that key in
 * the partition, Region and account of the resource's own ARN; a name as the
 * ARN `read` holds; and a list member left out as AWS's default.
 */
export function sentAsRead<T extends Bag>(
  resourceType: string,
  physicalId: string | undefined,
  sent: T,
  read: Bag | undefined
): T {
  return withKeyIds(
    resourceType,
    physicalId,
    withUnsetListMember(
      resourceType,
      emptyListsAsRead(resourceType, namesAsRead(physicalId, sent, read), read),
      read
    ),
    (path, id) => valueAt(read, path) === id
  );
}

/** `sent` as a later read will spell it, whichever key `read` holds: a baseline AWS never spells is drift. */
export function sentAsReadLater<T extends Bag>(
  resourceType: string,
  physicalId: string | undefined,
  sent: T,
  read: Bag
): T {
  const sides = { declared: sent, sentFrom: [], earlier: sent, read };
  const mirrored = withClassicElbMirrors(resourceType, sides) as T;
  return withKeyIds(
    resourceType,
    physicalId,
    withUnsetListMember(resourceType, emptyListsAsRead(resourceType, mirrored, read), read),
    (path) => !KEY_ARN.test(String(valueAt(read, path)))
  );
}

function withKeyIds<T extends Bag>(
  resourceType: string,
  physicalId: string | undefined,
  sent: T,
  readsAsId: (path: readonly string[], id: string) => boolean
): T {
  let out = sent;
  const owner = OWNER_ARN.exec(physicalId ?? '');
  if (owner === null) return out;
  for (const path of READS_KEY_AS_ID.get(resourceType) ?? []) {
    const key = KEY_ARN.exec(String(valueAt(sent, path)));
    if (key === null || key[1] !== owner[1] || key[2] !== owner[2]) continue;
    if (readsAsId(path, key[3]!)) out = withValueAt(out, path, key[3]) as T;
  }
  return out;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function valueAt(bag: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (at, name) => (isBag(at) && Object.hasOwn(at, name) ? at[name] : undefined),
    bag
  );
}

function withValueAt(bag: Bag, [name, ...rest]: readonly string[], value: unknown): Bag {
  const next = bag[name!];
  return { ...bag, [name!]: rest.length === 0 ? value : withValueAt(next as Bag, rest, value) };
}
