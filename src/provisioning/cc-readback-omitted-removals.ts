import { isDeepStrictEqual } from 'node:util';
import type { ResourceState } from '../types/state.js';
import { displayIdent } from '../utils/display-safe.js';
import { CC_TOP_LEVEL_REMOVALS, topLevelRequiredDecides } from './cc-top-level-removals.js';
import { TOP_LEVEL_DEFAULTS, TOP_LEVEL_PROPERTIES } from './top-level-required.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { measuredShapeHolds } from './cc-measured-removal-shape.js';
import { readModelAliasTarget } from './cc-read-model-aliases.js';

export interface CcReadbackOmittedMeasurement {
  readonly cfn: 'removes' | 'fails';
  readonly measuredOn: string;
  readonly evidence: string;
  readonly cause: string;
  readonly nextStep: string;
}

export const CC_READBACK_OMITTED_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcReadbackOmittedMeasurement>>
> = new Map<string, Readonly<Record<string, CcReadbackOmittedMeasurement>>>([
  [
    'AWS::IAM::VirtualMFADevice',
    {
      // cfn-verdict: cc-readback-omitted-virtual-mfa-tags (dated in scripts/cfn-verdicts.ts, #8006)
      Tags: {
        cfn: 'fails',
        measuredOn: '2026-12-12',
        evidence: '#8171',
        cause:
          'CloudFormation fails every Tags change of a virtual MFA device (its handler gets an ' +
          'IAM 403), and Cloud Control never reads Tags back, so the removal would report ' +
          'success while IAM keeps the tags',
        nextStep: 'keep Tags declared, or replace the device to create it without them',
      },
    },
  ],
]);

export const CC_READBACK_OMITTED_ACCEPTED: ReadonlyMap<
  string,
  Readonly<Record<string, string>>
> = new Map<string, Readonly<Record<string, string>>>([
  [
    'AWS::ServiceCatalog::CloudFormationProvisionedProduct',
    {
      AcceptLanguage: 'request-only response-language argument; no AWS value (A/B, #8040 batch 3)',
      Tags: 'applied after the update by UpdateProvisionedProduct with an empty tag list, as CloudFormation sends it (#8180)',
      ProvisioningPreferences:
        'request-only StackSet preferences of the provisioning call; no AWS value (A/B, #8040 batch 3)',
    },
  ],
]);

function nothingRecorded(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** A template may spell a scalar default as a string (`"false"`), so compare text too. */
export function equalsSchemaDefault(
  resourceType: string,
  property: string,
  recorded: unknown
): boolean {
  const defaults = TOP_LEVEL_DEFAULTS.get(resourceType);
  if (defaults === undefined || !Object.hasOwn(defaults, property)) return false;
  const fallback = defaults[property];
  if (isDeepStrictEqual(recorded, fallback)) return true;
  const scalar = (value: unknown): boolean =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  return scalar(recorded) && scalar(fallback) && String(recorded) === String(fallback);
}

export type ReadbackRecord = Pick<
  ResourceState,
  'provisionedBy' | 'properties' | 'observedProperties' | 'ccReadModelOmittedKeys'
>;

export function readModelOmits(
  resourceType: string,
  property: string,
  record: ReadbackRecord
): 'proven' | 'unproven' | false {
  if (record.provisionedBy !== 'cc-api') return false;
  const recorded = record.properties?.[property];
  if (nothingRecorded(recorded)) return false;
  if (equalsSchemaDefault(resourceType, property, recorded)) return false;
  const observed = record.observedProperties;
  const bag =
    observed !== null && typeof observed === 'object' && !Array.isArray(observed)
      ? observed
      : undefined;
  if (bag !== undefined && Object.hasOwn(bag, property)) return false;
  if (record.ccReadModelOmittedKeys?.includes(property) === true) return 'proven';
  return bag === undefined ? false : 'unproven';
}

export function decideCcReadbackOmittedRemoval(
  resourceType: string,
  property: string,
  record: ReadbackRecord,
  desiredValue?: (key: string) => unknown
): { refused: boolean; warned: boolean } {
  const neither = { refused: false, warned: false };
  const writeOnly = (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).some(
    (path) => path[0] === property
  );
  if (writeOnly) return neither;
  if (readModelAliasTarget(resourceType, property) !== undefined) return neither;
  const row = CC_TOP_LEVEL_REMOVALS.get(resourceType)?.[property];
  const valueOf = desiredValue ?? ((key: string) => record.properties?.[key]);
  if (row !== undefined && measuredShapeHolds(row, valueOf)) return neither;
  if (topLevelRequiredDecides(resourceType, property)) return neither;
  const declared = TOP_LEVEL_PROPERTIES.get(resourceType);
  if (declared !== undefined && !declared.includes(property)) return neither;
  if (CC_READBACK_OMITTED_ACCEPTED.get(resourceType)?.[property] !== undefined) return neither;
  const omits = readModelOmits(resourceType, property, record);
  return { refused: omits === 'proven', warned: omits === 'unproven' };
}

export function ccReadbackOmittedRemovalText(
  logicalId: string,
  resourceType: string,
  property: string
): { cause: string; nextStep: string } {
  const row = CC_READBACK_OMITTED_REMOVALS.get(resourceType)?.[property];
  const name = displayIdent(property);
  const replace =
    `--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation ` +
    `where cdkd refuses that as stateful`;
  if (row !== undefined) {
    return { cause: row.cause, nextStep: `${row.nextStep} (${replace})` };
  }
  return {
    cause:
      `cdkd sent ${name} and Cloud Control's model of this resource, read right after, lacked ` +
      `it, so a removal reaches nothing the handler can act on: AWS would keep the value ` +
      `while the record drops it, where CloudFormation hands the handler the previous value`,
    nextStep:
      `keep ${name} declared with the value AWS should hold, or replace the resource ` +
      `(${replace}) to create it without ${name}`,
  };
}

export function ccReadbackOmittedRemovalWarning(
  logicalId: string,
  resourceType: string,
  property: string
): string {
  const name = displayIdent(property);
  return (
    `${displayIdent(logicalId)} (${displayIdent(resourceType)}): ${name} is removed from the ` +
    `template, but this resource's recorded AWS read-back lacks ${name}, so Cloud Control's ` +
    `read model may never return it and AWS may keep the value after this deploy ` +
    `(go-to-k/cdkd#8171). Check ${name} in AWS afterwards; if it stayed, replace the resource ` +
    `(--replace-resource ${displayIdent(logicalId)}, with --force-stateful-recreation where ` +
    `cdkd refuses that as stateful) to create it without ${name}.`
  );
}

export function patchWrittenTopLevelKeys(
  ops: ReadonlyArray<{ readonly op?: unknown; readonly path?: unknown }>
): string[] {
  const keys = new Set<string>();
  for (const { op, path } of ops) {
    if ((op !== 'add' && op !== 'replace') || typeof path !== 'string') continue;
    const key = path.split('/')[1];
    if (key !== undefined && key !== '') keys.add(key.replace(/~1/g, '/').replace(/~0/g, '~'));
  }
  return [...keys];
}
