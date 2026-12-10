/**
 * go-to-k/cdkd#7977: the shared shape of an SDK provider's
 * `readResourceAbsence` (see `ResourceProvider.readResourceAbsence`).
 *
 * The journaled orphan settle (`createdResourceStillThere`) reads it for a
 * name-keyed orphan whose provider has no identity token: `true` settles the
 * orphan as gone, so it must mean "AWS holds nothing under this id in the
 * stack's region" and nothing weaker. Every doubt is `undefined` (or a throw,
 * which the caller treats as `undefined`), keeping the orphan.
 *
 * A LEAF but for `canonicalizeRegion`.
 */
import { canonicalizeRegion } from '../utils/aws-partition.js';

/** An SDK client's region provider (`client.config.region`). */
export interface RegionedClient {
  config: { region: unknown };
}

/**
 * What one absence probe answers: `true` when the service's exact-key
 * answer is empty (no item for that id), `false` when the item it returned
 * is the one asked for, `undefined` when the answer names something else or
 * cannot be read. A thrown error is classified by `isNotFound`.
 */
export type AbsenceProbe = () => Promise<boolean | undefined>;

/**
 * The region `client` sends to, canonical, or `undefined` when it cannot be
 * read. Never throws.
 */
export async function clientRegionOf(client: RegionedClient): Promise<string | undefined> {
  try {
    const raw = client.config.region;
    const region: unknown = typeof raw === 'function' ? await (raw as () => unknown)() : raw;
    return typeof region === 'string' && region !== '' ? canonicalizeRegion(region) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `probe`'s answer, asked only when `client` sends to `expectedRegion`: a
 * not-found from another region would read a live orphan as gone. A client
 * region that differs or cannot be read, and an empty `expectedRegion`,
 * answer `undefined` with no call. A thrown error `isNotFound` accepts is
 * `true`; any other error is rethrown, so the caller's throttle retry can ask
 * again and every other failure stays unknown.
 */
export async function readAbsenceInRegion(
  client: RegionedClient,
  expectedRegion: string,
  probe: AbsenceProbe,
  isNotFound: (error: unknown) => boolean
): Promise<boolean | undefined> {
  const expected = canonicalizeRegion(expectedRegion.trim());
  if (!expected) return undefined;
  const clientRegion = await clientRegionOf(client);
  if (clientRegion !== expected) return undefined;
  return probeAbsence(probe, isNotFound);
}

/**
 * `probe`'s answer with no region guard, for a type whose namespace is not
 * regional (an IAM, Route 53, CloudFront or Budgets resource, an S3 bucket
 * name). Each caller records at its site why the region does not matter.
 */
export async function readGlobalAbsence(
  probe: AbsenceProbe,
  isNotFound: (error: unknown) => boolean
): Promise<boolean | undefined> {
  return probeAbsence(probe, isNotFound);
}

async function probeAbsence(
  probe: AbsenceProbe,
  isNotFound: (error: unknown) => boolean
): Promise<boolean | undefined> {
  try {
    const answer = await probe();
    return typeof answer === 'boolean' ? answer : undefined;
  } catch (error) {
    if (isNotFound(error)) return true;
    throw error;
  }
}

/** Whether the SDK error `error` is named one of `names` (its own `name`, no cause walk). */
export function errorNamed(error: unknown, ...names: string[]): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && names.includes(name);
}
