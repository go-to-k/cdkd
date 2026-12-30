import { safeMsg } from '../../utils/display-safe.js';
import { Option } from 'commander';
import { cliArgParser } from '../arg-parser.js';

const RESOURCE_TYPE_FORMAT = /^[A-Z][A-Za-z0-9]+(::[A-Z][A-Za-z0-9]+)+$/;

export function parseAllowUnsupportedTypesToken(
  value: string,
  previous: string[] | undefined
): string[] {
  const parsed = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const token of parsed) {
    if (!RESOURCE_TYPE_FORMAT.test(token)) {
      throw new Error(
        `Invalid --allow-unsupported-types value "${token}": expected a CloudFormation resource type like AWS::Service::Type or Custom::Foo.`
      );
    }
  }
  return [...(previous ?? []), ...parsed];
}

export const allowUnsupportedTypesOption = new Option(
  '--allow-unsupported-types <types>',
  'Comma-separated resource types to attempt via Cloud Control even though cdkd reports ' +
    'them unsupported (AWS NON_PROVISIONABLE). Escape hatch — Cloud Control will likely ' +
    'still fail. Example: --allow-unsupported-types AWS::Foo::Bar,AWS::Baz::Qux'
).argParser(cliArgParser(parseAllowUnsupportedTypesToken));

const RESOURCE_PROPERTY_FORMAT = /^[A-Z][A-Za-z0-9]+(::[A-Z][A-Za-z0-9]+)+:[A-Z][A-Za-z0-9]*$/;

export function isAcceptedRouteEntry(token: string): boolean {
  return RESOURCE_PROPERTY_FORMAT.test(token) && !token.startsWith('Custom::');
}

function parseRouteEntries(value: string, previous: string[] | undefined, flag: string): string[] {
  const parsed = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const token of parsed) {
    if (!RESOURCE_PROPERTY_FORMAT.test(token)) {
      throw new Error(
        `Invalid ${flag} value "${token}": expected ` +
          `<ResourceType>:<PropertyName> with PascalCase on both halves ` +
          `(e.g. AWS::ApiGatewayV2::Api:Body).`
      );
    }
    if (token.startsWith('Custom::')) {
      throw new Error(
        `Invalid ${flag} value "${token}": Custom:: ` +
          `resources are routed through cfn-response and have no SDK-unwired ` +
          `properties at cdkd, so the flag would have no effect. Use ` +
          `--allow-unsupported-types for type-level escape hatches instead.`
      );
    }
  }
  return [...(previous ?? []), ...parsed];
}

export function parsePreferSdkRouteToken(value: string, previous: string[] | undefined): string[] {
  return parseRouteEntries(value, previous, '--prefer-sdk-route');
}

let deprecatedAliasWarned = false;

export function resetDeprecatedAliasWarning(): void {
  deprecatedAliasWarned = false;
}

export function parseAllowUnsupportedPropertiesToken(
  value: string,
  previous: string[] | undefined
): string[] {
  if (!deprecatedAliasWarned) {
    deprecatedAliasWarned = true;
    // stderr, not the logger: option parsing runs before the log level is set.
    process.stderr.write(
      '--allow-unsupported-properties is deprecated and will be removed in the ' +
        'first minor release after 2026-12-01; use --prefer-sdk-route, which takes the same ' +
        '<ResourceType>:<PropertyName> tokens and does the same thing. The old ' +
        'name reads as the opposite of its behaviour: it does not make the ' +
        'property reach AWS, it keeps the resource on the SDK provider and ' +
        'accepts that the value is NOT written.\n'
    );
  }
  return parseRouteEntries(value, previous, '--allow-unsupported-properties');
}

export const preferSdkRouteOption = new Option(
  '--prefer-sdk-route <entries>',
  'Comma-separated <ResourceType>:<PropertyName> tokens to keep on the SDK provider ' +
    'instead of auto-routing the resource to Cloud Control. The named values are then ' +
    'NOT written to AWS — the deployed resource is missing the field. Ignored for a ' +
    'resource that routes to Cloud Control for another reason (a sibling unwired ' +
    'property, or a sticky cc-api state record), where the values are written after all. ' +
    'Example: --prefer-sdk-route AWS::ApiGatewayV2::Api:Body'
).argParser(cliArgParser(parsePreferSdkRouteToken));

export const allowUnsupportedPropertiesOption = new Option(
  '--allow-unsupported-properties <entries>',
  'Deprecated alias for --prefer-sdk-route.'
)
  .argParser(cliArgParser(parseAllowUnsupportedPropertiesToken))
  .hideHelp();

const LOGICAL_ID_FORMAT = /^[A-Za-z][A-Za-z0-9]{0,254}$/;

export function parseRecreateViaCcApiToken(
  value: string,
  previous: string[] | undefined
): string[] {
  const token = value.trim();
  if (!LOGICAL_ID_FORMAT.test(token)) {
    throw new Error(
      safeMsg`Invalid --recreate-via-cc-api value "${value}": expected a CloudFormation ` +
        `logical id (alphanumeric, starts with a letter, max 255 chars). One ` +
        `--recreate-via-cc-api flag per resource — repeat the flag for additional ` +
        `targets.`
    );
  }
  return [...(previous ?? []), token];
}

export const recreateViaCcApiOption = new Option(
  '--recreate-via-cc-api <logicalId>',
  'Destroy + recreate the named resource (by CloudFormation logical id) via ' +
    'Cloud Control API in this deploy, so a top-level CFn property the SDK ' +
    'provider does not write reaches AWS via CC. Repeatable — pass the flag once ' +
    'per resource. Per-resource opt-in (no bulk / no per-stack shortcut) so the ' +
    'destroy-and-recreate cost is acknowledged for each target. Stateful resource ' +
    'types (RDS, DynamoDB, S3, EFS, ...) and types that may hold what the template does not refuse unless --force-stateful-recreation ' +
    'is ALSO passed (two-flag protection). Cannot be combined with ' +
    '--prefer-sdk-route on the same resource type and property. Refused, with ' +
    'no bypass, for a type Cloud Control cannot create (NON_PROVISIONABLE).'
).argParser(cliArgParser(parseRecreateViaCcApiToken));

export function parseRecreateViaSdkProviderToken(
  value: string,
  previous: string[] | undefined
): string[] {
  const token = value.trim();
  if (!LOGICAL_ID_FORMAT.test(token)) {
    throw new Error(
      safeMsg`Invalid --recreate-via-sdk-provider value "${value}": expected a CloudFormation ` +
        `logical id (alphanumeric, starts with a letter, max 255 chars). One ` +
        `--recreate-via-sdk-provider flag per resource — repeat the flag for additional ` +
        `targets.`
    );
  }
  return [...(previous ?? []), token];
}

export function parsePinCcApiToken(value: string, previous: string[] | undefined): string[] {
  const token = value.trim();
  if (!LOGICAL_ID_FORMAT.test(token)) {
    throw new Error(
      safeMsg`Invalid --pin-cc-api value "${value}": expected a CloudFormation logical id ` +
        `(alphanumeric, starts with a letter, max 255 chars). One --pin-cc-api flag per ` +
        `resource — repeat the flag for additional targets.`
    );
  }
  return [...(previous ?? []), token];
}

export const pinCcApiOption = new Option(
  '--pin-cc-api <logicalId>',
  'Keep the named resource (by CloudFormation logical id) on the Cloud Control ' +
    'route in this deploy, declining the automatic return to the SDK Provider ' +
    'that a type-level sdk-coverage exemption would otherwise apply to a resource ' +
    'recorded as provisionedBy: cc-api. Repeatable — pass the flag once per ' +
    'resource. Has no effect on a resource already on the SDK path, and does not ' +
    'override an exemption admitted because Cloud Control cannot manage the type.'
).argParser(cliArgParser(parsePinCcApiToken));

export const recreateViaSdkProviderOption = new Option(
  '--recreate-via-sdk-provider <logicalId>',
  'Destroy + recreate the named resource (by CloudFormation logical id) via ' +
    "cdkd's SDK Provider in this deploy, so a resource currently sticky on " +
    'provisionedBy: cc-api flips back to provisionedBy: sdk. Used after a ' +
    'release adds SDK coverage for a type the user originally needed CC ' +
    'for (e.g. Lambda LoggingConfig). Repeatable — pass the flag once per resource. ' +
    'Per-resource opt-in. A resource type that may hold what the template does not is refused unless ' +
    '--force-stateful-recreation is ALSO passed.'
).argParser(cliArgParser(parseRecreateViaSdkProviderToken));

export function parseReplaceResourceToken(value: string, previous: string[] | undefined): string[] {
  const token = value.trim();
  if (!LOGICAL_ID_FORMAT.test(token)) {
    throw new Error(
      safeMsg`Invalid --replace-resource value "${value}": expected a CloudFormation ` +
        `logical id (alphanumeric, starts with a letter, max 255 chars). One ` +
        `--replace-resource flag per resource — repeat the flag for additional ` +
        `targets.`
    );
  }
  return [...(previous ?? []), token];
}

export const replaceResourceOption = new Option(
  '--replace-resource <logicalId>',
  'Deprecated: removed in v1.0.0, which replaces a resource without a flag where it can ' +
    'create the new one first. ' +
    "Plan the named resource's change (by CloudFormation logical id) as a " +
    'replacement, as a template create-only property change is: shown in the plan, ' +
    'its readers updated or replaced, created first where its name changes. For a ' +
    'property AWS refuses to update in place that cdkd does not yet know replaces ' +
    '(Cloud Control NotUpdatable). Repeatable — pass the flag once per resource. ' +
    'Applies only to a resource this deploy updates. A resource type that may hold what the template does not is refused ' +
    'unless --force-stateful-recreation is ALSO passed.'
).argParser(cliArgParser(parseReplaceResourceToken));

export const diffReplaceResourceOption = new Option(
  '--replace-resource <logicalId>',
  'Deprecated: removed in v1.0.0. ' +
    'Preview the deploy option of the same name: show the named resource (by ' +
    'CloudFormation logical id) as the replacement the deploy plans, its readers ' +
    'updated or replaced, and the refusals it makes. Repeatable — pass the flag once ' +
    'per resource.'
).argParser(cliArgParser(parseReplaceResourceToken));
