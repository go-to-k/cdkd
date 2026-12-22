import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import type { VpcConfig } from '@aws-sdk/client-lambda';

export function buildVpcConfig(this: LambdaFunctionProvider, raw: unknown): VpcConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object') {
    return undefined;
  }
  const vpc = raw as Record<string, unknown>;
  const result: VpcConfig = {};
  if (Array.isArray(vpc['SubnetIds'])) {
    result.SubnetIds = vpc['SubnetIds'] as string[];
  }
  if (Array.isArray(vpc['SecurityGroupIds'])) {
    result.SecurityGroupIds = vpc['SecurityGroupIds'] as string[];
  }
  if (typeof vpc['Ipv6AllowedForDualStack'] === 'boolean') {
    result.Ipv6AllowedForDualStack = vpc['Ipv6AllowedForDualStack'];
  }
  return result;
}

export function buildVpcConfigForUpdate(
  this: LambdaFunctionProvider,
  newRaw: unknown,
  previousRaw: unknown
): VpcConfig | undefined {
  const next = this.buildVpcConfig(newRaw);
  if (next) {
    return next;
  }
  if (this.hasVpcConfig(previousRaw)) {
    return { SubnetIds: [], SecurityGroupIds: [] };
  }
  return undefined;
}

export function normalizeEnvironmentForUpdate(
  this: LambdaFunctionProvider,
  environment: { Variables?: Record<string, string> } | undefined
): { Variables?: Record<string, string> } | undefined {
  if (environment == null) return undefined;
  if (environment.Variables === undefined) return { Variables: {} };
  return environment;
}

export function hasVpcConfig(this: LambdaFunctionProvider, raw: unknown): boolean {
  if (raw === undefined || raw === null || typeof raw !== 'object') {
    return false;
  }
  const vpc = raw as Record<string, unknown>;
  const subnets = vpc['SubnetIds'];
  return Array.isArray(subnets) && subnets.length > 0;
}
