import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  crossStackSourceKey,
  recordCrossStackExpression,
  clearRecordedSecretExpressions,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';

/**
 * Behavioral cases need two leaves with different expressions but equal plaintexts; a single leaf
 * passes even when they collapse.
 */

const mockSecretsManagerSend = vi.fn();
const mockSSMSend = vi.fn();

vi.mock('../../../src/utils/logger.js', () => {
  const noop = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => noop,
  };
  return { getLogger: () => noop };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '111122223333' }) },
    ec2: { send: vi.fn().mockResolvedValue({ AvailabilityZones: [] }) },
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSSMSend },
  }),
}));

const REGION = 'us-east-1';
const SECRET_ID = 'prod/db/cred';

const EXPR_CURRENT = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password:AWSCURRENT}}`;
const EXPR_PREVIOUS = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password:AWSPREVIOUS}}`;
const SHARED = 'sh4red-r0tation-window-p4ssw0rd';

const WEST_SECRET_ID = 'west/db/cred';
const WEST_PASSWORD = 'west-r3gion-p4ssw0rd';
const EXPR_WEST = `{{resolve:secretsmanager:${WEST_SECRET_ID}:SecretString:password}}`;

const template: CloudFormationTemplate = { Resources: {} };

function mockIndex(
  hits: Record<string, { value: unknown; producerStack: string; producerRegion: string }>
): ExportIndexStore {
  return {
    lookup: vi.fn(async (name: string) => hits[name]),
    loadCount: 1,
    patchEntry: vi.fn(async () => undefined),
  } as unknown as ExportIndexStore;
}

function mockBackend(
  stacks: Array<{ stackName: string; region: string; outputs: Record<string, unknown> }> = []
): S3StateBackend {
  return {
    listStacks: vi.fn(async () => stacks.map((s) => ({ stackName: s.stackName, region: s.region }))),
    getState: vi.fn(async (stackName: string, region: string) => {
      const found = stacks.find((s) => s.stackName === stackName && s.region === region);
      if (!found) return null;
      return {
        state: {
          version: 8,
          stackName: found.stackName,
          region: found.region,
          resources: {},
          outputs: found.outputs,
          lastModified: 1,
        },
        etag: 'e',
      };
    }),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext> = {}): ResolverContext {
  return { template, resources: {}, stackName: 'Consumer', ...overrides };
}

describe('secret-redaction - cross-stack source leaf (issue #2059)', () => {
  let resolver: IntrinsicFunctionResolver;

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver(REGION);
    resetAccountInfoCache();
    clearRecordedSecretExpressions();
    mockSecretsManagerSend.mockReset();
    mockSSMSend.mockReset();
    // Keyed by SecretId so a second stack can hold a different password.
    mockSecretsManagerSend.mockImplementation((command: { input?: { SecretId?: string } }) =>
      Promise.resolve({
        SecretString: JSON.stringify({
          password: command.input?.SecretId === WEST_SECRET_ID ? WEST_PASSWORD : SHARED,
        }),
      })
    );
  });

  afterEach(() => {
    resetAccountInfoCache();
    clearRecordedSecretExpressions();
  });

  describe('the canonical key', () => {
    it('is derivable from a LITERAL source leaf, and separates two export names', () => {
      const one = crossStackSourceKey({ 'Fn::ImportValue': 'Producer:CurrentPw' });
      const two = crossStackSourceKey({ 'Fn::ImportValue': 'Producer:PreviousPw' });
      expect(one).toBeTypeOf('string');
      expect(two).toBeTypeOf('string');
      expect(one).not.toBe(two);
    });

    it('REFUSES an export name that is itself an intrinsic', () => {
      expect(crossStackSourceKey({ 'Fn::ImportValue': { 'Fn::Sub': '${AWS::StackName}:Pw' } })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::ImportValue': { Ref: 'ExportNameParam' } })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::ImportValue': '' })).toBeUndefined();
    });

    it('separates the Fn::GetStackOutput slots, and keys an ABSENT optional as its own value', () => {
      const base = { StackName: 'Producer', OutputName: 'Pw' };
      const noRegion = crossStackSourceKey({ 'Fn::GetStackOutput': base });
      const withRegion = crossStackSourceKey({
        'Fn::GetStackOutput': { ...base, Region: REGION },
      });
      const otherOutput = crossStackSourceKey({
        'Fn::GetStackOutput': { ...base, OutputName: 'PwPrevious', Region: REGION },
      });
      const withRole = crossStackSourceKey({
        'Fn::GetStackOutput': { ...base, Region: REGION, RoleArn: 'arn:aws:iam::1:role/r' },
      });
      const keys = [noRegion, withRegion, otherOutput, withRole];
      expect(keys.every((k) => typeof k === 'string')).toBe(true);
      expect(new Set(keys).size).toBe(4);
    });

    it('REFUSES a non-literal Fn::GetStackOutput slot, and a non-cross-stack source', () => {
      const base = { StackName: 'Producer', OutputName: 'Pw' };
      expect(
        crossStackSourceKey({ 'Fn::GetStackOutput': { ...base, StackName: { Ref: 'P' } } })
      ).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::GetStackOutput': { ...base, Region: { Ref: 'R' } } })
      ).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::GetStackOutput': 'not-an-object' })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::Join': ['', ['a']] })).toBeUndefined();
      expect(crossStackSourceKey({ Name: '', Value: 'an-unrelated-literal' })).toBeUndefined();
    });

    it('separates two Fn::GetAtt attributes of ONE nested stack, in either authored spelling', () => {
      const arrayCur = crossStackSourceKey({ 'Fn::GetAtt': ['Child', 'Outputs.CurrentPw'] });
      const arrayPrev = crossStackSourceKey({ 'Fn::GetAtt': ['Child', 'Outputs.PreviousPw'] });
      const stringCur = crossStackSourceKey({ 'Fn::GetAtt': 'Child.Arn' });
      const otherChild = crossStackSourceKey({ 'Fn::GetAtt': ['Other', 'Outputs.CurrentPw'] });

      const keys = [arrayCur, arrayPrev, stringCur, otherChild];
      expect(keys.every((k) => typeof k === 'string')).toBe(true);
      expect(new Set(keys).size).toBe(4);
    });

    it('keys the STRING spelling of a nested-stack output identically to the ARRAY one', () => {
      const asString = crossStackSourceKey({ 'Fn::GetAtt': 'Child.Outputs.CurrentPw' });
      const asArray = crossStackSourceKey({ 'Fn::GetAtt': ['Child', 'Outputs.CurrentPw'] });
      expect(typeof asString).toBe('string');
      expect(asString).toBe(asArray);
      expect(asString).not.toBe(crossStackSourceKey({ 'Fn::GetAtt': 'Child.Outputs.PreviousPw' }));
    });

    it('REFUSES an Fn::GetAtt the RESOLVER itself would not accept, and a non-literal attribute name', () => {
      expect(crossStackSourceKey({ 'Fn::GetAtt': 'Child' })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::GetAtt': '.Outputs.CurrentPw' })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::GetAtt': 'Child.' })).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::GetAtt': ['Child', { Ref: 'AttrNameParam' }] })
      ).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::GetAtt': ['Child', 'Outputs.CurrentPw', 'extra'] })
      ).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::GetAtt': ['', 'Outputs.CurrentPw'] })).toBeUndefined();
    });
  });

  describe('Fn::ImportValue', () => {
    const SOURCE = {
      Variables: {
        CURRENT: { 'Fn::ImportValue': 'Producer:CurrentPw' },
        PREVIOUS: { 'Fn::ImportValue': 'Producer:PreviousPw' },
      },
    };

    function importIndex(): ExportIndexStore {
      return mockIndex({
        'Producer:CurrentPw': {
          value: EXPR_CURRENT,
          producerStack: 'Producer',
          producerRegion: REGION,
        },
        'Producer:PreviousPw': {
          value: EXPR_PREVIOUS,
          producerStack: 'Producer',
          producerRegion: REGION,
        },
      });
    }

    function importContext(recordedSecretValues: RecordedSecretValues): ResolverContext {
      return buildContext({
        exportIndex: importIndex(),
        stateBackend: mockBackend(),
        recordedSecretValues,
      });
    }

    it('keeps each leaf on ITS OWN expression when two imports resolve to one plaintext', async () => {
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(SOURCE, importContext(recordedSecretValues))) as {
        Variables: Record<string, string>;
      };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, SOURCE) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('is not POISONED by the diff pass that runs before the deploy in the same process', async () => {
      // One bag for both passes on purpose: associations are scoped to the bag, so the guard only
      // shows when they share it.
      const sharedSecrets: RecordedSecretValues = new Map();
      const diffResolved = await resolver.resolve(
        SOURCE,
        buildContext({
          exportIndex: importIndex(),
          stateBackend: mockBackend(),
          recordedSecretValues: sharedSecrets,
          skipDynamicReferences: true,
        })
      );
      expect(sharedSecrets.size).toBe(0);
      expect(diffResolved).toEqual({ Variables: { CURRENT: EXPR_CURRENT, PREVIOUS: EXPR_PREVIOUS } });

      const resolved = (await new IntrinsicFunctionResolver(REGION).resolve(
        SOURCE,
        importContext(sharedSecrets)
      )) as { Variables: Record<string, string> };

      const redacted = redactSecretsForState(resolved, sharedSecrets, SOURCE) as {
        Variables: Record<string, string>;
      };
      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
    });

    it('certifies the index-MISS scan arm too, not only the index hit', async () => {
      const recordedSecretValues: RecordedSecretValues = new Map();
      const context = buildContext({
        stateBackend: mockBackend([
          {
            stackName: 'Producer',
            region: REGION,
            outputs: { 'Producer:CurrentPw': EXPR_CURRENT, 'Producer:PreviousPw': EXPR_PREVIOUS },
          },
        ]),
        recordedSecretValues,
      });

      const resolved = (await resolver.resolve(SOURCE, context)) as {
        Variables: Record<string, string>;
      };
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, SOURCE) as {
        Variables: Record<string, string>;
      };
      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
    });

    it('still certifies when the PRODUCER is in another region (the guest resolver)', async () => {
      const PRODUCER_REGION = 'eu-west-1';
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        SOURCE,
        buildContext({
          exportIndex: mockIndex({
            'Producer:CurrentPw': {
              value: EXPR_CURRENT,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
            'Producer:PreviousPw': {
              value: EXPR_PREVIOUS,
              producerStack: 'Producer',
              producerRegion: PRODUCER_REGION,
            },
          }),
          stateBackend: mockBackend(),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      expect(recordedSecretValues.size).toBe(1);
      const redacted = redactSecretsForState(resolved, recordedSecretValues, SOURCE) as {
        Variables: Record<string, string>;
      };
      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
    });

    it('REFUSES when the export name is an intrinsic, falling back to today’s behaviour', async () => {
      const subSource = {
        Variables: {
          CURRENT: { 'Fn::ImportValue': { 'Fn::Sub': 'Producer:CurrentPw' } },
          PREVIOUS: { 'Fn::ImportValue': { 'Fn::Sub': 'Producer:PreviousPw' } },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        subSource,
        importContext(recordedSecretValues)
      )) as { Variables: Record<string, string> };

      const redacted = redactSecretsForState(resolved, recordedSecretValues, subSource) as {
        Variables: Record<string, string>;
      };

      const survivor = recordedSecretValues.get(SHARED);
      expect(survivor).toBeTypeOf('string');
      expect(redacted.Variables['CURRENT']).toBe('***');
      expect(redacted.Variables['PREVIOUS']).toBe('***');
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('does NOT record a PUBLIC ssm reference read across the stack boundary', async () => {
      const PUBLIC_EXPR = '{{resolve:ssm:/app/public-endpoint}}';
      const PUBLIC_VALUE = 'endpoint.example.com';
      mockSSMSend.mockResolvedValue({
        Parameter: { Value: PUBLIC_VALUE, Type: 'String' },
      });

      const recordedSecretValues: RecordedSecretValues = new Map();
      const source = { Endpoint: { 'Fn::ImportValue': 'Producer:Endpoint' } };
      const resolved = await resolver.resolve(
        source,
        buildContext({
          exportIndex: mockIndex({
            'Producer:Endpoint': {
              value: PUBLIC_EXPR,
              producerStack: 'Producer',
              producerRegion: REGION,
            },
          }),
          stateBackend: mockBackend(),
          recordedSecretValues,
        })
      );
      expect(resolved).toEqual({ Endpoint: PUBLIC_VALUE });
      expect(recordedSecretValues.size).toBe(0);

      // Pass the resolver's own bag: associations are scoped to the map instance, so a separate
      // map would assert nothing.
      const redacted = redactSecretsForState(
        resolved,
        recordedSecretValues,
        source
      ) as Record<string, string>;
      expect(redacted['Endpoint']).toBe(PUBLIC_VALUE);
      expect(redacted['Endpoint']).not.toBe(PUBLIC_EXPR);
    });
    it('does NOT record a PUBLIC ssm reference whose value COINCIDES with a recorded secret', () => {
      const PUBLIC_EXPR = '{{resolve:ssm:/app/public-endpoint}}';
      const EXPR_SM = '{{resolve:secretsmanager:app/token:SecretString:password}}';
      const COINCIDING = 'both-of-these-resolve-to-this';

      mockSSMSend.mockResolvedValue({ Parameter: { Value: COINCIDING, Type: 'String' } });
      mockSecretsManagerSend.mockResolvedValue({
        SecretString: JSON.stringify({ password: COINCIDING }),
      });

      const source = {
        // Token must resolve first, so its plaintext is already in the map when Endpoint is
        // re-resolved.
        Token: EXPR_SM,
        Endpoint: { 'Fn::ImportValue': 'Producer:Endpoint' },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();

      return resolver
        .resolve(
          source,
          buildContext({
            exportIndex: mockIndex({
              'Producer:Endpoint': {
                value: PUBLIC_EXPR,
                producerStack: 'Producer',
                producerRegion: REGION,
              },
            }),
            stateBackend: mockBackend(),
            recordedSecretValues,
          })
        )
        .then((resolved) => {
          expect(recordedSecretValues.get(COINCIDING)).toBe(EXPR_SM);

          const redacted = redactSecretsForState(resolved, recordedSecretValues, source) as Record<
            string,
            string
          >;
          expect(redacted['Endpoint']).toBe(EXPR_SM);
          expect(redacted['Endpoint']).not.toBe(PUBLIC_EXPR);
        });
    });
  });

  describe('a SECOND stack sharing one key (the process-wide store regression)', () => {
    const SHARED_SOURCE = {
      'Fn::GetStackOutput': { StackName: 'Shared', OutputName: 'DbPassword' },
    };

    it('refuses a FOREIGN association even when the two regions resolve to the SAME value', async () => {
      const COINCIDE = 'the-same-value-in-both-regions';
      mockSecretsManagerSend.mockResolvedValue({
        SecretString: JSON.stringify({ password: COINCIDE }),
      });

      const east = new IntrinsicFunctionResolver(REGION);
      const eastSecrets: RecordedSecretValues = new Map();
      await east.resolve(
        { Pw: SHARED_SOURCE },
        buildContext({
          stackName: 'StackA',
          stateBackend: mockBackend([
            { stackName: 'Shared', region: REGION, outputs: { DbPassword: EXPR_CURRENT } },
          ]),
          recordedSecretValues: eastSecrets,
        })
      );
      expect(eastSecrets.get(COINCIDE)).toBe(EXPR_CURRENT);

      const WEST_REGION = 'us-west-2';
      const west = new IntrinsicFunctionResolver(WEST_REGION);
      const westSecrets: RecordedSecretValues = new Map();
      const westSource = { Pw: SHARED_SOURCE, Other: EXPR_WEST };
      const westResolved = (await west.resolve(
        westSource,
        buildContext({
          stackName: 'StackB',
          stateBackend: mockBackend([
            { stackName: 'Shared', region: WEST_REGION, outputs: { DbPassword: COINCIDE } },
          ]),
          recordedSecretValues: westSecrets,
        })
      )) as Record<string, string>;

      expect(westResolved['Pw']).toBe(COINCIDE);
      expect(westSecrets.get(COINCIDE)).toBe(EXPR_WEST);

      const redacted = redactSecretsForState(westResolved, westSecrets, westSource) as Record<
        string,
        string
      >;
      expect(redacted['Pw']).toBe(EXPR_WEST);
      expect(redacted['Pw']).not.toBe(EXPR_CURRENT);
    });

    it('refuses an association recorded by ANOTHER stack under the identical key', async () => {
      const east = new IntrinsicFunctionResolver(REGION);
      const eastSecrets: RecordedSecretValues = new Map();
      const eastSource = { Pw: SHARED_SOURCE };
      const eastResolved = await east.resolve(
        eastSource,
        buildContext({
          stackName: 'StackA',
          stateBackend: mockBackend([
            { stackName: 'Shared', region: REGION, outputs: { DbPassword: EXPR_CURRENT } },
          ]),
          recordedSecretValues: eastSecrets,
        })
      );
      expect(eastResolved).toEqual({ Pw: SHARED });

      const WEST_REGION = 'us-west-2';
      const west = new IntrinsicFunctionResolver(WEST_REGION);
      const westSecrets: RecordedSecretValues = new Map();
      const westSource = { Pw: SHARED_SOURCE, Other: EXPR_WEST };
      const westResolved = (await west.resolve(
        westSource,
        buildContext({
          stackName: 'StackB',
          stateBackend: mockBackend([
            {
              stackName: 'Shared',
              region: WEST_REGION,
              outputs: { DbPassword: WEST_PASSWORD },
            },
          ]),
          recordedSecretValues: westSecrets,
        })
      )) as Record<string, string>;

      expect(westResolved['Pw']).toBe(WEST_PASSWORD);
      expect(westSecrets.get(WEST_PASSWORD)).toBe(EXPR_WEST);

      const redacted = redactSecretsForState(westResolved, westSecrets, westSource) as Record<
        string,
        string
      >;

      expect(redacted['Pw']).toBe(EXPR_WEST);
      expect(redacted['Pw']).not.toBe(EXPR_CURRENT);
      expect(JSON.stringify(redacted)).not.toContain(WEST_PASSWORD);
    });
  });

  describe('Fn::GetStackOutput', () => {
    const SOURCE = {
      Variables: {
        CURRENT: {
          'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'CurrentPw', Region: REGION },
        },
        PREVIOUS: {
          'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'PreviousPw', Region: REGION },
        },
      },
    };

    it('keeps each leaf on ITS OWN expression when two outputs resolve to one plaintext', async () => {
      const recordedSecretValues: RecordedSecretValues = new Map();
      const context = buildContext({
        stateBackend: mockBackend([
          {
            stackName: 'Producer',
            region: REGION,
            outputs: { CurrentPw: EXPR_CURRENT, PreviousPw: EXPR_PREVIOUS },
          },
        ]),
        recordedSecretValues,
      });

      const resolved = (await resolver.resolve(SOURCE, context)) as {
        Variables: Record<string, string>;
      };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, SOURCE) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('REFUSES when a slot is an intrinsic, falling back to today’s behaviour', async () => {
      const refSource = {
        Variables: {
          CURRENT: {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: { 'Fn::Sub': 'CurrentPw' },
              Region: REGION,
            },
          },
          PREVIOUS: {
            'Fn::GetStackOutput': {
              StackName: 'Producer',
              OutputName: { 'Fn::Sub': 'PreviousPw' },
              Region: REGION,
            },
          },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        refSource,
        buildContext({
          stateBackend: mockBackend([
            {
              stackName: 'Producer',
              region: REGION,
              outputs: { CurrentPw: EXPR_CURRENT, PreviousPw: EXPR_PREVIOUS },
            },
          ]),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      const redacted = redactSecretsForState(resolved, recordedSecretValues, refSource) as {
        Variables: Record<string, string>;
      };
      const survivor = recordedSecretValues.get(SHARED);
      expect(redacted.Variables['CURRENT']).toBe('***');
      expect(redacted.Variables['PREVIOUS']).toBe('***');
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });
  });

  describe('Fn::GetAtt on a nested-stack OUTPUT (issue #2055 read site)', () => {
    const SOURCE = {
      Variables: {
        CURRENT: { 'Fn::GetAtt': ['Child', 'Outputs.CurrentPw'] },
        PREVIOUS: { 'Fn::GetAtt': ['Child', 'Outputs.PreviousPw'] },
      },
    };

    function childResources(attributes: Record<string, unknown>): ResolverContext['resources'] {
      return {
        Child: {
          physicalId: `arn:cdkd-local:${REGION}:111122223333:nested-stack/Parent/Child`,
          resourceType: 'AWS::CloudFormation::Stack',
          properties: {},
          attributes,
        },
      } as unknown as ResolverContext['resources'];
    }

    it('keeps each leaf on ITS OWN expression when two child outputs resolve to one plaintext', async () => {
      const recordedSecretValues: RecordedSecretValues = new Map();
      const context = buildContext({
        resources: childResources({
          'Outputs.CurrentPw': EXPR_CURRENT,
          'Outputs.PreviousPw': EXPR_PREVIOUS,
        }),
        recordedSecretValues,
      });

      const resolved = (await resolver.resolve(SOURCE, context)) as {
        Variables: Record<string, string>;
      };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, SOURCE) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('keeps each leaf on ITS OWN expression through the STRING spelling too', async () => {
      const stringSource = {
        Variables: {
          CURRENT: { 'Fn::GetAtt': 'Child.Outputs.CurrentPw' },
          PREVIOUS: { 'Fn::GetAtt': 'Child.Outputs.PreviousPw' },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        stringSource,
        buildContext({
          resources: childResources({
            'Outputs.CurrentPw': EXPR_CURRENT,
            'Outputs.PreviousPw': EXPR_PREVIOUS,
          }),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, stringSource) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('keeps each leaf on ITS OWN expression through an Fn::Sub placeholder', async () => {
      const subSource = {
        Variables: {
          CURRENT: { 'Fn::Sub': '${Child.Outputs.CurrentPw}' },
          PREVIOUS: { 'Fn::Sub': '${Child.Outputs.PreviousPw}' },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        subSource,
        buildContext({
          resources: childResources({
            'Outputs.CurrentPw': EXPR_CURRENT,
            'Outputs.PreviousPw': EXPR_PREVIOUS,
          }),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, subSource) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('keeps each leaf on ITS OWN expression through an UNBOUND 2-arg Fn::Sub', async () => {
      const subSource = {
        Variables: {
          CURRENT: { 'Fn::Sub': ['${Child.Outputs.CurrentPw}', { Unrelated: 'x' }] },
          PREVIOUS: { 'Fn::Sub': ['${Child.Outputs.PreviousPw}', { Unrelated: 'x' }] },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        subSource,
        buildContext({
          resources: childResources({
            'Outputs.CurrentPw': EXPR_CURRENT,
            'Outputs.PreviousPw': EXPR_PREVIOUS,
          }),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      expect(resolved.Variables['CURRENT']).toBe(SHARED);
      expect(resolved.Variables['PREVIOUS']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, subSource) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['CURRENT']).toBe(EXPR_CURRENT);
      expect(redacted.Variables['PREVIOUS']).toBe(EXPR_PREVIOUS);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });

    it('REFUSES an Fn::Sub that is not exactly one bare output placeholder', () => {
      expect(
        crossStackSourceKey({ 'Fn::Sub': 'sub-${Child.Outputs.CurrentPw}-end' })
      ).toBeUndefined();
      expect(
        crossStackSourceKey({
          'Fn::Sub': '${Child.Outputs.CurrentPw}${Child.Outputs.PreviousPw}',
        })
      ).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::Sub': '${!Child.Outputs.CurrentPw}' })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::Sub': '${Child}' })).toBeUndefined();
      expect(crossStackSourceKey({ 'Fn::Sub': '${AWS::Region}' })).toBeUndefined();
      expect(
        crossStackSourceKey({
          'Fn::Sub': ['${Child.Outputs.CurrentPw}', { 'Child.Outputs.CurrentPw': 'x' }],
        })
      ).toBeUndefined();

      // Refusing an inherited binding is intentionally conservative, although the resolver
      // substitutes only own keys.
      const inherited = Object.create({ 'Child.Outputs.CurrentPw': 'x' }) as Record<
        string,
        unknown
      >;
      expect(
        crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.CurrentPw}', inherited] })
      ).toBeUndefined();
      // The probe name must be dotted: a dotless name is refused for that reason alone and tests
      // nothing.
      const proto = 'Child.Outputs.__cdkdTestInheritedKey__';
      Object.defineProperty(Object.prototype, proto, {
        value: 'x',
        configurable: true,
        enumerable: false,
      });
      try {
        expect(crossStackSourceKey({ 'Fn::Sub': `\${${proto}}` })).toBeUndefined();
      } finally {
        delete (Object.prototype as Record<string, unknown>)[proto];
      }
      expect(crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.CurrentPw}'] })).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.CurrentPw}', 'not-an-object'] })
      ).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.CurrentPw}', ['a']] })
      ).toBeUndefined();
      expect(
        crossStackSourceKey({ 'Fn::Sub': [{ Ref: 'T' }, { X: 1 }] })
      ).toBeUndefined();
    });

    it('KEYS the 2-arg Fn::Sub form when the placeholder is UNBOUND', () => {
      const unbound = crossStackSourceKey({
        'Fn::Sub': ['${Child.Outputs.CurrentPw}', { X: 1 }],
      });
      expect(typeof unbound).toBe('string');
      expect(unbound).toBe(crossStackSourceKey({ 'Fn::GetAtt': 'Child.Outputs.CurrentPw' }));
      expect(unbound).toBe(crossStackSourceKey({ 'Fn::Sub': '${Child.Outputs.CurrentPw}' }));
      expect(unbound).not.toBe(
        crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.PreviousPw}', { X: 1 }] })
      );
      expect(crossStackSourceKey({ 'Fn::Sub': ['${Child.Outputs.CurrentPw}', {} ] })).toBe(unbound);
    });

    it('the Fn::Sub key EQUALS the GetAtt key the resolver records for the same leaf', () => {
      expect(crossStackSourceKey({ 'Fn::Sub': '${Child.Outputs.CurrentPw}' })).toBe(
        crossStackSourceKey({ 'Fn::GetAtt': 'Child.Outputs.CurrentPw' })
      );
      expect(crossStackSourceKey({ 'Fn::Sub': '${Child.Outputs.CurrentPw}' })).toBe(
        crossStackSourceKey({ 'Fn::GetAtt': ['Child', 'Outputs.CurrentPw'] })
      );
    });

    it('REFUSES when the attribute name is an intrinsic, falling back to today’s behaviour', async () => {
      const refSource = {
        Variables: {
          CURRENT: { 'Fn::GetAtt': ['Child', { 'Fn::Sub': 'Outputs.CurrentPw' }] },
          PREVIOUS: { 'Fn::GetAtt': ['Child', { 'Fn::Sub': 'Outputs.PreviousPw' }] },
        },
      };
      const recordedSecretValues: RecordedSecretValues = new Map();
      const resolved = (await resolver.resolve(
        refSource,
        buildContext({
          resources: childResources({
            'Outputs.CurrentPw': EXPR_CURRENT,
            'Outputs.PreviousPw': EXPR_PREVIOUS,
          }),
          recordedSecretValues,
        })
      )) as { Variables: Record<string, string> };

      const redacted = redactSecretsForState(resolved, recordedSecretValues, refSource) as {
        Variables: Record<string, string>;
      };
      const survivor = recordedSecretValues.get(SHARED);
      expect(redacted.Variables['CURRENT']).toBe('***');
      expect(redacted.Variables['PREVIOUS']).toBe('***');
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
    });
  });

  describe('what the certification will NOT do', () => {
    // The literal is hand-filled as the plaintext and the secrets map left empty, so only the
    // recorded-plaintext check can refuse.
    const UNRELATED = 'an-unrelated-literal';

    it('leaves an unrelated literal alone even when its source leaf IS a recorded import', () => {
      const key = crossStackSourceKey({ 'Fn::ImportValue': 'Producer:CurrentPw' })!;
      const secrets: RecordedSecretValues = new Map();
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, UNRELATED);

      const source = { Name: '', Value: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const bag = { Name: '', Value: UNRELATED };

      const redacted = redactSecretsForState(bag, secrets, source);
      expect(redacted).toEqual(bag);
    });

    it('leaves the #1915 ARRAY shape alone', () => {
      const key = crossStackSourceKey({ 'Fn::ImportValue': 'Producer:CurrentPw' })!;
      const secrets: RecordedSecretValues = new Map();
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, UNRELATED);

      const source = [{ Name: '', Value: { 'Fn::ImportValue': 'Producer:CurrentPw' } }];
      const bag = [{ Name: '', Value: UNRELATED }];

      const redacted = redactSecretsForState(bag, secrets, source);
      expect(redacted).toEqual(bag);
    });

    const CONFLICT_KEY = (): string =>
      crossStackSourceKey({ 'Fn::ImportValue': 'Producer:CurrentPw' })!;

    it('REFUSES a key recorded against two DIFFERENT expressions (vs KEEP-LAST)', () => {
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_CURRENT]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);
      recordCrossStackExpression(secrets, key, EXPR_PREVIOUS, SHARED);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: SHARED }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(EXPR_CURRENT);
    });

    it('REFUSES a key recorded against two DIFFERENT expressions (vs KEEP-FIRST)', () => {
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PREVIOUS]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);
      recordCrossStackExpression(secrets, key, EXPR_PREVIOUS, SHARED);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: SHARED }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(EXPR_PREVIOUS);
    });

    it('REFUSES a key recorded against two different PLAINTEXTS for one expression', () => {
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PREVIOUS]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, 'a-different-region-password');

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: SHARED }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(EXPR_PREVIOUS);
    });

    it('re-recording the SAME association is not a conflict', () => {
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PREVIOUS]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: SHARED }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(EXPR_CURRENT);
    });

    it('REFUSES an association recorded against a DIFFERENT plaintext than this bag', () => {
      const key = CONFLICT_KEY();

      const OTHER_PLAINTEXT = 'a-completely-different-secret';
      const OTHER_EXPR = '{{resolve:secretsmanager:other:SecretString:v}}';
      // EXPR_CURRENT is deliberately absent from the map, so only the plaintext-pairing check can
      // refuse.
      const secrets: RecordedSecretValues = new Map([[OTHER_PLAINTEXT, OTHER_EXPR]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: OTHER_PLAINTEXT }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(OTHER_EXPR);
    });

    it('REFUSES when THIS PASS saw the association’s expression resolve elsewhere', () => {
      const key = CONFLICT_KEY();

      const ELSEWHERE = 'the-other-regions-password';
      const secrets: RecordedSecretValues = new Map([
        [SHARED, EXPR_PREVIOUS],
        [ELSEWHERE, EXPR_CURRENT],
      ]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: SHARED }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).toBe(EXPR_PREVIOUS);
    });

    it('REFUSES to store an association whose expression is not a whole token', () => {
      const PLAINTEXT = 'ordinary-plaintext-secret-value';
      const OWN_EXPR = '{{resolve:secretsmanager:owner:SecretString:v}}';
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[EXPR_CURRENT, OWN_EXPR]]);

      // Arguments are swapped on purpose: the plaintext lands in the `expression` slot.
      recordCrossStackExpression(secrets, key, PLAINTEXT, EXPR_CURRENT);

      const source = { P: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState({ P: EXPR_CURRENT }, secrets, source) as Record<
        string,
        string
      >;

      expect(redacted['P']).not.toBe(PLAINTEXT);
      expect(redacted['P']).toBe(OWN_EXPR);
    });

    it('leaves a leaf that merely EMBEDS the secret to the value scan', () => {
      const key = CONFLICT_KEY();
      const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PREVIOUS]]);
      recordCrossStackExpression(secrets, key, EXPR_CURRENT, SHARED);

      const source = { Url: { 'Fn::ImportValue': 'Producer:CurrentPw' } };
      const redacted = redactSecretsForState(
        { Url: `postgres://user:${SHARED}@host/db` },
        secrets,
        source
      ) as Record<string, string>;

      expect(redacted['Url']).toBe(`postgres://user:${EXPR_PREVIOUS}@host/db`);
    });
  });
});
