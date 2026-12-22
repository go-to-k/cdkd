import { createLookupArn, probeFoundSameId } from '../replacement-name-holder.js';
import { withSkipPrefix } from '../../provisioning/resource-name.js';
import { lookupEachName } from '../../provisioning/name-lookup.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import type { Candidate, GeneratedNameGuardInput, LicenseSource } from './types.js';

const PER_NAME_CONCURRENCY: Readonly<Record<string, number>> = { 'AWS::SNS::Topic': 4 };
const DEFAULT_PER_NAME_CONCURRENCY = 10;

/**
 * S3 answers 301 PermanentRedirect for a bucket in another region; SDK v3 surfaces a HEAD's as
 * `Unknown` with status 301.
 */
function isPermanentRedirect(error: unknown): boolean {
  const e = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
    $response?: { statusCode?: unknown };
  } | null;
  return (
    e?.name === 'PermanentRedirect' ||
    e?.$metadata?.httpStatusCode === 301 ||
    e?.$response?.statusCode === 301
  );
}

export async function lookupAll(
  input: GeneratedNameGuardInput,
  candidates: readonly Candidate[]
): Promise<{ found: Map<string, string>; typeFailures: Map<string, unknown> }> {
  const byType = new Map<string, Candidate[]>();
  for (const c of candidates)
    byType.set(c.resourceType, [...(byType.get(c.resourceType) ?? []), c]);
  const found = new Map<string, string>();
  const typeFailures = new Map<string, unknown>();
  await Promise.all(
    [...byType].map(async ([resourceType, group]) => {
      try {
        const holders = await lookupType(input, resourceType, group);
        for (const c of group) {
          const holder = holders.get(c.name);
          if (holder !== undefined) found.set(c.logicalId, holder);
        }
      } catch (error) {
        typeFailures.set(resourceType, error);
      }
    })
  );
  return { found, typeFailures };
}

export interface Evidence {
  namedBy(
    resourceType: string,
    holder: string
  ): { via: LicenseSource; keptAt?: number } | undefined;
  retainedAbsent: boolean;
}

export async function loadEvidence(input: GeneratedNameGuardInput): Promise<Evidence> {
  const kept = input.newScheme !== true;
  const [journal, retained] = await Promise.all([
    input.loadJournal(),
    kept ? input.loadRetained() : Promise.resolve([]),
  ]);
  const sources: Array<{ via: LicenseSource; type: string; id: string; keptAt?: number }> = [];
  for (const record of Object.values(input.records)) {
    if (typeof record?.physicalId === 'string')
      sources.push({ via: 'record', type: record.resourceType, id: record.physicalId });
  }
  for (const orphan of kept ? (input.orphans ?? []) : []) {
    const s = orphan.state;
    if (typeof s?.physicalId === 'string')
      sources.push({ via: 'orphan', type: s.resourceType, id: s.physicalId });
  }
  for (const segment of journal?.segments ?? []) {
    for (const op of [...(segment.operations ?? []), ...(segment.failedOperations ?? [])]) {
      if (typeof op.physicalId === 'string' && op.physicalId !== '') {
        sources.push({ via: 'journal', type: op.resourceType, id: op.physicalId });
      }
    }
  }
  for (const r of retained ?? []) {
    sources.push({
      via: 'retained',
      type: r.resourceType,
      id: r.physicalId,
      ...(r.keptAt !== undefined && { keptAt: r.keptAt }),
    });
  }
  return {
    retainedAbsent: retained === null,
    namedBy: (resourceType, holder) => {
      const hit = sources.find(
        (s) => s.type === resourceType && probeFoundSameId(resourceType, s.id, holder)
      );
      return hit === undefined
        ? undefined
        : { via: hit.via, ...(hit.keptAt !== undefined && { keptAt: hit.keptAt }) };
    },
  };
}

async function lookupType(
  input: GeneratedNameGuardInput,
  resourceType: string,
  group: readonly Candidate[]
): Promise<Map<string, string>> {
  const provider = group[0]!.provider;
  const names = group.map((c) => c.name);
  // Skip the stack-name prefix: names are already final, and ELBv2's lookup would prefix them
  // twice.
  return withSkipPrefix(true, async () => {
    if (provider.lookupNames !== undefined) {
      const lookupNames = provider.lookupNames.bind(provider);
      return withGuardReadRetry(
        () =>
          lookupNames(resourceType, names, {
            region: input.region,
            stackName: input.stackName,
            propertiesByName: new Map(group.map((c) => [c.name, c.properties])),
          }),
        resourceType
      );
    }
    const lookup = provider.import?.bind(provider);
    if (lookup === undefined) return new Map();
    const byName = new Map(group.map((c) => [c.name, c]));
    const account = ['AWS::SNS::Topic', 'AWS::StepFunctions::StateMachine'].includes(resourceType)
      ? await input.accountInfo()
      : undefined;
    const concurrency = PER_NAME_CONCURRENCY[resourceType] ?? DEFAULT_PER_NAME_CONCURRENCY;
    return lookupEachName(names, `${resourceType}:import`, concurrency, async (name) => {
      const c = byName.get(name)!;
      const arn = account !== undefined ? createLookupArn(resourceType, name, account) : undefined;
      if (arn !== undefined && 'unbuildable' in arn) {
        throw new Error(`cannot build the ARN ${resourceType} name ${name} would take`);
      }
      // A 403 (also S3's answer for another account's bucket) must throw, never read as free.
      let found: Awaited<ReturnType<typeof lookup>>;
      try {
        found = await withGuardReadRetry(
          () =>
            lookup({
              logicalId: c.logicalId,
              resourceType,
              stackName: input.stackName,
              region: input.region,
              properties:
                c.property === undefined ? c.properties : { ...c.properties, [c.property]: name },
              ...(arn !== undefined && { knownPhysicalId: arn.arn }),
            }),
          c.logicalId
        );
      } catch (error) {
        // S3's 301 means the bucket name is held in another region.
        if (resourceType === 'AWS::S3::Bucket' && isPermanentRedirect(error)) return name;
        throw error;
      }
      return found?.physicalId;
    });
  });
}
