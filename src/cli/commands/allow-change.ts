import { Option } from 'commander';
import { ChangeAllowance } from '../../analyzer/allow-change.js';
import { CdkdError } from '../../utils/error-handler.js';
import { loadCdkJson } from '../config-loader.js';

export function allowChangeOption(): Option {
  return new Option(
    '--allow-change <selector>',
    'Exclude [CHECKS=]RESOURCE[#PROPERTY] from the selected check. Use a resource type or stack-qualified construct path, e.g. AWS::Lambda::Function#Code. Repeat to replace the allowChange list in cdk.json.'
  ).argParser((value: string, previous?: string[]) => [...(previous ?? []), value]);
}

export function resolveAllowChange(cli: string[] | undefined): ChangeAllowance | undefined {
  const raw = cli ?? loadCdkJson()?.allowChange;
  // Like the CDK CLI, accept a numeric selector as its string spelling.
  const values = Array.isArray(raw)
    ? raw.map((value: unknown) => (typeof value === 'number' ? String(value) : value))
    : raw;
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || !values.every((value) => typeof value === 'string')) {
    throw new CdkdError(
      'cdk.json "allowChange" must be an array of [CHECKS=]RESOURCE[#PROPERTY] strings.',
      'INVALID_ALLOW_CHANGE'
    );
  }
  return values.length ? new ChangeAllowance(values) : undefined;
}
