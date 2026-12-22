import { recordedSecrecyOf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  type CommandArg,
  proseQuoted,
  shellQuote,
} from '../../../utils/pasteable-command.js';
import { isPasteableIdent } from '../../../utils/display-safe.js';
import { type EC2Client } from '@aws-sdk/client-ec2';
import { type SecurityGroupRuleLookup, recordedRuleIdIdentifier } from './sg-ingress-rule-id.js';
import { RepairableRefusal } from './plan-types.js';
import { quotedOrNotShown, showRecordValue } from './render.js';

export interface CompositePhysicalIdContext {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly attributes: Record<string, unknown>;
  readonly noEchoAttributeNames?: unknown;
}

export interface IdentifierBackfillDeps {
  readonly ec2Client: EC2Client;
  /**
   * One cache per buildImportPlan call, never module-global (parallel exports); cached outcomes
   * carry no row identity.
   */
  readonly securityGroupRuleCache: Map<string, Promise<SecurityGroupRuleLookup>>;
}

export function createIdentifierBackfillDeps(ec2Client: EC2Client): IdentifierBackfillDeps {
  return { ec2Client, securityGroupRuleCache: new Map() };
}

export interface CompositePhysicalIdIdentifier {
  readonly field: string;
  /**
   * Schema fields for which physicalId already is the value (AWS moved AppSync ApiId -> Arn);
   * ARN-shaped physicalIds are excluded.
   */
  readonly physicalIdIsIdentifierFor?: readonly string[];
  readonly resolve: (ctx: CompositePhysicalIdContext) => string;
  /** Must throw unless exactly one AWS match; adopting an ambiguous id records the wrong object. */
  readonly backfill?: (
    ctx: CompositePhysicalIdContext,
    deps: IdentifierBackfillDeps
  ) => Promise<string>;
}

/**
 * Consulted before the arity branch. These fields are read-only, so overlay stays empty: CFn
 * rejects read-only Properties.
 */
export const COMPOSITE_PHYSICAL_ID_IDENTIFIERS: Record<string, CompositePhysicalIdIdentifier> = {
  'AWS::AppSync::GraphQLApi': recordedArnIdentifier({
    resourceType: 'AWS::AppSync::GraphQLApi',
    field: 'Arn',
    physicalIdShape: '<apiId>',
    arnServiceSegment: 'appsync',
    physicalIdIsIdentifierFor: ['ApiId'],
  }),
  'AWS::AppSync::DataSource': recordedArnIdentifier({
    resourceType: 'AWS::AppSync::DataSource',
    field: 'DataSourceArn',
    physicalIdShape: '<apiId>|<name>',
    arnServiceSegment: 'appsync',
  }),
  'AWS::AppSync::Resolver': recordedArnIdentifier({
    resourceType: 'AWS::AppSync::Resolver',
    field: 'ResolverArn',
    physicalIdShape: '<apiId>|<typeName>|<fieldName>',
    arnServiceSegment: 'appsync',
  }),
  'AWS::S3Tables::Table': recordedArnIdentifier({
    resourceType: 'AWS::S3Tables::Table',
    field: 'TableARN',
    physicalIdShape: '<tableBucketARN>|<namespace>|<name>',
    arnServiceSegment: 's3tables',
  }),
  'AWS::EC2::SecurityGroupIngress': recordedRuleIdIdentifier(),
};

export async function resolveIdentifierValue(
  entry: CompositePhysicalIdIdentifier,
  ctx: CompositePhysicalIdContext,
  deps: IdentifierBackfillDeps | undefined
): Promise<string> {
  try {
    return entry.resolve(ctx);
  } catch (stateOnlyError) {
    if (entry.backfill && deps) return await entry.backfill(ctx, deps);
    const secrecy = recordedSecrecyOf(
      { attributes: ctx.attributes, noEchoAttributeNames: ctx.noEchoAttributeNames },
      { field: 'attributes', key: entry.field }
    );
    if (secrecy !== 'clear') {
      throw new RepairableRefusal(
        maskedIdentifierAttributeReason(entry.field, ctx.logicalId),
        importRepairCommand(ctx.logicalId)
      );
    }
    throw stateOnlyError;
  }
}

/**
 * Check only the identifier attribute: Cloud Control imports mask other attributes by design, so a
 * whole-bag test blocks them forever.
 */
function maskedIdentifierAttributeReason(field: string, logicalId: string): string {
  // Not displayIdent: interior spaces can terminal-wrap a logical id into a forged `Repair with:`
  // line.
  const subject = isPasteableIdent(logicalId)
    ? logicalId
    : `this resource (its logical id is not a plain identifier; read it with ${proseQuoted(cdkdRemedy('cdkd state show'))})`;
  return (
    `cdkd state holds only the redaction mask ('***') at attributes.${field} for ${subject}, ` +
    `and that attribute is the value cdkd export reads as this resource type's CloudFormation ` +
    `import identifier (${field}); nothing masked may reach the exported template, since ` +
    `CloudFormation would either refuse it at IMPORT or write it onto the live resource at the ` +
    `next update. The mask is what 'cdkd import' writes for a Cloud Control model key it could ` +
    `not certify as read-only — every key when cloudformation:DescribeType was unavailable. ` +
    `Re-deploying does NOT clear it. Repair the record with the command below, after ` +
    `granting cloudformation:DescribeType, or export ` +
    `the stack without this resource and adopt it into CloudFormation by hand. ` +
    `See https://github.com/go-to-k/cdkd/issues/2932.`
  );
}

export function importRepairCommand(logicalId: string): string {
  // isPasteableIdent, not just shell quoting: `cdkd import --resource` splits on the first `=`.
  const named = isPasteableIdent(logicalId);
  // Build the pair as one word so appended run flags cannot land between its halves.
  const pair = `${named ? shellQuote(logicalId) : commandHole('logicalId')}=${commandHole('physicalId')}`;
  return pasteableCommand('cdkd import', [
    { hole: 'stack' },
    { literal: `--resource ${pair}` },
    { literal: '--force' },
  ]).command;
}

export function deployRepairCommand(stackName?: string): string {
  return pasteableCommand('cdkd deploy', [repairStackArg(stackName)]).command;
}

export function diffCheckCommand(stackName?: string): string {
  return pasteableCommand('cdkd diff', [repairStackArg(stackName)]).command;
}

/** `cdkd deploy` / `diff` take the root app stack, never a nested `Root~Child` name. */
function repairStackArg(stackName: string | undefined): CommandArg {
  return stackName === undefined
    ? { hole: 'stack' }
    : { value: stackName, hole: 'stack', opts: { plainIdent: true } };
}

/**
 * A bare-ARN physicalId occurs in real state (Cloud Control table import, AppSync child migrated
 * from CloudFormation).
 */
function recordedArnIdentifier(options: {
  resourceType: string;
  field: string;
  physicalIdShape: string;
  arnServiceSegment: string;
  physicalIdIsIdentifierFor?: readonly string[];
}): CompositePhysicalIdIdentifier {
  const { resourceType, field, physicalIdShape, arnServiceSegment, physicalIdIsIdentifierFor } =
    options;

  /**
   * The `|` test matters: cdkd's S3Tables composite starts with the bucket ARN and passes the
   * other checks.
   */
  const isUsableIdentifier = (value: string): boolean => {
    const trimmed = value.trim();
    return (
      trimmed.startsWith('arn:') &&
      trimmed.includes(`:${arnServiceSegment}:`) &&
      !trimmed.includes('|')
    );
  };

  return {
    field,
    ...(physicalIdIsIdentifierFor && { physicalIdIsIdentifierFor }),
    resolve: ({ logicalId, physicalId, attributes }) => {
      const recorded = attributes[field];
      if (typeof recorded === 'string' && isUsableIdentifier(recorded)) {
        return recorded.trim();
      }
      if (isUsableIdentifier(physicalId)) {
        return physicalId.trim();
      }
      const recordedNote =
        typeof recorded === 'string' && recorded.trim()
          ? `attributes.${field} is recorded as ${showRecordValue(recorded)}, which is not a ` +
            `${arnServiceSegment} ARN`
          : `attributes.${field} is missing or empty`;
      const shapeWord = physicalIdShape.includes('|') ? 'the composite' : 'the bare';
      throw new Error(
        `cdkd's physical id for ${resourceType} is ${shapeWord} '${physicalIdShape}', but ` +
          `CloudFormation IMPORT identifies the resource by its ${field}, which cdkd state does ` +
          `not record usably for ${quotedOrNotShown(logicalId)} (${recordedNote}). Re-deploy the stack once so ` +
          `cdkd records ${field}, then re-run ${cdkdRemedy('cdkd export')}.`
      );
    },
  };
}

export const COMPOSITE_PHYSICAL_ID_IDENTIFIER_TYPES: readonly string[] = Object.keys(
  COMPOSITE_PHYSICAL_ID_IDENTIFIERS
);

export function hasCompositePhysicalIdIdentifier(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMPOSITE_PHYSICAL_ID_IDENTIFIERS, resourceType);
}

/** Tests and inspection only: skips backfill, so command paths must use resolveResourceIdentifier. */
export function resolveCompositePhysicalIdIdentifier(
  resourceType: string,
  ctx: CompositePhysicalIdContext
): { field: string; value: string } {
  // Object.hasOwn: a bare index answers for `constructor` / `toString`.
  const entry = Object.hasOwn(COMPOSITE_PHYSICAL_ID_IDENTIFIERS, resourceType)
    ? COMPOSITE_PHYSICAL_ID_IDENTIFIERS[resourceType]
    : undefined;
  if (!entry) {
    throw new Error(`no composite-physicalId identifier registered for ${resourceType}`);
  }
  return { field: entry.field, value: entry.resolve(ctx) };
}
