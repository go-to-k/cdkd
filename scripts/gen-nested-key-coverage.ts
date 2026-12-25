/**
 * CI check for nested CFn->SDK shape divergences; the AWS SDK v3 serializer silently drops unknown
 * keys.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// `typescript-v6` aliases typescript@6 because TS7 does not ship the stable JS compiler API.
import ts from 'typescript-v6';
// Keep the `.ts` extension: Node native type-stripping resolves import specifiers literally.
import { parseProviderSource } from './gen-property-coverage.ts';
import { escapeCell } from './markdown-table.ts';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/nested-key-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/nested-key-coverage.md');

export const MIN_SDK_MEMBERS_PER_CLIENT = 50;

export type KeyStyle = 'exact' | 'lower-first';

export interface NestedKeyTarget {
  readonly resourceType: string;
  readonly providerFile: string;
  readonly sdkClientPackage: string;
  readonly keyStyle: KeyStyle;
  readonly minNestedKeys: number;
  readonly minWriteScopes?: number;
  /**
   * Counts only hand-off points that expand to SDK members; set below the measured count so
   * legitimate provider changes don't trip it.
   */
  readonly minHandoffPoints?: number;
  /**
   * Non-terminal CFn segment -> SDK member; dotted value adds wrapper levels, `Parent.Segment` key
   * scopes it and wins over a bare name.
   */
  readonly segmentRenames?: Readonly<Record<string, string>>;
}

const API_GATEWAY_V2_FLOORS = {
  minHandoffPoints: 1,
} as const;

const GLUE_TARGET = {
  providerFile: 'glue-provider.ts',
  sdkClientPackage: '@aws-sdk/client-glue',
  keyStyle: 'exact',
} as const;

const ECS_TASK_DEFINITION_SEGMENT_RENAMES = {
  ProxyConfigurationProperties: 'properties',
} as const;

const S3_BUCKET_SEGMENT_RENAMES = {
  LoggingConfiguration: 'BucketLoggingStatus.LoggingEnabled',
  RedirectRule: 'Redirect',
  RoutingRuleCondition: 'Condition',
  BucketEncryption: 'ServerSideEncryptionConfiguration',
  ServerSideEncryptionConfiguration: 'Rules',
  ServerSideEncryptionByDefault: 'ApplyServerSideEncryptionByDefault',
  AnalyticsConfigurations: 'AnalyticsConfiguration',
  InventoryConfigurations: 'InventoryConfiguration',
  MetricsConfigurations: 'MetricsConfiguration',
  IntelligentTieringConfigurations: 'IntelligentTieringConfiguration',
  // `Parent.Segment` keys match CFn spellings; scope any segment whose bare name (e.g. `Rules`)
  // would also rename unrelated families.
  LambdaConfigurations: 'LambdaFunctionConfigurations',
  S3Key: 'Key',
  'S3Key.Rules': 'FilterRules',
  'Rules.Transition': 'Transitions',
  'Rules.NoncurrentVersionTransition': 'NoncurrentVersionTransitions',
  'AnalyticsConfigurations.TagFilters': 'Filter.And.Tags',
  'IntelligentTieringConfigurations.TagFilters': 'Filter.And.Tags',
  'MetricsConfigurations.TagFilters': 'Filter.And.Tags',
  'Rules.TagFilters': 'Filter.And.Tags',
  'DataExport.Destination': 'Destination.S3BucketDestination',
  'InventoryConfigurations.Destination': 'Destination.S3BucketDestination',
} as const;

export const NESTED_KEY_TARGETS: readonly NestedKeyTarget[] = [
  {
    resourceType: 'AWS::CloudFront::Distribution',
    providerFile: 'cloudfront-distribution-provider.ts',
    sdkClientPackage: '@aws-sdk/client-cloudfront',
    keyStyle: 'exact',
    minNestedKeys: 155,
    minHandoffPoints: 1,
  },
  {
    resourceType: 'AWS::CloudWatch::AnomalyDetector',
    providerFile: 'cloudwatch-anomaly-detector-provider.ts',
    sdkClientPackage: '@aws-sdk/client-cloudwatch',
    keyStyle: 'exact',
    minNestedKeys: 27,
    minHandoffPoints: 1,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Api',
    providerFile: 'apigatewayv2-provider.ts',
    sdkClientPackage: '@aws-sdk/client-apigatewayv2',
    keyStyle: 'exact',
    minNestedKeys: 5,
    ...API_GATEWAY_V2_FLOORS,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Stage',
    providerFile: 'apigatewayv2-provider.ts',
    sdkClientPackage: '@aws-sdk/client-apigatewayv2',
    keyStyle: 'exact',
    minNestedKeys: 4,
    ...API_GATEWAY_V2_FLOORS,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Integration',
    providerFile: 'apigatewayv2-provider.ts',
    sdkClientPackage: '@aws-sdk/client-apigatewayv2',
    keyStyle: 'exact',
    // Keep below the measured 4: the hygiene test requires strict headroom.
    minNestedKeys: 3,
    ...API_GATEWAY_V2_FLOORS,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Route',
    providerFile: 'apigatewayv2-provider.ts',
    sdkClientPackage: '@aws-sdk/client-apigatewayv2',
    keyStyle: 'exact',
    minNestedKeys: 0,
    ...API_GATEWAY_V2_FLOORS,
  },
  {
    resourceType: 'AWS::ApiGatewayV2::Authorizer',
    providerFile: 'apigatewayv2-provider.ts',
    sdkClientPackage: '@aws-sdk/client-apigatewayv2',
    keyStyle: 'exact',
    minNestedKeys: 2,
    ...API_GATEWAY_V2_FLOORS,
  },
  {
    resourceType: 'AWS::AppSync::GraphQLApi',
    providerFile: 'appsync-provider.ts',
    sdkClientPackage: '@aws-sdk/client-appsync',
    keyStyle: 'lower-first',
    minNestedKeys: 28,
  },
  {
    resourceType: 'AWS::AppSync::DataSource',
    providerFile: 'appsync-provider.ts',
    sdkClientPackage: '@aws-sdk/client-appsync',
    keyStyle: 'lower-first',
    minNestedKeys: 24,
  },
  {
    resourceType: 'AWS::AppSync::Resolver',
    providerFile: 'appsync-provider.ts',
    sdkClientPackage: '@aws-sdk/client-appsync',
    keyStyle: 'lower-first',
    minNestedKeys: 8,
  },
  {
    resourceType: 'AWS::ECS::Service',
    providerFile: 'ecs-provider.ts',
    sdkClientPackage: '@aws-sdk/client-ecs',
    keyStyle: 'lower-first',
    minNestedKeys: 110,
    minHandoffPoints: 24,
  },
  {
    resourceType: 'AWS::ECS::TaskDefinition',
    providerFile: 'ecs-provider.ts',
    sdkClientPackage: '@aws-sdk/client-ecs',
    keyStyle: 'lower-first',
    minNestedKeys: 125,
    minWriteScopes: 50,
    minHandoffPoints: 24,
    segmentRenames: ECS_TASK_DEFINITION_SEGMENT_RENAMES,
  },
  {
    resourceType: 'AWS::CodeBuild::Project',
    providerFile: 'codebuild-provider.ts',
    sdkClientPackage: '@aws-sdk/client-codebuild',
    keyStyle: 'lower-first',
    minNestedKeys: 88,
  },
  {
    resourceType: 'AWS::S3::Bucket',
    providerFile: 's3-bucket-provider.ts',
    sdkClientPackage: '@aws-sdk/client-s3',
    keyStyle: 'exact',
    minNestedKeys: 170,
    minWriteScopes: 110,
    minHandoffPoints: 1,
    segmentRenames: S3_BUCKET_SEGMENT_RENAMES,
  },
  {
    resourceType: 'AWS::Lambda::EventSourceMapping',
    providerFile: 'lambda-eventsource-provider.ts',
    sdkClientPackage: '@aws-sdk/client-lambda',
    keyStyle: 'exact',
    minNestedKeys: 30,
    minHandoffPoints: 1,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionRevision',
    providerFile: 'lambda-web-function-revision-provider.ts',
    sdkClientPackage: '@aws-sdk/client-lambda-web',
    keyStyle: 'lower-first',
    minNestedKeys: 14,
  },
  {
    resourceType: 'AWS::Lambda::NetworkConnector',
    providerFile: 'lambda-network-connector-provider.ts',
    sdkClientPackage: '@aws-sdk/client-lambda-core',
    keyStyle: 'exact',
    minNestedKeys: 5,
  },
  {
    resourceType: 'AWS::Lambda::WebFunctionEndpoint',
    providerFile: 'lambda-web-function-endpoint-provider.ts',
    sdkClientPackage: '@aws-sdk/client-lambda-web',
    keyStyle: 'lower-first',
    minNestedKeys: 3,
  },
  {
    resourceType: 'AWS::Events::Rule',
    providerFile: 'eventbridge-rule-provider.ts',
    sdkClientPackage: '@aws-sdk/client-eventbridge',
    keyStyle: 'exact',
    minNestedKeys: 60,
    minHandoffPoints: 1,
  },
  {
    resourceType: 'AWS::Scheduler::Schedule',
    providerFile: 'scheduler-schedule-provider.ts',
    sdkClientPackage: '@aws-sdk/client-scheduler',
    keyStyle: 'exact',
    minNestedKeys: 38,
    minHandoffPoints: 1,
  },
  {
    resourceType: 'AWS::Pipes::Pipe',
    providerFile: 'pipes-provider.ts',
    sdkClientPackage: '@aws-sdk/client-pipes',
    keyStyle: 'exact',
    minNestedKeys: 180,
    minHandoffPoints: 1,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Crawler',
    minNestedKeys: 36,
    minHandoffPoints: 1,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Table',
    minNestedKeys: 70,
    minHandoffPoints: 1,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Connection',
    minNestedKeys: 29,
    minHandoffPoints: 1,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Trigger',
    minNestedKeys: 12,
    minHandoffPoints: 1,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Database',
    minNestedKeys: 12,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::SecurityConfiguration',
    minNestedKeys: 7,
  },
  {
    ...GLUE_TARGET,
    resourceType: 'AWS::Glue::Job',
    minNestedKeys: 5,
    minHandoffPoints: 1,
  },
];

export interface AllowListEntry {
  readonly rationale: string;
}

export const allowKey = (resourceType: string, nestedKey: string): string =>
  `${resourceType}#${nestedKey}`;

export const NESTED_KEY_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>([
  [
    allowKey('AWS::CloudFront::Distribution', 'S3Origin'),
    {
      rationale:
        'Legacy pre-2012 single-origin form (LegacyS3Origin definition), sibling of ' +
        'CustomOrigin; superseded by Origins[] and absent from the modern ' +
        'CreateDistribution/UpdateDistribution API. The StreamingDistribution API still ' +
        'has a same-spelled S3Origin member, which is why the definition pass (issue ' +
        '#1378) reports it.',
    },
  ],
  [
    allowKey('AWS::S3::Bucket', 'TableName'),
    {
      rationale:
        'Read-only under MetadataConfiguration (CreateBucketMetadataConfiguration takes no ' +
        'table name); under MetadataTableConfiguration it is reachable only from a top-level ' +
        'the provider declares unhandled-by-design (Cloud-Control-routed) (issue #1430).',
    },
  ],
  [
    allowKey('AWS::S3::Bucket', 'TableArn'),
    {
      rationale:
        'Read-only in every definition that holds it; the provider serves the MetadataConfiguration ' +
        'ones as Fn::GetAtt attributes, and the S3TablesDestination one belongs to a top-level ' +
        'declared unhandled-by-design (Cloud-Control-routed) (issue #1430).',
    },
  ],
]);

export type ShapeBucket =
  | 'provider-handled'
  | 'allow-listed'
  | 'array-vs-wrapper'
  | 'definition-member-missing'
  | 'ambiguous';

export interface NestedShapeClassification {
  readonly resourceType: string;
  readonly nestedKey: string;
  readonly definition: string;
  readonly pass: 'wrapper' | 'definition';
  readonly bucket: ShapeBucket;
  readonly sdkDetail?: string;
  readonly rationale?: string;
  readonly allowMatchKey?: string;
}

export interface TargetReport {
  readonly resourceType: string;
  readonly providerFile: string;
  readonly sdkClientPackage: string;
  readonly keyStyle: KeyStyle;
  readonly nestedKeyCount: number;
  readonly wholeDeliveredPaths: readonly string[];
  readonly shapeEntries: readonly NestedShapeClassification[];
  readonly shapeCleanCount: number;
  readonly unmatchedDefinitions: readonly string[];
  readonly usedSegmentRenames: readonly string[];
}

export interface NestedKeyCoverageReport {
  readonly summary: {
    readonly targetCount: number;
    readonly nestedKeyCount: number;
    readonly wholeDeliveredPathCount: number;
    readonly shapeClean: number;
    readonly shapeHandled: number;
    readonly shapeAllowListed: number;
    readonly arrayVsWrapper: number;
    readonly definitionMemberMissing: number;
    readonly shapeAmbiguous: number;
  };
  readonly targets: readonly TargetReport[];
}

const fixtureFilename = (type: string): string => type.replace(/::/g, '-') + '.json';

export const lowerFirst = (s: string): string =>
  s.length === 0 ? s : s[0]!.toLowerCase() + s.slice(1);

/** Deliberately a superset of request shapes (responses included): errs toward false negatives. */
export function collectSdkMemberNames(modelsDir: string): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(modelsDir).sort()) {
    if (!file.endsWith('.d.ts')) continue;
    const source = readFileSync(join(modelsDir, file), 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isPropertySignature(node)) {
        if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
          names.add(node.name.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return names;
}

export interface SdkMemberType {
  readonly kind: 'array' | 'ref' | 'scalar';
  /**
   * Referenced type name; for 'array' it is the ELEMENT type, so check `kind` before treating it
   * as the member's own type.
   */
  readonly refName?: string;
  readonly valueRefName?: string;
}

export function collectSdkInterfaces(modelsDir: string): Map<string, Map<string, SdkMemberType>> {
  const interfaces = new Map<string, Map<string, SdkMemberType>>();

  const classifyType = (typeNode: ts.TypeNode | undefined): SdkMemberType => {
    if (!typeNode) return { kind: 'scalar' };
    let node: ts.TypeNode = typeNode;
    if (ts.isUnionTypeNode(node)) {
      const nonNullish = node.types.filter(
        (t) =>
          !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword) &&
          t.kind !== ts.SyntaxKind.UndefinedKeyword
      );
      if (nonNullish.length !== 1) return { kind: 'scalar' };
      node = nonNullish[0]!;
    }
    if (ts.isArrayTypeNode(node)) {
      const element = node.elementType;
      return ts.isTypeReferenceNode(element) && ts.isIdentifier(element.typeName)
        ? { kind: 'array', refName: element.typeName.text }
        : { kind: 'array' };
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      if (node.typeName.text === 'Array') {
        const element = node.typeArguments?.[0];
        return element !== undefined &&
          ts.isTypeReferenceNode(element) &&
          ts.isIdentifier(element.typeName)
          ? { kind: 'array', refName: element.typeName.text }
          : { kind: 'array' };
      }
      if (node.typeName.text === 'Record' || node.typeName.text === 'Map') {
        const value = node.typeArguments?.[1];
        return value !== undefined && ts.isTypeReferenceNode(value) && ts.isIdentifier(value.typeName)
          ? { kind: 'ref', refName: node.typeName.text, valueRefName: value.typeName.text }
          : { kind: 'ref', refName: node.typeName.text };
      }
      return { kind: 'ref', refName: node.typeName.text };
    }
    return { kind: 'scalar' };
  };

  for (const file of readdirSync(modelsDir).sort()) {
    if (!file.endsWith('.d.ts')) continue;
    const source = readFileSync(join(modelsDir, file), 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node)) {
        const members =
          interfaces.get(node.name.text) ?? new Map<string, SdkMemberType>();
        for (const member of node.members) {
          if (
            ts.isPropertySignature(member) &&
            (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
          ) {
            members.set(member.name.text, classifyType(member.type));
          }
        }
        interfaces.set(node.name.text, members);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return interfaces;
}

export function wrapperInterfaceNames(
  interfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>
): Set<string> {
  const wrappers = new Set<string>();
  for (const [name, members] of interfaces) {
    if (members.has('Quantity')) wrappers.add(name);
  }
  return wrappers;
}

/**
 * `Type` / `Message` are query-protocol input names (rds, neptune, docdb etc.); without them those
 * services have no input roots.
 */
const INPUT_ROOT_SUFFIXES = ['Request', 'Input', 'CommandInput', 'Type', 'Message'] as const;

export function inputReachableInterfaces(
  interfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>
): Set<string> {
  const queue = [...interfaces.keys()].filter((n) =>
    INPUT_ROOT_SUFFIXES.some((s) => n.endsWith(s))
  );
  const reachable = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (reachable.has(name)) continue;
    reachable.add(name);
    for (const type of interfaces.get(name)?.values() ?? []) {
      if (type.refName !== undefined && !reachable.has(type.refName)) queue.push(type.refName);
      if (type.valueRefName !== undefined && !reachable.has(type.valueRefName)) {
        queue.push(type.valueRefName);
      }
    }
  }
  return reachable;
}

export interface ResolvedDefinition {
  readonly name: string;
  readonly members: ReadonlyMap<string, SdkMemberType>;
  readonly via: 'exact' | 'exact-unreachable' | (typeof INPUT_ROOT_SUFFIXES)[number];
}

/**
 * Some SDK services name the request shape `<X>Input` and the response shape `<X>`, so an exact
 * match can be the wrong one.
 */
export function resolveDefinitionInterface(
  defName: string,
  interfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>,
  inputReachable: ReadonlySet<string>
): ResolvedDefinition | undefined {
  const exact = interfaces.get(defName);
  if (exact !== undefined && inputReachable.has(defName)) {
    return { name: defName, members: exact, via: 'exact' };
  }
  // A twin needs an existing exact shape and half its members: a suffix like `Type` alone can bind
  // an unrelated interface.
  if (exact !== undefined) {
    for (const suffix of INPUT_ROOT_SUFFIXES) {
      const twin = interfaces.get(defName + suffix);
      if (twin === undefined) continue;
      let shared = 0;
      for (const member of exact.keys()) if (twin.has(member)) shared++;
      if (shared > 0 && shared * 2 >= exact.size) {
        return { name: defName + suffix, members: twin, via: suffix };
      }
    }
  }
  return exact === undefined
    ? undefined
    : { name: defName, members: exact, via: 'exact-unreachable' };
}

export function expandLiteralSegments(literals: ReadonlySet<string>): Set<string> {
  const out = new Set(literals);
  const keyPath = /^[A-Z][A-Za-z0-9]*(\.[A-Z][A-Za-z0-9]*)+$/;
  for (const lit of literals) {
    if (keyPath.test(lit)) {
      for (const segment of lit.split('.')) {
        out.add(segment);
      }
    }
  }
  return out;
}

/**
 * SDK->CFn reverse-map functions are no evidence of forward mapping. Prefixes match only at a word
 * boundary.
 */
export const REVERSE_MAP_FUNCTION_PREFIXES: readonly string[] = ['read', '*ToCfn'];

const matchesFunctionPrefix = (name: string, matchers: readonly string[]): boolean =>
  matchers.some((p) =>
    p.startsWith('*')
      ? name.length > p.length - 1 && name.endsWith(p.slice(1))
      : name === p || (name.startsWith(p) && /[A-Z]/.test(name.charAt(p.length)))
  );

const declaredFunctionName = (node: ts.Node): string | undefined => {
  if (
    ts.isMethodDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.name !== undefined && ts.isIdentifier(node.name) ? node.name.text : undefined;
  }
  return undefined;
};

export function collectStringLiterals(
  sourceText: string,
  fileName = 'provider.ts',
  excludedFunctionPrefixes: readonly string[] = REVERSE_MAP_FUNCTION_PREFIXES
): Set<string> {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS
  );
  const literals = new Set<string>();
  const visit = (node: ts.Node, excluded: boolean): void => {
    let inExcluded = excluded;
    if (!inExcluded) {
      const name = declaredFunctionName(node);
      if (name !== undefined && matchesFunctionPrefix(name, excludedFunctionPrefixes)) {
        inExcluded = true;
      }
    }
    if (!inExcluded) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        literals.add(node.text);
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
        literals.add(node.name.text);
      }
    }
    ts.forEachChild(node, (child) => visit(child, inExcluded));
  };
  visit(sf, false);
  return literals;
}

function unwrapExpression(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isAwaitExpression(current)) current = current.expression;
    else return current;
  }
}

function climbOutOfWrappers(node: ts.Node): ts.Node {
  let current = node;
  while (
    current.parent !== undefined &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

const COMPARISON_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
]);

const isPureInspectionCallee = (callee: ts.Expression): boolean => {
  if (ts.isIdentifier(callee)) return ['String', 'Number', 'Boolean'].includes(callee.text);
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
  const target = `${callee.expression.text}.${callee.name.text}`;
  return [
    'JSON.stringify',
    'Object.keys',
    'Object.entries',
    'Object.values',
    'Array.isArray',
  ].includes(target);
};

export function feedsOnlyComparison(value: ts.Node): boolean {
  const top = climbOutOfWrappers(value);
  const parent = top.parent;
  if (parent === undefined) return false;
  if (ts.isTypeOfExpression(parent)) return feedsOnlyComparison(parent);
  if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'length') {
    return feedsOnlyComparison(parent);
  }
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
    return true;
  }
  if (
    ts.isCallExpression(parent) &&
    parent.arguments.some((a) => a === top) &&
    isPureInspectionCallee(parent.expression)
  ) {
    return feedsOnlyComparison(parent);
  }
  if (ts.isBinaryExpression(parent)) {
    return COMPARISON_OPERATORS.has(parent.operatorToken.kind);
  }
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) {
    return parent.expression === top;
  }
  if (ts.isConditionalExpression(parent)) return parent.condition === top;
  return false;
}

export function isComparisonOnlyLiteral(node: ts.Node): boolean {
  let current: ts.Node = node;
  for (;;) {
    const parent = climbOutOfWrappers(current).parent;
    if (
      parent !== undefined &&
      (ts.isPropertyAssignment(parent) ||
        ts.isShorthandPropertyAssignment(parent) ||
        ts.isSpreadAssignment(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isObjectLiteralExpression(parent) ||
        ts.isArrayLiteralExpression(parent))
    ) {
      current = parent;
      continue;
    }
    return feedsOnlyComparison(current);
  }
}

export interface ProviderWriteEvidence {
  /** Keyed by dotted write path in SDK spelling. */
  readonly scopes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly handoffScopes: ReadonlySet<string>;
  /**
   * Keys a spread-and-patch `delete`s: lowercased first segments that the hand-off at that path
   * does not cover.
   */
  readonly handoffExclusions?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Ancestors match case-insensitively on a `.` boundary; a hand-off of the path itself must match
 * the last segment verbatim.
 */
export const isHandoffCovered = (
  handoffScopes: ReadonlySet<string>,
  parentPath: string,
  terminal?: string,
  exclusions?: ReadonlyMap<string, ReadonlySet<string>>
): boolean => {
  const needle = normalizeWritePath(parentPath);
  for (const scope of handoffScopes) {
    const folded = normalizeWritePath(scope);
    if (needle.length > 0 && (needle === folded || needle.startsWith(`${folded}.`))) {
      const excluded = exclusions?.get(scope);
      if (excluded === undefined || excluded.size === 0) return true;
      const firstBeyond =
        needle === folded
          ? terminal?.toLowerCase()
          : needle.slice(folded.length + 1).split('.')[0]!;
      if (firstBeyond !== undefined && !excluded.has(firstBeyond)) return true;
      continue;
    }
    if (terminal === undefined) continue;
    const cut = scope.lastIndexOf('.');
    const scopeParent = cut === -1 ? '' : scope.slice(0, cut);
    const scopeTerminal = cut === -1 ? scope : scope.slice(cut + 1);
    if (scopeTerminal === terminal && normalizeWritePath(scopeParent) === needle) return true;
  }
  return false;
};

export const normalizeWritePath = (path: string): string => path.toLowerCase();

/**
 * `previousProperties` and AWS-returned config must not seed taint: forwarding them proves nothing
 * about template delivery.
 */
export const HANDOFF_BAG_PARAM_NAMES: ReadonlySet<string> = new Set([
  'properties',
  'props',
  'newProperties',
  'currentProperties',
  'desiredProperties',
  'resourceProperties',
]);

const isNullishExpression = (node: ts.Node): boolean => {
  const e = unwrapExpression(node);
  return (
    e.kind === ts.SyntaxKind.NullKeyword ||
    e.kind === ts.SyntaxKind.UndefinedKeyword ||
    (ts.isIdentifier(e) && e.text === 'undefined')
  );
};

const CALLBACK_RETURNING_METHODS: ReadonlySet<string> = new Set(['map', 'flatMap', 'reduce']);

const RECEIVER_PRESERVING_METHODS: ReadonlySet<string> = new Set([
  'filter',
  'find',
  'slice',
  'sort',
  'toSorted',
  'reverse',
  'toReversed',
  'at',
]);

const RECEIVER_AND_ARGUMENT_METHODS: ReadonlySet<string> = new Set(['concat']);

const ARRAY_ELEMENT_CALLBACK_METHODS: ReadonlySet<string> = new Set([
  'map',
  'flatMap',
  'filter',
  'find',
  'forEach',
  'some',
  'every',
]);

export function rebaseRelativeImports(source: string, file: string, toDir: string): string {
  const fromDir = dirname(resolve(file));
  if (fromDir === resolve(toDir)) return source;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const stmt of sf.statements) {
    const spec =
      ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)
        ? stmt.moduleSpecifier
        : undefined;
    if (spec === undefined || !ts.isStringLiteral(spec) || !spec.text.startsWith('.')) continue;
    let rebased = relative(resolve(toDir), resolve(fromDir, spec.text)).split(sep).join('/');
    if (!rebased.startsWith('.')) rebased = `./${rebased}`;
    edits.push({ start: spec.getStart(sf), end: spec.end, text: `'${rebased}'` });
  }
  let out = source;
  for (const edit of edits.reverse()) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

export function delegateOf(method: ts.MethodDeclaration): string | undefined {
  if (method.asteriskToken !== undefined) return undefined;
  const statements = method.body?.statements;
  if (statements === undefined || statements.length !== 1) return undefined;
  const ret = statements[0]!;
  if (!ts.isReturnStatement(ret) || ret.expression === undefined) return undefined;
  const call = ret.expression;
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) {
    return undefined;
  }
  if (call.expression.name.text !== 'call') return undefined;
  let target: ts.Expression = call.expression.expression;
  while (ts.isParenthesizedExpression(target) || ts.isExpressionWithTypeArguments(target)) {
    target = target.expression;
  }
  if (!ts.isIdentifier(target)) return undefined;
  const [self, ...args] = call.arguments;
  if (self === undefined || self.kind !== ts.SyntaxKind.ThisKeyword) return undefined;
  const params = method.parameters;
  if (args.length !== params.length) return undefined;
  const passesOwn = params.every((p, i) => {
    const arg = args[i]!;
    if (!ts.isIdentifier(p.name) || p.initializer !== undefined) return false;
    const inner = p.dotDotDotToken !== undefined && ts.isSpreadElement(arg) ? arg.expression : arg;
    if (p.dotDotDotToken !== undefined && inner === arg) return false;
    return ts.isIdentifier(inner) && inner.text === p.name.text;
  });
  return passesOwn ? target.text : undefined;
}

function callParameters(fn: ts.Node): readonly ts.ParameterDeclaration[] | undefined {
  const params = (fn as ts.SignatureDeclaration).parameters as
    | ts.NodeArray<ts.ParameterDeclaration>
    | undefined;
  if (params === undefined) return undefined;
  const first = params[0];
  return first !== undefined && ts.isIdentifier(first.name) && first.name.text === 'this'
    ? params.slice(1)
    : params;
}

export function collectWriteEvidence(
  sourceText: string,
  fileName = 'provider.ts',
  excludedFunctionPrefixes: readonly string[] = REVERSE_MAP_FUNCTION_PREFIXES,
  resolveImportSource?: (specifier: string) => string | undefined
): ProviderWriteEvidence {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS
  );
  const scopes = new Map<string, Set<string>>();
  const handoffScopes = new Set<string>();
  const handoffExclusions = new Map<string, Set<string>>();

  const propertyName = (node: ts.Node): string | undefined =>
    ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      ? node.text
      : undefined;
  /** Literal keys only: in `sdk[k]` the identifier names a variable, not a member. */
  const elementAccessName = (node: ts.Node): string | undefined =>
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
  const isDestructuringTarget = (node: ts.Node): boolean => {
    let current: ts.Node | undefined = node.parent;
    let root: ts.Node | undefined;
    while (
      current !== undefined &&
      (ts.isObjectLiteralExpression(current) ||
        ts.isArrayLiteralExpression(current) ||
        ts.isPropertyAssignment(current) ||
        ts.isShorthandPropertyAssignment(current) ||
        ts.isSpreadAssignment(current) ||
        ts.isSpreadElement(current))
    ) {
      if (ts.isObjectLiteralExpression(current) || ts.isArrayLiteralExpression(current)) {
        root = current;
      }
      current = current.parent;
    }
    if (root === undefined || current === undefined) return false;
    if (
      ts.isBinaryExpression(current) &&
      current.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      current.left === root
    ) {
      return true;
    }
    return ts.isForOfStatement(current) && current.initializer === root;
  };

  const isExcludedName = (n: string): boolean =>
    matchesFunctionPrefix(n, excludedFunctionPrefixes);

  const callables = new Map<string, ts.Node[]>();
  const initializers = new Map<string, ts.Node[]>();
  const indexCallable = (name: string, fn: ts.Node): void => {
    if (isExcludedName(name)) return;
    const list = callables.get(name) ?? [];
    list.push(fn);
    callables.set(name, list);
  };
  const indexInitializer = (name: string, init: ts.Node): void => {
    if (isExcludedName(name)) return;
    const list = initializers.get(name) ?? [];
    list.push(init);
    initializers.set(name, list);
  };
  const delegators: Array<{ name: string; target: string; method: ts.MethodDeclaration }> = [];
  const indexVisit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      const target = delegateOf(node);
      if (target !== undefined) delegators.push({ name: node.name.text, target, method: node });
      else indexCallable(node.name.text, node);
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      indexCallable(node.name.text, node);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const init = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        indexCallable(node.name.text, init);
      } else if (ts.isPropertyDeclaration(node)) {
        indexInitializer(node.name.text, init);
      }
    }
    ts.forEachChild(node, indexVisit);
  };
  indexVisit(sf);
  for (const { name, target, method } of delegators) {
    const fns = callables.get(target);
    if (fns === undefined) indexCallable(name, method);
    else if (target !== name) for (const fn of fns) indexCallable(name, fn);
  }

  /**
   * Kept apart from `callables`: adding imported modules to the literal-resolution index would
   * change every target's scope sets.
   */
  const handoffCallables = new Map<string, ts.Node[]>(
    [...callables].map(([name, fns]) => [name, [...fns]])
  );
  if (resolveImportSource !== undefined) {
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly === true) continue;
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
      const importedSource = resolveImportSource(stmt.moduleSpecifier.text);
      if (importedSource === undefined) continue;
      const importedSf = ts.createSourceFile(
        stmt.moduleSpecifier.text,
        importedSource,
        ts.ScriptTarget.ESNext,
        true,
        ts.ScriptKind.TS
      );
      const exported = new Map<string, ts.Node>();
      for (const s of importedSf.statements) {
        if (ts.isFunctionDeclaration(s) && s.name !== undefined) {
          exported.set(s.name.text, s);
        } else if (ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
            const init = unwrapExpression(d.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              exported.set(d.name.text, init);
            }
          }
        }
      }
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const fn = exported.get((element.propertyName ?? element.name).text);
        if (fn === undefined) continue;
        const local = element.name.text;
        if (isExcludedName(local)) continue;
        const list = handoffCallables.get(local) ?? [];
        list.push(fn);
        handoffCallables.set(local, list);
      }
    }
  }

  const isBoundAsParameter = (scope: ts.Node, name: string): boolean => {
    if (!ts.isFunctionLike(scope)) return false;
    return scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name);
  };

  const enclosingScope = (node: ts.Node): ts.Node => {
    for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
      if (ts.isFunctionLike(n) || ts.isSourceFile(n)) return n;
    }
    return sf;
  };

  const returnedExpressions = (fn: ts.Node): ts.Expression[] => {
    const body = (fn as ts.SignatureDeclaration & { body?: ts.Node }).body;
    if (body === undefined) return [];
    if (!ts.isBlock(body)) return [body as ts.Expression];
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (n !== body && ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression !== undefined) out.push(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(body);
    return out;
  };

  const resolveLiterals = (
    expr: ts.Node,
    seen: Set<ts.Node>
  ): ts.ObjectLiteralExpression[] => {
    const e = unwrapExpression(expr);
    if (seen.has(e)) return [];
    seen.add(e);
    if (ts.isObjectLiteralExpression(e)) return [e];
    if (ts.isConditionalExpression(e)) {
      return [...resolveLiterals(e.whenTrue, seen), ...resolveLiterals(e.whenFalse, seen)];
    }
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if (
        k === ts.SyntaxKind.QuestionQuestionToken ||
        k === ts.SyntaxKind.BarBarToken ||
        k === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        return [...resolveLiterals(e.left, seen), ...resolveLiterals(e.right, seen)];
      }
      return [];
    }
    if (ts.isArrayLiteralExpression(e)) {
      return e.elements.flatMap((el) => resolveLiterals(el, seen));
    }
    if (ts.isSpreadElement(e)) return resolveLiterals(e.expression, seen);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
      return returnedExpressions(e).flatMap((r) => resolveLiterals(r, seen));
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrapExpression(e.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        if (CALLBACK_RETURNING_METHODS.has(callee.name.text)) {
          return e.arguments.flatMap((a) => resolveLiterals(a, seen));
        }
        if (RECEIVER_PRESERVING_METHODS.has(callee.name.text)) {
          return resolveLiterals(callee.expression, seen);
        }
        if (RECEIVER_AND_ARGUMENT_METHODS.has(callee.name.text)) {
          return [
            ...resolveLiterals(callee.expression, seen),
            ...e.arguments.flatMap((a) => resolveLiterals(a, seen)),
          ];
        }
      }
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword
          ? callee.name.text
          : undefined;
      if (name === undefined) return [];
      return (callables.get(name) ?? []).flatMap((fn) =>
        returnedExpressions(fn).flatMap((r) => resolveLiterals(r, seen))
      );
    }
    if (ts.isPropertyAccessExpression(e)) {
      return (initializers.get(e.name.text) ?? []).flatMap((init) =>
        resolveLiterals(init, seen)
      );
    }
    if (ts.isIdentifier(e)) {
      const nearest = enclosingScope(e);
      if (isBoundAsParameter(nearest, e.text)) return [];
      for (let scope: ts.Node | undefined = nearest; scope; ) {
        const descendIntoFunctions = scope === nearest;
        const out: ts.ObjectLiteralExpression[] = [];
        const visit = (n: ts.Node): void => {
          if (!descendIntoFunctions && n !== scope && ts.isFunctionLike(n)) return;
          if (
            ts.isVariableDeclaration(n) &&
            ts.isIdentifier(n.name) &&
            n.name.text === e.text &&
            n.initializer !== undefined
          ) {
            out.push(...resolveLiterals(n.initializer, seen));
          } else if (
            ts.isBinaryExpression(n) &&
            isWriteAssignment(n.operatorToken.kind) &&
            ts.isIdentifier(n.left) &&
            n.left.text === e.text
          ) {
            out.push(...resolveLiterals(n.right, seen));
          }
          ts.forEachChild(n, visit);
        };
        visit(scope);
        if (out.length > 0) return out;
        scope = ts.isSourceFile(scope) ? undefined : enclosingScope(scope);
      }
      return [];
    }
    return [];
  };

  const resolvableCalleeName = (call: ts.CallExpression): string | undefined => {
    const callee = unwrapExpression(call.expression);
    if (ts.isIdentifier(callee)) return callee.text;
    return ts.isPropertyAccessExpression(callee) &&
      callee.expression.kind === ts.SyntaxKind.ThisKeyword
      ? callee.name.text
      : undefined;
  };

  const memberNameOfPropertyName = (node: ts.Node): string | undefined => {
    if (ts.isComputedPropertyName(node)) return elementAccessName(node.expression);
    return propertyName(node);
  };

  const namesMemberCache = new Map<ts.Node, boolean>();

  const isBindingScope = (n: ts.Node): boolean =>
    ts.isSourceFile(n) ||
    ts.isBlock(n) ||
    ts.isModuleBlock(n) ||
    ts.isCaseBlock(n) ||
    ts.isForStatement(n) ||
    ts.isForInStatement(n) ||
    ts.isForOfStatement(n) ||
    ts.isCatchClause(n) ||
    ts.isFunctionLike(n);

  const declarationsByScope = new Map<ts.Node, ReadonlyMap<string, ts.VariableDeclaration>>();

  const declaredDirectlyIn = (scope: ts.Node, name: string): ts.VariableDeclaration | undefined => {
    let declared = declarationsByScope.get(scope);
    if (declared === undefined) {
      const found = new Map<string, ts.VariableDeclaration>();
      const visit = (n: ts.Node): void => {
        if (isBindingScope(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && !found.has(n.name.text)) {
          found.set(n.name.text, n);
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(scope, visit);
      declared = found;
      declarationsByScope.set(scope, declared);
    }
    return declared.get(name);
  };

  function declarationOf(id: ts.Identifier): ts.Node | undefined {
    for (let scope: ts.Node | undefined = id.parent; scope !== undefined; scope = scope.parent) {
      if (!isBindingScope(scope)) continue;
      const declared = declaredDirectlyIn(scope, id.text);
      if (declared !== undefined) return declared;
      if (ts.isFunctionLike(scope)) {
        const parameter = scope.parameters.find(
          (p) => ts.isIdentifier(p.name) && p.name.text === id.text
        );
        if (parameter !== undefined) return parameter;
      }
    }
    return undefined;
  }

  const tainted = new Set<ts.Node>();

  function isBagDerived(expr: ts.Node, seen: Set<ts.Node>): boolean {
    const e = unwrapExpression(expr);
    if (seen.has(e)) return false;
    seen.add(e);
    if (ts.isIdentifier(e)) {
      const declaration = declarationOf(e);
      return declaration !== undefined && tainted.has(declaration);
    }
    if (ts.isElementAccessExpression(e) || ts.isPropertyAccessExpression(e)) {
      return isBagDerived(e.expression, seen);
    }
    if (ts.isConditionalExpression(e)) {
      return isBagDerived(e.whenTrue, seen) || isBagDerived(e.whenFalse, seen);
    }
    if (ts.isBinaryExpression(e)) {
      return isBagDerived(e.left, seen) || isBagDerived(e.right, seen);
    }
    if (ts.isObjectLiteralExpression(e)) {
      return e.properties.some(
        (p) => ts.isSpreadAssignment(p) && isBagDerived(p.expression, seen)
      );
    }
    if (ts.isArrayLiteralExpression(e)) {
      return e.elements.some((el) => isBagDerived(el, seen));
    }
    if (ts.isSpreadElement(e)) return isBagDerived(e.expression, seen);
    if (ts.isCallExpression(e)) {
      const callee = unwrapExpression(e.expression);
      if (ts.isPropertyAccessExpression(callee) && isBagDerived(callee.expression, seen)) {
        return true;
      }
      const name = resolvableCalleeName(e);
      if (name === undefined) return false;
      return (handoffCallables.get(name) ?? []).some((fn) =>
        returnedExpressions(fn).some((r) => isBagDerived(r, seen))
      );
    }
    return false;
  }

  const seedTaint = (): void => {
    const collectRoots = (n: ts.Node): void => {
      if (
        ts.isParameter(n) &&
        ts.isIdentifier(n.name) &&
        HANDOFF_BAG_PARAM_NAMES.has(n.name.text)
      ) {
        tainted.add(n);
      }
      ts.forEachChild(n, collectRoots);
    };
    collectRoots(sf);

    const taintParameter = (fn: ts.Node, index: number): boolean => {
      const params = callParameters(fn);
      const parameter = params?.[index];
      if (parameter === undefined || tainted.has(parameter)) return false;
      tainted.add(parameter);
      return true;
    };

    for (let pass = 0; pass < 8; pass++) {
      let changed = false;
      const propagate = (n: ts.Node): void => {
        if (
          ts.isVariableDeclaration(n) &&
          n.initializer !== undefined &&
          !tainted.has(n) &&
          isBagDerived(n.initializer, new Set())
        ) {
          tainted.add(n);
          changed = true;
        } else if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          isBagDerived(n.right, new Set())
        ) {
          const declaration = declarationOf(n.left);
          if (declaration !== undefined && !tainted.has(declaration)) {
            tainted.add(declaration);
            changed = true;
          }
        } else if (
          ts.isForOfStatement(n) &&
          ts.isVariableDeclarationList(n.initializer) &&
          isBagDerived(n.expression, new Set())
        ) {
          for (const d of n.initializer.declarations) {
            if (!tainted.has(d)) {
              tainted.add(d);
              changed = true;
            }
          }
        } else if (ts.isCallExpression(n)) {
          const callee = unwrapExpression(n.expression);
          if (
            ts.isPropertyAccessExpression(callee) &&
            ARRAY_ELEMENT_CALLBACK_METHODS.has(callee.name.text) &&
            isBagDerived(callee.expression, new Set())
          ) {
            for (const argument of n.arguments) {
              const fn = unwrapExpression(argument);
              if (
                (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
                taintParameter(fn, 0)
              ) {
                changed = true;
              }
            }
          }
          const name = ts.isIdentifier(callee)
            ? callee.text
            : ts.isPropertyAccessExpression(callee) &&
                callee.expression.kind === ts.SyntaxKind.ThisKeyword
              ? callee.name.text
              : undefined;
          if (name !== undefined) {
            const fns = handoffCallables.get(name) ?? [];
            n.arguments.forEach((argument, index) => {
              if (!isBagDerived(argument, new Set())) return;
              for (const fn of fns) {
                if (taintParameter(fn, index)) changed = true;
              }
            });
          }
        }
        ts.forEachChild(n, propagate);
      };
      propagate(sf);
      if (!changed) break;
    }
  };
  seedTaint();

  /**
   * Must stay transitive: a delegating guard names no member itself while its callee does. Fails
   * closed.
   */
  function namesOwnMember(fn: ts.Node, seenFns: Set<ts.Node> = new Set()): boolean {
    if (seenFns.has(fn)) return false;
    seenFns.add(fn);
    const body = (fn as ts.SignatureDeclaration & { body?: ts.Node }).body;
    if (body === undefined) return false;
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (ts.isPropertyAssignment(n) && memberNameOfPropertyName(n.name) !== undefined) {
        found = true;
      } else if (ts.isShorthandPropertyAssignment(n)) found = true;
      else if (ts.isBinaryExpression(n) && isWriteAssignment(n.operatorToken.kind)) {
        if (ts.isPropertyAccessExpression(n.left)) found = true;
        else if (
          ts.isElementAccessExpression(n.left) &&
          elementAccessName(n.left.argumentExpression) !== undefined
        ) {
          found = true;
        }
      } else if (ts.isCallExpression(n)) {
        const name = resolvableCalleeName(n);
        if (
          name !== undefined &&
          (handoffCallables.get(name) ?? []).some((callee) => namesOwnMember(callee, seenFns))
        ) {
          found = true;
        }
      }
      if (!found) ts.forEachChild(n, visit);
    };
    visit(body);
    return found;
  }

  const genericConverterCache = new Map<ts.Node, boolean>();
  function isGenericConverter(fn: ts.Node, seen: Set<ts.Node>): boolean {
    const cached = genericConverterCache.get(fn);
    if (cached !== undefined) return cached;
    if (seen.has(fn)) return true;
    seen.add(fn);
    const params = callParameters(fn);
    let names = namesMemberCache.get(fn);
    if (names === undefined) {
      names = params === undefined || params.length === 0 || namesOwnMember(fn);
      namesMemberCache.set(fn, names);
    }
    if (names) {
      genericConverterCache.set(fn, false);
      return false;
    }
    // Cache only `true`: the shared `seen` cycle guard can make a `false` here depend on traversal
    // order.
    const verdict = returnedExpressions(fn).some((r) => deliversWholeBlob(r, seen));
    if (verdict) genericConverterCache.set(fn, true);
    return verdict;
  }

  function deliversWholeBlob(expr: ts.Node, seen: Set<ts.Node>, seedKeys?: Set<string>): boolean {
    const e = unwrapExpression(expr);
    if (seen.has(e)) return false;
    seen.add(e);
    if (ts.isElementAccessExpression(e) || ts.isPropertyAccessExpression(e)) {
      if (!isBagDerived(e, new Set())) return false;
      let rootExpr: ts.Node = e;
      let firstSegment: string | undefined;
      while (ts.isElementAccessExpression(rootExpr) || ts.isPropertyAccessExpression(rootExpr)) {
        firstSegment = ts.isPropertyAccessExpression(rootExpr)
          ? rootExpr.name.text
          : elementAccessName(unwrapExpression(rootExpr.argumentExpression));
        rootExpr = unwrapExpression(rootExpr.expression);
      }
      if (ts.isIdentifier(rootExpr)) {
        const rootDeclaration = declarationOf(rootExpr);
        if (
          rootDeclaration !== undefined &&
          (ts.isVariableDeclaration(rootDeclaration) || ts.isParameter(rootDeclaration))
        ) {
          const rootDeletes = deleteExclusionsOf(rootDeclaration);
          if (rootDeletes === undefined) return false;
          if (rootDeletes.size > 0) {
            if (firstSegment === undefined) return false;
            if (rootDeletes.has(firstSegment.toLowerCase())) return false;
          }
        }
      }
      const key = ts.isElementAccessExpression(e)
        ? elementAccessName(e.argumentExpression)
        : e.name.text;
      if (key !== undefined) seedKeys?.add(key);
      return true;
    }
    if (ts.isIdentifier(e)) {
      const declaration = declarationOf(e);
      if (
        declaration !== undefined &&
        (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration))
      ) {
        const deletes = deleteExclusionsOf(declaration);
        if (deletes === undefined || deletes.size > 0) return false;
      }
      const nearest = enclosingScope(e);
      if (isBoundAsParameter(nearest, e.text)) return isBagDerived(e, new Set());
      const bindings = identifierBindings(e);
      return (
        bindings.length > 0 && bindings.every((b) => deliversWholeBlob(b, seen, seedKeys))
      );
    }
    if (ts.isConditionalExpression(e)) {
      const arms = [e.whenTrue, e.whenFalse].filter((a) => !isNullishExpression(a));
      return arms.length > 0 && arms.every((a) => deliversWholeBlob(a, seen, seedKeys));
    }
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) {
        return deliversWholeBlob(e.right, seen, seedKeys);
      }
      if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken) {
        const arms = [e.left, e.right].filter((a) => !isNullishExpression(a));
        return arms.length > 0 && arms.every((a) => deliversWholeBlob(a, seen, seedKeys));
      }
      return false;
    }
    if (ts.isObjectLiteralExpression(e)) {
      return (
        e.properties.length > 0 &&
        e.properties.every(
          (p) => ts.isSpreadAssignment(p) && deliversWholeBlob(p.expression, seen, seedKeys)
        )
      );
    }
    if (ts.isCallExpression(e)) {
      const name = resolvableCalleeName(e);
      if (name === undefined) return false;
      const fns = handoffCallables.get(name) ?? [];
      if (fns.length === 0) return false;
      return (
        fns.every((fn) => isGenericConverter(fn, seen)) &&
        e.arguments.some((a) => deliversWholeBlob(a, seen, seedKeys))
      );
    }
    return false;
  }

  function identifierBindings(id: ts.Identifier): ts.Node[] {
    const nearest = enclosingScope(id);
    for (let scope: ts.Node | undefined = nearest; scope; ) {
      const descendIntoFunctions = scope === nearest;
      const out: ts.Node[] = [];
      const visit = (n: ts.Node): void => {
        if (!descendIntoFunctions && n !== scope && ts.isFunctionLike(n)) return;
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.name.text === id.text &&
          n.initializer !== undefined
        ) {
          out.push(n.initializer);
        } else if (
          ts.isBinaryExpression(n) &&
          isWriteAssignment(n.operatorToken.kind) &&
          ts.isIdentifier(n.left) &&
          n.left.text === id.text
        ) {
          out.push(n.right);
        }
        ts.forEachChild(n, visit);
      };
      visit(scope);
      if (out.length > 0) return out;
      scope = ts.isSourceFile(scope) ? undefined : enclosingScope(scope);
    }
    return [];
  }

  const reassignedBindings = new Map<ts.VariableDeclaration, boolean>();
  const isWhollyReassigned = (declaration: ts.VariableDeclaration): boolean => {
    const cached = reassignedBindings.get(declaration);
    if (cached !== undefined) return cached;
    if (!ts.isIdentifier(declaration.name)) return false;
    const name = declaration.name.text;
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (
        ts.isBinaryExpression(n) &&
        isWriteAssignment(n.operatorToken.kind) &&
        ts.isIdentifier(n.left) &&
        n.left.text === name &&
        declarationOf(n.left) === declaration
      ) {
        found = true;
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(enclosingScope(declaration));
    reassignedBindings.set(declaration, found);
    return found;
  };

  const builderDeclarationOf = (id: ts.Identifier): ts.VariableDeclaration | undefined => {
    const declaration = declarationOf(id);
    if (declaration === undefined || !ts.isVariableDeclaration(declaration)) return undefined;
    if (declaration.initializer === undefined) return undefined;
    const seed = unwrapExpression(declaration.initializer);
    if (!ts.isObjectLiteralExpression(seed)) return undefined;
    return isWhollyReassigned(declaration) ? undefined : declaration;
  };

  const builderAssignmentChain = (
    lhs: ts.Node,
    declaration: ts.VariableDeclaration
  ): string[] | undefined => {
    const segments: string[] = [];
    let current: ts.Node = lhs;
    for (;;) {
      const e = unwrapExpression(current);
      if (ts.isPropertyAccessExpression(e)) {
        segments.unshift(e.name.text);
        current = e.expression;
        continue;
      }
      if (ts.isElementAccessExpression(e)) {
        const name = elementAccessName(unwrapExpression(e.argumentExpression));
        if (name === undefined) return undefined;
        segments.unshift(name);
        current = e.expression;
        continue;
      }
      if (!ts.isIdentifier(e) || segments.length === 0) return undefined;
      return declarationOf(e) === declaration ? segments : undefined;
    }
  };

  const builderMemberCache = new Map<
    ts.VariableDeclaration,
    Array<{ chain: string[]; value: ts.Node }>
  >();
  const builderMembers = (
    declaration: ts.VariableDeclaration
  ): Array<{ chain: string[]; value: ts.Node }> => {
    const cached = builderMemberCache.get(declaration);
    if (cached !== undefined) return cached;
    const members: Array<{ chain: string[]; value: ts.Node }> = [];
    builderMemberCache.set(declaration, members);
    const visitScope = (n: ts.Node, excluded: boolean): void => {
      let inExcluded = excluded;
      if (!inExcluded) {
        const name = declaredFunctionName(n);
        if (name !== undefined && isExcludedName(name)) inExcluded = true;
      }
      if (!inExcluded && ts.isBinaryExpression(n) && isWriteAssignment(n.operatorToken.kind)) {
        const chain = builderAssignmentChain(n.left, declaration);
        if (chain !== undefined) members.push({ chain, value: n.right });
      }
      ts.forEachChild(n, (child) => visitScope(child, inExcluded));
    };
    visitScope(enclosingScope(declaration), false);
    return members;
  };

  const resolveBuilders = (expr: ts.Node, seen: Set<ts.Node>): ts.VariableDeclaration[] => {
    const e = unwrapExpression(expr);
    if (seen.has(e)) return [];
    seen.add(e);
    if (ts.isIdentifier(e)) {
      const declaration = builderDeclarationOf(e);
      if (declaration !== undefined) return [declaration];
      const plain = declarationOf(e);
      if (
        plain !== undefined &&
        ts.isVariableDeclaration(plain) &&
        plain.initializer !== undefined &&
        !isWhollyReassigned(plain)
      ) {
        return resolveBuilders(plain.initializer, seen);
      }
      return [];
    }
    if (ts.isConditionalExpression(e)) {
      return [...resolveBuilders(e.whenTrue, seen), ...resolveBuilders(e.whenFalse, seen)];
    }
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if (
        k === ts.SyntaxKind.QuestionQuestionToken ||
        k === ts.SyntaxKind.BarBarToken ||
        k === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        return [...resolveBuilders(e.left, seen), ...resolveBuilders(e.right, seen)];
      }
      return [];
    }
    if (ts.isArrayLiteralExpression(e)) {
      return e.elements.flatMap((el) => resolveBuilders(el, seen));
    }
    if (ts.isSpreadElement(e)) return resolveBuilders(e.expression, seen);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
      return returnedExpressions(e).flatMap((r) => resolveBuilders(r, seen));
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrapExpression(e.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        if (CALLBACK_RETURNING_METHODS.has(callee.name.text)) {
          return e.arguments.flatMap((a) => resolveBuilders(a, seen));
        }
        if (RECEIVER_PRESERVING_METHODS.has(callee.name.text)) {
          return resolveBuilders(callee.expression, seen);
        }
        if (RECEIVER_AND_ARGUMENT_METHODS.has(callee.name.text)) {
          return [
            ...resolveBuilders(callee.expression, seen),
            ...e.arguments.flatMap((a) => resolveBuilders(a, seen)),
          ];
        }
      }
      const name = resolvableCalleeName(e);
      if (name === undefined) return [];
      return (callables.get(name) ?? []).flatMap((fn) =>
        returnedExpressions(fn).flatMap((r) => resolveBuilders(r, seen))
      );
    }
    return [];
  };

  const literalObjectOf = (expr: ts.Node): ts.ObjectLiteralExpression | undefined => {
    const e = unwrapExpression(expr);
    if (ts.isObjectLiteralExpression(e)) return e;
    if (!ts.isIdentifier(e)) return undefined;
    const declaration = declarationOf(e);
    if (
      declaration === undefined ||
      !ts.isVariableDeclaration(declaration) ||
      declaration.initializer === undefined ||
      isWhollyReassigned(declaration)
    ) {
      return undefined;
    }
    const init = unwrapExpression(declaration.initializer);
    return ts.isObjectLiteralExpression(init) ? init : undefined;
  };
  const literalKeysOfObject = (lit: ts.ObjectLiteralExpression): string[] | undefined => {
    const keys: string[] = [];
    for (const p of lit.properties) {
      if (!ts.isPropertyAssignment(p)) return undefined;
      const name = propertyName(p.name);
      if (name === undefined) return undefined;
      keys.push(name);
    }
    return keys;
  };
  const literalValuesOfObject = (lit: ts.ObjectLiteralExpression): string[] | undefined => {
    const values: string[] = [];
    for (const p of lit.properties) {
      if (!ts.isPropertyAssignment(p)) return undefined;
      const v = unwrapExpression(p.initializer);
      if (!ts.isStringLiteral(v) && !ts.isNoSubstitutionTemplateLiteral(v)) return undefined;
      values.push(v.text);
    }
    return values;
  };
  const loopKeyNames = (
    declaration: ts.VariableDeclaration,
    elementIndex: number | undefined
  ): string[] | undefined => {
    const list = declaration.parent;
    if (list === undefined || !ts.isVariableDeclarationList(list)) return undefined;
    const forOf = list.parent;
    if (forOf === undefined || !ts.isForOfStatement(forOf)) return undefined;
    const iterated = unwrapExpression(forOf.expression);
    if (ts.isArrayLiteralExpression(iterated)) {
      if (elementIndex !== undefined) return undefined;
      const names: string[] = [];
      for (const el of iterated.elements) {
        const e = unwrapExpression(el);
        if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) return undefined;
        names.push(e.text);
      }
      return names;
    }
    if (ts.isIdentifier(iterated)) {
      if (elementIndex !== undefined) return undefined;
      const decl = declarationOf(iterated);
      if (
        decl === undefined ||
        !ts.isVariableDeclaration(decl) ||
        decl.initializer === undefined ||
        isWhollyReassigned(decl)
      ) {
        return undefined;
      }
      const init = unwrapExpression(decl.initializer);
      if (!ts.isArrayLiteralExpression(init)) return undefined;
      const names: string[] = [];
      for (const el of init.elements) {
        const e = unwrapExpression(el);
        if (!ts.isStringLiteral(e) && !ts.isNoSubstitutionTemplateLiteral(e)) return undefined;
        names.push(e.text);
      }
      return names;
    }
    if (!ts.isCallExpression(iterated)) return undefined;
    const callee = unwrapExpression(iterated.expression);
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !ts.isIdentifier(callee.expression) ||
      callee.expression.text !== 'Object' ||
      iterated.arguments.length !== 1
    ) {
      return undefined;
    }
    const table = literalObjectOf(iterated.arguments[0]!);
    if (table === undefined) return undefined;
    if (callee.name.text === 'keys') {
      return elementIndex === undefined ? literalKeysOfObject(table) : undefined;
    }
    if (callee.name.text === 'entries') {
      if (elementIndex === 0) return literalKeysOfObject(table);
      if (elementIndex === 1) return literalValuesOfObject(table);
      return undefined;
    }
    return undefined;
  };
  const computedKeyNames = (expr: ts.Node): string[] | undefined => {
    const e = unwrapExpression(expr);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
    if (!ts.isIdentifier(e)) return undefined;
    for (let scope: ts.Node | undefined = e.parent; scope !== undefined; scope = scope.parent) {
      if (!isBindingScope(scope)) continue;
      let found: { declaration: ts.VariableDeclaration; elementIndex?: number } | undefined;
      const visit = (n: ts.Node): void => {
        if (found !== undefined) return;
        if (isBindingScope(n)) return;
        if (ts.isVariableDeclaration(n)) {
          if (ts.isIdentifier(n.name) && n.name.text === e.text) {
            found = { declaration: n };
            return;
          }
          if (ts.isArrayBindingPattern(n.name)) {
            n.name.elements.forEach((el, i) => {
              if (
                found === undefined &&
                ts.isBindingElement(el) &&
                ts.isIdentifier(el.name) &&
                el.name.text === e.text
              ) {
                found = { declaration: n, elementIndex: i };
              }
            });
            if (found !== undefined) return;
          }
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(scope, visit);
      if (found !== undefined) return loopKeyNames(found.declaration, found.elementIndex);
    }
    return undefined;
  };

  const deleteExclusionCache = new Map<
    ts.VariableDeclaration | ts.ParameterDeclaration,
    Set<string> | undefined
  >();
  const deleteExclusionsOf = (
    declaration: ts.VariableDeclaration | ts.ParameterDeclaration
  ): Set<string> | undefined => {
    if (deleteExclusionCache.has(declaration)) return deleteExclusionCache.get(declaration);
    const excluded = new Set<string>();
    let unresolvable = false;
    const visit = (n: ts.Node): void => {
      if (unresolvable) return;
      if (ts.isDeleteExpression(n)) {
        let current: ts.Node = unwrapExpression(n.expression);
        const accesses: Array<ts.PropertyAccessExpression | ts.ElementAccessExpression> = [];
        while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
          accesses.unshift(current);
          current = unwrapExpression(current.expression);
        }
        if (
          ts.isIdentifier(current) &&
          accesses.length > 0 &&
          declarationOf(current) === declaration
        ) {
          const first = accesses[0]!;
          const names = ts.isPropertyAccessExpression(first)
            ? [first.name.text]
            : computedKeyNames(first.argumentExpression);
          if (names === undefined) {
            unresolvable = true;
            return;
          }
          for (const name of names) excluded.add(name.toLowerCase());
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(enclosingScope(declaration));
    const result = unresolvable ? undefined : excluded;
    deleteExclusionCache.set(declaration, result);
    return result;
  };

  /**
   * Returns `undefined` for any binding chain it cannot follow, so the caller refuses the
   * hand-off: an unfollowed chain may hide a delete.
   */
  const spreadSourceExclusions = (expr: ts.Node, seen: Set<ts.Node>): Set<string> | undefined => {
    const e = unwrapExpression(expr);
    if (seen.has(e)) return undefined;
    seen.add(e);
    if (ts.isIdentifier(e)) {
      const declaration = declarationOf(e);
      if (declaration === undefined) return undefined;
      if (ts.isParameter(declaration)) return deleteExclusionsOf(declaration);
      if (!ts.isVariableDeclaration(declaration)) return undefined;
      if (isWhollyReassigned(declaration)) return undefined;
      const own = deleteExclusionsOf(declaration);
      if (own === undefined || declaration.initializer === undefined) return own;
      const chained = spreadSourceExclusions(declaration.initializer, seen);
      if (chained === undefined) return undefined;
      const out = new Set(own);
      for (const k of chained) out.add(k);
      return out;
    }
    if (ts.isObjectLiteralExpression(e)) {
      const out = new Set<string>();
      for (const p of e.properties) {
        if (!ts.isSpreadAssignment(p) || !isBagDerived(p.expression, new Set())) continue;
        const inner = spreadSourceExclusions(p.expression, seen);
        if (inner === undefined) return undefined;
        for (const k of inner) out.add(k);
      }
      return out;
    }
    if (ts.isElementAccessExpression(e) || ts.isPropertyAccessExpression(e)) {
      let current: ts.Node = e;
      let firstSegment: string | undefined;
      while (ts.isElementAccessExpression(current) || ts.isPropertyAccessExpression(current)) {
        firstSegment = ts.isPropertyAccessExpression(current)
          ? current.name.text
          : elementAccessName(unwrapExpression(current.argumentExpression));
        current = unwrapExpression(current.expression);
      }
      if (!ts.isIdentifier(current)) return undefined;
      const root = declarationOf(current);
      if (root === undefined) return undefined;
      if (!ts.isParameter(root) && !ts.isVariableDeclaration(root)) return undefined;
      const rootDeletes = deleteExclusionsOf(root);
      if (rootDeletes === undefined) return undefined;
      if (rootDeletes.size === 0) return new Set<string>();
      if (firstSegment === undefined) return undefined;
      return rootDeletes.has(firstSegment.toLowerCase()) ? undefined : new Set<string>();
    }
    if (ts.isCallExpression(e)) {
      const callee = unwrapExpression(e.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        if (CALLBACK_RETURNING_METHODS.has(callee.name.text)) {
          const out = new Set<string>();
          for (const a of e.arguments) {
            const fn = unwrapExpression(a);
            if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return undefined;
            for (const r of returnedExpressions(fn)) {
              const inner = spreadSourceExclusions(r, seen);
              if (inner === undefined) return undefined;
              for (const k of inner) out.add(k);
            }
          }
          return out;
        }
        if (RECEIVER_PRESERVING_METHODS.has(callee.name.text)) {
          return spreadSourceExclusions(callee.expression, seen);
        }
      }
      const name = resolvableCalleeName(e);
      if (name === undefined) return undefined;
      const fns = handoffCallables.get(name) ?? [];
      if (fns.length === 0) return undefined;
      const out = new Set<string>();
      for (const fn of fns) {
        for (const r of returnedExpressions(fn)) {
          const inner = spreadSourceExclusions(r, seen);
          if (inner === undefined) return undefined;
          for (const k of inner) out.add(k);
        }
      }
      return out;
    }
    if (ts.isArrayLiteralExpression(e)) {
      const out = new Set<string>();
      for (const el of e.elements) {
        const inner = spreadSourceExclusions(el, seen);
        if (inner === undefined) return undefined;
        for (const k of inner) out.add(k);
      }
      return out;
    }
    if (ts.isSpreadElement(e)) return spreadSourceExclusions(e.expression, seen);
    if (ts.isConditionalExpression(e) || ts.isBinaryExpression(e)) {
      if (
        ts.isBinaryExpression(e) &&
        e.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken &&
        e.operatorToken.kind !== ts.SyntaxKind.BarBarToken &&
        e.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        return undefined;
      }
      const arms = (
        ts.isConditionalExpression(e) ? [e.whenTrue, e.whenFalse] : [e.left, e.right]
      ).filter((a) => !isNullishExpression(a));
      const out = new Set<string>();
      for (const arm of arms) {
        const inner = spreadSourceExclusions(arm, seen);
        if (inner === undefined) return undefined;
        for (const k of inner) out.add(k);
      }
      return out;
    }
    return undefined;
  };

  const registerSpreadHandoff = (
    path: string,
    lit: ts.ObjectLiteralExpression,
    chainSource?: ts.Node
  ): void => {
    let excluded: Set<string> | undefined;
    for (const p of lit.properties) {
      if (!ts.isSpreadAssignment(p)) continue;
      if (!isBagDerived(p.expression, new Set())) continue;
      const sourceExcluded = spreadSourceExclusions(p.expression, new Set());
      if (sourceExcluded === undefined) return;
      if (excluded === undefined) excluded = new Set<string>();
      for (const k of sourceExcluded) excluded.add(k);
    }
    if (excluded === undefined) return;
    if (chainSource !== undefined && unwrapExpression(chainSource) !== lit) {
      const chainExcluded = spreadSourceExclusions(chainSource, new Set());
      if (chainExcluded === undefined) return;
      for (const k of chainExcluded) excluded.add(k);
    }
    const holder = climbOutOfWrappers(lit).parent;
    if (holder !== undefined && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
      if (isWhollyReassigned(holder)) return;
      const holderDeletes = deleteExclusionsOf(holder);
      if (holderDeletes === undefined) return;
      for (const k of holderDeletes) excluded.add(k);
    } else if (
      holder !== undefined &&
      ts.isBinaryExpression(holder) &&
      isWriteAssignment(holder.operatorToken.kind)
    ) {
      return;
    }
    const existing = handoffExclusions.get(path);
    if (handoffScopes.has(path) && existing === undefined) return;
    if (existing !== undefined) {
      const merged = new Set([...existing].filter((k) => excluded!.has(k)));
      if (merged.size === 0) handoffExclusions.delete(path);
      else handoffExclusions.set(path, merged);
    } else if (excluded.size > 0) {
      handoffExclusions.set(path, excluded);
    }
    handoffScopes.add(path);
  };

  function isWholeBlobHandoff(value: ts.Node): { seedKeys: Set<string> } | undefined {
    if (feedsOnlyComparison(value)) return undefined;
    const seedKeys = new Set<string>();
    return deliversWholeBlob(value, new Set(), seedKeys) ? { seedKeys } : undefined;
  }

  /**
   * Stops endless descent on self-referential values (`const a = { b: a }`), which per-call cycle
   * guards miss.
   */
  const MAX_WRITE_PATH_SEGMENTS = 12;

  const addScopeMember = (path: string, member: string): void => {
    const scope = scopes.get(path) ?? new Set<string>();
    scope.add(member);
    scopes.set(path, scope);
  };

  const siblingPath = (path: string, segment: string): string => {
    const cut = path.lastIndexOf('.');
    return cut === -1 ? segment : `${path.slice(0, cut + 1)}${segment}`;
  };

  const registerSeedKeyHandoffs = (path: string, seedKeys: ReadonlySet<string>): void => {
    for (const key of seedKeys) {
      handoffScopes.add(siblingPath(path, key));
      handoffScopes.add(siblingPath(path, lowerFirst(key)));
    }
  };

  /** Keyed by (path, literal) because the same literal can legitimately be written at two paths. */
  const walkedAtPath = new Set<string>();
  let literalIdSeq = 0;
  const literalIds = new WeakMap<ts.Node, number>();
  const literalId = (node: ts.Node): number => {
    let id = literalIds.get(node);
    if (id === undefined) {
      id = ++literalIdSeq;
      literalIds.set(node, id);
    }
    return id;
  };

  const recordAt = (path: string, name: string, value: ts.Node | undefined): void => {
    if (!scopes.has(path)) scopes.set(path, new Set<string>());
    if (value === undefined) return;
    if (path.split('.').length >= MAX_WRITE_PATH_SEGMENTS) return;
    const handoff = isWholeBlobHandoff(value);
    if (handoff !== undefined) {
      handoffScopes.add(path);
      handoffExclusions.delete(path);
      registerSeedKeyHandoffs(path, handoff.seedKeys);
    }
    for (const literal of resolveLiterals(value, new Set())) walkLiteralAt(path, literal, value);
    for (const builder of resolveBuilders(value, new Set())) walkBuilderAt(path, builder);
  };

  function walkBuilderAt(path: string, declaration: ts.VariableDeclaration): void {
    const guard = `${path}#builder${literalId(declaration)}`;
    if (walkedAtPath.has(guard)) return;
    walkedAtPath.add(guard);
    if (path.split('.').length >= MAX_WRITE_PATH_SEGMENTS) return;
    for (const { chain, value } of builderMembers(declaration)) {
      let parent = path;
      for (const segment of chain.slice(0, -1)) {
        addScopeMember(parent, segment);
        parent = `${parent}.${segment}`;
        if (!scopes.has(parent)) scopes.set(parent, new Set<string>());
      }
      const terminal = chain[chain.length - 1]!;
      addScopeMember(parent, terminal);
      recordAt(`${parent}.${terminal}`, terminal, value);
    }
  }

  function walkLiteralAt(path: string, lit: ts.ObjectLiteralExpression, chainSource?: ts.Node): void {
    const guard = `${path}#${literalId(lit)}`;
    if (walkedAtPath.has(guard)) return;
    walkedAtPath.add(guard);
    if (isComparisonOnlyLiteral(lit)) return;
    registerSpreadHandoff(path, lit, chainSource);
    for (const p of lit.properties) {
      if (ts.isPropertyAssignment(p)) {
        const name = propertyName(p.name);
        if (name === undefined) continue;
        addScopeMember(path, name);
        recordAt(`${path}.${name}`, name, p.initializer);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        addScopeMember(path, p.name.text);
        recordAt(`${path}.${p.name.text}`, p.name.text, p.name);
      } else if (ts.isSpreadAssignment(p)) {
        for (const child of resolveLiterals(p.expression, new Set())) {
          walkLiteralAt(path, child, p.expression);
        }
        for (const builder of resolveBuilders(p.expression, new Set())) {
          walkBuilderAt(path, builder);
        }
      }
    }
  }

  const record = (name: string, value: ts.Node | undefined): void => {
    recordAt(name, name, value);
  };

  const isCallbackReturningCall = (node: ts.Node): boolean =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(unwrapExpression(node.expression)) &&
    CALLBACK_RETURNING_METHODS.has(
      (unwrapExpression(node.expression) as ts.PropertyAccessExpression).name.text
    );

  // Suppress a nested root only across hops `resolveLiterals` can also follow, or the write is
  // lost entirely.
  const NESTING_PASSTHROUGH_KINDS = (n: ts.Node): boolean =>
    ts.isObjectLiteralExpression(n) ||
    ts.isPropertyAssignment(n) ||
    ts.isArrayLiteralExpression(n) ||
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isSpreadAssignment(n) ||
    ts.isSpreadElement(n) ||
    ts.isConditionalExpression(n) ||
    ts.isReturnStatement(n) ||
    ts.isBlock(n) ||
    ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      n.parent !== undefined &&
      isCallbackReturningCall(n.parent) &&
      (n.parent as ts.CallExpression).arguments.some((a) => unwrapExpression(a) === n)) ||
    isCallbackReturningCall(n) ||
    (ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        n.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken));

  const isLexicallyNestedWrite = (node: ts.Node): boolean => {
    for (let n: ts.Node | undefined = node.parent?.parent; n !== undefined; n = n.parent) {
      if (ts.isObjectLiteralExpression(n)) return true;
      if (!NESTING_PASSTHROUGH_KINDS(n)) return false;
    }
    return false;
  };

  const suppressedLiterals = new Set<ts.Node>();
  const definePropertyWrite = (
    node: ts.CallExpression
  ): { name: string; value: ts.Node | undefined; descriptor: ts.Node | undefined } | undefined => {
    const callee = unwrapExpression(node.expression);
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !ts.isIdentifier(callee.expression) ||
      callee.expression.text !== 'Object' ||
      callee.name.text !== 'defineProperty' ||
      node.arguments.length < 2
    ) {
      return undefined;
    }
    const name = elementAccessName(unwrapExpression(node.arguments[1]!));
    if (name === undefined) return undefined;
    const descriptor =
      node.arguments.length > 2 ? unwrapExpression(node.arguments[2]!) : undefined;
    let value: ts.Node | undefined;
    if (descriptor !== undefined && ts.isObjectLiteralExpression(descriptor)) {
      for (const p of descriptor.properties) {
        if (ts.isPropertyAssignment(p) && propertyName(p.name) === 'value') value = p.initializer;
      }
    }
    return { name, value, descriptor };
  };

  const visit = (node: ts.Node, excluded: boolean): void => {
    let inExcluded = excluded;
    if (!inExcluded) {
      const name = declaredFunctionName(node);
      if (name !== undefined && isExcludedName(name)) inExcluded = true;
    }
    if (!inExcluded) {
      if (ts.isPropertyAssignment(node)) {
        const name = propertyName(node.name);
        if (
          name !== undefined &&
          !isDestructuringTarget(node) &&
          !isLexicallyNestedWrite(node) &&
          !suppressedLiterals.has(node.parent) &&
          !isComparisonOnlyLiteral(node.parent)
        ) {
          record(name, node.initializer);
        }
      } else if (ts.isShorthandPropertyAssignment(node)) {
        if (
          !isDestructuringTarget(node) &&
          !isLexicallyNestedWrite(node) &&
          !suppressedLiterals.has(node.parent) &&
          !isComparisonOnlyLiteral(node.parent)
        ) {
          record(node.name.text, node.name);
        }
      } else if (ts.isBinaryExpression(node) && isWriteAssignment(node.operatorToken.kind)) {
        const lhs = node.left;
        if (ts.isPropertyAccessExpression(lhs)) {
          record(lhs.name.text, node.right);
        } else if (ts.isElementAccessExpression(lhs)) {
          const name = elementAccessName(lhs.argumentExpression);
          if (name !== undefined) record(name, node.right);
        }
      } else if (ts.isCallExpression(node)) {
        const defined = definePropertyWrite(node);
        if (defined !== undefined) {
          if (defined.descriptor !== undefined) suppressedLiterals.add(defined.descriptor);
          record(defined.name, defined.value);
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, inExcluded));
  };
  visit(sf, false);
  return { scopes, handoffScopes, handoffExclusions };
}

export function reachableSdkMemberNames(
  memberName: string,
  interfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>
): Set<string> {
  const out = new Set<string>();
  const queue: string[] = [];
  for (const members of interfaces.values()) {
    const type = members.get(memberName);
    if (type?.refName !== undefined) queue.push(type.refName);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const members = interfaces.get(name);
    if (members === undefined) continue;
    for (const [member, type] of members) {
      out.add(member);
      if (type.refName !== undefined) queue.push(type.refName);
    }
  }
  return out;
}

export function countExpandingHandoffPoints(
  evidence: ProviderWriteEvidence,
  sdkInterfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>
): number {
  const points = new Set(
    [...evidence.handoffScopes].map((path) => path.slice(path.lastIndexOf('.') + 1))
  );
  let expanding = 0;
  for (const point of points) {
    if (reachableSdkMemberNames(point, sdkInterfaces).size > 0) expanding++;
  }
  return expanding;
}

function isWriteAssignment(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

export function wholeDeliveredPathsFor(
  target: NestedKeyTarget,
  nestedKeyPaths: readonly NestedKeyPath[],
  sdkMembers: ReadonlySet<string>,
  writeEvidence: ProviderWriteEvidence,
  usedSegmentRenames?: Set<string>
): Set<string> {
  const styled = (s: string): string => (target.keyStyle === 'lower-first' ? lowerFirst(s) : s);
  const renames = target.segmentRenames ?? {};

  const childrenOf = new Map<string, string[]>();
  for (const [path, members] of writeEvidence.scopes) {
    const list = childrenOf.get(path) ?? [];
    for (const m of members) list.push(m);
    childrenOf.set(path, list);
  }
  const rootScopes = [...writeEvidence.scopes.keys()].filter((k) => !k.includes('.'));
  const matchesSegment = (candidate: string, wanted: string): boolean =>
    candidate === wanted || candidate.toLowerCase() === wanted.toLowerCase();
  const chainResolves = (chain: readonly string[]): boolean => {
    if (chain.length === 0) return true;
    let level = rootScopes.filter((r) => matchesSegment(r, chain[0]!));
    for (let i = 1; i < chain.length && level.length > 0; i++) {
      const next: string[] = [];
      for (const parent of level) {
        for (const child of childrenOf.get(parent) ?? []) {
          if (matchesSegment(child, chain[i]!)) next.push(`${parent}.${child}`);
        }
      }
      level = next;
    }
    return level.length > 0;
  };

  const out = new Set<string>();
  for (const { path, key, segments } of nestedKeyPaths) {
    const renameKeyAt = (i: number): string | undefined => {
      if (i > 0 && renames[`${segments[i - 1]}.${segments[i]}`] !== undefined) {
        return `${segments[i - 1]}.${segments[i]}`;
      }
      return renames[segments[i]!] !== undefined ? segments[i]! : undefined;
    };
    if (usedSegmentRenames !== undefined) {
      for (let i = 0; i < segments.length - 1; i++) {
        const renameKey = renameKeyAt(i);
        if (renameKey === undefined) continue;
        const plain = segments.slice(0, i + 1).map((seg) => styled(seg));
        if (!chainResolves(plain)) usedSegmentRenames.add(renameKey);
      }
    }
    const expected = styled(key);
    if (!sdkMembers.has(expected)) continue;
    const parentChain = segments.slice(0, -1).flatMap((seg, i) => {
      const renameKey = renameKeyAt(i);
      return (renameKey === undefined ? styled(seg) : renames[renameKey]!).split('.');
    });
    // Filter scopes instead of dropping the terminal: without a terminal, spread exclusions fail
    // closed.
    const ancestorScopes = new Set(
      [...writeEvidence.handoffScopes].filter((s) => s.split('.').length <= parentChain.length)
    );
    if (
      isHandoffCovered(
        ancestorScopes,
        parentChain.join('.'),
        expected,
        writeEvidence.handoffExclusions
      )
    ) {
      out.add(path);
    }
  }
  return out;
}

export interface ShapePassResult {
  readonly entries: NestedShapeClassification[];
  readonly cleanCount: number;
  readonly unmatchedDefinitions: string[];
}

export function classifyTargetShapes(
  target: NestedKeyTarget,
  definitionShapes: Readonly<Record<string, Record<string, string>>>,
  sdkInterfaces: ReadonlyMap<string, ReadonlyMap<string, SdkMemberType>>,
  providerLiterals: ReadonlySet<string>,
  allowList: ReadonlyMap<string, AllowListEntry> = NESTED_KEY_ALLOW_LIST,
  wholeDelivery?: {
    readonly nestedKeys: readonly NestedKeyPath[];
    readonly paths: ReadonlySet<string>;
  }
): ShapePassResult {
  const wrappers = wrapperInterfaceNames(sdkInterfaces);
  const inputReachable = inputReachableInterfaces(sdkInterfaces);
  const shapeLiterals = expandLiteralSegments(providerLiterals);

  const globalKinds = new Map<string, SdkMemberType[]>();
  for (const members of sdkInterfaces.values()) {
    for (const [name, type] of members) {
      const list = globalKinds.get(name) ?? [];
      list.push(type);
      globalKinds.set(name, list);
    }
  }

  const styled = (key: string): string =>
    target.keyStyle === 'lower-first' ? lowerFirst(key) : key;

  const childrenByParent = new Map<string, Set<string>>();
  for (const { segments, key } of wholeDelivery?.nestedKeys ?? []) {
    const parent = segments.slice(0, -1).join('.');
    const children = childrenByParent.get(parent) ?? new Set<string>();
    children.add(key);
    childrenByParent.set(parent, children);
  }
  const memberNames = (definition: string): string[] =>
    Object.keys(definitionShapes[definition] ?? {});
  const isInstanceOf = (definition: string, children: ReadonlySet<string>): boolean => {
    const fits = (d: string): boolean => memberNames(d).every((m) => children.has(m));
    const size = memberNames(definition).length;
    return (
      fits(definition) &&
      !Object.keys(definitionShapes).some((d) => memberNames(d).length > size && fits(d))
    );
  };
  const deliveredWholeAt = (definition: string, key: string): boolean =>
    (wholeDelivery?.nestedKeys ?? []).some(({ path, key: k, segments }) => {
      const children = childrenByParent.get(segments.slice(0, -1).join('.'));
      return (
        k === key &&
        wholeDelivery!.paths.has(path) &&
        children !== undefined &&
        isInstanceOf(definition, children)
      );
    });
  const declaredVerbatimElsewhere = (key: string): boolean =>
    Object.entries(definitionShapes).some(
      ([other, members]) =>
        Object.hasOwn(members, key) &&
        (resolveDefinitionInterface(other, sdkInterfaces, inputReachable)?.members.has(
          styled(key)
        ) ??
          false)
    );
  const literalWithdrawn = (definition: string, key: string): boolean =>
    deliveredWholeAt(definition, key) && declaredVerbatimElsewhere(key);

  const entries: NestedShapeClassification[] = [];
  let cleanCount = 0;
  const unmatchedDefinitions: string[] = [];
  const wrapperSeen = new Set<string>();

  const resolveAudited = (
    key: string,
    definition: string,
    pass: 'wrapper' | 'definition',
    blockingBucket: ShapeBucket,
    sdkDetail: string | undefined
  ): void => {
    const allowed = allowList.get(allowKey(target.resourceType, key));
    let bucket: ShapeBucket;
    let rationale: string | undefined;
    let allowMatchKey: string | undefined;
    if (
      shapeLiterals.has(key) &&
      !(pass === 'definition' && literalWithdrawn(definition, key))
    ) {
      bucket = 'provider-handled';
    } else if (allowed) {
      bucket = 'allow-listed';
      rationale = allowed.rationale;
      allowMatchKey = allowKey(target.resourceType, key);
    } else {
      bucket = blockingBucket;
    }
    entries.push({
      resourceType: target.resourceType,
      nestedKey: key,
      definition,
      pass,
      bucket,
      ...(sdkDetail !== undefined ? { sdkDetail } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      ...(allowMatchKey !== undefined ? { allowMatchKey } : {}),
    });
  };

  for (const [defName, members] of Object.entries(definitionShapes)) {
    const resolved =
      defName === '#top'
        ? undefined
        : resolveDefinitionInterface(defName, sdkInterfaces, inputReachable);
    const sdkIface = resolved?.members;
    if (defName !== '#top' && !sdkIface) unmatchedDefinitions.push(defName);

    for (const [key, shape] of Object.entries(members)) {
      const kinds = globalKinds.get(styled(key));

      if (shape === 'mixed' && kinds && !wrapperSeen.has(key)) {
        wrapperSeen.add(key);
        entries.push({
          resourceType: target.resourceType,
          nestedKey: key,
          definition: defName,
          pass: 'wrapper',
          bucket: shapeLiterals.has(key) ? 'provider-handled' : 'ambiguous',
        });
      }

      if (shape === 'array' && kinds && !wrapperSeen.has(key)) {
        wrapperSeen.add(key);
        // Any array kind counts, response shapes included: deliberately errs toward false
        // negatives.
        if (kinds.some((k) => k.kind === 'array')) {
          cleanCount++;
        } else {
          const wrapperRef = kinds.find(
            (k) => k.kind === 'ref' && k.refName !== undefined && wrappers.has(k.refName)
          );
          if (wrapperRef) {
            resolveAudited(
              key,
              defName,
              'wrapper',
              'array-vs-wrapper',
              `SDK wraps it as \`${wrapperRef.refName}\` ({ Quantity, Items })`
            );
          } else {
            entries.push({
              resourceType: target.resourceType,
              nestedKey: key,
              definition: defName,
              pass: 'wrapper',
              bucket: shapeLiterals.has(key) ? 'provider-handled' : 'ambiguous',
            });
          }
        }
      }

      if (sdkIface && kinds && !sdkIface.has(styled(key))) {
        resolveAudited(
          key,
          defName,
          'definition',
          'definition-member-missing',
          `SDK interface \`${resolved!.name}\` has no \`${styled(key)}\` member`
        );
      }
    }
  }

  return { entries, cleanCount, unmatchedDefinitions: unmatchedDefinitions.sort() };
}

export interface NestedKeyPath {
  readonly topLevelProperty: string;
  readonly key: string;
  readonly path: string;
  /** Full chain, top-level first; arrays are transparent (no `[]` marker). */
  readonly segments: readonly string[];
}

export function nestedKeyPathsForTarget(
  fixture: {
    nestedPropertyPaths?: Record<string, string[]>;
  },
  handledTopLevel: ReadonlySet<string>
): NestedKeyPath[] {
  const nested = fixture.nestedPropertyPaths ?? {};
  const out = new Map<string, NestedKeyPath>();
  for (const [topLevelProperty, chains] of Object.entries(nested)) {
    if (!handledTopLevel.has(topLevelProperty)) continue;
    for (const chain of chains) {
      const segments = [topLevelProperty, ...chain.split('.')];
      const path = segments.join('.');
      const key = segments[segments.length - 1]!;
      if (!out.has(path)) out.set(path, { topLevelProperty, key, path, segments });
    }
  }
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function buildReport(targets: readonly TargetReport[]): NestedKeyCoverageReport {
  const sorted = [...targets].sort((a, b) => a.resourceType.localeCompare(b.resourceType));
  const allShapes = sorted.flatMap((t) => t.shapeEntries);
  const countShape = (b: ShapeBucket): number =>
    allShapes.filter((e) => e.bucket === b).length;
  return {
    summary: {
      targetCount: sorted.length,
      nestedKeyCount: sorted.reduce((n, t) => n + t.nestedKeyCount, 0),
      wholeDeliveredPathCount: sorted.reduce((n, t) => n + t.wholeDeliveredPaths.length, 0),
      shapeClean: sorted.reduce((n, t) => n + t.shapeCleanCount, 0),
      shapeHandled: countShape('provider-handled'),
      shapeAllowListed: countShape('allow-listed'),
      arrayVsWrapper: countShape('array-vs-wrapper'),
      definitionMemberMissing: countShape('definition-member-missing'),
      shapeAmbiguous: countShape('ambiguous'),
    },
    targets: sorted,
  };
}

export interface Divergence {
  readonly resourceType: string;
  readonly nestedKey: string;
  readonly bucket: ShapeBucket;
  readonly detail?: string;
}

export function findDivergences(report: NestedKeyCoverageReport): readonly Divergence[] {
  return report.targets
    .flatMap((t) => t.shapeEntries)
    .filter((e) => e.bucket === 'array-vs-wrapper' || e.bucket === 'definition-member-missing')
    .map((e) => ({
      resourceType: e.resourceType,
      nestedKey: e.nestedKey,
      bucket: e.bucket,
      ...(e.sdkDetail !== undefined ? { detail: e.sdkDetail } : {}),
    }));
}

export function findStaleAllowListEntries(
  report: NestedKeyCoverageReport,
  allowList: ReadonlyMap<string, AllowListEntry> = NESTED_KEY_ALLOW_LIST
): string[] {
  const used = new Set(
    report.targets
      .flatMap((t) => t.shapeEntries)
      .filter((e) => e.bucket === 'allow-listed')
      .map((e) => e.allowMatchKey ?? allowKey(e.resourceType, e.nestedKey))
  );
  return [...allowList.keys()].filter((k) => !used.has(k)).sort();
}

export function findStaleSegmentRenames(
  report: NestedKeyCoverageReport,
  targetList: readonly NestedKeyTarget[] = NESTED_KEY_TARGETS
): string[] {
  const usedByType = new Map(report.targets.map((t) => [t.resourceType, new Set(t.usedSegmentRenames)]));
  const stale: string[] = [];
  for (const target of targetList) {
    const used = usedByType.get(target.resourceType);
    if (used === undefined) continue;
    for (const segment of Object.keys(target.segmentRenames ?? {})) {
      if (!used.has(segment)) stale.push(`${target.resourceType}#${segment}`);
    }
  }
  return stale.sort();
}

function renderMarkdown(report: NestedKeyCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Nested shape-divergence coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Nested CFn->SDK shape-divergence coverage matrix');
  lines.push('');
  lines.push(
    '<!-- AUTO-GENERATED by scripts/gen-nested-key-coverage.ts — DO NOT EDIT BY HAND. -->'
  );
  lines.push('<!-- Regenerate: `vp run gen:nested-key-coverage`. -->');
  lines.push('');
  lines.push(
    'For every SDK provider that forwards a nested CFn config blob, compares the ' +
      "SHAPE of each CFn definition member (from the CFn registry schema fixtures) " +
      "against the SDK client's model: a bare CFn array the SDK models as a " +
      '`{Quantity, Items}` wrapper, or a member missing from the SDK interface a ' +
      'request carries for that definition, is a WRITE-SIDE SILENT DROP unless the ' +
      'provider re-shapes it. Key-spelling and write-presence drops are caught by the ' +
      'sdk-wire unit harness (`tests/unit/provisioning/sdk-wire-*.ts`) instead.'
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Audited targets: **${report.summary.targetCount}**`);
  lines.push(`- Nested CFn key paths under handled top-levels: **${report.summary.nestedKeyCount}**`);
  lines.push(
    `- Paths delivered whole by a generic hand-off: **${report.summary.wholeDeliveredPathCount}**`
  );
  lines.push(`- Bare-array pairs clean: **${report.summary.shapeClean}**`);
  lines.push(`- Explicitly handled in provider: **${report.summary.shapeHandled}**`);
  lines.push(`- Allow-listed (does NOT block CI): **${report.summary.shapeAllowListed}**`);
  lines.push(`- **Array-vs-wrapper divergences (blocks CI): ${report.summary.arrayVsWrapper}**`);
  lines.push(
    `- **Definition-member-missing divergences (blocks CI): ${report.summary.definitionMemberMissing}**`
  );
  lines.push(`- Ambiguous (visible, non-blocking): **${report.summary.shapeAmbiguous}**`);
  lines.push('');

  const divergences = findDivergences(report);
  if (divergences.length > 0) {
    lines.push('## Divergences — BLOCKS CI');
    lines.push('');
    lines.push(
      'Each member below is templated by CFn but its shape does not reach AWS. ' +
        'Add the re-shaping to the provider (naming the CFn spelling), or add a ' +
        '`NESTED_KEY_ALLOW_LIST` entry with a rationale in ' +
        'scripts/gen-nested-key-coverage.ts.'
    );
    lines.push('');
    lines.push('| Resource type | CFn definition member | Bucket | SDK detail |');
    lines.push('| --- | --- | --- | --- |');
    for (const d of divergences) {
      lines.push(
        `| \`${d.resourceType}\` | \`${d.nestedKey}\` | ${d.bucket} | ${escapeCell(d.detail ?? '—')} |`
      );
    }
    lines.push('');
  } else {
    lines.push('## Divergences');
    lines.push('');
    lines.push(
      'None. Every audited shape divergence is explicitly re-shaped by its provider ' +
        'or allow-listed.'
    );
    lines.push('');
  }

  const allowListed = report.targets
    .flatMap((t) => t.shapeEntries)
    .filter((e) => e.bucket === 'allow-listed');
  if (allowListed.length > 0) {
    lines.push('## Allow-listed pass-throughs');
    lines.push('');
    lines.push('| Resource type | CFn definition | Member | Rationale |');
    lines.push('| --- | --- | --- | --- |');
    for (const e of allowListed) {
      lines.push(
        `| \`${e.resourceType}\` | \`${e.definition}\` | \`${e.nestedKey}\` | ${escapeCell(e.rationale ?? '')} |`
      );
    }
    lines.push('');
  }

  const shapeHandled = report.targets
    .flatMap((t) => t.shapeEntries)
    .filter((e) => e.bucket === 'provider-handled');
  if (shapeHandled.length > 0) {
    lines.push('## Shape pass — provider-handled re-shapings');
    lines.push('');
    lines.push(
      'CFn members whose SHAPE diverges from the same-spelled SDK member ' +
        '(bare array vs `{Quantity, Items}` wrapper, or missing from the ' +
        'same-named SDK interface) that the provider explicitly names. A ' +
        'provider rename that orphans one of these is visible in the diff.'
    );
    lines.push('');
    lines.push('| Resource type | CFn definition | Member | Pass | SDK detail |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const e of shapeHandled) {
      lines.push(
        `| \`${e.resourceType}\` | \`${e.definition}\` | \`${e.nestedKey}\` | ${e.pass} | ${escapeCell(
          e.sdkDetail ?? '—'
        )} |`
      );
    }
    lines.push('');
  }

  const ambiguous = report.targets
    .flatMap((t) => t.shapeEntries)
    .filter((e) => e.bucket === 'ambiguous');
  if (ambiguous.length > 0) {
    lines.push('## Shape pass — ambiguous (non-blocking)');
    lines.push('');
    lines.push('| Resource type | CFn definition | Member |');
    lines.push('| --- | --- | --- |');
    for (const e of ambiguous) {
      lines.push(`| \`${e.resourceType}\` | \`${e.definition}\` | \`${e.nestedKey}\` |`);
    }
    lines.push('');
  }

  lines.push('## Audited targets');
  lines.push('');
  lines.push(
    '| Resource type | Provider | SDK client | Key style | Nested key paths | Delivered whole | Unmatched definitions |'
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const t of report.targets) {
    lines.push(
      `| \`${t.resourceType}\` | \`${t.providerFile}\` | \`${t.sdkClientPackage}\` | ` +
        `${t.keyStyle} | ${t.nestedKeyCount} | ${t.wholeDeliveredPaths.length} | ` +
        `${t.unmatchedDefinitions.length} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

export const defaultModelsDir = (sdkClientPackage: string): string =>
  resolve(repoRoot, 'node_modules', sdkClientPackage, 'dist-types/models');

export function loadReport(
  targetList: readonly NestedKeyTarget[] = NESTED_KEY_TARGETS,
  resolveModelsDir: (sdkClientPackage: string) => string = defaultModelsDir,
  providersDir: string = PROVIDERS_DIR,
  fixtureDir: string = FIXTURE_DIR
): NestedKeyCoverageReport {
  const sdkMembersByPackage = new Map<string, Set<string>>();
  const sdkInterfacesByPackage = new Map<string, Map<string, Map<string, SdkMemberType>>>();
  const literalsByFile = new Map<string, Set<string>>();
  const writtenByFile = new Map<string, ProviderWriteEvidence>();
  const handledByFile = new Map<string, Map<string, Set<string>>>();

  const importSourceCache = new Map<string, string | undefined>();
  const resolveImportSource = (specifier: string): string | undefined => {
    if (!specifier.startsWith('./')) return undefined;
    const base = specifier.slice(2).replace(/\.js$/, '');
    if (base.length === 0 || base.includes('/')) return undefined;
    const path = join(providersDir, `${base}.ts`);
    if (!importSourceCache.has(path)) {
      importSourceCache.set(path, existsSync(path) ? readFileSync(path, 'utf8') : undefined);
    }
    return importSourceCache.get(path);
  };

  const targets: TargetReport[] = [];
  for (const target of targetList) {
    const fixturePath = join(fixtureDir, fixtureFilename(target.resourceType));
    if (!existsSync(fixturePath)) {
      throw new Error(
        `missing CFn schema fixture for ${target.resourceType} — run ` +
          `\`node scripts/refresh-cfn-schemas.mjs ${target.resourceType}\``
      );
    }
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      nestedPropertyPaths?: Record<string, string[]>;
      definitionShapes?: Record<string, Record<string, string>>;
    };
    // The fixture refresher omits `nestedPropertyPaths` for a type with no nested names.
    if (!fixture.nestedPropertyPaths && target.minNestedKeys > 0) {
      throw new Error(
        `fixture for ${target.resourceType} has no nestedPropertyPaths capture — re-run ` +
          `\`node scripts/refresh-cfn-schemas.mjs ${target.resourceType}\` (the field was ` +
          'added by issue #1464)'
      );
    }
    if (!fixture.definitionShapes) {
      throw new Error(
        `fixture for ${target.resourceType} has no definitionShapes capture — re-run ` +
          `\`node scripts/refresh-cfn-schemas.mjs ${target.resourceType}\` (the field was ` +
          'added by issue #1378)'
      );
    }

    let sdkMembers = sdkMembersByPackage.get(target.sdkClientPackage);
    let sdkInterfaces = sdkInterfacesByPackage.get(target.sdkClientPackage);
    if (!sdkMembers || !sdkInterfaces) {
      const modelsDir = resolveModelsDir(target.sdkClientPackage);
      if (!existsSync(modelsDir)) {
        throw new Error(`missing SDK model typings dir: ${modelsDir}`);
      }
      sdkMembers = collectSdkMemberNames(modelsDir);
      if (sdkMembers.size < MIN_SDK_MEMBERS_PER_CLIENT) {
        throw new Error(
          `SDK member parse for ${target.sdkClientPackage} collapsed to ` +
            `${sdkMembers.size} names (< ${MIN_SDK_MEMBERS_PER_CLIENT}) — parser regression?`
        );
      }
      sdkInterfaces = collectSdkInterfaces(modelsDir);
      const interfaceMemberCount = [...sdkInterfaces.values()].reduce((n, m) => n + m.size, 0);
      if (interfaceMemberCount < MIN_SDK_MEMBERS_PER_CLIENT) {
        throw new Error(
          `SDK interface parse for ${target.sdkClientPackage} collapsed to ` +
            `${interfaceMemberCount} members (< ${MIN_SDK_MEMBERS_PER_CLIENT}) — parser regression?`
        );
      }
      sdkMembersByPackage.set(target.sdkClientPackage, sdkMembers);
      sdkInterfacesByPackage.set(target.sdkClientPackage, sdkInterfaces);
    }

    const providerPath = join(providersDir, target.providerFile);
    let literals = literalsByFile.get(target.providerFile);
    let written = writtenByFile.get(target.providerFile);
    let handled = handledByFile.get(target.providerFile);
    if (!literals || !written || !handled) {
      const source = [providerPath, ...companionFiles(providerPath)]
        .map((f) => rebaseRelativeImports(readFileSync(f, 'utf8'), f, dirname(providerPath)))
        .join('\n');
      literals = collectStringLiterals(source, target.providerFile);
      written = collectWriteEvidence(
        source,
        target.providerFile,
        REVERSE_MAP_FUNCTION_PREFIXES,
        resolveImportSource
      );
      handled = parseProviderSource(source, providerPath).handled;
      literalsByFile.set(target.providerFile, literals);
      writtenByFile.set(target.providerFile, written);
      handledByFile.set(target.providerFile, handled);
    }
    const handledTopLevel = handled.get(target.resourceType);
    if (!handledTopLevel || handledTopLevel.size === 0) {
      throw new Error(
        `${target.providerFile} declares no handledProperties for ${target.resourceType} — ` +
          'target table out of date?'
      );
    }

    if (target.minWriteScopes !== undefined) {
      const populatedScopes = [...written.scopes.values()].filter((s) => s.size > 0).length;
      if (populatedScopes < target.minWriteScopes) {
        throw new Error(
          `write-scope resolution for ${target.providerFile} collapsed to ` +
            `${populatedScopes} non-empty scopes (< ${target.minWriteScopes}) — ` +
            'parser regression?'
        );
      }
    }
    if (target.minHandoffPoints !== undefined) {
      const points = countExpandingHandoffPoints(written, sdkInterfaces);
      if (points < target.minHandoffPoints) {
        throw new Error(
          `whole-blob hand-off walk for ${target.providerFile} collapsed to ` +
            `${points} blob-carrying hand-off point(s) (< ${target.minHandoffPoints}) — ` +
            'parser regression?'
        );
      }
    }

    const nestedKeys = nestedKeyPathsForTarget(fixture, handledTopLevel);
    if (nestedKeys.length < target.minNestedKeys) {
      throw new Error(
        `${target.resourceType} yielded only ${nestedKeys.length} nested keys ` +
          `(< ${target.minNestedKeys}) — fixture capture or handledProperties regression?`
      );
    }

    const usedSegmentRenames = new Set<string>();
    const wholeDeliveredPaths = wholeDeliveredPathsFor(
      target,
      nestedKeys,
      sdkMembers,
      written,
      usedSegmentRenames
    );

    const shapeResult = classifyTargetShapes(
      target,
      fixture.definitionShapes,
      sdkInterfaces,
      literals,
      NESTED_KEY_ALLOW_LIST,
      { nestedKeys, paths: wholeDeliveredPaths }
    );

    targets.push({
      resourceType: target.resourceType,
      providerFile: target.providerFile,
      sdkClientPackage: target.sdkClientPackage,
      keyStyle: target.keyStyle,
      nestedKeyCount: nestedKeys.length,
      wholeDeliveredPaths: [...wholeDeliveredPaths].sort(),
      shapeEntries: shapeResult.entries,
      shapeCleanCount: shapeResult.cleanCount,
      unmatchedDefinitions: shapeResult.unmatchedDefinitions,
      usedSegmentRenames: [...usedSegmentRenames].sort(),
    });
  }
  return buildReport(targets);
}

const USAGE =
  'Usage: node scripts/gen-nested-key-coverage.ts [--check] [--providers-dir=<path>]\n' +
  '  --check               fail on a divergence instead of writing the matrix\n' +
  '  --providers-dir=<p>   TEST SEAM: audit a scratch copy of the providers tree\n' +
  '                        (requires --check; the writer path must only ever\n' +
  '                        render docs/_generated from src/)\n';

function main(argv: readonly string[] = process.argv.slice(2)): void {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return;
  }
  const unknown = argv.filter(
    (a) => a.startsWith('-') && a !== '--check' && !a.startsWith('--providers-dir=')
  );
  if (unknown.length > 0) {
    process.stderr.write(`Unknown flag(s): ${unknown.join(', ')}\n${USAGE}`);
    process.exit(1);
  }
  const stray = argv.filter((a) => !a.startsWith('-'));
  if (stray.length > 0) {
    process.stderr.write(`Unexpected argument(s): ${stray.join(', ')}\n${USAGE}`);
    process.exit(1);
  }
  const checkMode = argv.includes('--check');
  const dirFlag = argv.find((a) => a.startsWith('--providers-dir='));
  if (dirFlag !== undefined && !checkMode) {
    throw new Error('--providers-dir= is a --check-only test seam; refusing to write the matrix');
  }
  const report = loadReport(
    NESTED_KEY_TARGETS,
    defaultModelsDir,
    dirFlag ? resolve(dirFlag.slice('--providers-dir='.length)) : PROVIDERS_DIR
  );

  const stale = findStaleAllowListEntries(report);
  if (stale.length > 0) {
    process.stderr.write(
      'nested-key-coverage: FAIL — stale NESTED_KEY_ALLOW_LIST entr(ies) match no audited ' +
        'divergence. Remove them from scripts/gen-nested-key-coverage.ts:\n' +
        stale.map((k) => `  ${k}\n`).join('')
    );
    process.exit(1);
  }

  const staleRenames = findStaleSegmentRenames(report);
  if (staleRenames.length > 0) {
    process.stderr.write(
      'nested-key-coverage: FAIL — stale segmentRenames entr(ies) no longer resolve anything ' +
        'the un-renamed chain does not. Remove them from scripts/gen-nested-key-coverage.ts:\n' +
        staleRenames.map((k) => `  ${k}\n`).join('')
    );
    process.exit(1);
  }

  if (checkMode) {
    const divergences = findDivergences(report);
    if (divergences.length > 0) {
      process.stderr.write(
        'nested-key-coverage: FAIL — nested CFn->SDK shape divergence(s) detected.\n' +
          'These template members never reach AWS in the shape CFn declares: either a\n' +
          'bare CFn array the SDK models as a {Quantity, Items} wrapper (the CloudFront\n' +
          'idiom), or a member missing from the SDK interface a request carries for its\n' +
          'definition (the CachedMethods class). Add the re-shaping to the provider\n' +
          '(naming the CFn spelling), or add a NESTED_KEY_ALLOW_LIST entry with a\n' +
          'rationale in scripts/gen-nested-key-coverage.ts.\n\n'
      );
      for (const d of divergences) {
        const detail = d.detail ? ` (${d.detail})` : '';
        process.stderr.write(`  ${d.resourceType}: ${d.nestedKey} [${d.bucket}]${detail}\n`);
      }
      process.exit(1);
    }
    process.stderr.write(
      `nested-key-coverage: OK — shape pass 0 divergences across ` +
        `${report.summary.targetCount} targets (${report.summary.shapeClean} clean, ` +
        `${report.summary.shapeHandled} provider-handled` +
        (report.summary.shapeAllowListed > 0
          ? `, ${report.summary.shapeAllowListed} allow-listed`
          : '') +
        (report.summary.shapeAmbiguous > 0
          ? `, ${report.summary.shapeAmbiguous} ambiguous`
          : '') +
        `; ${report.summary.wholeDeliveredPathCount} of ${report.summary.nestedKeyCount} ` +
        'nested paths delivered whole).\n'
    );
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `nested-key-coverage: wrote nested-key-coverage.{json,md} — ` +
      `${report.summary.arrayVsWrapper} array-vs-wrapper, ` +
      `${report.summary.definitionMemberMissing} definition-member-missing.\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`nested-key-coverage: failed — ${message}\n`);
    process.exit(1);
  }
}
