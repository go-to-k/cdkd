/**
 * go-to-k/cdkd#9581: a property holding a secret keeps the recorded value at its plain members
 * when a fresh read becomes the drift baseline, so an out-of-band change to a plain setting beside
 * a secret stays reported. Secret positions, list members, masked coordinates and fingerprinted
 * keys keep AWS's read.
 */
import { describe, expect, it } from 'vite-plus/test';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { seedPlainMembers } from '../../../src/deployment/expected-baseline-members.js';
import type { ResourceState } from '../../../src/types/state.js';
import { installExpectedBaseline } from '../../../src/deployment/deploy-engine/observed-capture-expected.js';
import { isSameGenerationBag } from '../../../src/deployment/secret-redaction/pairs.js';
import { reportDeployedDifferences } from '../../../src/cli/commands/import/deployed-drift-baseline.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::Lambda::Function';
const REF = '{{resolve:secretsmanager:db:SecretString:password::}}';
const PLAINTEXT = 'pw-9581-plaintext';

const env = (variables: Record<string, unknown>): Record<string, unknown> => ({
  FunctionName: 'f',
  Environment: { Variables: variables },
});

function record(properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return { physicalId: 'f', resourceType: TYPE, properties, attributes: {}, dependencies: [], ...extra };
}

const provider = { readCurrentState: async () => undefined } as unknown as ResourceProvider;

async function baselineOf(rec: ResourceState, read: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = await baselineHoldingExpected({ logicalId: 'Fn', record: rec, read, provider });
  return out.baseline;
}

const DECLARED = env({ DB_PASSWORD: REF, LOG_LEVEL: 'info' });
const READ = env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug' });

describe('plain members beside a secret keep the recorded value (#9581)', () => {
  it('with no earlier baseline, from the template', async () => {
    const baseline = await baselineOf(record(DECLARED), READ);
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'info' }));
  });

  it('with an earlier baseline, from it', async () => {
    const kept = await baselineOf(record(DECLARED, { observedProperties: DECLARED }), READ);
    expect(kept).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'info' }));
  });

  it('keeps the read whole where AWS added or dropped a member, which may hide a moved secret', async () => {
    const baseline = await baselineOf(record(DECLARED, { observedProperties: DECLARED }), {
      ...READ,
      Environment: { Variables: { DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug', ADDED: 'x' } },
    });
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug', ADDED: 'x' }));
  });

  it('takes the read at a member a masked coordinate covers', async () => {
    const baseline = await baselineOf(
      record(DECLARED, { observedMaskedLeaves: [['Environment', 'Variables', 'LOG_LEVEL']] }),
      READ
    );
    expect(baseline).toEqual(READ);
  });

  it('takes the read for a fingerprinted key', async () => {
    const baseline = await baselineOf(
      record(DECLARED, { maskedPropertyFingerprints: { Environment: 'sha256:x' } }),
      READ
    );
    expect(baseline).toEqual(READ);
  });

  it('takes the read where a list is on the path, or the member holds a reference', async () => {
    const listed = { FunctionName: 'f', Layers: [REF, 'arn:layer:1'] };
    expect(await baselineOf(record(listed), { FunctionName: 'f', Layers: ['x', 'arn:layer:2'] })).toEqual({
      FunctionName: 'f',
      Layers: ['x', 'arn:layer:2'],
    });
    const both = env({ DB_PASSWORD: REF, TOKEN: `prefix-${REF}` });
    const read = env({ DB_PASSWORD: PLAINTEXT, TOKEN: `prefix-${PLAINTEXT}-changed` });
    expect(await baselineOf(record(both), read)).toEqual(read);
  });

  it('never seeds a member holding a reference or a mask, even when a change names it', () => {
    const read = env({ DB_PASSWORD: PLAINTEXT, MASKED: 'x', LOG_LEVEL: 'debug' });
    const baseline = structuredClone(read);
    const source = env({ DB_PASSWORD: REF, MASKED: '***', LOG_LEVEL: 'info' });
    const changes = ['DB_PASSWORD', 'MASKED', 'LOG_LEVEL'].map((m) => ({
      path: `Environment.Variables.${m}`,
      stateValue: undefined,
      awsValue: undefined,
    }));
    expect(seedPlainMembers(baseline, record(DECLARED), read, source, 'Environment', changes)).toEqual({
      wrote: true,
      skipped: 2,
    });
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, MASKED: 'x', LOG_LEVEL: 'info' }));
  });

  it('still reports the key unseeded when a change beside the seeded member was skipped', async () => {
    const declared = { FunctionName: 'f', Environment: { Variables: { DB_PASSWORD: REF, LOG_LEVEL: 'info', CFG: 'a' } } };
    const read = { FunctionName: 'f', Environment: { Variables: { DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug', CFG: { x: 1 } } } };
    const out = await baselineHoldingExpected({ logicalId: 'Fn', record: record(declared), read, provider });
    expect(out.seeded).toEqual(['Environment']);
    expect(out.unseeded).toEqual([{ key: 'Environment', reason: 'secret-beside' }]);
    expect((out.baseline['Environment'] as { Variables: unknown }).Variables).toEqual({
      DB_PASSWORD: PLAINTEXT,
      LOG_LEVEL: 'info',
      CFG: { x: 1 },
    });
  });

  it('skips Tags, a numeric path segment and a member AWS holds as an object', () => {
    const tags = { Tags: { a: REF, b: 'x' } };
    const tagRead = { Tags: { a: PLAINTEXT, b: 'y' } };
    const tagBase = structuredClone(tagRead);
    expect(
      seedPlainMembers(tagBase, record(tags), tagRead, tags, 'Tags', [{ path: 'Tags.b' } as never]).wrote
    ).toBe(false);
    const numbered = env({ DB_PASSWORD: REF, 0: 'v' });
    const numberedRead = env({ DB_PASSWORD: PLAINTEXT, 0: 'w' });
    const numberedBase = structuredClone(numberedRead);
    const changes = [{ path: 'Environment.Variables[0]' } as never];
    expect(seedPlainMembers(numberedBase, record(numbered), numberedRead, numbered, 'Environment', changes).wrote).toBe(false);
  });

  it('keeps the same-generation mark on a first capture that seeded only plain members', async () => {
    const deps = {
      logger: { debug: () => undefined },
      providerRegistry: { getProviderFor: () => ({ provider }) },
    } as never;
    const onlyMembers = record(DECLARED);
    await installExpectedBaseline(deps, 'Fn', onlyMembers, READ, { Fn: onlyMembers });
    expect(isSameGenerationBag(onlyMembers.observedProperties)).toBe(true);
    const mixed = record({ ...DECLARED, Timeout: 3 });
    await installExpectedBaseline(deps, 'Fn', mixed, { ...READ, Timeout: 9 }, { Fn: mixed });
    expect(isSameGenerationBag(mixed.observedProperties)).toBe(false);
  });

  it('addresses a member whose name holds a dot by the change keys', () => {
    const declared = { Params: { 'header.X-Secret': REF, 'header.X-Mode': 'a' } };
    const read = { Params: { 'header.X-Secret': PLAINTEXT, 'header.X-Mode': 'b' } };
    const base = structuredClone(read);
    const change = { path: 'Params.header.X-Mode', keys: ['Params', 'header.X-Mode'] } as never;
    seedPlainMembers(base, record(declared), read, declared, 'Params', [change]);
    expect(base).toEqual({ Params: { 'header.X-Secret': PLAINTEXT, 'header.X-Mode': 'a' } });
  });

  it('never drops a member the template declares as a secret that the earlier baseline lacks', () => {
    const prior = env({ LOG_LEVEL: 'info' });
    const base = structuredClone(READ);
    const change = { path: 'Environment.Variables.DB_PASSWORD' } as never;
    seedPlainMembers(base, record(DECLARED, { observedProperties: prior }), READ, prior, 'Environment', [change]);
    expect(base).toEqual(READ);
  });

  it('seeds beside a secret held in a list elsewhere in the key', async () => {
    const declared = { Integration: { Responses: [{ Template: REF }], TimeoutInMillis: 5000 } };
    const read = { Integration: { Responses: [{ Template: PLAINTEXT }], TimeoutInMillis: 6000 } };
    const masked = record(declared, { observedMaskedLeaves: [['Integration', 'Responses', 0, 'Template']] });
    const base = structuredClone(read);
    seedPlainMembers(base, masked, read, declared, 'Integration', [{ path: 'Integration.TimeoutInMillis' } as never]);
    expect(base).toEqual({ Integration: { Responses: [{ Template: PLAINTEXT }], TimeoutInMillis: 5000 } });
  });

  it('import lists a partly seeded key once, as holding a secret beside reported settings', () => {
    const info: string[] = [];
    const warn: string[] = [];
    const logger = { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) };
    const outcome = {
      baseline: {},
      seeded: ['Environment', 'Timeout'],
      unseeded: [
        { key: 'Environment', reason: 'secret-beside' as const },
        { key: 'Timeout', reason: 'unresolved' as const },
      ],
      compared: true,
    };
    reportDeployedDifferences(logger as never, 'App', new Map([['Fn', { resourceType: TYPE, outcome }]]));
    expect(info.join('\n')).toContain('Fn (Timeout)');
    expect(info.join('\n')).not.toContain('Environment');
    expect(warn.join('\n')).toContain('Environment (holds a secret; the settings beside it are reported)');
  });

  it('skips a key a dotted verbatim policy path starts with', () => {
    const declared = { StreamSpecification: { StreamViewType: 'NEW_IMAGE', Note: REF } };
    const read = { StreamSpecification: { StreamViewType: 'KEYS_ONLY', Note: PLAINTEXT } };
    const base = structuredClone(read);
    const rec = { ...record(declared), resourceType: 'AWS::DynamoDB::Table' };
    const change = { path: 'StreamSpecification.StreamViewType' } as never;
    expect(seedPlainMembers(base, rec, read, declared, 'StreamSpecification', [change]).wrote).toBe(false);
  });
});
