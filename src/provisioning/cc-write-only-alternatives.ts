import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from './cc-read-back-exclusive-keys.js';

export const CC_WRITE_ONLY_ALTERNATIVES: ReadonlyMap<
  string,
  ReadonlyArray<readonly string[]>
> = new Map<string, ReadonlyArray<readonly string[]>>([
  ['AWS::ApiGateway::RestApi', [['Body', 'BodyS3Location']]],
  ['AWS::ApiGatewayV2::Api', [['Body', 'BodyS3Location']]],
  [
    'AWS::AppSync::FunctionConfiguration',
    [
      ['Code', 'CodeS3Location'],
      ['RequestMappingTemplate', 'RequestMappingTemplateS3Location'],
      ['ResponseMappingTemplate', 'ResponseMappingTemplateS3Location'],
    ],
  ],
  [
    'AWS::AppSync::Resolver',
    [
      ['Code', 'CodeS3Location'],
      ['RequestMappingTemplate', 'RequestMappingTemplateS3Location'],
      ['ResponseMappingTemplate', 'ResponseMappingTemplateS3Location'],
    ],
  ],
  ['AWS::AppSync::ChannelNamespace', [['CodeHandlers', 'CodeS3Location']]],
  ['AWS::Bedrock::Flow', [['Definition', 'DefinitionS3Location', 'DefinitionString']]],
  ['AWS::DevOpsAgent::Asset', [['Files', 'Zip']]],
  ['AWS::CloudFormation::StackSet', [['TemplateBody', 'TemplateURL']]],
  [
    'AWS::Config::ConformancePack',
    [['TemplateBody', 'TemplateS3Uri', 'TemplateSSMDocumentDetails']],
  ],
  ['AWS::Config::OrganizationConformancePack', [['TemplateBody', 'TemplateS3Uri']]],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    [['ExtendedS3DestinationConfiguration', 'S3DestinationConfiguration']],
  ],
  ['AWS::Route53GlobalResolver::FirewallDomainList', [['DomainFileUrl', 'Domains']]],
  ['AWS::Route53Resolver::FirewallDomainList', [['DomainFileUrl', 'Domains']]],
  ['AWS::SecretsManager::Secret', [['GenerateSecretString', 'SecretString']]],
  [
    'AWS::StepFunctions::StateMachine',
    [['Definition', 'DefinitionS3Location', 'DefinitionString']],
  ],
]);

/**
 * A group sibling supersedes only if no other group member can reach the handler from the read
 * model. The read-back spelling of an exclusive pair supersedes its write-only ones once none of
 * them stays declared: AWS refuses the two together.
 */
export function supersedingAlternative(
  resourceType: string,
  property: string,
  sent: (sibling: string) => boolean,
  declared: (key: string) => boolean = sent
): string | undefined {
  const group = CC_WRITE_ONLY_ALTERNATIVES.get(resourceType)?.find((members) =>
    members.includes(property)
  );
  const writeOnly = new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path[0]!)
  );
  const exclusive = Object.hasOwn(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType)
    ? CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!
    : [];
  const respelled = exclusive.find(
    (pair) =>
      pair.writtenAs.includes(property) &&
      sent(pair.readBack) &&
      !pair.writtenAs.some((key) => key !== property && declared(key))
  );
  if (respelled !== undefined && writeOnly.has(property)) return respelled.readBack;
  if (group === undefined) return undefined;
  const absentBeside = (other: string, sibling: string): boolean =>
    writeOnly.has(other) ||
    (!declared(other) &&
      exclusive.some((pair) => pair.readBack === other && pair.writtenAs.includes(sibling)));
  return group.find(
    (sibling) =>
      sibling !== property &&
      sent(sibling) &&
      group.every(
        (other) => other === property || other === sibling || absentBeside(other, sibling)
      )
  );
}
