import { displayIdent, displayStackName } from '../utils/display-safe.js';
import { SynthesisError } from '../utils/error-handler.js';

export interface AssemblyManifest {
  version: string;

  artifacts?: Record<string, ArtifactManifest>;

  missing?: MissingContext[];

  runtime?: RuntimeInfo;
}

export interface ArtifactManifest {
  type: ArtifactType;

  environment?: string;

  displayName?: string;

  properties?: Record<string, unknown>;

  dependencies?: string[];

  metadata?: Record<string, MetadataEntry[]>;

  additionalMetadataFile?: string;
}

export type ArtifactType =
  | 'aws:cloudformation:stack'
  | 'cdk:asset-manifest'
  | 'cdk:tree'
  | 'cdk:cloud-assembly'
  | 'cdk:feature-flag-report';

export interface StackArtifactProperties {
  templateFile: string;

  stackName?: string;

  parameters?: Record<string, string>;

  tags?: Record<string, string>;

  assumeRoleArn?: string;

  cloudFormationExecutionRoleArn?: string;

  lookupRole?: { arn?: unknown };

  terminationProtection?: boolean;
}

export interface AssetManifestArtifactProperties {
  file: string;

  requiresBootstrapStackVersion?: number;
}

export interface MissingContext {
  key: string;

  provider: string;

  props: ContextQueryProperties;
}

export interface ContextQueryProperties {
  account: string;

  region: string;

  lookupRoleArn?: string;

  [key: string]: unknown;
}

export interface MetadataEntry {
  type: string;
  data?: unknown;
  trace?: string[];
}

export interface RuntimeInfo {
  libraries?: Record<string, string>;
}

export interface ArtifactEnvironment {
  account: string;
  region: string;
}

/**
 * Deliberately unanchored at the end: the AWS CDK CLI ignores trailing text after the region, and
 * cdkd must match it.
 */
const ASSEMBLY_REGION_PREFIX = /^[a-z0-9-]+/;

const CDK_ENVIRONMENT_PATTERN = /aws:\/\/([a-zA-Z0-9@._-]+)\/([a-z0-9-]+)/;

const CANONICAL_ASSEMBLY_REGION = /^[a-z0-9-]+$/;

/**
 * Refuse, don't lowercase, a region with no valid leading text (e.g. `US-EAST-1`): folding it
 * would move existing state keys.
 */
export function parseEnvironment(env: string, stackName?: string): ArtifactEnvironment {
  // `[\s\S]`, not `.`: a line terminator in the region must not fail the match and fall back to
  // `unknown-region`.
  const match = env.match(/^aws:\/\/([^/]+)\/([\s\S]+)$/);
  if (!match) {
    return { account: 'unknown-account', region: 'unknown-region' };
  }
  const raw = match[2]!;
  const region = ASSEMBLY_REGION_PREFIX.exec(raw)?.[0];
  if (region !== undefined) {
    return {
      account: match[1] === 'unknown-account' ? 'unknown-account' : match[1]!,
      region,
    };
  }
  // CDK's match can come from a later `aws://`; take account and region from that same match.
  const cdk = CDK_ENVIRONMENT_PATTERN.exec(env);
  if (cdk === null) {
    throw new SynthesisError(unparsableRegionMessage(raw, stackName));
  }
  return { account: cdk[1]!, region: cdk[2]! };
}

function unparsableRegionMessage(region: string, stackName: string | undefined): string {
  const subject =
    stackName === undefined
      ? 'The cloud assembly'
      : `Stack ${displayStackName(stackName)} in the cloud assembly`;
  const lower = region.toLowerCase();
  const caseOnly = CANONICAL_ASSEMBLY_REGION.test(lower);
  const fix = caseOnly
    ? `Re-synthesize with the region spelled ${displayIdent(lower)}.`
    : "Re-synthesize with a canonical region, e.g. env: { region: 'us-east-1' }.";
  const head =
    `${subject} declares region ${displayIdent(region)}, which is not a canonical ` +
    `AWS region spelling (lowercase letters, digits and '-'). The AWS CDK CLI ` +
    `refuses this assembly too ("Unable to parse environment specification"). ${fix}`;
  if (!caseOnly) return head;
  return (
    `${head}\n` +
    `If an earlier cdkd version deployed this stack from such an assembly, it ` +
    `recorded the stack's state under that raw region spelling, and a deploy ` +
    `using the canonical spelling will not find that state: it starts the stack ` +
    `from no state at all. 'cdkd state show' and 'cdkd state orphan' still reach ` +
    `that record when '--stack-region' is given the exact raw spelling; ` +
    `'state orphan' removes the record and leaves its AWS resources in place, ` +
    `unmanaged by cdkd.`
  );
}
