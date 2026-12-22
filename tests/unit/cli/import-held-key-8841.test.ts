/**
 * go-to-k/cdkd#8841: `cdkd import` never turns an access key the stack keeps for readers into a
 * current record (which a later delete could take); it refuses before anything is written.
 */
import { describe, it, expect } from 'vite-plus/test';
import { buildStackState } from '../../../src/cli/commands/import/stack-state.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { dropHeldSuperseded } from '../../../src/deployment/superseded-resources.js';
import type { StackState } from '../../../src/types/state.js';

const KEY = 'AWS::IAM::AccessKey';
const template = {
  Resources: { Key: { Type: KEY, Properties: { UserName: 'u' } } },
} as unknown as CloudFormationTemplate;
const existing = (held: boolean): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    supersededResources: [
      {
        logicalId: 'Key',
        supersededAt: 1,
        state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: { UserName: 'u' } },
        ...(held && { heldForCredentialReaders: { holders: [] } }),
      },
    ],
  }) as unknown as StackState;
const build = (state: StackState, physicalId = 'AKIAHELDEXAMPLE', outcome = 'imported') =>
  buildStackState(
    'S',
    'us-east-1',
    [{ logicalId: 'Key', resourceType: KEY, outcome: outcome as never, physicalId }],
    new TemplateParser(),
    template,
    state,
    true
  );

describe('cdkd import of a kept access key', () => {
  it('refuses, naming the IAM command, non-retryably', () => {
    let error: unknown;
    try {
      build(existing(true));
    } catch (e) {
      error = e;
    }
    expect(String(error)).toContain('Not importing Key');
    expect(String(error)).toContain('aws iam delete-access-key --user-name u --access-key-id AKIAHELDEXAMPLE');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it.each([
    ['a row that is not held', existing(false), 'AKIAHELDEXAMPLE', 'imported'],
    ['another key id', existing(true), 'AKIAOTHEREXAMPLE', 'imported'],
    ['a row not imported', existing(true), 'AKIAHELDEXAMPLE', 'skipped'],
  ])('imports %s', (_l, state, id, outcome) => {
    expect(() => build(state, id, outcome)).not.toThrow();
  });

  it('every writer dropping same-id rows keeps a held one: only IAM or a destroy drops it', () => {
    for (const held of [true, false]) {
      const state = existing(held);
      const host = { supersededResources: state.supersededResources };
      dropHeldSuperseded(host, {
        Key: { physicalId: 'AKIAHELDEXAMPLE', resourceType: KEY, properties: {} } as never,
      });
      expect(host.supersededResources?.length ?? 0).toBe(held ? 1 : 0);
    }
  });
});
