import { describe, expect, it, vi } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const lines = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const logger: Record<string, unknown> = { debug: log, info: log, warn: log, error: log };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

const resolve = async (value: unknown, parameter: Record<string, unknown>, held: unknown) => {
  lines.length = 0;
  const template = {
    Parameters: { P: parameter },
    Resources: { R: { Type: 'AWS::SQS::Queue', Properties: { V: value } } },
  } as unknown as CloudFormationTemplate;
  return new IntrinsicFunctionResolver('us-east-1').resolve(value, {
    template,
    resources: {},
    parameters: { P: held },
    recordedSecretValues: new Map(),
  });
};

const READS: Record<string, unknown> = {
  Join: { 'Fn::Join': ['', ['x-', { Ref: 'P' }, '-y']] },
  Sub: { 'Fn::Sub': 'x-${P}-y' },
  'nested Join': { 'Fn::Join': ['.', ['a', { 'Fn::Join': ['', ['x-', { Ref: 'P' }, '-y']] }]] },
};

describe('the debug line of a text with a short NoEcho parameter', () => {
  it.each(Object.entries(READS))('hides the text of the first %s that reads it', async (_n, value) => {
    expect(await resolve(value, { Type: 'String', NoEcho: true }, 'k9X')).toContain('x-k9X-y');
    expect(lines.some((line) => line.includes('Resolved Fn::'))).toBe(true);
    expect(lines.filter((line) => line.includes('k9X'))).toEqual([]);
  });

  it('hides a short number', async () => {
    expect(await resolve(READS['Sub'], { Type: 'Number', NoEcho: 'true' }, 947)).toBe('x-947-y');
    expect(lines.filter((line) => line.includes('947'))).toEqual([]);
  });

  it('hides a short item of a list', async () => {
    const joined = { 'Fn::Join': ['', ['x-', { 'Fn::Select': [1, { Ref: 'P' }] }, '-y']] };
    const list = { Type: 'CommaDelimitedList', NoEcho: true };
    expect(await resolve(joined, list, ['m8Y', 'k9X'])).toBe('x-k9X-y');
    expect(lines.some((line) => line.includes('Resolved Fn::Join'))).toBe(true);
    expect(lines.filter((line) => line.includes('k9X'))).toEqual([]);
  });

  it('shows the text of a parameter that is not NoEcho', async () => {
    await resolve(READS['Join'], { Type: 'String' }, 'k9X');
    expect(lines).toContain('Resolved Fn::Join: x-k9X-y');
  });
});
