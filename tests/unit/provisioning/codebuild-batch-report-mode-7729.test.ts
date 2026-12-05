/**
 * go-to-k/cdkd#7729: CodeBuild refuses `BuildBatchConfig.BatchReportMode`
 * unless the primary source reports build status ("Cannot override batch
 * report mode when 'Report build statuses to source provider ...' is not
 * selected"). CloudFormation drops it instead. A CFn A/B (us-east-1) read
 * `batchReportMode` back only on a GITHUB source with `ReportBuildStatus:
 * true`, on create and update, and not on NO_SOURCE, CODEPIPELINE, or GITHUB
 * with it false or absent. So cdkd sends it on that one shape, and drift does
 * not report the dropped member.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-codebuild', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-codebuild')>(
    '@aws-sdk/client-codebuild'
  );
  return {
    ...actual,
    CodeBuildClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  CreateProjectCommand,
  UpdateProjectCommand,
} from '@aws-sdk/client-codebuild';
import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TYPE = 'AWS::CodeBuild::Project';
const PROJECT = 'p7729';
const GITHUB = { Type: 'GITHUB', Location: 'https://github.com/o/r' };

/** Every source shape the CFn A/B measured, and whether CFn kept the mode. */
const SOURCES: ReadonlyArray<readonly [string, Record<string, unknown> | undefined, boolean]> = [
  ['GITHUB, ReportBuildStatus true', { ...GITHUB, ReportBuildStatus: true }, true],
  ['GITHUB, ReportBuildStatus "true" (string)', { ...GITHUB, ReportBuildStatus: 'true' }, true],
  ['GITHUB, ReportBuildStatus false', { ...GITHUB, ReportBuildStatus: false }, false],
  ['GITHUB, ReportBuildStatus "false" (string)', { ...GITHUB, ReportBuildStatus: 'false' }, false],
  ['GITHUB, ReportBuildStatus absent', { ...GITHUB }, false],
  ['NO_SOURCE (the issue)', { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' }, false],
  ['CODEPIPELINE', { Type: 'CODEPIPELINE' }, false],
  ['no Source block', undefined, false],
];

const batch = (mode: string): Record<string, unknown> => ({
  ServiceRole: 'arn:aws:iam::0:role/batch',
  CombineArtifacts: true,
  TimeoutInMins: 120,
  BatchReportMode: mode,
  Restrictions: { MaximumBuildsAllowed: 10 },
});

function props(
  source: Record<string, unknown> | undefined,
  mode = 'REPORT_AGGREGATED_BATCH'
): Record<string, unknown> {
  return {
    Name: PROJECT,
    ...(source !== undefined && { Source: source }),
    Environment: {
      Type: 'LINUX_CONTAINER',
      ComputeType: 'BUILD_GENERAL1_SMALL',
      Image: 'aws/codebuild/standard:7.0',
    },
    ServiceRole: 'arn:aws:iam::0:role/build',
    Artifacts: { Type: 'NO_ARTIFACTS' },
    BuildBatchConfig: batch(mode),
  };
}

function sentInput(command: unknown): Record<string, unknown> {
  const call = mockSend.mock.calls.find(([c]) => c instanceof (command as typeof CreateProjectCommand));
  expect(call, 'the project call was sent').toBeDefined();
  return (call![0] as { input: Record<string, unknown> }).input;
}

describe('CodeBuild BuildBatchConfig.BatchReportMode (go-to-k/cdkd#7729)', () => {
  let provider: CodeBuildProvider;

  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({
      project: { name: PROJECT, arn: `arn:aws:codebuild:us-east-1:0:project/${PROJECT}` },
    });
    provider = new CodeBuildProvider();
  });

  for (const [label, source, kept] of SOURCES) {
    it(`create, ${label}: BatchReportMode ${kept ? 'sent' : 'omitted'}, siblings sent`, async () => {
      await provider.create('P', TYPE, props(source));
      const bbc = sentInput(CreateProjectCommand)['buildBatchConfig'] as Record<string, unknown>;
      expect(bbc['batchReportMode']).toBe(kept ? 'REPORT_AGGREGATED_BATCH' : undefined);
      // Only the mode is dropped: the rest of the block still goes out.
      expect(bbc).toMatchObject({
        serviceRole: 'arn:aws:iam::0:role/batch',
        combineArtifacts: true,
        timeoutInMins: 120,
        restrictions: { maximumBuildsAllowed: 10 },
      });
    });

    it(`update, ${label}: a changed BatchReportMode is ${kept ? 'sent' : 'omitted'}`, async () => {
      await provider.update(
        'P',
        PROJECT,
        TYPE,
        props(source, 'REPORT_INDIVIDUAL_BUILDS'),
        props(source, 'REPORT_AGGREGATED_BATCH')
      );
      const bbc = sentInput(UpdateProjectCommand)['buildBatchConfig'] as Record<string, unknown>;
      expect(bbc['batchReportMode']).toBe(kept ? 'REPORT_INDIVIDUAL_BUILDS' : undefined);
      expect(bbc['timeoutInMins']).toBe(120);
    });
  }

  it('update turning ReportBuildStatus off omits the mode, as CFn did (it cleared it)', async () => {
    await provider.update(
      'P',
      PROJECT,
      TYPE,
      props({ ...GITHUB, ReportBuildStatus: false }),
      props({ ...GITHUB, ReportBuildStatus: true })
    );
    const bbc = sentInput(UpdateProjectCommand)['buildBatchConfig'] as Record<string, unknown>;
    expect(bbc['batchReportMode']).toBeUndefined();
  });

  it('a string ReportBuildStatus goes on the wire as the boolean the gate read', async () => {
    await provider.create('P', TYPE, props({ ...GITHUB, ReportBuildStatus: 'true' }));
    const input = sentInput(CreateProjectCommand);
    expect((input['source'] as Record<string, unknown>)['reportBuildStatus']).toBe(true);
    mockSend.mockClear();
    await provider.create('P', TYPE, props({ ...GITHUB, ReportBuildStatus: 'False' }));
    const off = sentInput(CreateProjectCommand);
    expect((off['source'] as Record<string, unknown>)['reportBuildStatus']).toBe(false);
  });

  it('a SecondarySources entry that reports build status does not make the mode sent', async () => {
    await provider.create('P', TYPE, {
      ...props({ Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' }),
      SecondarySources: [{ ...GITHUB, SourceIdentifier: 's', ReportBuildStatus: true }],
    });
    const bbc = sentInput(CreateProjectCommand)['buildBatchConfig'] as Record<string, unknown>;
    expect(bbc['batchReportMode']).toBeUndefined();
  });

  describe('drift', () => {
    /** The live readback of a project whose mode was dropped. */
    function live(source: Record<string, unknown>): Record<string, unknown> {
      const { BatchReportMode: _dropped, ...rest } = batch('REPORT_AGGREGATED_BATCH');
      return { Source: source, BuildBatchConfig: rest };
    }

    async function driftPaths(
      baseline: Record<string, unknown>,
      aws: Record<string, unknown>,
      unionWalkObjects: boolean
    ): Promise<string[]> {
      const paired = await provider.canonicalizeDriftPair(TYPE, baseline, aws);
      return calculateResourceDrift(paired.baseline, paired.aws, { unionWalkObjects }).map(
        (d) => d.path
      );
    }

    for (const [label, source, kept] of SOURCES) {
      if (kept || source === undefined) continue;
      it(`a template baseline declaring the mode on ${label} is not drifted`, async () => {
        const template = { Source: source, BuildBatchConfig: batch('REPORT_AGGREGATED_BATCH') };
        // Without the pair pass this is the reported removal.
        expect(
          calculateResourceDrift(template, live(source), { unionWalkObjects: false }).map(
            (d) => d.path
          )
        ).toEqual(['BuildBatchConfig.BatchReportMode']);
        expect(await driftPaths(template, live(source), false)).toEqual([]);
        expect(await driftPaths(template, live(source), true)).toEqual([]);
      });
    }

    it('a baseline on a reporting source still drifts when the live mode differs or is gone', async () => {
      const source = { ...GITHUB, ReportBuildStatus: true };
      const baseline = { Source: source, BuildBatchConfig: batch('REPORT_AGGREGATED_BATCH') };
      const changed = { Source: source, BuildBatchConfig: batch('REPORT_INDIVIDUAL_BUILDS') };
      expect(await driftPaths(baseline, changed, true)).toEqual(['BuildBatchConfig.BatchReportMode']);
      expect(await driftPaths(baseline, live(source), false)).toEqual([
        'BuildBatchConfig.BatchReportMode',
      ]);
    });

    it('the revert of a canonicalized baseline sends no mode', async () => {
      const source = { Type: 'NO_SOURCE', BuildSpec: 'version: 0.2' };
      const template = { ...props(source) };
      const { baseline } = await provider.canonicalizeDriftPair(TYPE, template, live(source));
      expect((baseline['BuildBatchConfig'] as Record<string, unknown>)['BatchReportMode']).toBeUndefined();
      expect(provider.mapProperties(() => PROJECT, baseline).buildBatchConfig?.batchReportMode).toBeUndefined();
    });

    it('is identity where nothing applies, and never mutates its input', async () => {
      const reporting = { Source: { ...GITHUB, ReportBuildStatus: true }, BuildBatchConfig: batch('X') };
      const noMode = live({ Type: 'NO_SOURCE' });
      const noBatch = { Source: { Type: 'NO_SOURCE' } };
      for (const bag of [reporting, noMode, noBatch, {}]) {
        const out = await provider.canonicalizeDriftPair(TYPE, bag, noMode);
        expect(out.baseline).toBe(bag);
        expect(out.aws).toBe(noMode);
      }
      const template = { Source: { Type: 'NO_SOURCE' }, BuildBatchConfig: batch('X') };
      const frozen = JSON.stringify(template);
      await provider.canonicalizeDriftPair(TYPE, template, noMode);
      expect(JSON.stringify(template)).toBe(frozen);
      const other = await provider.canonicalizeDriftPair('AWS::Other::Thing', template, noMode);
      expect(other.baseline).toBe(template);
    });
  });
});
