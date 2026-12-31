import { ReplacementRulesRegistry } from '../analyzer/replacement-rules.js';
import { SPEC_REPLACEMENT_PATHS } from '../analyzer/replacement-rules/spec-replacement-properties.generated.js';

/**
 * Add a row only on a measured refusal. UsernameConfiguration mirrors createTimeOnlyChanges in
 * providers/cognito/shared.ts.
 */
export const CC_UPDATE_REFUSED_PATHS: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
  [
    'AWS::Cognito::UserPool',
    [['AliasAttributes'], ['UsernameAttributes'], ['UsernameConfiguration']],
  ],
  ['AWS::EC2::Instance', [['BlockDeviceMappings']]],
  [
    'AWS::OpenSearchService::Application',
    [['AppConfigs'], ['DataSources'], ['IamIdentityCenterOptions']],
  ],
  ['AWS::RTBFabric::InboundExternalLink', [['LinkAttributes']]],
  ['AWS::RTBFabric::Link', [['LinkAttributes']]],
  ['AWS::RTBFabric::OutboundExternalLink', [['LinkAttributes']]],
]);

let registry: ReplacementRulesRegistry | undefined;

export function immutablePathsBeyondSchema(resourceType: string): ReadonlyArray<readonly string[]> {
  registry ??= new ReplacementRulesRegistry();
  const handRule = registry.rules.get(resourceType)?.replacementProperties ?? new Set<string>();
  return [
    ...(SPEC_REPLACEMENT_PATHS.get(resourceType) ?? []),
    ...[...handRule].map((key) => [key]),
    ...(CC_UPDATE_REFUSED_PATHS.get(resourceType) ?? []),
  ];
}
