import { type Bag, intrinsicOf } from './template-reads.js';
import { type Found, serverlessPlaces, SNIPPET, valuesAt } from './serverless-auth.js';

type Members = Readonly<Record<string, readonly string[]>>;

const DOMAIN = [
  'Domain.DomainName',
  'Domain.Route53.HostedZoneId',
  'Domain.Route53.HostedZoneName',
];
/**
 * Members, measured with the translator, whose value `AWS::Serverless` reads to choose what it
 * generates or to derive a logical ID, and which it takes in silence where the value is a stand-in.
 */
const READS: Members = {
  Function: [
    'Tracing',
    'AutoPublishCodeSha256',
    'DeploymentPreference.Enabled',
    'DeploymentPreference.Type',
  ],
  Api: ['BinaryMediaTypes', ...DOMAIN],
  HttpApi: DOMAIN,
  LayerVersion: ['LayerName', 'Description', 'LicenseInfo'],
};
/** Those it reads this way only where another transform ran before it. */
const READS_LATER: Members = {
  Function: ['Events.*:Schedule.Properties.Enabled'],
  Api: ['StageName', 'Domain.Route53.IpV6'],
  HttpApi: ['StageName', 'CorsConfiguration.AllowCredentials', 'Domain.Route53.IpV6'],
  LayerVersion: [
    'ContentUri',
    'CompatibleArchitectures',
    'CompatibleRuntimes',
    'PublishLambdaVersion',
  ],
  StateMachine: ['Tracing.Enabled', 'Events.*:Schedule.Properties.Enabled'],
};
/** A published version follows the code. */
const CODE: readonly string[] = ['CodeUri', 'InlineCode'];

/** What `AWS::Serverless` reads to choose what it generates, authorization aside. */
export function serverlessReads(template: Bag, first: boolean): Found[] {
  const Globals = template['Globals'];
  const globals = (type: string, path: readonly string[]): Found[] =>
    valuesAt(Globals, [type, ...path], ['Globals']);
  const publishes = (resource: Bag): boolean =>
    valuesAt(resource, ['Properties', 'AutoPublishAlias']).length > 0 ||
    globals('Function', ['AutoPublishAlias']).length > 0;
  const members = (type: string): string[][] =>
    [...(READS[type] ?? []), ...(first ? [] : (READS_LATER[type] ?? []))].map((m) => m.split('.'));
  const found = [
    ...serverlessPlaces(template).flatMap(({ type, id, resource }) =>
      [
        ...members(type),
        ...(type === 'Function' && publishes(resource) ? CODE.map((m) => [m]) : []),
      ].flatMap((path) => valuesAt(resource, ['Properties', ...path], ['Resources', id]))
    ),
    ...Object.keys({ ...READS, ...READS_LATER }).flatMap((type) =>
      members(type).flatMap((path) => globals(type, path))
    ),
  ];
  // A transform that runs first meets these as functions in CloudFormation too.
  return found.filter(
    ({ path, value }) =>
      path.at(-1) !== SNIPPET &&
      (!first || !['Fn::If', 'Condition'].includes(intrinsicOf(value)?.[0] ?? ''))
  );
}
