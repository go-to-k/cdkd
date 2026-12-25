import { mentionsDynamicReference } from '../../deployment/secret-redaction/recorded-secrecy.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import {
  planSubscriptionAttributes,
  recordedSubscriptionAttributes,
} from '../../provisioning/providers/sns-subscription/attribute-plan.js';
import { normalizeRecordName } from '../../provisioning/providers/route53/record-name.js';
import { isCertainReplacement } from '../replacement-certainty.js';

type ProviderReplacementPlanner = (
  recorded: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
) => string | undefined;

const snsSubscriptionReplacement: ProviderReplacementPlanner = (recorded, desired) => {
  const plan = planSubscriptionAttributes(recordedSubscriptionAttributes(recorded), desired);
  return plan.kind === 'replace' ? plan.reason : undefined;
};

/**
 * Only a `Name` change is marked: `Type` / `SetIdentifier` changes use the same batch, but
 * CloudFormation shows an update.
 */
const recordSetRenameReplacement: ProviderReplacementPlanner = (recorded, desired) => {
  const comparable = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && !mentionsDynamicReference(value);
  const [prevName, name] = [recorded['Name'], desired['Name']];
  if (!comparable(prevName) || !comparable(name)) return undefined;
  if (!comparable(recorded['Type']) || !comparable(desired['Type'])) return undefined;
  return normalizeRecordName(prevName) !== normalizeRecordName(name)
    ? 'its Name changed, and Route 53 keys a record on its name'
    : undefined;
};

interface ProviderReplacementEntry {
  /** Keep these string literals: `scripts/gen-provider-replace-branches.ts` reads them as text. */
  readonly properties: readonly string[];
  readonly plan: ProviderReplacementPlanner;
  readonly oldDeleted: 'before-create' | 'during-deploy';
}

/**
 * The engine must not replace these (create-first fails: duplicate SNS subscription, conflicting
 * record). Keys are also read as text.
 */
// Each planner property needs CloudFormation evidence in `../replacement-rules/evidence.ts`.
export const PROVIDER_REPLACEMENT_PLANNERS: ReadonlyMap<string, ProviderReplacementEntry> = new Map(
  [
    [
      'AWS::SNS::Subscription',
      {
        properties: ['FilterPolicy', 'FilterPolicyScope', 'SubscriptionRoleArn'],
        plan: snsSubscriptionReplacement,
        oldDeleted: 'before-create',
      },
    ],
    [
      'AWS::Route53::RecordSet',
      { properties: ['Name'], plan: recordSetRenameReplacement, oldDeleted: 'during-deploy' },
    ],
  ]
);

export function providerReplacementOldDeleted(
  resourceType: string
): 'before-create' | 'during-deploy' | undefined {
  return PROVIDER_REPLACEMENT_PLANNERS.get(resourceType)?.oldDeleted;
}

export function providerReplacementReason(
  resourceType: string,
  record: ResourceState,
  desired: Readonly<Record<string, unknown>>
): string | undefined {
  const entry = PROVIDER_REPLACEMENT_PLANNERS.get(resourceType);
  if (entry === undefined) return undefined;
  if (record.resourceType !== resourceType || record.provisionedBy === 'cc-api') return undefined;
  return entry.plan(record.properties ?? {}, desired);
}

/**
 * Only a CERTAIN replacement supersedes: under a propagated ceiling `update()` may still run and
 * re-create the resource.
 */
export function dropSupersededProviderReplacements(changes: Map<string, ResourceChange>): void {
  for (const change of changes.values()) {
    if (change.providerReplacement === undefined) continue;
    if ((change.propertyChanges ?? []).some(isCertainReplacement)) {
      delete change.providerReplacement;
      delete change.updateUnsupported;
    }
  }
}
