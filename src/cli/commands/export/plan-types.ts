export interface ExportOptions {
  app?: string;
  tags?: string[];
  output?: string;
  template?: string;
  cfnStackName?: string;
  cfnChildStackName?: string[];
  stateBucket?: string;
  statePrefix: string;
  stackRegion?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  dryRun: boolean;
  yes: boolean;
  verbose: boolean;
  context?: string[];
  lookups?: boolean;
  acceptTransientContext: boolean;
  includeNonImportable: boolean;
  parameter?: string[];
  strictCrossStack: boolean;
  recreateImportUnsupported: boolean;
  /**
   * The IMPORT-support pre-flight is a registry-schema heuristic, not AWS's list; this flag
   * overrides a wrong refusal.
   */
  skipImportSupportPreflight: boolean;
}

const NEVER_IMPORTABLE_TYPES = new Set<string>(['AWS::CDK::Metadata']);

export const CHILD_LOCK_RETRY_MAX_ATTEMPTS = 6;
export const CHILD_LOCK_RETRY_DELAY_MS = 5000;

export function isNeverImportableType(resourceType: string): boolean {
  if (NEVER_IMPORTABLE_TYPES.has(resourceType)) return true;
  if (isCustomResourceType(resourceType)) return true;
  return false;
}

function isCustomResourceType(resourceType: string): boolean {
  return (
    resourceType === 'AWS::CloudFormation::CustomResource' || resourceType.startsWith('Custom::')
  );
}

export interface ImportPlanEntry {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  resourceIdentifier: Record<string, string>;
  /**
   * Narrower than resourceIdentifier when a key is read-only: writing it to Properties makes
   * IMPORT reject. Omitted means the full map.
   */
  propertiesOverlay?: Record<string, string>;
}

export interface RecreateBeforePhase2Entry {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  properties: Record<string, unknown>;
  unconfirmedPrincipals?: Array<{ kind: 'role' | 'user' | 'group'; name: string }>;
  policyNameUnconfirmed?: boolean;
  attributes?: Record<string, unknown>;
  unconfirmedTargets?: string[];
}

export const IMPORT_UNSUPPORTED_RECREATABLE_TYPES: ReadonlySet<string> = new Set([
  'AWS::IAM::Policy',
  // A queue/topic holds ONE policy and CREATE overwrites it, so nothing is deleted first; the live
  // policy is journaled for rollback.
  'AWS::SQS::QueuePolicy',
  'AWS::SNS::TopicPolicy',
]);

export function isImportUnsupportedRecreatableType(resourceType: string): boolean {
  return IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(resourceType);
}

export interface BlockedResource {
  logicalId: string;
  resourceType: string;
  reason: string;
  /**
   * Kept outside `reason`, whose control characters are folded so no interpolated value can start
   * a line.
   */
  repair?: string;
  /**
   * No command is safe to suggest, including destroy or removal from the app: either performs the
   * refused operation.
   */
  manual?: true;
  checkFirst?: string;
}

export class RepairableRefusal extends Error {
  readonly repair: string;

  constructor(message: string, repair: string) {
    super(message);
    this.name = 'RepairableRefusal';
    this.repair = repair;
  }
}

export interface Phase2CreateEntry {
  logicalId: string;
  resourceType: string;
}

export function isPhase2CreatableType(resourceType: string): boolean {
  return isCustomResourceType(resourceType);
}
