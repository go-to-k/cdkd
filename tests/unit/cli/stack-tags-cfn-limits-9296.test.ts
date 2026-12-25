/**
 * go-to-k/cdkd#9296: stack tags CloudFormation refuses at CreateChangeSet (an `aws:` key in any
 * case, more than 50 tags, a key outside 1-128 or a value outside 1-256 characters) are refused
 * before the deploy, from the manifest's StackProps.tags or the --tags / cdk.json override.
 */

import { describe, it, expect } from 'vite-plus/test';
import {
  CFN_STACK_TAG_LIMITS,
  refuseInvalidStackTags,
  stackTagsProblem,
} from '../../../src/cli/options/stack-tags.js';

function tagsOf(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 'v']));
}

describe('stackTagsProblem (#9296)', () => {
  const { maxTags, maxKeyLength, maxValueLength } = CFN_STACK_TAG_LIMITS;

  it('pins the limits CloudFormation measured', () => {
    expect(CFN_STACK_TAG_LIMITS).toEqual({ maxTags: 50, maxKeyLength: 128, maxValueLength: 256 });
  });

  const accepted: [string, Record<string, string>][] = [
    ['no tags', {}],
    ['exactly the tag limit', tagsOf(maxTags)],
    ['a key at the length limit', { ['k'.repeat(maxKeyLength)]: 'v' }],
    ['a value at the length limit', { k: 'v'.repeat(maxValueLength) }],
    ['a one-character key and value', { k: 'v' }],
    ['a key with aws: inside, not as a prefix', { 'team:aws:x': 'v' }],
    ['a key starting with "aws" but no colon', { awsAccount: 'v' }],
    ['multi-byte characters counted as code points', { ['🏷'.repeat(maxKeyLength)]: '値'.repeat(maxValueLength) }],
  ];
  it.each(accepted)('accepts %s', (_label, tags) => {
    expect(stackTagsProblem(tags)).toBeUndefined();
  });

  const refused: [string, Record<string, string>, RegExp][] = [
    ['one over the tag limit', tagsOf(maxTags + 1), /51 stack tags, over CloudFormation's limit of 50/],
    ['an aws: key', { 'aws:bad': '1' }, /starts with "aws:"/],
    ['an AWS: key', { 'AWS:x': '1' }, /starts with "aws:"/],
    ['an Aws: key', { 'Aws:cost': '1' }, /starts with "aws:"/],
    ['a key one over the length limit', { ['k'.repeat(maxKeyLength + 1)]: 'v' }, /key is 129 characters long/],
    ['an empty key', { '': 'v' }, /key is 0 characters long/],
    ['a value one over the length limit', { k: 'v'.repeat(maxValueLength + 1) }, /value of stack tag .* is 257 characters long/],
    ['an empty value', { k: '' }, /value of stack tag .* is 0 characters long/],
  ];
  it.each(refused)('refuses %s', (_label, tags, message) => {
    expect(stackTagsProblem(tags)).toMatch(message);
  });

  it('never prints a tag value', () => {
    const value = 'secret-looking-'.repeat(20);
    expect(stackTagsProblem({ k: value })).not.toContain('secret-looking');
  });
});

describe('refuseInvalidStackTags (#9296)', () => {
  it("refuses a stack's own tags, naming the stack and the source", () => {
    expect(() =>
      refuseInvalidStackTags([{ stackName: 'Ok', tags: { a: '1' } }, { stackName: 'Bad', tags: { 'aws:x': '1' } }], undefined)
    ).toThrow(/Stack .*Bad.*starts with "aws:".*StackProps\.tags.*Nothing has been published or provisioned/);
  });

  it("checks the override instead of the stack's own tags", () => {
    expect(() =>
      refuseInvalidStackTags([{ stackName: 'S', tags: { 'aws:x': '1' } }], { team: 'a' })
    ).not.toThrow();
    expect(() => refuseInvalidStackTags([{ stackName: 'S', tags: { team: 'a' } }], tagsOf(51))).toThrow(
      /--tags \/ cdk\.json "tags"/
    );
  });

  it('passes stacks without tags', () => {
    expect(() => refuseInvalidStackTags([{ stackName: 'S' }], undefined)).not.toThrow();
  });
});
