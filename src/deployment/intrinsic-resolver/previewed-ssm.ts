import { displayStackName, safeMsg } from '../../utils/display-safe.js';

/** What a stack deployed earlier in this run leaves in a parameter a later stack reads. */
export type SsmWrite =
  | { kind: 'known'; value: string; writerStack: string }
  | { kind: 'unknown'; writerStack: string }
  | { kind: 'removed'; writerStack: string };

export type SsmWriteLookup = (
  path: string,
  /** A template parameter is read before the stack's own resources deploy. */
  boundBeforeDeploy?: boolean
) => SsmWrite | undefined;

export function removedSsmReason(shownParameter: string, writerStack: string): string {
  return safeMsg`SSM parameter ${shownParameter} is deleted by stack ${displayStackName(writerStack)}, which this run deploys first, so \`cdkd deploy\` fails to read it. Remove the read, or keep the parameter.`;
}
