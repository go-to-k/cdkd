/**
 * go-to-k/cdkd#8841: a dynamic reference a Join or Sub assembles is resolved like a literal one, so
 * the held reader's write is tainted at resolution time and proves nothing, through the real resolver.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const HELD = 'heldCopySecretEXAMPLEvalueForTests000001';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    secretsManager: {
      send: vi.fn(async (command: { input?: { SecretId?: string } }) => {
        if (command.input?.SecretId === 'Creds') return { SecretString: HELD };
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }),
    },
  }),
}));

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { clearRecordedSecretExpressions } = await import('../../../src/deployment/secret-redaction.js');
const { noteHeldReaderWrite, recordCompletedSend, sentOver } = await import(
  '../../../src/deployment/deploy-engine/credential-sends.js'
);

beforeEach(() => {
  resetAccountInfoCache();
  clearRecordedSecretExpressions();
});

const TYPE = 'AWS::Lambda::Function';
const holder = (): Record<string, unknown> => ({
  logicalId: 'Fn',
  resourceType: TYPE,
  physicalId: 'fn-1',
  provisionedBy: 'sdk',
  attribute: 'SecretAccessKey',
  path: ['Environment', 'Variables', 'K'],
  properties: ['Environment'],
});

function engineWith(h: object) {
  return {
    replacementRun: {
      completedSends: undefined,
      heldEntriesCache: undefined,
      resolutionReadsOf: new Map<string, { dynamicReferences: number }>(),
      taintedThisDeploy: new WeakSet<object>(),
      supersededHost: {
        supersededResources: [
          {
            logicalId: 'Key',
            supersededAt: 1,
            state: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOLD', properties: {} },
            heldForCredentialReaders: {
              macs: { SecretAccessKey: 'kms-hmac-sha256:mac' },
              binding: { stackName: 'S', region: 'us-east-1', logicalId: 'Key' },
              holders: [h],
            },
          },
        ],
      },
    },
    noEchoRun: { noEchoMacKept: new Map() },
    logger: { debug: vi.fn(), info: vi.fn() },
  };
}

/** Resolves `moved` as the update's `MOVED` variable (K removed), then records the write. */
async function writeMoved(moved: unknown) {
  const h = holder();
  const engine = engineWith(h);
  const templateProperties = { Environment: { Variables: { MOVED: moved } } };
  const template = { Resources: { Fn: { Type: TYPE, Properties: templateProperties } } };
  const reads = { dynamicReferences: 0 };
  engine.replacementRun.resolutionReadsOf.set('Fn', reads);
  const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(templateProperties, {
    template: template as unknown as CloudFormationTemplate,
    resources: {},
    parameters: { verb: 'resolve' },
    conditions: {},
    recordedSecretValues: new Map(),
    resolutionReads: reads,
  } as never)) as Record<string, unknown>;
  noteHeldReaderWrite(engine as never, 'Fn', TYPE, 'fn-1', template);
  recordCompletedSend(engine as never, 'S', 'Fn', TYPE, 'fn-1', { wroteWholeValuesAt: [['Environment']] }, {
    properties: resolved,
    templateProperties,
    route: 'sdk',
  });
  const over = await sentOver(engine as never, h, { logicalId: 'Fn', physicalId: 'fn-1', resourceType: TYPE });
  return { resolved, reads, over, h };
}

describe('resolution-time taint of a held reader write (#8841)', () => {
  it.each([
    ['a Join-assembled reference', { 'Fn::Join': ['', ['{{res', 'olve:secretsmanager:Creds:SecretString}}']] }],
    ['a Sub-assembled reference', { 'Fn::Sub': ['{{${verb}:secretsmanager:Creds:SecretString}}', { verb: 'resolve' }] }],
    ['a literal reference', '{{resolve:secretsmanager:Creds:SecretString}}'],
  ])('%s resolves to the held value, taints the holder and proves nothing', async (_l, moved) => {
    const { resolved, reads, over, h } = await writeMoved(moved);
    expect((resolved['Environment'] as { Variables: Record<string, unknown> }).Variables['MOVED']).toBe(HELD);
    expect(reads.dynamicReferences).toBeGreaterThan(0);
    expect(over).toBe(false);
    expect(h['tainted']).toBe(true);
  });

  it('a value reading no reference counts none and leaves the holder untainted', async () => {
    const { reads, h } = await writeMoved({ 'Fn::Join': ['', ['plain', '-value']] });
    expect(reads.dynamicReferences).toBe(0);
    expect(h['tainted']).toBeUndefined();
  });
});
