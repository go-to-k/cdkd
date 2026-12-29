/**
 * go-to-k/cdkd#9238, a recurrence of #1767: a read handed an AWS response object to the result as it
 * came, so the item counters and ARNs AWS computes were compared as if a template had set them.
 *
 * Derived from the registered providers: every SDK-typed object a type's `readCurrentState` reaches
 * and hands over whole, holding a member the type's CloudFormation schema lacks, is judged here. A
 * new one, or a new member on a `HANDED_OVER` one, fails until it is. An object already cast to a local
 * type, and a member whose name the schema uses elsewhere under the property, are not seen.
 */
import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript-v6';
import { beforeAll, describe, expect, it } from 'vite-plus/test';

/** Members a template cannot declare yet reach the result. None may move without a caller's change. */
const HANDED_OVER: Record<string, { members: string[]; why: string }> = {
  'cloudfront-distribution/read-state.ts#DistributionConfig via convertToCfnFormat': {
    members: [
      'CallerReference',
      'Certificate',
      'CertificateSource',
      'CustomHeaders',
      'IsIPV6Enabled',
    ],
    why: 'the converter drops or renames all but the two deprecated echoes of the certificate a caller sets',
  },
  'budgets-budget/read-state.ts#FilterExpression': {
    members: ['IdentityCenterAttributes', 'ProductAttributes'],
    why: 'filter operands a caller sets',
  },
  'eventbridge-rule-provider.ts#Targets via toCfnTargets': {
    members: ['PlacementStrategy', 'Tags'],
    why: 'ECS and Batch target settings a caller sets',
  },
  'glue/crawler.ts#Targets via pickDefined': { members: ['LineageTargets'], why: 'crawl targets a caller sets' },
  'glue/database.ts#db.FederatedDatabase': {
    members: ['ConnectionType'],
    why: 'the kind of connection a caller names at create',
  },
  'glue/table-read.ts#StorageDescriptor': {
    members: ['AdditionalLocations'],
    why: 'locations a caller sets',
  },
  'lambda-eventsource/read-state.ts#DestinationConfig': {
    members: ['OnSuccess'],
    why: 'a destination a caller sets',
  },
  'agentcore-runtime/read-state.ts#NetworkConfiguration via camelToPascalCaseKeys': {
    members: ['requireServiceS3Endpoint'],
    why: 'a caller sets it',
  },
  'agentcore-runtime/read-state.ts#AuthorizerConfiguration via camelToPascalCaseKeys': {
    members: ['advertisedScopeMapping'],
    why: 'a caller sets it',
  },
  'agentcore-runtime/read-state.ts#ProtocolConfiguration via camelToPascalCaseKeys': {
    members: ['serverProtocol'],
    why: 'a caller sets it, and the read folds it into the string a template declares',
  },
  'glue/crawler.ts#LineageConfiguration via pickDefined': {
    members: ['CrawlerLineageSettings'],
    why: 'a caller sets it',
  },
  'glue/job.ts#SourceControlDetails via pickDefined': {
    members: [
      'AuthStrategy',
      'AuthToken',
      'Branch',
      'Folder',
      'LastCommitId',
      'Owner',
      'Provider',
      'Repository',
    ],
    why: 'a caller sets it, or a sync with the repository that someone starts',
  },
  'wafv2/read-state.ts#Rules via toCfnRules': {
    members: [
      'AWSManagedRulesAISecurityRuleSet',
      'BedrockGuardrails',
      'Disable',
      'ProtectRequestAndResponse',
      'ProtectRequestOnly',
      'RoleArn',
    ],
    why: 'rule statements a caller sets',
  },
  'iam-instance-profile-provider.ts#Tags': {
    members: ['Key', 'Value'],
    why: "only cdkd's own rollback marker, and only for the rollback read that names it",
  },
  'iam-instance-profile-provider.ts#Tags via recreateMarkerTags': {
    members: ['Key', 'Value'],
    why: "only cdkd's own rollback marker, and only for the rollback read that names it",
  },
};

/** Why none of the members reach the result unnamed, and the objects it holds for. */
const PICKED: Record<string, string[]> = {
  'cast to a local shape whose members are read one by one': [
    'agentcore-runtime/read-state.ts#resp.protocolConfiguration',
    'budgets-budget/read-state.ts#budget',
    'docdb-subnet-group-provider.ts#this.getClient',
    'ecr/read-state.ts#this.getClient',
    'ecs/read-state.ts#this.getClient',
    'eventbridge-rule-provider.ts#this.eventBridgeClient.send',
    'kms/read-state.ts#this.getClient',
    'neptune/read-state.ts#this.getClient',
    'rds/subnet-group.ts#this.getClient',
    'ssm-parameter/read-state.ts#this.ssmClient.send',
    'stepfunctions/read-state.ts#this.getClient',
  ],
  'the converter names the members it copies': [
    'apigateway/read-state.ts#Integration via cfnMethodIntegration',
    'apigateway/read-state.ts#value',
    'emr-cluster/steps-readback.ts#items',
    'glue/connection.ts#conn.AuthenticationConfiguration via authenticationConfigurationAsCfn',
    'glue/table-read.ts#table.ViewDefinition via viewDefinitionAsCfn',
    's3-bucket/read-state-lists.ts#Filter via sdkNotifFilterToCfn',
    's3-bucket/read-state-lists.ts#c via metricsSdkToCfn',
    's3-bucket/read-state-lists.ts#c via analyticsSdkToCfn',
    's3-bucket/read-state-lists.ts#c via intelligentTieringSdkToCfn',
    's3-bucket/read-state-lists.ts#c via inventorySdkToCfn',
    's3-bucket/read-state-lists.ts#r.Filter',
    's3-bucket/read-state.ts#r.Filter',
    's3-directory-bucket/configurations.ts#rule.Filter',
  ],
  'the request of a list call': [
    'cloudwatch-anomaly-detector-provider.ts#input',
  ],
  'only the values this update sent are taken from it': [
    'docdb/read-state.ts#inst.PendingModifiedValues via overlayOwnPendingValues',
    'neptune/read-state.ts#cluster.PendingModifiedValues via overlayOwnPendingValues',
    'neptune/read-state.ts#inst.PendingModifiedValues via overlayOwnPendingValues',
    'rds/read-state.ts#cluster.PendingModifiedValues via overlayOwnPendingValues',
    'rds/read-state.ts#inst.PendingModifiedValues via overlayOwnPendingValues',
  ],
  'the trust store status is taken out': [
    'elbv2/read-state.ts#MutualAuthentication via withoutTrustStoreStatus',
  ],
  'the converter renames the description members and drops the VPC id': [
    'firehose/read-state.ts#AmazonOpenSearchServerlessDestinationConfiguration via mapNonS3DestinationToCfn',
    'firehose/read-state.ts#AmazonopensearchserviceDestinationConfiguration via mapNonS3DestinationToCfn',
    'firehose/read-state.ts#ElasticsearchDestinationConfiguration via mapNonS3DestinationToCfn',
    'firehose/read-state.ts#ExtendedS3DestinationConfiguration via mapExtendedS3DescriptionToCfn',
    'firehose/read-state.ts#HttpEndpointDestinationConfiguration via mapHttpEndpointDescriptionToCfn',
    'firehose/read-state.ts#IcebergDestinationConfiguration via mapIcebergDescriptionToCfn',
    'firehose/read-state.ts#RedshiftDestinationConfiguration via mapRedshiftDescriptionToCfn',
    'firehose/read-state.ts#SnowflakeDestinationConfiguration via mapSnowflakeDescriptionToCfn',
    'firehose/read-state.ts#SplunkDestinationConfiguration via mapNonS3DestinationToCfn',
  ],
  'checked for completeness only': [
    'lakeformation-data-lake-settings/settings-calls.ts#settings via lostMembers',
  ],
};

type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };

const ROOT = process.cwd();
const PROBE = resolve(ROOT, 'src/provisioning/verbatim-readback-probe.ts');
const PROBE_SOURCE = `
import type { TableDescription } from '@aws-sdk/client-dynamodb';
declare const table: TableDescription;
declare const registry: { register(type: string, provider: object): void };
class Probe {
  async readCurrentState(): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {};
    result['LocalSecondaryIndexes'] = table.LocalSecondaryIndexes;
    return { ...result, KeySchema: table.KeySchema };
  }
}
registry.register('AWS::DynamoDB::GlobalTable', new Probe());
`;

const types: string[] = [];
const withoutRead: string[] = [];
const withoutSchema: string[] = [];
const found = new Map<string, Set<string>>();

/** The member names the schema declares under a top-level property, or anywhere for another key. */
function schemaMembers(type: string): ((key: string | undefined) => Set<string>) | undefined {
  const file = resolve(ROOT, 'tests/fixtures/cfn-schemas', `${type.replace(/::/g, '-')}.json`);
  if (!existsSync(file)) return undefined;
  const schema = JSON.parse(readFileSync(file, 'utf8')) as {
    properties?: string[];
    nestedProperties?: Record<string, string[]>;
  };
  const nested = schema.nestedProperties ?? {};
  const folded = (names: string[]): Set<string> => new Set(names.map((name) => name.toLowerCase()));
  const all = folded([...(schema.properties ?? []), ...Object.values(nested).flat()]);
  return (key) => (key !== undefined && nested[key] ? folded(nested[key]) : all);
}

beforeAll(() => {
  const entry = resolve(ROOT, 'src/provisioning/register-providers.ts');
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(ROOT, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
  )!;
  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file === PROBE || fileExists.call(host, file);
  host.readFile = (file) => (file === PROBE ? PROBE_SOURCE : readFile.call(host, file));
  host.getSourceFile = (file, ...rest) =>
    file === PROBE
      ? ts.createSourceFile(file, PROBE_SOURCE, ts.ScriptTarget.ESNext, true)
      : getSourceFile.call(host, file, ...rest);
  const program = ts.createProgram([entry, PROBE], options, host);
  const checker = program.getTypeChecker();

  const real = (symbol: ts.Symbol | undefined): ts.Symbol | undefined =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const functionOf = (node: ts.Declaration): Fn | undefined => {
    const through = (symbol: ts.Symbol | undefined): Fn | undefined =>
      real(symbol)?.declarations?.map(functionOf).find(Boolean);
    if (ts.isShorthandPropertyAssignment(node)) {
      return through(checker.getShorthandAssignmentValueSymbol(node));
    }
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body) {
      return node as Fn;
    }
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertyAssignment(node)) &&
      node.initializer
    ) {
      const { initializer } = node;
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
        return initializer as Fn;
      }
      if (ts.isIdentifier(initializer) && !ts.isVariableDeclaration(node)) {
        return through(checker.getSymbolAtLocation(initializer));
      }
    }
    return undefined;
  };
  const unwrap = (node: ts.Expression): ts.Expression =>
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isSatisfiesExpression(node)
      ? unwrap(node.expression)
      : node;

  /** Every member name the SDK declares on the type, at any depth. */
  const sdkMembers = (of: ts.Type, seen = new Set<ts.Type>()): Set<string> => {
    const out = new Set<string>();
    const type = checker.getNonNullableType(of);
    if (seen.has(type)) return out;
    seen.add(type);
    const add = (inner: ts.Type): void => sdkMembers(inner, seen).forEach((name) => out.add(name));
    if (type.isUnion()) type.types.forEach(add);
    else if (checker.isArrayType(type) || checker.isTupleType(type)) {
      checker.getTypeArguments(type as ts.TypeReference).forEach(add);
    } else if (type.flags & ts.TypeFlags.Object && type.getCallSignatures().length === 0) {
      for (const property of type.getProperties()) {
        const file = property.declarations?.[0]?.getSourceFile().fileName;
        if (file === undefined || !/node_modules\/.*@(aws-sdk|smithy)\//.test(file)) continue;
        if (property.name === '$metadata' || property.name === '$unknown') continue;
        out.add(property.name);
        add(checker.getTypeOfSymbol(property));
      }
    }
    return out;
  };
  /** `unknown`, or a container of it: the member names are lost past this point. */
  const isLoose = (of: ts.Type, depth = 0): boolean => {
    const opaque = ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.TypeParameter;
    if (depth > 3) return false;
    if (of.flags & opaque) return true;
    const type = checker.getNonNullableType(of);
    if (type.flags & opaque) return true;
    if (type.isUnion()) return type.types.some((one) => isLoose(one, depth + 1));
    if (checker.isArrayType(type)) {
      return isLoose(checker.getTypeArguments(type as ts.TypeReference)[0]!, depth + 1);
    }
    const index = checker.getIndexInfoOfType(type, ts.IndexKind.String);
    return index !== undefined && isLoose(index.type, depth + 1);
  };
  const keyOf = (node: ts.Expression | ts.PropertyName): string | undefined => {
    if (ts.isIdentifier(node) && !ts.isExpressionStatement(node.parent)) {
      const type = checker.getTypeAtLocation(node);
      return ts.isPropertyAssignment(node.parent) || !type.isStringLiteral()
        ? node.text
        : type.value;
    }
    if (ts.isStringLiteralLike(node)) return node.text;
    const type = checker.getTypeAtLocation(node);
    return type.isStringLiteral() ? type.value : undefined;
  };
  const targetKey = (left: ts.Expression): string | undefined =>
    ts.isElementAccessExpression(left)
      ? keyOf(left.argumentExpression)
      : ts.isPropertyAccessExpression(left)
        ? left.name.text
        : undefined;
  const isAssignment = (node: ts.Node): node is ts.BinaryExpression =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  /** The key the value around `node` is stored under. */
  const keyAbove = (node: ts.Node): string | undefined => {
    for (let child = node, up = node.parent; up && !ts.isBlock(up); child = up, up = up.parent) {
      if (isAssignment(up) && up.right === child) return targetKey(up.left);
      if (ts.isPropertyAssignment(up) && up.initializer === child) return keyOf(up.name);
      if (ts.isFunctionLike(up)) return undefined;
    }
    return undefined;
  };

  const scan = (type: string, start: Fn): void => {
    const schema = schemaMembers(type);
    if (schema === undefined) {
      withoutSchema.push(type);
      return;
    }
    const check = (value: ts.Expression, key: string | undefined, via?: string): void => {
      const inner = unwrap(value);
      if (ts.isObjectLiteralExpression(inner) || ts.isArrayLiteralExpression(inner)) return;
      // An argument is judged with the function it goes to, not again for the cast around it.
      if (via !== undefined) passed.add(inner);
      else if (passed.has(inner)) return;
      const file = relative(resolve(ROOT, 'src/provisioning'), value.getSourceFile().fileName);
      if (file.startsWith('../')) return;
      const members = sdkMembers(checker.getTypeAtLocation(inner));
      if (members.has('$fault') || members.has('middlewareStack')) return;
      const declarable = schema(key);
      const extra = [...members].filter((name) => !declarable.has(name.toLowerCase()));
      if (extra.length === 0) return;
      const text = /[\w.]+/.exec(inner.getText().replace(/^await\s+/, ''))![0];
      const id = `${file.replace(/^providers\//, '')}#${key ?? text}${via ? ` via ${via}` : ''}`;
      const known = found.get(id) ?? new Set<string>();
      extra.forEach((name) => known.add(name));
      found.set(id, known);
    };
    const passed = new Set<ts.Node>();
    const seen = new Set<Fn>([start]);
    const queue = [start];
    for (let fn = queue.shift(); fn !== undefined; fn = queue.shift()) {
      const visit = (node: ts.Node): void => {
        if (ts.isTypeNode(node)) return;
        if (ts.isSwitchStatement(node)) {
          const { clauses } = node.caseBlock;
          const names = (clause: ts.CaseOrDefaultClause, wanted: (text: string) => boolean) =>
            ts.isCaseClause(clause) &&
            ts.isStringLiteral(clause.expression) &&
            wanted(clause.expression.text);
          if (clauses.some((clause) => names(clause, (text) => text.startsWith('AWS::')))) {
            let at = clauses.findIndex((clause) => names(clause, (text) => text === type));
            if (at < 0) at = clauses.findIndex(ts.isDefaultClause);
            for (; at >= 0 && at < clauses.length; at++) {
              clauses[at]!.statements.forEach(visit);
              if (clauses[at]!.statements.length > 0) break;
            }
            return;
          }
        }
        if (isAssignment(node) && targetKey(node.left) !== undefined) {
          check(node.right, targetKey(node.left));
        }
        if (ts.isPropertyAssignment(node)) check(node.initializer, keyOf(node.name));
        if (ts.isSpreadAssignment(node)) check(node.expression, undefined);
        if (ts.isAsExpression(node) && isLoose(checker.getTypeAtLocation(node))) {
          check(node.expression, keyAbove(node));
        }
        if (ts.isCallExpression(node)) {
          const signature = checker.getResolvedSignature(node);
          const isGuard = signature && checker.getTypePredicateOfSignature(signature) !== undefined;
          const parameters = isGuard ? [] : (signature?.parameters ?? []);
          const via = /[\w]+$/.exec(node.expression.getText())?.[0] ?? 'a call';
          node.arguments.forEach((argument, at) => {
            const parameter = parameters[Math.min(at, parameters.length - 1)];
            if (parameter && isLoose(checker.getTypeOfSymbolAtLocation(parameter, node))) {
              check(argument, keyAbove(node), via);
            }
          });
        }
        if (ts.isIdentifier(node)) {
          const symbol = real(
            ts.isShorthandPropertyAssignment(node.parent)
              ? checker.getShorthandAssignmentValueSymbol(node.parent)
              : checker.getSymbolAtLocation(node)
          );
          for (const declaration of symbol?.declarations ?? []) {
            if (declaration.getSourceFile().fileName.includes('node_modules')) continue;
            const next = functionOf(declaration);
            if (next && !seen.has(next)) {
              seen.add(next);
              queue.push(next);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(fn.body);
    }
  };

  const register = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'register' &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const type = node.arguments[0].text;
      const read = checker
        .getTypeAtLocation(node.arguments[1]!)
        .getProperty('readCurrentState')
        ?.declarations?.map(functionOf)
        .find(Boolean);
      if (read === undefined) withoutRead.push(type);
      else {
        types.push(type);
        scan(type, read);
      }
    }
    ts.forEachChild(node, register);
  };
  register(program.getSourceFile(entry)!);
  register(program.getSourceFile(PROBE)!);
}, 240_000);

describe('SDK objects a read hands over whole (#9238)', () => {
  it('covers every registered type that reads its live state', () => {
    expect(types.length).toBeGreaterThan(150);
    expect(withoutRead).toEqual(['AWS::CloudFormation::Stack']);
    expect(withoutSchema).toEqual([]);
  });

  it('sees a verbatim hand-over and the members AWS computes in it', () => {
    const id = 'verbatim-readback-probe.ts#LocalSecondaryIndexes';
    expect([...found.get(id)!].sort()).toEqual(['IndexArn', 'IndexSizeBytes', 'ItemCount']);
    expect(found.has('verbatim-readback-probe.ts#KeySchema')).toBe(false);
  });

  it('judges each one, and each member of those that reach the result', () => {
    const picked = Object.values(PICKED).flat();
    const seen = [...found].filter(([id]) => !id.startsWith('verbatim-readback-probe.ts'));
    const unjudged = seen
      .filter(([id]) => !picked.includes(id))
      .map(([id, members]) => [id, [...members].sort()]);
    expect(Object.fromEntries(unjudged)).toEqual(
      Object.fromEntries(Object.entries(HANDED_OVER).map(([id, row]) => [id, row.members]))
    );
    expect(picked.filter((id) => !found.has(id))).toEqual([]);
  });
});
