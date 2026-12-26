import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { AWS_NO_VALUE } from './ref-values.js';

export const PSEUDO_PARAMETER_NAMES = [
  'AWS::AccountId',
  'AWS::NotificationARNs',
  'AWS::NoValue',
  'AWS::Partition',
  'AWS::Region',
  'AWS::StackId',
  'AWS::StackName',
  'AWS::URLSuffix',
] as const;

export type PseudoParameterName = (typeof PSEUDO_PARAMETER_NAMES)[number];

const NAMES: ReadonlySet<string> = new Set(PSEUDO_PARAMETER_NAMES);

export function isPseudoParameterName(name: unknown): name is PseudoParameterName {
  return typeof name === 'string' && NAMES.has(name);
}

/**
 * What CloudFormation knows of the stack. `stackName` / `stackId` are CloudFormation's, never a
 * cdkd state record name: a nested child's record name `<Parent>~<LogicalId>` is not one. An input
 * left out leaves the parameters derived from it unanswered.
 */
export interface PseudoParameterStack {
  readonly region?: string | undefined;
  readonly accountId?: string | undefined;
  readonly stackName?: string | undefined;
  readonly stackId?: string | undefined;
}

export type PseudoParameterValue = string | string[] | typeof AWS_NO_VALUE;

/** `undefined`: not a pseudo parameter, or the input it derives from was not given. */
export function pseudoParameterValue(
  name: string,
  stack: PseudoParameterStack
): PseudoParameterValue | undefined {
  switch (name) {
    case 'AWS::Region':
      return stack.region === undefined ? undefined : canonicalizeRegion(stack.region);
    case 'AWS::Partition':
      return stack.region === undefined
        ? undefined
        : derivePartitionAndUrlSuffix(stack.region).partition;
    case 'AWS::URLSuffix':
      return stack.region === undefined
        ? undefined
        : derivePartitionAndUrlSuffix(stack.region).urlSuffix;
    case 'AWS::AccountId':
      return stack.accountId;
    case 'AWS::StackName':
      return stack.stackName;
    case 'AWS::StackId':
      return stack.stackId;
    // cdkd sends no notification ARNs; a fresh array, since a caller may splice into it.
    case 'AWS::NotificationARNs':
      return [];
    case 'AWS::NoValue':
      return AWS_NO_VALUE;
    default:
      return undefined;
  }
}

/** For a caller whose account and stack id cost an AWS call: each is asked only when `name` reads it. */
export async function resolvePseudoParameterValue(
  name: string,
  stack: {
    readonly region?: string | undefined;
    readonly accountId?: (() => Promise<string | undefined>) | undefined;
    readonly stackName?: string | undefined;
    readonly stackId?: (() => Promise<string | undefined>) | undefined;
  }
): Promise<PseudoParameterValue | undefined> {
  return pseudoParameterValue(name, {
    region: stack.region,
    stackName: stack.stackName,
    accountId: name === 'AWS::AccountId' ? await stack.accountId?.() : undefined,
    stackId: name === 'AWS::StackId' ? await stack.stackId?.() : undefined,
  });
}
