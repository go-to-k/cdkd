import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { SiblingLookup } from './address-in-id.js';
import type { DeployedSide } from './deployed-side.js';
import type { TemplateResource } from '../../../types/resource.js';

export interface ImportOptions {
  app?: string;
  tags?: string[];
  output?: string;
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  resource?: string[];
  resourceMapping?: string;
  resourceMappingInline?: string;
  recordResourceMapping?: string;
  auto: boolean;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  verbose: boolean;
  context?: string[];
  lookups?: boolean;
  migrateFromCloudformation?: boolean | string;
  useCdkBootstrapAssets?: boolean;
  preferSdkRoute?: string[];
  allowUnsupportedProperties?: string[];
}

export type ImportOutcome =
  | 'imported'
  | 'skipped-no-impl'
  | 'skipped-not-found'
  | 'skipped-out-of-scope'
  | 'failed';

export interface ImportRow {
  logicalId: string;
  resourceType: string;
  outcome: ImportOutcome;
  physicalId?: string;
  reason?: string;
  attributes?: Record<string, unknown>;
  /** Recorded as the state record's provisionedBy; absent (nested stack row) records `sdk`. */
  provisionedBy?: 'sdk' | 'cc-api';
  /** Display only: the record and the resource mapping keep `physicalId`. */
  physicalIdShown?: string;
  /** The id was given as one that reads a secret. */
  idFromSecret?: true;
  /** The id was typed with --resource, so it can be another spelling of the one AWS gives. */
  idFromUser?: true;
  attributesFromAws?: true;
  note?: string;
  /**
   * Left out of --record-resource-mapping: --resource-mapping refuses a logical id the synthesized
   * template does not declare.
   */
  deployedOnly?: true;
}

export class ObservedBaselineRefusals extends Set<string> {
  readonly unverifiableParameter = new Set<string>();
  /** Without a source, absence from unverifiableParameter proves nothing. */
  hadDeployedParameterSource = false;
}

export interface ImportTask {
  logicalId: string;
  resource: TemplateResource;
  stackName: string;
  region: string;
  providerRegistry: ProviderRegistry;
  override: string | undefined;
  overrides: Map<string, string>;
  /** The resources this run has imported so far, by logical id. */
  imported?: ReadonlyMap<string, ImportRow>;
  overrideFromCloudFormation?: boolean;
  siblings?: SiblingLookup;
  deployed?: DeployedSide | undefined;
  /** `override` may spell a secret: mask it in provider lines and AWS error text. */
  overrideReadsSecret?: boolean;
  conditions?: Readonly<Record<string, boolean>> | undefined;
  previous?:
    | {
        properties?: Record<string, unknown> | undefined;
        provisionedBy?: 'sdk' | 'cc-api' | undefined;
      }
    | undefined;
}

export interface CfnOverrideMergeStats {
  derived: number;
  skippedNonImportable: number;
  skippedNotInTemplate: number;
  skippedNestedStackRow: number;
  overriddenByUser: number;
}
