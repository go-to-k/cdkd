#!/usr/bin/env node

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubTree, githubBlob } from './github-links.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const REGISTER_FILE = join(REPO_ROOT, 'src/provisioning/register-providers.ts');
const ALLOWLIST_FILE = join(REPO_ROOT, '.claude/integ-coverage-allowlist.json');
const INTEG_DIR = join(REPO_ROOT, 'tests/integration');
const OUTPUT_JSON = join(REPO_ROOT, 'docs/_generated/integ-coverage.json');
const OUTPUT_MD = join(REPO_ROOT, 'docs/integ-coverage.md');

const CDK_MODULE_TO_AWS_SERVICE: Record<string, string> = {
  s3: 'S3',
  s3express: 'S3Express',
  s3vectors: 'S3Vectors',
  s3tables: 'S3Tables',
  lambda: 'Lambda',
  lambda_nodejs: 'Lambda',
  lambda_python: 'Lambda',
  apigateway: 'ApiGateway',
  apigatewayv2: 'ApiGatewayV2',
  apigatewayv2_authorizers: 'ApiGatewayV2',
  apigatewayv2_integrations: 'ApiGatewayV2',
  dynamodb: 'DynamoDB',
  iam: 'IAM',
  sqs: 'SQS',
  sns: 'SNS',
  sns_subscriptions: 'SNS',
  kms: 'KMS',
  ec2: 'EC2',
  cloudfront: 'CloudFront',
  cloudfront_origins: 'CloudFront',
  cloudwatch: 'CloudWatch',
  cloudwatch_actions: 'CloudWatch',
  logs: 'Logs',
  logs_destinations: 'Logs',
  cloudtrail: 'CloudTrail',
  cognito: 'Cognito',
  appsync: 'AppSync',
  events: 'Events',
  events_targets: 'Events',
  efs: 'EFS',
  ecr: 'ECR',
  ecr_assets: 'ECR',
  ecs: 'ECS',
  ecs_patterns: 'ECS',
  elbv2: 'ElasticLoadBalancingV2',
  elasticloadbalancingv2: 'ElasticLoadBalancingV2',
  elbv2_targets: 'ElasticLoadBalancingV2',
  elasticache: 'ElastiCache',
  gamelift: 'GameLift',
  glue: 'Glue',
  kinesis: 'Kinesis',
  kinesisfirehose: 'KinesisFirehose',
  firehose: 'KinesisFirehose',
  neptune: 'Neptune',
  docdb: 'DocDB',
  rds: 'RDS',
  route53: 'Route53',
  route53_targets: 'Route53',
  secretsmanager: 'SecretsManager',
  servicediscovery: 'ServiceDiscovery',
  ses: 'SES',
  ssm: 'SSM',
  stepfunctions: 'StepFunctions',
  stepfunctions_tasks: 'StepFunctions',
  sfn: 'StepFunctions',
  sfn_tasks: 'StepFunctions',
  wafv2: 'WAFv2',
  bedrock: 'Bedrock',
  bedrockagentcore: 'BedrockAgentCore',
  autoscaling: 'AutoScaling',
  applicationautoscaling: 'ApplicationAutoScaling',
  codebuild: 'CodeBuild',
};

const CDK_L2_TO_L1: Record<string, string[]> = {
  's3.Bucket': ['AWS::S3::Bucket'],
  's3.BucketPolicy': ['AWS::S3::BucketPolicy'],
  's3express.DirectoryBucket': ['AWS::S3Express::DirectoryBucket'],

  'lambda.Function': ['AWS::Lambda::Function'],
  'lambda.DockerImageFunction': ['AWS::Lambda::Function'],
  'lambda_nodejs.NodejsFunction': ['AWS::Lambda::Function'],
  'lambda_python.PythonFunction': ['AWS::Lambda::Function'],
  'lambda.LayerVersion': ['AWS::Lambda::LayerVersion'],
  'lambda.FunctionUrl': ['AWS::Lambda::Url'],
  'lambda.EventSourceMapping': ['AWS::Lambda::EventSourceMapping'],
  'lambda.Permission': ['AWS::Lambda::Permission'],

  'dynamodb.Table': ['AWS::DynamoDB::Table'],
  'dynamodb.TableV2': ['AWS::DynamoDB::GlobalTable'],

  'iam.Role': ['AWS::IAM::Role'],
  'iam.User': ['AWS::IAM::User'],
  'iam.Group': ['AWS::IAM::Group'],
  'iam.Policy': ['AWS::IAM::Policy'],
  'iam.InstanceProfile': ['AWS::IAM::InstanceProfile'],

  'sqs.Queue': ['AWS::SQS::Queue'],
  'sqs.QueuePolicy': ['AWS::SQS::QueuePolicy'],
  'sns.Topic': ['AWS::SNS::Topic'],
  'sns.Subscription': ['AWS::SNS::Subscription'],
  'sns.TopicPolicy': ['AWS::SNS::TopicPolicy'],

  'kms.Key': ['AWS::KMS::Key'],
  'kms.Alias': ['AWS::KMS::Alias'],

  'ec2.Vpc': [
    'AWS::EC2::VPC',
    'AWS::EC2::Subnet',
    'AWS::EC2::InternetGateway',
    'AWS::EC2::VPCGatewayAttachment',
    'AWS::EC2::RouteTable',
    'AWS::EC2::Route',
    'AWS::EC2::SubnetRouteTableAssociation',
    'AWS::EC2::NatGateway',
  ],
  'ec2.SecurityGroup': ['AWS::EC2::SecurityGroup'],
  'ec2.Instance': ['AWS::EC2::Instance'],
  'ec2.NetworkAcl': ['AWS::EC2::NetworkAcl'],

  'ecs.Cluster': ['AWS::ECS::Cluster'],
  'ecs.FargateService': ['AWS::ECS::Service'],
  'ecs.Ec2Service': ['AWS::ECS::Service'],
  'ecs.FargateTaskDefinition': ['AWS::ECS::TaskDefinition'],
  'ecs.Ec2TaskDefinition': ['AWS::ECS::TaskDefinition'],
  'ecs.TaskDefinition': ['AWS::ECS::TaskDefinition'],
  'ecs_patterns.ApplicationLoadBalancedFargateService': [
    'AWS::ECS::Service',
    'AWS::ECS::TaskDefinition',
    'AWS::ECS::Cluster',
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    'AWS::ElasticLoadBalancingV2::Listener',
    'AWS::ElasticLoadBalancingV2::TargetGroup',
  ],

  'efs.FileSystem': ['AWS::EFS::FileSystem', 'AWS::EFS::MountTarget'],
  'efs.AccessPoint': ['AWS::EFS::AccessPoint'],
  'ecr.Repository': ['AWS::ECR::Repository'],
  'ecr_assets.DockerImageAsset': ['AWS::ECR::Repository'],

  'cloudfront.Distribution': ['AWS::CloudFront::Distribution'],
  'cloudfront.CloudFrontWebDistribution': ['AWS::CloudFront::Distribution'],
  'cloudfront.OriginAccessIdentity': ['AWS::CloudFront::CloudFrontOriginAccessIdentity'],

  'events.Rule': ['AWS::Events::Rule'],
  'events.EventBus': ['AWS::Events::EventBus'],

  'apigateway.Method': ['AWS::ApiGateway::Method'],
  'apigateway.Resource': ['AWS::ApiGateway::Resource'],
  'apigateway.Stage': ['AWS::ApiGateway::Stage'],
  'apigateway.Authorizer': ['AWS::ApiGateway::Authorizer'],
  'apigateway.RequestAuthorizer': ['AWS::ApiGateway::Authorizer'],
  'apigateway.TokenAuthorizer': ['AWS::ApiGateway::Authorizer'],
  'apigateway.Deployment': ['AWS::ApiGateway::Deployment'],

  'apigatewayv2.HttpApi': [
    'AWS::ApiGatewayV2::Api',
    'AWS::ApiGatewayV2::Stage',
    'AWS::ApiGatewayV2::Route',
    'AWS::ApiGatewayV2::Integration',
  ],
  'apigatewayv2.WebSocketApi': ['AWS::ApiGatewayV2::Api'],
  'apigatewayv2.HttpStage': ['AWS::ApiGatewayV2::Stage'],
  'apigatewayv2.WebSocketStage': ['AWS::ApiGatewayV2::Stage'],

  'cognito.UserPool': ['AWS::Cognito::UserPool'],

  // L2 keys use the resolved module name (`certificatemanager`), not the import alias (`acm`).
  'certificatemanager.Certificate': ['AWS::CertificateManager::Certificate'],
  'certificatemanager.DnsValidatedCertificate': ['AWS::CertificateManager::Certificate'],

  'route53.HostedZone': ['AWS::Route53::HostedZone'],
  'route53.PrivateHostedZone': ['AWS::Route53::HostedZone'],
  'route53.PublicHostedZone': ['AWS::Route53::HostedZone'],
  'route53.ARecord': ['AWS::Route53::RecordSet'],
  'route53.CnameRecord': ['AWS::Route53::RecordSet'],
  'route53.AaaaRecord': ['AWS::Route53::RecordSet'],
  'route53.RecordSet': ['AWS::Route53::RecordSet'],
  'route53.TxtRecord': ['AWS::Route53::RecordSet'],

  'secretsmanager.Secret': ['AWS::SecretsManager::Secret'],
  'ssm.StringParameter': ['AWS::SSM::Parameter'],
  'ssm.StringListParameter': ['AWS::SSM::Parameter'],
  'logs.LogGroup': ['AWS::Logs::LogGroup'],

  'cloudwatch.Alarm': ['AWS::CloudWatch::Alarm'],
  'cloudwatch.MathExpression': [],

  'appsync.GraphqlApi': ['AWS::AppSync::GraphQLApi'],

  'kinesis.Stream': ['AWS::Kinesis::Stream'],

  'cloudtrail.Trail': ['AWS::CloudTrail::Trail'],

  'codebuild.Project': ['AWS::CodeBuild::Project'],
  'codebuild.PipelineProject': ['AWS::CodeBuild::Project'],

  'rds.DatabaseCluster': [
    'AWS::RDS::DBCluster',
    'AWS::RDS::DBInstance',
    'AWS::RDS::DBSubnetGroup',
  ],
  'rds.DatabaseInstance': ['AWS::RDS::DBInstance', 'AWS::RDS::DBSubnetGroup'],
  'rds.SubnetGroup': ['AWS::RDS::DBSubnetGroup'],
  'rds.ServerlessCluster': [
    'AWS::RDS::DBCluster',
    'AWS::RDS::DBSubnetGroup',
  ],
  'docdb.DatabaseCluster': [
    'AWS::DocDB::DBCluster',
    'AWS::DocDB::DBInstance',
    'AWS::DocDB::DBSubnetGroup',
  ],
  'neptune.DatabaseCluster': [
    'AWS::Neptune::DBCluster',
    'AWS::Neptune::DBInstance',
    'AWS::Neptune::DBSubnetGroup',
  ],

  'elasticache.CfnSubnetGroup': ['AWS::ElastiCache::SubnetGroup'],
  'elasticache.CfnCacheCluster': ['AWS::ElastiCache::CacheCluster'],

  'elbv2.ApplicationLoadBalancer': ['AWS::ElasticLoadBalancingV2::LoadBalancer'],
  'elbv2.NetworkLoadBalancer': ['AWS::ElasticLoadBalancingV2::LoadBalancer'],
  'elbv2.ApplicationListener': ['AWS::ElasticLoadBalancingV2::Listener'],
  'elbv2.NetworkListener': ['AWS::ElasticLoadBalancingV2::Listener'],
  'elbv2.ApplicationTargetGroup': ['AWS::ElasticLoadBalancingV2::TargetGroup'],
  'elbv2.NetworkTargetGroup': ['AWS::ElasticLoadBalancingV2::TargetGroup'],
  'elasticloadbalancingv2.ApplicationLoadBalancer': ['AWS::ElasticLoadBalancingV2::LoadBalancer'],

  'stepfunctions.StateMachine': ['AWS::StepFunctions::StateMachine'],
  'sfn.StateMachine': ['AWS::StepFunctions::StateMachine'],

  'servicediscovery.PrivateDnsNamespace': ['AWS::ServiceDiscovery::PrivateDnsNamespace'],
  'servicediscovery.Service': ['AWS::ServiceDiscovery::Service'],

  'autoscaling.AutoScalingGroup': ['AWS::AutoScaling::AutoScalingGroup'],
};

interface CoverageEntry {
  resourceType: string;
  integs: string[];
  signals: Record<string, ('literal' | 'l1' | 'l2')[]>;
}

interface AllowListEntry {
  resourceType: string;
  rationale: string;
}

interface CoverageReport {
  // No timestamp field: it would make every regeneration differ and fail CI's stale-copy check.
  registeredTypes: string[];
  covered: CoverageEntry[];
  orphans: string[];
  allowListed: AllowListEntry[];
  unknownTypesInIntegs: string[];
}

export function parseRegisteredTypes(content: string): string[] {
  const re = /registry\.register\(\s*['"](AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)['"]/g;
  const types = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    types.add(m[1]);
  }
  return Array.from(types).sort();
}

/** A whitespace-only rationale does not exempt a type; this parsing rule must match the hook's. */
export function parseAllowNoIntegRationalesContent(jsonStr: string): Map<string, string> {
  const out = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (key.startsWith('$')) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    out.set(key, trimmed);
  }
  return out;
}

export function parseAllowNoIntegRationales(): Map<string, string> {
  if (!existsSync(ALLOWLIST_FILE)) return new Map();
  let content: string;
  try {
    content = readFileSync(ALLOWLIST_FILE, 'utf8');
  } catch (e) {
    process.stderr.write(
      `integ-coverage: failed to read ${ALLOWLIST_FILE}: ${(e as Error).message}\n`
    );
    return new Map();
  }
  return parseAllowNoIntegRationalesContent(content);
}

export function listFixtures(integDir: string = INTEG_DIR): string[] {
  if (!existsSync(integDir)) return [];
  return readdirSync(integDir)
    .filter((name) => {
      if (name.startsWith('.')) return false;
      const full = join(integDir, name);
      try {
        return statSync(full).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

function listLibAndBinFiles(fixtureDir: string): string[] {
  const out: string[] = [];
  for (const sub of ['lib', 'bin']) {
    const dir = join(fixtureDir, sub);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.ts')) continue;
      const full = join(dir, entry);
      if (statSync(full).isFile()) out.push(full);
    }
  }
  return out;
}

export interface ImportAlias {
  alias: string;
  module: string;
}

export function parseImportAliases(content: string): ImportAlias[] {
  const out: ImportAlias[] = [];
  const re1 = /import\s+\*\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+from\s+['"]aws-cdk-lib\/aws-([a-zA-Z0-9_-]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re1.exec(content)) !== null) {
    out.push({ alias: m[1], module: m[2].replace(/-/g, '_') });
  }
  const re2 = /aws_([a-zA-Z0-9_]+)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
  while ((m = re2.exec(content)) !== null) {
    out.push({ alias: m[2], module: m[1] });
  }
  return out;
}

export function scanL1Types(
  content: string,
  aliases: ImportAlias[]
): Map<string, 'l1'> {
  const aliasToService = new Map<string, string>();
  for (const { alias, module } of aliases) {
    const svc = CDK_MODULE_TO_AWS_SERVICE[module];
    if (svc) aliasToService.set(alias, svc);
  }
  if (aliasToService.size === 0) return new Map();

  const out = new Map<string, 'l1'>();
  const aliasUnion = Array.from(aliasToService.keys()).map(escapeRegex).join('|');
  if (!aliasUnion) return out;
  const re = new RegExp(
    `new\\s+(${aliasUnion})\\.Cfn([A-Z][A-Za-z0-9]*)\\s*\\(`,
    'g'
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const svc = aliasToService.get(m[1]);
    if (!svc) continue;
    out.set(`AWS::${svc}::${m[2]}`, 'l1');
  }
  return out;
}

export function scanL2Types(
  content: string,
  aliases: ImportAlias[]
): Map<string, 'l2'> {
  const aliasToModule = new Map<string, string>();
  for (const { alias, module } of aliases) {
    aliasToModule.set(alias, module);
  }
  if (aliasToModule.size === 0) return new Map();

  const out = new Map<string, 'l2'>();
  const aliasUnion = Array.from(aliasToModule.keys()).map(escapeRegex).join('|');
  if (!aliasUnion) return out;
  const re = new RegExp(`new\\s+(${aliasUnion})\\.([A-Z][A-Za-z0-9]*)\\s*\\(`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const module = aliasToModule.get(m[1]);
    if (!module) continue;
    const key = `${module}.${m[2]}`;
    const types = CDK_L2_TO_L1[key];
    if (!types) continue;
    for (const t of types) {
      if (!out.has(t)) out.set(t, 'l2');
    }
  }
  return out;
}

/** Matches comments on purpose: a `// covers: AWS::X::Y` comment counts as coverage. */
export function scanLiteralTypes(content: string): Map<string, 'literal'> {
  const out = new Map<string, 'literal'>();
  const re = /\bAWS::([A-Za-z0-9]+)::([A-Za-z0-9]+)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    out.set(`AWS::${m[1]}::${m[2]}`, 'literal');
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildReport(): CoverageReport {
  const registerSrc = readFileSync(REGISTER_FILE, 'utf8');
  const registeredTypes = parseRegisteredTypes(registerSrc);
  const registeredSet = new Set(registeredTypes);
  const allowList = parseAllowNoIntegRationales();

  const matrix = new Map<string, Map<string, Set<'l1' | 'l2' | 'literal'>>>();
  for (const t of registeredTypes) matrix.set(t, new Map());
  const unknownTypes = new Set<string>();

  for (const fixture of listFixtures()) {
    const fixtureDir = join(INTEG_DIR, fixture);
    const files = listLibAndBinFiles(fixtureDir);
    if (files.length === 0) continue;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const aliases = parseImportAliases(content);
      const seen = new Map<string, Set<'l1' | 'l2' | 'literal'>>();
      const recordHits = (
        hits: Map<string, 'l1' | 'l2' | 'literal'>
      ): void => {
        for (const [type, kind] of hits) {
          if (!seen.has(type)) seen.set(type, new Set());
          seen.get(type)!.add(kind);
        }
      };
      recordHits(scanL1Types(content, aliases));
      recordHits(scanL2Types(content, aliases));
      recordHits(scanLiteralTypes(content));

      for (const [type, kinds] of seen) {
        if (!registeredSet.has(type)) {
          unknownTypes.add(type);
          continue;
        }
        const perFixture = matrix.get(type)!;
        if (!perFixture.has(fixture)) perFixture.set(fixture, new Set());
        for (const k of kinds) perFixture.get(fixture)!.add(k);
      }
    }
  }

  const covered: CoverageEntry[] = [];
  const orphans: string[] = [];
  const allowListed: AllowListEntry[] = [];
  for (const type of registeredTypes) {
    const perFixture = matrix.get(type)!;
    if (perFixture.size === 0) {
      const rationale = allowList.get(type);
      if (rationale !== undefined) {
        allowListed.push({ resourceType: type, rationale });
      } else {
        orphans.push(type);
      }
      continue;
    }
    const integs = Array.from(perFixture.keys()).sort();
    const signals: Record<string, ('literal' | 'l1' | 'l2')[]> = {};
    for (const integ of integs) {
      signals[integ] = Array.from(perFixture.get(integ)!).sort();
    }
    covered.push({ resourceType: type, integs, signals });
  }

  return {
    registeredTypes,
    covered,
    orphans,
    allowListed,
    unknownTypesInIntegs: Array.from(unknownTypes).sort(),
  };
}

function renderMarkdown(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "Integration test coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# Integration Test Coverage Matrix');
  lines.push('');
  lines.push(
    '<!-- AUTO-GENERATED by scripts/build-integ-coverage-matrix.ts. Do not hand-edit. -->'
  );
  lines.push('');
  lines.push('Run `vp run integ-coverage` to regenerate.');
  lines.push('');
  lines.push(
    `**${report.covered.length} / ${report.registeredTypes.length} registered SDK Providers** have at least one integ fixture exercising them. ${report.allowListed.length} are explicitly allow-listed (registered without an integ, with a rationale comment on the register line). ${report.orphans.length} are orphans — registered with neither an integ nor an allow-list rationale.`
  );
  lines.push('');
  lines.push('## How this is computed');
  lines.push('');
  lines.push(
    'For each fixture under `tests/integration/<name>/`, the script scans `lib/*.ts` and `bin/*.ts` for three signals against the resource types registered in [src/provisioning/register-providers.ts](' +
      githubBlob('src/provisioning/register-providers.ts') +
      '):'
  );
  lines.push('');
  lines.push(
    '- **literal** — a `\'AWS::Service::Type\'` string anywhere in the file (covers `CfnResource` usage and `addPropertyOverride` shapes).'
  );
  lines.push(
    '- **l1** — a `new <ns>.Cfn<TypeName>(` call resolved via the `aws-cdk-lib/aws-<module>` import alias.'
  );
  lines.push(
    '- **l2** — a `new <ns>.<Construct>(` call against the curated L2 -> L1 lookup table inside the script.'
  );
  lines.push('');
  lines.push(
    'L2 detection is a hand-curated lower bound — a missed L2 wrapper produces a false-negative ("type appears uncovered"). When you add a fixture that uses an L2 the matrix does not see, extend `CDK_L2_TO_L1` in [scripts/build-integ-coverage-matrix.ts](' +
      githubBlob('scripts/build-integ-coverage-matrix.ts') +
      ').'
  );
  lines.push('');
  if (report.orphans.length > 0) {
    lines.push(`## Orphan providers (${report.orphans.length})`);
    lines.push('');
    lines.push(
      'These SDK Providers are registered but have NO integ fixture exercising them and NO `// allow-no-integ:` rationale. Each is a real-AWS verification gap — a refactor that breaks one will not surface in any existing integ run. Either back the type with a fixture (literal type id, `Cfn<Type>(` L1, or extend the L2 lookup table) or add a rationale comment on the register line.'
    );
    lines.push('');
    lines.push('| Resource Type |');
    lines.push('|---|');
    for (const t of report.orphans) {
      lines.push(`| \`${t}\` |`);
    }
    lines.push('');
  } else {
    lines.push('## Orphan providers');
    lines.push('');
    lines.push(
      '_None._ Every registered SDK Provider has at least one integ fixture or an explicit `// allow-no-integ:` rationale.'
    );
    lines.push('');
  }

  if (report.allowListed.length > 0) {
    lines.push(`## Allow-listed providers (${report.allowListed.length})`);
    lines.push('');
    lines.push(
      'Registered without an integ fixture, with an explicit `// allow-no-integ: <rationale>` comment on the register line in [src/provisioning/register-providers.ts](' +
        githubBlob('src/provisioning/register-providers.ts') +
        '). The hook accepts these — but each is a deliberate verification gap and should be revisited if a real-AWS bug surfaces against the type.'
    );
    lines.push('');
    lines.push('| Resource Type | Rationale |');
    lines.push('|---|---|');
    for (const e of report.allowListed) {
      lines.push(`| \`${e.resourceType}\` | ${escapeCell(e.rationale)} |`);
    }
    lines.push('');
  }

  lines.push(`## Covered providers (${report.covered.length})`);
  lines.push('');
  lines.push('| Resource Type | Integ Fixture(s) |');
  lines.push('|---|---|');
  for (const entry of report.covered) {
    const fixtures = entry.integs
      .map((f) => {
        const sig = entry.signals[f].join(',');
        return `[\`${f}\`](${githubTree(`tests/integration/${f}/`)}) (${sig})`;
      })
      .join('<br>');
    lines.push(`| \`${entry.resourceType}\` | ${fixtures} |`);
  }
  lines.push('');

  if (report.unknownTypesInIntegs.length > 0) {
    lines.push(
      `## Resource types referenced in integs without an SDK Provider (${report.unknownTypesInIntegs.length})`
    );
    lines.push('');
    lines.push(
      'These resource types appear in integ fixtures but no SDK Provider is registered for them — they fall through to the Cloud Control API fallback. Listed here for visibility; not actionable on its own.'
    );
    lines.push('');
    for (const t of report.unknownTypesInIntegs) {
      lines.push(`- \`${t}\``);
    }
    lines.push('');
  }

  return lines.join('\n');
}

const isMainModule = (): boolean => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === __filename;
};

function main(): void {
  const report = buildReport();
  mkdirSync(dirname(OUTPUT_JSON), { recursive: true });
  writeFileSync(OUTPUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(OUTPUT_MD, renderMarkdown(report), 'utf8');
  const covered = report.covered.length;
  const total = report.registeredTypes.length;
  const orphans = report.orphans.length;
  const allow = report.allowListed.length;
  process.stderr.write(
    `integ-coverage: wrote ${basename(OUTPUT_MD)} and ${basename(OUTPUT_JSON)} — ${covered}/${total} covered, ${allow} allow-listed, ${orphans} orphan(s)\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(
      `integ-coverage: failed — ${(err as Error).message}\n`
    );
    process.exit(1);
  }
}
