import { describe, it, expect } from 'vite-plus/test';
import {
  attributeMovedByChangedProperty,
  iamPathOfArn,
} from '../../../src/analyzer/diff-calculator/shared.js';

/**
 * go-to-k/cdkd#7538: a user's or group's ARN carries its path, so a changed
 * `Path` promotes the ARN's readers (and `export-change-guard.ts` refuses it
 * while an import holds the ARN). A REMOVED Path keeps the live path, as
 * CloudFormation does, so it moves nothing: neither promotion nor refusal.
 */
describe.each(['AWS::IAM::User', 'AWS::IAM::Group'])('%s Arn moved by Path', (type) => {
  const moved = (oldValue: unknown, newValue: unknown): boolean =>
    attributeMovedByChangedProperty(type, 'Arn', new Set(['Path']), (prop) =>
      prop === 'Path' ? { oldValue, newValue } : undefined
    );

  it('a removed Path moves nothing', () => {
    expect(moved('/a/', undefined)).toBe(false);
    expect(moved('/a/', null)).toBe(false);
  });

  it('a changed declared Path moves the ARN', () => {
    expect(moved('/a/', '/b/')).toBe(true);
    expect(moved('/a/', '/')).toBe(true);
  });

  it('a Path declared against a record without one moves it (the record may follow a kept removal)', () => {
    expect(moved(undefined, '/b/')).toBe(true);
    expect(moved(undefined, '/')).toBe(true);
  });

  it('an equal Path, an empty one read as /, and an unresolved one', () => {
    expect(moved('/', '')).toBe(false);
    expect(moved('/a/', { 'Fn::Sub': '/${X}/' })).toBe(true);
  });

  it('no Path change moves nothing', () => {
    expect(attributeMovedByChangedProperty(type, 'Arn', new Set(['Tags']))).toBe(false);
  });
});

/**
 * go-to-k/cdkd#7575: after a kept removal the record names no `Path`, so a
 * re-declared one is compared with the path in the RECORDED `Arn`: the same
 * path moves nothing, another one moves it, and an unreadable ARN stays a move.
 */
describe.each([
  ['AWS::IAM::User', 'user'],
  ['AWS::IAM::Group', 'group'],
])('%s Arn against the recorded ARN when the record names no Path', (type, kind) => {
  const arn = (path: string) => `arn:aws:iam::123456789012:${kind}${path}name`;
  const moved = (newValue: unknown, recorded?: Record<string, unknown>): boolean =>
    attributeMovedByChangedProperty(
      type,
      'Arn',
      new Set(['Path']),
      (prop) => (prop === 'Path' ? { oldValue: undefined, newValue } : undefined),
      recorded
    );

  it('re-declaring the kept path moves nothing', () => {
    expect(moved('/a/', { Arn: arn('/a/') })).toBe(false);
    expect(moved('/', { Arn: arn('/') })).toBe(false);
    expect(moved('/a/b/', { Arn: arn('/a/b/') })).toBe(false);
  });

  it('declaring another path moves it', () => {
    expect(moved('/b/', { Arn: arn('/a/') })).toBe(true);
    expect(moved('/', { Arn: arn('/a/') })).toBe(true);
  });

  it.each([
    ['no recorded attributes', undefined],
    ['no recorded Arn', {}],
    ['a redacted Arn', { Arn: '***' }],
    ['a non-IAM Arn', { Arn: 'arn:aws:sqs:us-east-1:123456789012:q' }],
    ['a role Arn', { Arn: 'arn:aws:iam::123456789012:role/a/name' }],
  ])('stays a move with %s', (_label, recorded) => {
    expect(moved('/a/', recorded)).toBe(true);
  });

  it('a recorded Path still decides on its own, whatever the ARN says', () => {
    expect(
      attributeMovedByChangedProperty(
        type,
        'Arn',
        new Set(['Path']),
        () => ({ oldValue: '/a/', newValue: '/b/' }),
        { Arn: arn('/b/') }
      )
    ).toBe(true);
  });
});

describe('iamPathOfArn', () => {
  it.each([
    ['arn:aws:iam::1:user/name', '/'],
    ['arn:aws:iam::1:user/a/name', '/a/'],
    ['arn:aws-cn:iam::1:group/a/b/name', '/a/b/'],
    ['arn:aws:iam::1:user/a:b/name', '/a:b/'],
  ])('%s -> %s', (arn, path) => {
    expect(iamPathOfArn(arn)).toBe(path);
  });

  it.each([
    undefined,
    7,
    '***',
    'arn:aws:iam::1:user/a/***',
    'arn:aws:iam::1:user',
    'arn:aws:iam::1:user/a/',
    'arn:aws:iam::1:role/x',
  ])(
    'refuses %s',
    (arn) => {
      expect(iamPathOfArn(arn)).toBeUndefined();
    }
  );
});
