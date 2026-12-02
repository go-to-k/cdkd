import { describe, it, expect } from 'vite-plus/test';
import { attributeMovedByChangedProperty } from '../../../src/analyzer/diff-calculator/shared.js';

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
