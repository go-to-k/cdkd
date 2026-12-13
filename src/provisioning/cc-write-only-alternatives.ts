/**
 * go-to-k/cdkd#8196: top-level properties a type documents as ALTERNATIVE
 * spellings of one definition (an inline body, or the S3 location / URL of
 * the same text), for `cc-write-only-removals.ts`.
 *
 * Removing a write-only member of such a group while the same update
 * declares and sends another member is no bare removal: the sibling carries
 * the whole new definition. Cloud Control applies the patch to the type's
 * read model, which holds no write-only member, so the handler's desired
 * model carries the sibling alone, as CloudFormation's does, and applies it
 * (an `AWS::ApiGatewayV2::Api` moved from `Body` to `BodyS3Location` is
 * reimported from the object, go-to-k/cdkd#5264). That holds only while no
 * OTHER member can sit in the read model: a member that is not write-only
 * (a `DefinitionString` read back) would reach the handler beside the
 * sibling, so a group with one is superseded only by that member, unless
 * `cc-read-back-exclusive-keys.ts` drops it from the patched model when the
 * sibling is written (a Bedrock flow's `Definition`) and the template does
 * not declare it.
 *
 * The rows come from the registry schemas: an explicit `oneOf` (StackSet),
 * or properties whose descriptions name each other as the alternative (a
 * DevOps Agent asset's `Files` / `Zip`, "mutually exclusive"; a firewall
 * domain list's `DomainFileUrl` import, which replaces its `Domains`).
 * `tests/unit/provisioning/cc-write-only-superseded-removal-8196.test.ts`
 * derives every candidate pair by name from the committed snapshots and
 * fails on one that is neither here nor listed there as no alternative.
 */
import { WRITE_ONLY_PATHS_SNAPSHOT } from './write-only-snapshot.generated.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from './cc-read-back-exclusive-keys.js';

/** Per resource type, its groups of alternative top-level properties. */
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
  ['AWS::Route53GlobalResolver::FirewallDomainList', [['DomainFileUrl', 'Domains']]],
  ['AWS::Route53Resolver::FirewallDomainList', [['DomainFileUrl', 'Domains']]],
  // "To generate a random password, use `GenerateSecretString` instead" (the
  // `SecretString` description); both write-only, so the read model holds
  // neither (go-to-k/cdkd#8241).
  ['AWS::SecretsManager::Secret', [['GenerateSecretString', 'SecretString']]],
  [
    'AWS::StepFunctions::StateMachine',
    [['Definition', 'DefinitionS3Location', 'DefinitionString']],
  ],
]);

/**
 * The declared sibling that supersedes this update's removal of `property`
 * of `resourceType`, if any: a member of its alternative group that `sent`
 * says the update declares with a new value, every other member being
 * write-only, or a read-back key the patch drops beside the sibling while
 * `declared` says the template leaves it out (so none of them can reach the
 * handler from the read model).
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
  if (group === undefined) return undefined;
  const writeOnly = new Set(
    (WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).map((path) => path[0]!)
  );
  const exclusive = Object.hasOwn(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType)
    ? CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!
    : [];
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
