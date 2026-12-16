/**
 * go-to-k/cdkd#8454: Lambda refuses `UpdateFunctionCode` without the code
 * itself ("Please provide a source for function code", measured us-east-1),
 * and the source key and the instruction set change only with one. `update()`
 * refuses a code update holding no code source before any write; a state
 * replay (an imported record holds the read's key without a source) restores
 * the rest and skips only the upload, with a warning. A complete template Code
 * names its source, so such a deploy is never refused.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, warn } = vi.hoisted(() => ({ mockSend: vi.fn(), warn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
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

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import {
  hasCodeSource,
  planCodeUpdate,
} from '../../../src/provisioning/providers/lambda-function/code-source.js';

const TYPE = 'AWS::Lambda::Function';
const KEY = 'arn:aws:kms:us-east-1:123456789012:key/declared';
const OTHER = 'arn:aws:kms:us-east-1:123456789012:key/other';
const BASE = {
  FunctionName: 'fn',
  Role: 'arn:aws:iam::123456789012:role/exec',
  Runtime: 'nodejs20.x',
  Handler: 'index.handler',
  Timeout: 3,
};
const SOURCE = { S3Bucket: 'b', S3Key: 'k' };

const names = (): string[] =>
  mockSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name);
const WRITES = /^(Update|Put|Delete|Tag|Untag|Publish)/;

describe('a Lambda code update without a code source (go-to-k/cdkd#8454)', () => {
  let provider: LambdaFunctionProvider;

  beforeEach(() => {
    mockSend.mockReset();
    warn.mockReset();
    mockSend.mockResolvedValue({
      Configuration: {
        FunctionArn: 'arn:fn',
        FunctionName: 'fn',
        State: 'Active',
        LastUpdateStatus: 'Successful',
      },
      Tags: {},
    });
    provider = new LambdaFunctionProvider();
  });

  it('names a source for S3 (bucket and key), inline and image code only', () => {
    expect(hasCodeSource({ ...SOURCE })).toBe(true);
    expect(hasCodeSource({ ZipFile: 'x' })).toBe(true);
    expect(hasCodeSource({ ImageUri: 'repo:tag' })).toBe(true);
    for (const code of [{ S3Bucket: 'b' }, { S3Key: 'k' }, { SourceKMSKeyArn: KEY }, {}, undefined, null, []]) {
      expect(hasCodeSource(code)).toBe(false);
    }
  });

  it('plans a code update on a Code or Architectures change, the default architecture folded', () => {
    expect(planCodeUpdate({ Code: { ...SOURCE } }, { Code: { ...SOURCE } }).needed).toBe(false);
    expect(
      planCodeUpdate({ Code: { ...SOURCE }, Architectures: ['x86_64'] }, { Code: { ...SOURCE } }).needed
    ).toBe(false);
    expect(planCodeUpdate({ Code: { ...SOURCE, SourceKMSKeyArn: KEY } }, { Code: { ...SOURCE } }).needed).toBe(
      true
    );
    expect(planCodeUpdate({ Architectures: ['arm64'] }, {})).toEqual({
      needed: true,
      architecturesChanged: true,
    });
  });

  it('a deploy changing the key sends the template source with it', async () => {
    await provider.update(
      'Fn',
      'fn',
      TYPE,
      { ...BASE, Code: { ...SOURCE, SourceKMSKeyArn: OTHER } },
      { ...BASE, Code: { ...SOURCE, SourceKMSKeyArn: KEY } }
    );
    const code = mockSend.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .filter((c) => c.constructor.name === 'UpdateFunctionCodeCommand');
    expect(code.map((c) => c.input)).toEqual([
      expect.objectContaining({ ...SOURCE, SourceKMSKeyArn: OTHER }),
    ]);
  });

  for (const [label, desired, previous] of [
    ['a key with no source', { Code: { SourceKMSKeyArn: KEY } }, { Code: { SourceKMSKeyArn: OTHER } }],
    ['a key the read lacks', { Code: { SourceKMSKeyArn: KEY } }, {}],
    ['an architecture with no Code', { Architectures: ['arm64'] }, { Architectures: ['x86_64'] }],
  ] as const) {
    it(`${label}: a revert is refused before any write, naming the cause and next step`, async () => {
      await expect(
        provider.update(
          'Fn',
          'fn',
          TYPE,
          { ...BASE, Timeout: 30, ...desired },
          { ...BASE, ...previous },
          { desiredFromAwsReadback: true }
        )
      ).rejects.toThrow(/holds no code source[\s\S]*Nothing was changed\. Run 'cdkd drift --accept'/);
      expect(names().filter((n) => WRITES.test(n))).toEqual([]);
    });

    it(`${label}: a state replay restores the configuration and skips only the code upload, with a warning`, async () => {
      await provider.update(
        'Fn',
        'fn',
        TYPE,
        { ...BASE, Timeout: 30, ...desired },
        { ...BASE, ...previous },
        { replayingState: true }
      );
      expect(names()).not.toContain('UpdateFunctionCodeCommand');
      expect(names()).toContain('UpdateFunctionConfigurationCommand');
      const warned = warn.mock.calls.flat().join('\n');
      expect(warned).toContain('names no code source');
      expect(warned).toContain("deploy a change to the function's code");
    });
  }

  it('a rollback of an imported keyed function (record Code holds only the read key) puts its Timeout back', async () => {
    // The import recorded the read: `Code` is the key alone. The failed deploy
    // sent the template's code with another key and a new Timeout.
    await provider.update(
      'Fn',
      'fn',
      TYPE,
      { ...BASE, Timeout: 3, Code: { SourceKMSKeyArn: KEY } },
      { ...BASE, Timeout: 30, Code: { ...SOURCE, SourceKMSKeyArn: OTHER } },
      { replayingState: true }
    );
    const config = mockSend.mock.calls
      .map((c) => c[0] as { constructor: { name: string }; input: Record<string, unknown> })
      .filter((c) => c.constructor.name === 'UpdateFunctionConfigurationCommand');
    expect(config.map((c) => c.input['Timeout'])).toEqual([3]);
    expect(names()).not.toContain('UpdateFunctionCodeCommand');
  });
});
