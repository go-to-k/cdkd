import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DiscoveredRoute, ResolvedStage } from 'cdk-local/internal';
import { attachStageContext, buildHttpApiV2Event, buildStageMap } from 'cdk-local/internal';
import { describe, expect, it } from 'vite-plus/test';
import { createLocalStartApiCommand } from '../../../src/cli/commands/local-start-api.js';
import { readLocalStartApiSource } from './_local-start-api-source.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SRC_DIR = join(REPO_ROOT, 'src');

function stageDescription(): string {
  const cmd = createLocalStartApiCommand();
  const stage = cmd.options.find((option) => option.long === '--stage');
  if (!stage) throw new Error('start-api no longer declares --stage');
  return stage.description;
}

describe('local start-api --stage help matches what cdk-local does with v2 stages (#2524)', () => {
  function resolveRoute(
    template: Record<string, unknown>,
    stageOverride?: string,
    apiVersion: 'v1' | 'v2' = 'v2'
  ): DiscoveredRoute {
    const route: DiscoveredRoute = {
      method: 'GET',
      pathPattern: '/items',
      lambdaLogicalId: 'Handler',
      source: apiVersion === 'v2' ? 'http-api' : 'rest-v1',
      apiVersion,
      // v1 discovery would not seed '$default'; it is used so that 'prod' can only come from the
      // stage map.
      stage: '$default',
      apiLogicalId: apiVersion === 'v2' ? 'HttpApi' : 'RestApi',
      declaredAt: 'TestStack',
    };
    const stageMap: Map<string, ResolvedStage> = buildStageMap(
      template as never,
      stageOverride as never
    );
    attachStageContext([route], stageMap);
    return route;
  }

  function stageInV2Event(template: Record<string, unknown>, stageOverride?: string): unknown {
    const route = resolveRoute(template, stageOverride);
    const event = buildHttpApiV2Event(
      {
        method: 'GET',
        rawUrl: '/items',
        headers: { host: ['localhost'] },
        body: Buffer.alloc(0),
      },
      { route, pathParameters: {}, matchedPath: '/items' }
    );
    return (event['requestContext'] as Record<string, unknown>)['stage'];
  }

  const NAMED_V2_STAGE = {
    Resources: {
      HttpApi: { Type: 'AWS::ApiGatewayV2::Api', Properties: {} },
      ProdStage: {
        Type: 'AWS::ApiGatewayV2::Stage',
        Properties: { ApiId: { Ref: 'HttpApi' }, StageName: 'prod' },
      },
    },
  };

  const NO_V2_STAGE = {
    Resources: { HttpApi: { Type: 'AWS::ApiGatewayV2::Api', Properties: {} } },
  };

  it("a named v2 Stage IS surfaced through requestContext.stage — the help's old claim was false", () => {
    expect(stageInV2Event(NAMED_V2_STAGE)).toBe('prod');
  });

  it("$default is what a v2 API with NO templated Stage reports — the counter-case", () => {
    expect(stageInV2Event(NO_V2_STAGE)).toBe('$default');
  });

  it('--stage selects among several named v2 Stages', () => {
    const twoStages = {
      Resources: {
        HttpApi: { Type: 'AWS::ApiGatewayV2::Api', Properties: {} },
        ProdStage: {
          Type: 'AWS::ApiGatewayV2::Stage',
          Properties: { ApiId: { Ref: 'HttpApi' }, StageName: 'prod' },
        },
        StagingStage: {
          Type: 'AWS::ApiGatewayV2::Stage',
          Properties: { ApiId: { Ref: 'HttpApi' }, StageName: 'staging' },
        },
      },
    };
    expect(stageInV2Event(twoStages, 'staging')).toBe('staging');
  });

  it('drives event.stageVariables as well as requestContext.stage', () => {
    const withVars = {
      Resources: {
        HttpApi: { Type: 'AWS::ApiGatewayV2::Api', Properties: {} },
        ProdStage: {
          Type: 'AWS::ApiGatewayV2::Stage',
          Properties: {
            ApiId: { Ref: 'HttpApi' },
            StageName: 'prod',
            StageVariables: { tableName: 'prod-items' },
          },
        },
      },
    };
    expect(resolveRoute(withVars).stageVariables).toEqual({ tableName: 'prod-items' });
    expect(resolveRoute(NO_V2_STAGE).stageVariables).toBeNull();
  });

  it('threads the StageName for REST v1 too — the other half of "v1 and v2 alike"', () => {
    const restTemplate = {
      Resources: {
        RestApi: { Type: 'AWS::ApiGateway::RestApi', Properties: {} },
        ProdStage: {
          Type: 'AWS::ApiGateway::Stage',
          Properties: { RestApiId: { Ref: 'RestApi' }, StageName: 'prod' },
        },
      },
    };
    expect(resolveRoute(restTemplate, undefined, 'v1').stage).toBe('prod');
  });

  it('a --stage name matching no Stage leaves the route with stageVariables: null', () => {
    const route = resolveRoute(NAMED_V2_STAGE, 'staging');
    expect(route.stageVariables).toBeNull();
    expect(buildStageMap(NAMED_V2_STAGE as never, 'staging' as never).size).toBe(0);
  });

  it('the help string no longer makes the claim the code contradicts', () => {
    const description = stageDescription();
    expect(description).not.toContain('AWS-side limitation');
    expect(description).not.toMatch(/always '\$default'/);
    expect(description).toContain('requestContext.stage');
    expect(description).toContain('event.stageVariables');
    expect(description).toMatch(/HTTP API v2/);
    expect(description).toMatch(/stageVariables: null/);
  });
});

describe('local start-api ECR fallback log names the real constraint (#2536)', () => {
  const FORBIDDEN =
    /same[- ](?:acct|account)?[\s/,]*(?:and\s+)?(?:same[- ])?region|same[- ]region[-\s]*only/i;

  function srcFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...srcFiles(full));
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  }

  const ecrFiles = srcFiles(SRC_DIR).filter((file) => {
    const text = readFileSync(file, 'utf8');
    return text.includes('pullEcrImage') || text.includes('ecrRoleArn');
  });

  const ECR_CONTEXT = /\becr\b|pullEcrImage|\bpulls?\b/i;
  const NEGATION = /\b(?:NOT|no longer|neither|never)\b|used to/i;

  const NEGATION_REACH = 24;

  const offendsAt = (linesOfFile: readonly string[], index: number): boolean => {
    const line = linesOfFile[index] ?? '';
    const match = FORBIDDEN.exec(line);
    if (!match) return false;
    const governing = line.slice(Math.max(0, match.index - NEGATION_REACH), match.index);
    if (NEGATION.test(governing)) return false;
    const window = [linesOfFile[index - 1] ?? '', line, linesOfFile[index + 1] ?? ''].join('\n');
    return ECR_CONTEXT.test(window);
  };

  const offends = (line: string): boolean => offendsAt([line], 0);

  it('finds the ECR-touching files — floor, so an empty population cannot pass', () => {
    expect(ecrFiles.length).toBeGreaterThanOrEqual(6);
  });

  const claimLines = (source: string): string[] => {
    const fileLines = source.split('\n');
    return fileLines
      .map((text, index) => [index + 1, text, index] as const)
      .filter(([, , index]) => offendsAt(fileLines, index))
      .map(([line, text]) => `${line}: ${text.trim()}`);
  };

  /**
   * Backstop: any raw match in a scanned file fails, even a true statement or a negation; reword
   * the text without that shape.
   */
  const RAW_GLOBAL = new RegExp(FORBIDDEN.source, 'gi');
  const rawMatchCount = (file: string): number =>
    [...readFileSync(file, 'utf8').matchAll(RAW_GLOBAL)].length;

  it.each(ecrFiles.map((f) => [f.slice(REPO_ROOT.length + 1), f] as const))(
    '%s does not claim the ECR pull is same-region-only',
    (label, file) => {
      expect(
        claimLines(readFileSync(file, 'utf8')),
        `${label} claims a same-account/region limit on the ECR pull, but pullEcrImage builds its ` +
          "ECR client for the image URI's own region (issue #2536)."
      ).toEqual([]);
    }
  );

  it.each(ecrFiles.map((f) => [f.slice(REPO_ROOT.length + 1), f] as const))(
    '%s has no claim-shaped line at all',
    (label, file) => {
      expect(
        rawMatchCount(file),
        `${label} gained a line matching the same-region claim shape. Reword a true statement; ` +
          'fix a false claim. This backstop exists because the qualifiers around `offends()` are ' +
          'evadable and were measured evading (issue #2536, review round 2).'
      ).toBe(0);
    }
  );

  it('the fence catches BOTH shapes that were measured evading it', () => {
    const evasionOne = ' * The ECR pull is same-account/same-region only; a cross-region retry is not useful.';
    expect(offends(evasionOne)).toBe(true);
    const wrapped = [
      ' * Cross-account images are unsupported for the ECR pull:',
      ' * same-account, same-region images only.',
      ' */',
    ];
    expect(offendsAt(wrapped, 1)).toBe(true);
  });

  it('the fence can SEE the file it would most plausibly be blind to', () => {
    const puller = ecrFiles.find((f) => f.endsWith('/src/local/ecr-puller.ts'));
    expect(puller, 'ecr-puller.ts left the population — re-anchor this probe').toBeDefined();
    const source = readFileSync(puller as string, 'utf8');
    expect(claimLines(source)).toEqual([]);
    const claim = '// The ECR pull is same-account / same-region only.';
    const planted = source.replace('export async function pullEcrImage(', `${claim}\n$&`);
    expect(claimLines(planted).map((l) => l.replace(/^\d+: /, ''))).toEqual([claim]);
  });


  it.each([
    ['falling back to ECR pull (same-acct/region only)', 1],
    [' * the ECR pull is same-region only', 1],
    [' * same-region-only on the ECR path', 1],
    [' * same account and same region ECR pulls need no role', 1],
    [' * same acct/region ECR', 1],
    [" * the ECR client is built for the image URI's own region", 0],
    [' * NOT same-region-only: pullEcrImage authenticates against the URI region', 0],
    [' * 2. it is the same-region filter of the index-miss per-stack scan; and', 0],
    [' * across same-region stacks, but the partition / URL suffix can', 0],
  ])('the offence predicate discriminates (%#)', (line, expected) => {
    expect(offends(line as string) ? 1 : 0).toBe(expected as number);
  });

  it("start-api's fallback log points at the constraint that IS real here", () => {
    const source = readLocalStartApiSource();
    const line = source
      .split('\n')
      .find((l) => l.includes('falling back to ECR pull'));
    expect(line, 'the ECR-fallback log line moved — re-anchor this assertion').toBeDefined();
    expect(line).toContain('--ecr-role-arn');
    expect(createLocalStartApiCommand().options.map((o) => o.long)).not.toContain('--ecr-role-arn');
  });
});
