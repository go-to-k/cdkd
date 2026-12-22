import { SSMClient } from '@aws-sdk/client-ssm';
import {
  collectSsmParameterRefs,
  resolveSsmParameters,
  type ResolvedSsmParameters,
} from 'cdk-local';
import type { AwsEmulatorWorkload } from 'cdk-local/internal';
import { TemplateParser } from '../analyzer/template-parser.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { realAwsException } from './local-aws-wiring.js';
import type { LocalStateProvider } from './local-state-provider.js';
import type { SubstitutionContext } from './state-resolver.js';

/**
 * Use the caller's identity, never `--role-arn`. Never `runWithRealAws`: an exception naming any
 * other service would route SSM to real AWS.
 */
export async function resolveStateTemplateSsmParameters(
  template: Parameters<typeof collectSsmParameterRefs>[0],
  opts: {
    region: string | undefined;
    profile: string | undefined;
    workload: AwsEmulatorWorkload | undefined;
    label: string;
  }
): Promise<ResolvedSsmParameters> {
  // Read only consumed parameters: `BootstrapVersion` is referenced by `Rules` alone and may not
  // exist in SSM.
  const referenced = referencedParameterNames(template);
  const refs = collectSsmParameterRefs(template).filter((r) => referenced.has(r.logicalId));
  if (refs.length === 0) return { values: {}, secureStringLogicalIds: [] };
  const client = stateSsmClient(opts.region, opts.profile, opts.workload);
  try {
    return await resolveSsmParameters(client, refs, opts.label);
  } finally {
    client.destroy();
  }
}

export function stateSsmClient(
  region: string | undefined,
  profile: string | undefined,
  workload: AwsEmulatorWorkload | undefined
): SSMClient {
  const folded = canonicalizeRegion(region) || undefined;
  const realAws = realAwsException('SSM', workload);
  return new SSMClient({
    ...awsClientDefaults({ profile, ignoreAssumedRole: true, realAws }),
    ...(folded && { region: folded }),
    ...(profile && { profile }),
  });
}

function referencedParameterNames(template: Record<string, unknown> | undefined): Set<string> {
  const parser = new TemplateParser();
  const out = new Set<string>();
  for (const section of [
    template?.['Resources'],
    template?.['Outputs'],
    template?.['Conditions'],
  ]) {
    if (!section || typeof section !== 'object') continue;
    for (const name of parser.extractReferences(section)) out.add(name);
  }
  return out;
}

export async function templateSsmParameters(
  provider: Pick<LocalStateProvider, 'resolveTemplateSsmParameters'>,
  template: Parameters<typeof collectSsmParameterRefs>[0]
): Promise<Pick<SubstitutionContext, 'parameters' | 'sensitiveParameters'>> {
  if (!provider.resolveTemplateSsmParameters) return {};
  const ssm = await provider.resolveTemplateSsmParameters(template ?? {});
  return {
    ...(Object.keys(ssm.values).length > 0 && { parameters: ssm.values }),
    ...(ssm.secureStringLogicalIds.length > 0 && {
      sensitiveParameters: new Set(ssm.secureStringLogicalIds),
    }),
  };
}
