import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { GetParameterCommand, GetParametersCommand } from '@aws-sdk/client-ssm';

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});
const send = vi.hoisted(() => vi.fn());
const regions = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clientsIn = (region?: string) => ({
    ssm: {
      send: (command: unknown) => {
        regions.push(region);
        return send(command);
      },
    },
    configuredRegion: region,
    destroy: () => undefined,
    withRegion: (other: string): unknown => clientsIn(other),
  });
  return {
    getAwsClients: () => clientsIn('us-east-1'),
    AwsClients: vi.fn((options?: { region?: string }) => clientsIn(options?.region)),
  };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

interface Stored {
  value: string;
  type?: string;
}
let store: Record<string, Stored>;
let refuseBatches: boolean;
let inFlight: number;
let mostInFlight: number;

const names = (kind: 'batch' | 'single'): string[][] =>
  send.mock.calls
    .map(([command]) => command as GetParameterCommand | GetParametersCommand)
    .filter((command) => command instanceof GetParametersCommand === (kind === 'batch'))
    .map((command) =>
      command instanceof GetParametersCommand ? command.input.Names! : [command.input.Name!]
    );

beforeEach(() => {
  store = {};
  regions.length = 0;
  refuseBatches = false;
  inFlight = 0;
  mostInFlight = 0;
  send.mockReset();
  send.mockImplementation(async (command: GetParameterCommand | GetParametersCommand) => {
    inFlight++;
    mostInFlight = Math.max(mostInFlight, inFlight);
    await Promise.resolve();
    inFlight--;
    if (command instanceof GetParametersCommand) {
      if (refuseBatches) {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }
      const asked = command.input.Names!;
      return {
        Parameters: asked
          .filter((name) => Object.hasOwn(store, name))
          .map((Name) => ({ Name, Value: store[Name]!.value, Type: store[Name]!.type ?? 'String' })),
        InvalidParameters: asked.filter((name) => !Object.hasOwn(store, name)),
      };
    }
    const name = command.input.Name!;
    if (!Object.hasOwn(store, name)) {
      throw Object.assign(new Error('UnknownError'), { name: 'ParameterNotFound' });
    }
    return { Parameter: { Name: name, Value: store[name]!.value, Type: store[name]!.type ?? 'String' } };
  });
});

const templateOf = (paths: string[]): CloudFormationTemplate =>
  ({
    Parameters: Object.fromEntries(
      paths.map((Default, i) => [`P${i}`, { Type: 'AWS::SSM::Parameter::Value<String>', Default }])
    ),
    Resources: Object.fromEntries(
      paths.map((_, i) => [`R${i}`, { Type: 'AWS::SQS::Queue', Properties: { A: { Ref: `P${i}` } } }])
    ),
  }) as never;
const range = (n: number): string[] => Array.from({ length: n }, (_, i) => `/app/p${i}`);
const fill = (paths: string[]): void => {
  for (const path of paths) store[path] = { value: `v${path}` };
};
const bind = (paths: string[]) =>
  new IntrinsicFunctionResolver('us-east-1').resolveParameters(templateOf(paths));
const expected = (paths: string[]) => Object.fromEntries(paths.map((p, i) => [`P${i}`, `v${p}`]));

describe('SSM-typed parameters are read in batches (#9950)', () => {
  it.each([
    [0, 0, 0],
    [1, 0, 1],
    [2, 1, 0],
    [10, 1, 0],
    [11, 2, 0],
    [45, 5, 0],
  ])('%i parameters take %i batch and %i single calls', async (count, batches, singles) => {
    const paths = range(count);
    fill(paths);
    expect({ ...(await bind(paths)) }).toEqual(expected(paths));
    expect(names('batch')).toHaveLength(batches);
    expect(names('single')).toHaveLength(singles);
    expect(names('batch').flat()).toEqual(batches ? paths : []);
    expect(mostInFlight).toBe(Math.max(1, Math.min(3, batches)) * (count === 0 ? 0 : 1));
  });

  it('reads each name on its own where the batch call is refused', async () => {
    const paths = range(45);
    fill(paths);
    refuseBatches = true;
    expect({ ...(await bind(paths)) }).toEqual(expected(paths));
    expect(names('batch').length).toBeLessThanOrEqual(3);
    expect(names('single').flat()).toEqual(paths);
  });

  it('reports a missing name as a single read does', async () => {
    fill(['/app/p0']);
    await expect(bind(['/app/p0', '/app/gone'])).rejects.toThrow(
      'SSM parameter /app/gone (the value of template parameter P1) was not found in region us-east-1'
    );
    expect(names('single')).toEqual([['/app/gone']]);
  });

  it('reads a version, a label and an ARN on their own', async () => {
    const paths = ['/app/a', '/app/b', '/app/a:3', 'arn:aws:ssm:us-east-1:123456789012:parameter/x'];
    fill(paths);
    expect({ ...(await bind(paths)) }).toEqual(expected(paths));
    expect(names('batch')).toEqual([['/app/a', '/app/b']]);
    expect(names('single').flat()).toEqual(paths.slice(2));
  });

  it('refuses a SecureString from a batch without showing its ciphertext', async () => {
    fill(['/app/a']);
    store['/app/s'] = { value: 'CIPHERTEXT', type: 'SecureString' };
    const error = await bind(['/app/a', '/app/s']).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain('It is a SecureString');
    expect((error as Error).message).not.toContain('CIPHERTEXT');
  });

  it('leaves an unreferenced parameter and a key a parent may have taken from a secret out', async () => {
    fill(['/app/a', '/app/b', '/app/c']);
    const template = templateOf(['/app/a', '/app/b', '/app/c', '/cdk-bootstrap/version']);
    delete template.Resources['R3'];
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolveParameters(
      template,
      { P0: '/app/a', P1: '/app/b' },
      { inheritedSecrets: new Map([['secret-text', '{{resolve:secretsmanager:s}}']]) }
    );
    expect(names('batch')).toEqual([]);
    expect(names('single').flat()).toEqual(['/app/a', '/app/b', '/app/c']);
  });

  it('reads in the region of the stack, and a name once', async () => {
    fill(['/app/a', '/app/b']);
    const resolver = new IntrinsicFunctionResolver('eu-west-1');
    await resolver.resolveParameters(templateOf(['/app/a', '/app/b', '/app/a']));
    expect(names('batch')).toEqual([['/app/a', '/app/b']]);
    expect(regions).toEqual(['eu-west-1']);
  });

  it('takes a value this run writes from its preview, never from AWS', async () => {
    fill(['/app/a', '/app/b', '/app/new']);
    const resolver = new IntrinsicFunctionResolver('us-east-1', {
      previewedSsm: (name) =>
        name === '/app/new' ? ({ kind: 'known', value: 'written' } as never) : undefined,
    });
    const bound = await resolver.resolveParameters(templateOf(['/app/a', '/app/b', '/app/new']));
    expect(bound['P2']).toBe('written');
    expect(names('batch')).toEqual([['/app/a', '/app/b']]);
  });

  it('leaves a NoEcho key and every key beside a hidden one out', async () => {
    fill(['/app/a', '/app/b', '/app/c']);
    const template = templateOf(['/app/a', '/app/b', '/app/c']);
    (template.Parameters!['P2'] as { NoEcho?: boolean }).NoEcho = true;
    await new IntrinsicFunctionResolver('us-east-1').resolveParameters(template);
    expect(names('batch')).toEqual([['/app/a', '/app/b']]);
    send.mockClear();
    await new IntrinsicFunctionResolver('us-east-1').resolveParameters(
      templateOf(['/app/a', '/app/b']),
      { P0: '/app/a', P1: '/app/b' },
      { hidden: new Set(['P0']) }
    );
    expect(names('batch')).toEqual([]);
  });
});
