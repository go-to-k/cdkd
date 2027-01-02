import { safeStringify } from '../../utils/aws-failure-text.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { derivePartitionAndUrlSuffix, sameRegion } from '../../utils/aws-partition.js';
import { displayAwsMessage, displayIdent, displayStackName } from '../../utils/display-safe.js';
import { parseIamRoleArn } from '../../utils/role-arn.js';
import { markNonRetryable } from '../retryable-errors.js';

/**
 * CDK's generated RoleArn trusts only the consumer's CFn exec role, so cdkd reads producer state
 * via the producer's lookup role.
 */

export interface ProducerArtifact {
  readonly stackName: string;
  readonly account?: string | undefined;
  readonly region?: string | undefined;
  readonly template: CloudFormationTemplate;
  readonly lookupRoleArn?: string | undefined;
}

export type ProducerLookup = (
  stackName: string,
  account: string,
  region: string
) => ProducerArtifact | undefined;

export function producerLookupOver(stacks: readonly ProducerArtifact[]): ProducerLookup {
  return (stackName, account, region) =>
    stacks.find(
      (s) => s.stackName === stackName && s.account === account && sameRegion(s.region, region)
    );
}

const ROLE_NAME = '[\\w+=,.@-]{1,64}';
const LITERAL_ROLE_ARN_RE = new RegExp(`^arn:aws[a-z0-9-]*:iam::(\\d{12}):role/(${ROLE_NAME})$`);
const JOIN_TAIL_RE = new RegExp(`^:iam::(\\d{12}):role/(${ROLE_NAME})$`);

export interface RoleArnShape {
  readonly form: 'literal' | 'join';
  readonly accountId: string;
  readonly roleName: string;
}

function isExactlyKeyed(value: unknown, key: string): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === key;
}

export function roleArnShape(raw: unknown): RoleArnShape | undefined {
  if (typeof raw === 'string') {
    const match = LITERAL_ROLE_ARN_RE.exec(raw);
    if (!match || !match[1] || !match[2] || !parseIamRoleArn(raw)) return undefined;
    return { form: 'literal', accountId: match[1], roleName: match[2] };
  }
  if (!isExactlyKeyed(raw, 'Fn::Join')) return undefined;
  const join = raw['Fn::Join'];
  if (!Array.isArray(join) || join.length !== 2 || join[0] !== '') return undefined;
  const parts: unknown = join[1];
  if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== 'arn:') return undefined;
  const ref: unknown = parts[1];
  if (!isExactlyKeyed(ref, 'Ref') || ref['Ref'] !== 'AWS::Partition') return undefined;
  const tail: unknown = parts[2];
  if (typeof tail !== 'string') return undefined;
  const match = JOIN_TAIL_RE.exec(tail);
  if (!match || !match[1] || !match[2]) return undefined;
  return { form: 'join', accountId: match[1], roleName: match[2] };
}

export function roleArnOf(shape: RoleArnShape, region: string): string {
  const { partition } = derivePartitionAndUrlSuffix(region);
  return `arn:${partition}:iam::${shape.accountId}:role/${shape.roleName}`;
}

const CFN_EXEC_ROLE_PRINCIPAL_RE =
  /^arn:(?:\$\{AWS::Partition\}|aws[a-z0-9-]*):iam::\d{12}:role\/[^/]*cfn-exec-role[^/]*$/;

function isCfnExecRolePrincipal(principal: unknown): boolean {
  return (
    isExactlyKeyed(principal, 'Fn::Sub') &&
    typeof principal['Fn::Sub'] === 'string' &&
    CFN_EXEC_ROLE_PRINCIPAL_RE.test(principal['Fn::Sub'])
  );
}

function trustsOnlyCfnExecRoles(document: unknown): boolean {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return false;
  const statements: unknown = (document as Record<string, unknown>)['Statement'];
  if (!Array.isArray(statements) || statements.length === 0) return false;
  for (const statement of statements) {
    if (statement === null || typeof statement !== 'object' || Array.isArray(statement)) {
      return false;
    }
    const principal: unknown = (statement as Record<string, unknown>)['Principal'];
    if (!isExactlyKeyed(principal, 'AWS')) return false;
    const aws = principal['AWS'];
    const list: unknown[] = Array.isArray(aws) ? aws : [aws];
    if (list.length === 0 || !list.every(isCfnExecRolePrincipal)) return false;
  }
  return true;
}

export function isGeneratedReaderRole(template: CloudFormationTemplate, roleName: string): boolean {
  const resources = template.Resources;
  if (!resources || typeof resources !== 'object') return false;
  for (const resource of Object.values(resources) as unknown[]) {
    if (resource === null || typeof resource !== 'object') continue;
    const { Type: type, Properties: properties } = resource as {
      Type?: unknown;
      Properties?: unknown;
    };
    if (type !== 'AWS::IAM::Role') continue;
    if (properties === null || typeof properties !== 'object') continue;
    const props = properties as Record<string, unknown>;
    if (props['RoleName'] !== roleName) continue;
    if (trustsOnlyCfnExecRoles(props['AssumeRolePolicyDocument'])) return true;
  }
  return false;
}

export function producerLookupRoleArn(
  lookupRoleArn: string | undefined,
  producerRegion: string,
  producerAccount: string
): string | undefined {
  if (typeof lookupRoleArn !== 'string' || lookupRoleArn === '') return undefined;
  const { partition } = derivePartitionAndUrlSuffix(producerRegion);
  const arn = lookupRoleArn.split('${AWS::Partition}').join(partition);
  const parsed = parseIamRoleArn(arn);
  if (!parsed || parsed.accountId !== producerAccount) return undefined;
  return arn;
}

export type CdkCrossAccountRefVerdict =
  | { readonly kind: 'not-generated' }
  | { readonly kind: 'producer-absent'; readonly shape: RoleArnShape }
  | {
      readonly kind: 'generated';
      readonly shape: RoleArnShape;
      readonly lookupRoleArn: string | undefined;
    };

export function classifyCdkCrossAccountRef(
  shape: RoleArnShape,
  producerStackName: string,
  producerRegion: string,
  lookup: ProducerLookup | undefined
): CdkCrossAccountRefVerdict {
  if (lookup === undefined) return { kind: 'not-generated' };
  const producer = lookup(producerStackName, shape.accountId, producerRegion);
  if (!producer) {
    return shape.form === 'join' ? { kind: 'producer-absent', shape } : { kind: 'not-generated' };
  }
  if (!isGeneratedReaderRole(producer.template, shape.roleName)) return { kind: 'not-generated' };
  return {
    kind: 'generated',
    shape,
    lookupRoleArn: producerLookupRoleArn(producer.lookupRoleArn, producerRegion, shape.accountId),
  };
}

export interface CdkCrossAccountRefRefusalParts {
  readonly consumer: string | undefined;
  readonly output: string;
  readonly producer: string;
  readonly region: string;
  readonly producerAccount: string;
  readonly roleName: string;
  readonly consumerAccount: string | undefined;
  readonly reason: string;
  readonly noLookupRole?: boolean;
}

function quotedArg(rendered: string): string {
  return rendered.startsWith('"') ? rendered : `'${rendered}'`;
}

export function cdkCrossAccountRefRefusal(parts: CdkCrossAccountRefRefusalParts): string {
  // Print only a 12-digit id: the manifest's environment could otherwise inject terminal control
  // characters into this command.
  const consumerAccount =
    parts.consumerAccount !== undefined && /^\d{12}$/.test(parts.consumerAccount)
      ? parts.consumerAccount
      : '<consumer-account>';
  const reason = parts.reason.replace(/[\s.]+$/, '');
  const trust =
    `'cdk bootstrap --trust-for-lookup ${consumerAccount}' ` + `(or '--trust ${consumerAccount}')`;
  const remedyOne = parts.noLookupRole
    ? `(1) synthesize stack ${parts.producer} with a stack synthesizer that names a lookup ` +
      `role (the default DefaultStackSynthesizer), and in account ${parts.producerAccount} run ` +
      `${trust} so the identity running cdkd can assume it; or `
    : `(1) in account ${parts.producerAccount}, run ${trust} so the identity running cdkd ` +
      `can assume the lookup role; or `;
  return (
    `Fn::GetStackOutput: cannot read output ${parts.output} of stack ${parts.producer} ` +
    `(region ${parts.region}, account ${parts.producerAccount})` +
    `${parts.consumer ? ` for stack ${parts.consumer}` : ''}. ` +
    `Its RoleArn names ${parts.roleName}, a role the AWS CDK generates for a cross-account ` +
    `reference that trusts only the consumer account's CloudFormation execution role, which ` +
    `cdkd does not use; cdkd reads the producer's cdkd state through the producer ` +
    `account's CDK lookup role instead, but ${reason}. ` +
    `Fix it one of two ways: ` +
    remedyOne +
    `(2) write the reference as cdk.Fn.getStackOutput(${quotedArg(parts.producer)}, ` +
    `${quotedArg(parts.output)}, ${quotedArg(parts.region)}, '<roleArn>') with a role in ` +
    `account ${parts.producerAccount} that trusts the identity running cdkd and allows ` +
    `s3:GetBucketLocation and s3:GetObject on cdkd-state-${parts.producerAccount}. ` +
    `See https://cdkd.dev/cross-stack-references/#reading-from-another-account`
  );
}

export function producerAbsentReason(producerAccount: string): string {
  return (
    `this producer stack (account ${producerAccount}) is not in this app's cloud assembly, ` +
    `so cdkd can neither confirm the role is the generated one nor find the lookup role`
  );
}

export function noLookupRoleReason(producerAccount: string): string {
  return (
    `the producer stack's artifact names no CDK lookup role in account ${producerAccount} ` +
    `(its stack synthesizer does not use the bootstrap lookup role)`
  );
}

export function isLookupRoleDenial(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth++) {
    const name = (current as { name?: unknown }).name;
    if (
      name === 'AccessDenied' ||
      name === 'AccessDeniedException' ||
      name === 'NoSuchEntity' ||
      name === 'NoSuchEntityException'
    ) {
      return true;
    }
    const status = (current as { $metadata?: { httpStatusCode?: unknown } }).$metadata
      ?.httpStatusCode;
    if (status === 403) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function describeInnermostAwsError(error: unknown): string {
  const innermost = innermostCause(error);
  if (!(innermost instanceof Error)) return displayAwsMessage(safeStringify(innermost));
  const code = (innermost as { Code?: unknown }).Code;
  const name = typeof code === 'string' && code !== '' ? code : innermost.name;
  const message = displayAwsMessage(innermost.message);
  return name && name !== 'Error' ? `${displayIdent(name)}: ${message}` : message;
}

export function innermostCause(error: unknown): unknown {
  let innermost: unknown = error;
  for (let depth = 0; depth < 6; depth++) {
    const cause: unknown =
      innermost !== null && typeof innermost === 'object'
        ? (innermost as { cause?: unknown }).cause
        : undefined;
    if (cause === null || typeof cause !== 'object') break;
    innermost = cause;
  }
  return innermost;
}

export interface RoleArnReference {
  readonly consumer: {
    readonly stackName: string;
    readonly region?: string | undefined;
    readonly account?: string | undefined;
  };
  readonly args: Record<string, unknown>;
}

export function refuseUnreadableCdkCrossAccountRefs(
  refs: readonly RoleArnReference[],
  deployed: ReadonlySet<RoleArnReference['consumer']>,
  agnosticRegion: string | undefined,
  lookup: ProducerLookup
): void {
  for (const { consumer, args } of refs) {
    if (!deployed.has(consumer)) continue;
    const shape = roleArnShape(args['RoleArn']);
    if (shape === undefined) continue;
    const stackName = args['StackName'];
    const outputName = args['OutputName'];
    const region = args['Region'] ?? consumer.region ?? agnosticRegion;
    if (typeof stackName !== 'string' || typeof outputName !== 'string') continue;
    if (typeof region !== 'string' || region === '') continue;
    const verdict = classifyCdkCrossAccountRef(shape, stackName, region, lookup);
    let reason: string | undefined;
    if (verdict.kind === 'producer-absent') reason = producerAbsentReason(shape.accountId);
    else if (verdict.kind === 'generated' && verdict.lookupRoleArn === undefined) {
      reason = noLookupRoleReason(shape.accountId);
    }
    if (reason === undefined) continue;
    throw markNonRetryable(
      new Error(
        cdkCrossAccountRefRefusal({
          consumer: displayStackName(consumer.stackName),
          output: displayIdent(outputName),
          producer: displayStackName(stackName),
          region: displayIdent(region),
          producerAccount: shape.accountId,
          roleName: displayIdent(shape.roleName),
          consumerAccount: consumer.account,
          reason,
          noLookupRole: verdict.kind === 'generated',
        })
      )
    );
  }
}
