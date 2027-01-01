import { type Bag, intrinsicOf } from './template-reads.js';
import { type Found, serverlessPlaces, SNIPPET, valuesAt } from './serverless-auth.js';

type Members = Readonly<Record<string, readonly string[]>>;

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
  Api: ['BinaryMediaTypes'],
  LayerVersion: ['LayerName', 'Description', 'LicenseInfo'],
};
/** Those it reads this way only where another transform ran before it. */
const READS_LATER: Members = {
  Function: ['Events.*:Schedule.Properties.Enabled'],
  Api: ['Domain.NormalizeBasePath', 'Domain.Route53.IpV6'],
  HttpApi: ['CorsConfiguration.AllowCredentials', 'Domain.Route53.IpV6'],
  WebSocketApi: ['Domain.Route53.IpV6'],
  LayerVersion: [
    'ContentUri',
    'CompatibleArchitectures',
    'CompatibleRuntimes',
    'PublishLambdaVersion',
  ],
  StateMachine: ['Tracing.Enabled', 'Events.*:Schedule.Properties.Enabled'],
};
/** Those it takes for present there where a condition on the value leaves them out. */
const OPTIONAL: Members = {
  Function: ['VpcConfig', 'DurableConfig', 'EventInvokeConfig'],
  Api: ['Cors', 'EndpointConfiguration'],
};
/** What a published version follows. */
const CODE: readonly string[] = ['CodeUri', 'InlineCode', 'ImageUri'];
const CODE_LATER: readonly string[] = ['Environment', 'MemorySize', 'SnapStart'];

/** The condition of an `Fn::If` that can leave out what stands there. */
const leavesOut = ({ path, value }: Found): Found[] => {
  const [name, args] = intrinsicOf(value) ?? [];
  return name === 'Fn::If' && Array.isArray(args) && JSON.stringify(args).includes('"AWS::NoValue"')
    ? [{ path, value: { Condition: args[0] as unknown } }]
    : [];
};

/** What `AWS::Serverless` reads to choose what it generates, authorization aside. */
export function serverlessReads(template: Bag, first: boolean): Found[] {
  const Globals = template['Globals'];
  const globals = (type: string, path: readonly string[]): Found[] =>
    valuesAt(Globals, [type, ...path], ['Globals']);
  const has = (resource: Bag, member: string): boolean =>
    valuesAt(resource, ['Properties', member]).length > 0 ||
    globals('Function', [member]).length > 0;
  /** What the version of a function follows; an empty path is all of it. */
  const versioned = (resource: Bag): string[][] => {
    if (!has(resource, 'AutoPublishAlias')) return [];
    if (!first && has(resource, 'AutoPublishAliasAllProperties')) return [[]];
    return [...CODE, ...(first ? [] : CODE_LATER)].map((member) => [member]);
  };
  const members = (type: string): string[][] =>
    [...(READS[type] ?? []), ...(first ? [] : (READS_LATER[type] ?? []))].map((m) => m.split('.'));
  const optional = (type: string): string[][] =>
    first ? [] : (OPTIONAL[type] ?? []).map((member) => [member]);
  const places = serverlessPlaces(template);
  const functions = places.filter(({ type }) => type === 'Function');
  const shared = new Set(functions.flatMap(({ resource }) => versioned(resource)).map(String));
  const found = [
    ...places.flatMap(({ type, id, resource }) => {
      const at = (path: string[]): Found[] =>
        valuesAt(resource, ['Properties', ...path], ['Resources', id]);
      return [
        ...[...members(type), ...(type === 'Function' ? versioned(resource) : [])].flatMap(at),
        ...optional(type).flatMap(at).flatMap(leavesOut),
      ];
    }),
    ...[...shared].flatMap((member) => globals('Function', member === '' ? [] : [member])),
    ...Object.keys(OPTIONAL).flatMap((type) =>
      optional(type)
        .flatMap((path) => globals(type, path))
        .flatMap(leavesOut)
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
