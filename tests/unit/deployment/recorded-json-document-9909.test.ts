/**
 * Recorded JSON text holds the reference a secret came from, not whether `Fn::ToJsonString` wrote
 * it. Every reader that fills the reference again refuses a value that would need escaping, unless
 * it is the one the deploy wrote (go-to-k/cdkd#9909).
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const secret = vi.hoisted(() => ({ versions: {} as Record<string, string>, current: '' }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const send = async (command: { input: { VersionId?: string } }): Promise<unknown> => {
    const id = command.input.VersionId ?? secret.current;
    if (secret.versions[id] === undefined) {
      throw Object.assign(new Error('no such version'), { name: 'ResourceNotFoundException' });
    }
    return { SecretString: secret.versions[id], VersionId: id };
  };
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: { send, config: { region: async () => region } },
    credentialConfig: {},
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});

import { resolveStateSecretExpressions } from '../../../src/cli/commands/drift/secret-resolution.js';
import { DriftSecretResolvers } from '../../../src/cli/commands/drift/secret-resolution.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveReplayProps } from '../../../src/deployment/rollback-executor/replay-props.js';
import { ReplayResolvers } from '../../../src/deployment/rollback-executor/replay-secrets.js';

const REF = '{{resolve:secretsmanager:pw}}';
const V1 = 'a1b2c3d4-0000-1111-2222-333333333333';
const V2 = 'b1b2c3d4-0000-1111-2222-333333333333';
const DOCUMENT = `{"user":"u","pw":"${REF}"}`;
const OTHER = '{{resolve:secretsmanager:other}}';
const TWO_REGIONS = 'two';
const provenance = (version: string): Record<string, unknown> =>
  version === TWO_REGIONS
    ? { [REF]: { region: 'us-east-1' }, [OTHER]: { region: 'eu-west-1' } }
    : { [REF]: { region: 'us-east-1', versions: [version] } };

const record = (value: string, version: string | undefined) => ({
  physicalId: 'p',
  resourceType: 'AWS::SSM::Parameter',
  properties: { Value: value },
  attributes: {},
  dependencies: [],
  ...(version !== undefined && { referenceProvenance: provenance(version) }),
});

const READERS: Record<string, (value: string, version?: string) => Promise<unknown>> = {
  drift: async (value, version) => {
    const r = record(value, version);
    const resolved = await resolveStateSecretExpressions(
      r.properties,
      new DriftSecretResolvers('us-east-1'),
      new Map(),
      {
        logicalId: 'R',
        consumerRegion: 'us-east-1',
        producerRegions: { regions: [], complete: true },
        record: r,
      }
    );
    return resolved['Value'];
  },
  rollback: async (value, version) => {
    const r = record(value, version);
    const resolved = await resolveReplayProps(
      r.properties,
      new ReplayResolvers('us-east-1'),
      new Map(),
      { region: 'us-east-1' } as never,
      'R',
      r
    );
    return resolved!['Value'];
  },
  'cross-stack read': (value, version) =>
    new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'O', Region: 'us-east-1' } },
      {
        template: { Resources: {} },
        resources: {},
        parameters: {},
        stackName: 'Consumer',
        recordedSecretValues: new Map(),
        stateBackend: {
          listStacks: async () => [{ stackName: 'Producer', region: 'us-east-1' }],
          getState: async () => ({
            state: {
              version: 12,
              stackName: 'Producer',
              region: 'us-east-1',
              resources: {},
              outputs: { O: value },
              ...(version !== undefined && {
                outputReferenceProvenance: { O: provenance(version) },
              }),
              lastModified: 1,
            },
            etag: 'e',
          }),
        },
      } as never
    ),
};

describe.each(Object.entries(READERS))('a recorded JSON document filled by %s', (name, read) => {
  beforeEach(() => {
    secret.versions = { [V1]: 'plain-password', [V2]: 'pa"ss\\word' };
    secret.current = V2;
  });

  it('is refused when the value now needs escaping', async () => {
    await expect(read(DOCUMENT)).rejects.toThrow(/recorded JSON document/);
    const error = await read(DOCUMENT).catch((e: unknown) => String(e));
    expect(error).not.toContain('pa"ss');
    expect(error).toContain('cdkd deploy');
  });

  it.each([`CFG={"pw":"${REF}"}`, `a {} "[" {"x":["${REF}"]} b`])(
    'is refused inside a longer text too (%s)',
    async (text) => {
      await expect(read(text)).rejects.toThrow(/recorded JSON document/);
      expect(await read(text, V2)).toBe(text.replace(REF, 'pa"ss\\word'));
      expect(await read(`curl -u "${REF}" [x]`)).toBe('curl -u "pa"ss\\word" [x]');
    }
  );

  it('takes the value the deploy wrote, as it wrote it', async () => {
    expect(await read(DOCUMENT, V2)).toBe('{"user":"u","pw":"pa"ss\\word"}');
  });

  it('takes a value that needs no escaping, and any value outside JSON text', async () => {
    expect(await read(`x ${REF}`)).toBe('x pa"ss\\word');
    expect(await read(REF)).toBe('pa"ss\\word');
    secret.current = V1;
    expect(await read(DOCUMENT)).toBe('{"user":"u","pw":"plain-password"}');
  });

  it('refuses a moved value, or uses the version it was deployed with', async () => {
    if (name === 'drift') await expect(read(DOCUMENT, V1)).rejects.toThrow(/recorded JSON/);
    else expect(await read(DOCUMENT, V1)).toBe('{"user":"u","pw":"plain-password"}');
  });


  it('is refused where its references are read in two Regions', async () => {
    await expect(read(`{"a":"${REF}","b":"${OTHER}"}`, TWO_REGIONS)).rejects.toThrow(
      /recorded JSON document/
    );
    expect(await read(`a ${REF} b ${OTHER}`, TWO_REGIONS)).toBe('a pa"ss\\word b pa"ss\\word');
  });
});
