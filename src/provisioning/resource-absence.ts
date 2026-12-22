/**
 * `true` must mean AWS holds nothing under this id in the stack's region; any doubt is `undefined`
 * or a throw.
 */
import { canonicalizeRegion } from '../utils/aws-partition.js';

export interface RegionedClient {
  config: { region: unknown };
}

export type AbsenceProbe = () => Promise<boolean | undefined>;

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
 * Probe only in `expectedRegion`: a not-found from another region would read a live orphan as
 * gone.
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

export function errorNamed(error: unknown, ...names: string[]): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && names.includes(name);
}
