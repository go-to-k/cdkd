/** Values AWS reads back in its own spelling: letter case, an ARN for a name, empty members. */
import { isDeepStrictEqual } from 'node:util';
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import type { UpdateContext } from '../../types/resource.js';
import { registryDriftUnorderedPaths } from '../registry-unordered-paths.js';
import { scalarTypeTreeFor } from '../schema-scalar-coerce.js';
import { namesAsRead } from './own-arn-spelling.js';
import { holdsStandIn } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.length === 0) ||
  (isBag(value) && Object.keys(value).length === 0);

/** One word, as an enum value or a name is: a text whose case the user chose is not. */
const TOKEN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ARN_TAIL = /^arn:[^:]+:[^:]+:[^:]*:[^:]*:(?:.*[:/])?([^:/]+)$/;

function respelledText(live: string, sent: string): boolean {
  if (TOKEN.test(sent) && live.toLowerCase() === sent.toLowerCase()) return true;
  return ARN_TAIL.exec(live)?.[1] === sent;
}

const withLowerFirst = (key: string): string => key.charAt(0).toLowerCase() + key.slice(1);

/** `live` in the spelling of `sent`; what is not a respelling of it stays as AWS shows it. */
function respell(live: unknown, sent: unknown): unknown {
  if (typeof live === 'string' && typeof sent === 'string') {
    return respelledText(live, sent) ? sent : live;
  }
  if (Array.isArray(live) && Array.isArray(sent)) {
    const open = [...(sent as unknown[])];
    return live.map((entry: unknown) => {
      const at = open.findIndex((s) => isDeepStrictEqual(respell(entry, s), s));
      return at === -1 ? entry : open.splice(at, 1)[0];
    });
  }
  if (!isBag(live) || !isBag(sent)) return live;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(live)) {
    const declared = Object.hasOwn(sent, key)
      ? key
      : Object.keys(sent).find(
          (name) => !Object.hasOwn(live, name) && withLowerFirst(name) === withLowerFirst(key)
        );
    if (declared !== undefined) out[declared] = respell(value, sent[declared]);
    else if (!isEmpty(value)) out[key] = value;
  }
  return out;
}

/**
 * The names whose live value is the sent one in AWS's spelling. A name stays out when a value
 * another update sent reads the same way: the read cannot tell the two apart.
 */
export async function respelledNames(
  resourceType: string,
  names: readonly string[],
  desired: Bag,
  live: Bag | undefined,
  context: UpdateContext | undefined,
  physicalId?: string
): Promise<string[]> {
  const candidates = names.filter(
    (name) =>
      desired[name] !== undefined &&
      live?.[name] !== undefined &&
      !holdsStandIn(desired[name]) &&
      !holdsStandIn(live[name])
  );
  if (candidates.length === 0) return [];
  const sentScalarTypes = await scalarTypeTreeFor(resourceType);
  const unorderedPaths = [...registryDriftUnorderedPaths(resourceType)];
  const same = (name: string, value: unknown, shown: unknown): boolean =>
    calculateResourceDrift(
      { [name]: value },
      { [name]: shown },
      {
        unorderedPaths,
        resourceType,
        declaredProperties: { ...desired, [name]: value },
        ...(sentScalarTypes !== undefined && { sentScalarTypes }),
      }
    ).length === 0;
  /** Whether a value names what the sent one names, as its ARN. */
  const isSent = (name: string, side: unknown): boolean =>
    isDeepStrictEqual(
      namesAsRead(physicalId, { [name]: desired[name] }, { Arn: live!['Arn'], [name]: side })[name],
      side
    );
  const shows = (name: string, value: unknown): boolean =>
    same(name, value, respell(live![name], value));
  return candidates.filter(
    (name) =>
      !same(name, desired[name], live![name]) &&
      shows(name, desired[name]) &&
      [context?.unsettledRecordedValues?.[name], context?.unsettledForwardValues?.[name]].every(
        (side) =>
          side === undefined || isSent(name, side) || (!holdsStandIn(side) && !shows(name, side))
      )
  );
}
