import { describe, it, expect, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';

// go-to-k/cdkd#8798: an Omics workflow's Cloud Control read model holds
// `ParameterTemplate.<input>.Description: ""` (a WDL input with no description),
// which the schema's `+` pattern refuses, so every patch is refused
// (`Model validation failed (#/ParameterTemplate/s/Description: failed
// validation constraint for keyword [pattern])`, measured). The #7799 re-send
// without the member is a change to the create-only `ParameterTemplate`, refused
// as NotUpdatable, which cdkd then misreported as "CloudFormation replaces the
// resource". Any empty member at, above or below a create-only path is the same
// class: the re-send is never made, and the first refusal carries the cause.

const CAPTURE = new Map<string, string[][]>(
  Object.entries(
    (
      JSON.parse(
        readFileSync(
          new URL('../../fixtures/cfn-registry-create-only-paths.json', import.meta.url),
          'utf8'
        )
      ) as { types: Record<string, string[][]> }
    ).types
  )
);

vi.mock('../../../src/provisioning/create-only-properties.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: (type: string) => Promise.resolve(CAPTURE.get(type) ?? []),
}));

import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  createOnlyEmptyMemberCause,
  membersFixedAtCreation,
} from '../../../src/provisioning/cc-create-only-empty-member.js';
import { immutablePathsBeyondSchema } from '../../../src/provisioning/cc-update-immutable-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const patternRefusal = (path: readonly string[]): Error =>
  Object.assign(
    new Error(
      `Model validation failed (#/${path.join('/')}: failed validation constraint for keyword [pattern])`
    ),
    { name: 'ValidationException' }
  );

/** A model holding `""` at `path`. */
function modelWithEmptyAt(path: readonly string[]): Record<string, unknown> {
  const root: Record<string, unknown> = { Zz8798Changed: 'd1' };
  let node = root;
  path.forEach((token, i) => {
    if (i === path.length - 1) node[token] = '';
    else node = (node[token] = {}) as Record<string, unknown>;
  });
  return root;
}

/** Drive one refusal of `""` at `member` through the retry; returns the sends and the outcome. */
async function drive(type: string, member: readonly string[]) {
  const sends: Array<readonly JsonPatchOp[]> = [];
  const retried = vi.fn();
  const patch: JsonPatchOp[] = [{ op: 'add', path: '/Zz8798Changed', value: 'd2' }];
  const outcome = await sendWithEmptyKeyRetry({
    patch,
    desired: { Zz8798Changed: 'd2' },
    resourceType: type,
    removable: () => Promise.resolve(() => false),
    send: (p) => {
      sends.push(p);
      return sends.length === 1 ? Promise.reject(patternRefusal(member)) : Promise.resolve('sent');
    },
    readLiveModel: () => Promise.resolve(modelWithEmptyAt(member)),
    onRetry: retried,
  }).then(
    (value) => ({ value }),
    (error: Error) => ({ error })
  );
  return { sends, retried, outcome };
}

const MEMBER = /^[A-Za-z_][A-Za-z0-9_]*$/; // what a model-validation pointer names

describe('go-to-k/cdkd#8798: an empty member under a create-only path is never re-sent', () => {
  it('the Omics workflow refusal propagates with its cause, sent once', async () => {
    for (const type of ['AWS::Omics::Workflow', 'AWS::Omics::WorkflowVersion']) {
      const { sends, retried, outcome } = await drive(type, ['ParameterTemplate', 's', 'Description']);
      expect(sends).toHaveLength(1);
      expect(retried).not.toHaveBeenCalled();
      expect('error' in outcome).toBe(true);
      const error = (outcome as { error: Error }).error;
      expect(error.name).toBe('ValidationException'); // never the NotUpdatable remedy
      expect(error.message).toBe(
        patternRefusal(['ParameterTemplate', 's', 'Description']).message +
          createOnlyEmptyMemberCause([['ParameterTemplate', 's', 'Description']])
      );
      expect(error.message).not.toMatch(/CloudFormation replaces/);
    }
  });

  it('every registry create-only path: a member at or below it is not re-sent; a sibling key is', async () => {
    let cases = 0;
    for (const [type, paths] of CAPTURE) {
      for (const path of paths) {
        if (!path.every((t) => MEMBER.test(t))) continue; // `*` and escapes: no pointer names them
        for (const member of [path, [...path, 'Zz8798Member']]) {
          const { sends, retried, outcome } = await drive(type, member);
          expect({ type, member, sends: sends.length }).toEqual({ type, member, sends: 1 });
          expect(retried).not.toHaveBeenCalled();
          expect((outcome as { error?: Error }).error?.message).toContain('go-to-k/cdkd#8798');
          cases++;
        }
      }
      // Control: a top-level key no create-only or immutable path covers is still re-sent once.
      const control = ['Zz8798NotCreateOnly'];
      const { sends, retried } = await drive(type, control);
      expect({ type, sends: sends.length }).toEqual({ type, sends: 2 });
      expect(sends[1]).toContainEqual({ op: 'remove', path: '/Zz8798NotCreateOnly' });
      expect(retried).toHaveBeenCalledTimes(1);
    }
    // A literal floor: the capture held 4861 such paths (two members each) when this was written.
    expect(cases).toBeGreaterThanOrEqual(9000);
  });

  it('an immutable path beyond the schema counts, and a `*` path matches any index', async () => {
    const fixed = immutablePathsBeyondSchema('AWS::Cognito::UserPool');
    expect(fixed.length).toBeGreaterThan(0);
    const first = fixed[0]!;
    expect(await membersFixedAtCreation('AWS::Cognito::UserPool', [[...first, 'X']])).toEqual([
      [...first, 'X'],
    ]);
    const star = async () => [['Rules', '*', 'Name']] as const;
    expect(
      await membersFixedAtCreation('T', [['Rules', '3', 'Name'], ['Rules'], ['Other']], star)
    ).toEqual([['Rules', '3', 'Name'], ['Rules']]);
    expect(await membersFixedAtCreation(undefined, [['Rules']], star)).toEqual([]);
  });
});
