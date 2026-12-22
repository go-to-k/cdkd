import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { isReadableBag } from '../types/state.js';
import { hasAddressablePhysicalId } from '../state/malformed-resources-bag.js';
import { safeMsg } from '../utils/display-safe.js';

export type LiveDbInstanceZoneReader = (identifier: string) => Promise<string | undefined>;

const DB_INSTANCE = 'AWS::RDS::DBInstance';

const blank = (value: unknown): boolean => value === undefined || value === null || value === '';

/**
 * A newly declared zone equal to the live one is deliberately no change. Only records missing the
 * zone may cost an AWS read.
 */
export async function healZonelessDbInstanceRecords(input: {
  resources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  resolve: (value: unknown) => Promise<unknown>;
  readLiveZone?: LiveDbInstanceZoneReader | undefined;
  log: (line: string, level: 'debug' | 'info') => void;
}): Promise<string[]> {
  const { resources, template, resolve, readLiveZone, log } = input;
  const candidates: [string, ResourceState, unknown][] = [];
  for (const [logicalId, record] of Object.entries(resources)) {
    if (record?.resourceType !== DB_INSTANCE) continue;
    const declared = template.Resources?.[logicalId];
    if (declared?.Type !== DB_INSTANCE || !isReadableBag(declared.Properties)) continue;
    if (!isReadableBag(record.properties)) continue;
    if (!blank(record.properties['AvailabilityZone'])) continue;
    const declaredZone = declared.Properties!['AvailabilityZone'];
    if (blank(declaredZone)) continue;
    candidates.push([logicalId, record, declaredZone]);
  }
  if (candidates.length === 0) return [];

  const healed = await Promise.all(
    candidates.map(async ([logicalId, record, declaredZone]) => {
      let desired: unknown;
      try {
        desired = await resolve(structuredClone(declaredZone));
      } catch {
        return undefined;
      }
      if (typeof desired !== 'string' || desired === '') return undefined;
      const observed = isReadableBag(record.observedProperties)
        ? record.observedProperties!['AvailabilityZone']
        : undefined;
      let live: string | undefined = observed === desired ? desired : undefined;
      if (live === undefined) {
        if (readLiveZone === undefined || !hasAddressablePhysicalId(record)) return undefined;
        try {
          live = await readLiveZone(record.physicalId);
        } catch (error) {
          log(
            safeMsg`${logicalId}: its state record holds no AvailabilityZone and the instance's zone could not be read (${error instanceof Error ? error.name : 'error'}); the declared zone is compared as added`,
            'info'
          );
          return undefined;
        }
        if (live !== desired) {
          log(
            safeMsg`${logicalId}: its state record holds no AvailabilityZone and the instance runs in ${live ?? 'no reported zone'}, not the declared ${desired}; the declared zone is compared as added`,
            'info'
          );
          return undefined;
        }
      }
      resources[logicalId] = {
        ...record,
        properties: { ...record.properties, AvailabilityZone: live },
      };
      log(
        safeMsg`${logicalId}: its state record holds no AvailabilityZone and the instance runs in the declared ${live}; recorded, not a change`,
        'debug'
      );
      return logicalId;
    })
  );
  return healed.filter((id): id is string => id !== undefined);
}
