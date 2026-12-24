import { describe, it, expect, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';

// go-to-k/cdkd#8798: an Omics workflow's Cloud Control read model holds
// `ParameterTemplate.<input>.Description: ""` (a WDL input with no description),
// which the schema's `+` pattern refuses, so every patch is refused
// (`Model validation failed (#/ParameterTemplate/s/Description: failed
// validation constraint for keyword [pattern])`, measured). The #7799 re-send
// without the member is a change to the create-only `ParameterTemplate`, refused
// as NotUpdatable, which cdkd then misreported as "CloudFormation replaces the
// resource". Any empty member at or below a schema create-only path is the same
// class: the re-send is never made, and the first refusal carries the cause.
// A member ABOVE one, or beside one, changes no create-only value: re-sent.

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

// As production answers: the schema's paths plus the spec-replacement rows (#7070).
vi.mock('../../../src/provisioning/create-only-properties.js', async (original) => {
  const real = await original<typeof import('../../../src/provisioning/create-only-properties.js')>();
  return {
    ...real,
    getCreateOnlyPropertyPaths: (type: string) =>
      Promise.resolve(real.withSpecReplacementPaths(type, CAPTURE.get(type) ?? [])),
  };
});

import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { holdsMember, membersUnderCreateOnly } from '../../../src/provisioning/cc-create-only-empty-member.js';
import { withoutInPlaceTags } from '../../../src/provisioning/in-place-tag-types.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../src/analyzer/replacement-rules/spec-replacement-properties.generated.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const modelRefusal = (path: readonly string[]): Error =>
  Object.assign(
    new Error(
      `Model validation failed (#/${path.join('/')}: failed validation constraint for keyword [pattern])`
    ),
    { name: 'ValidationException' }
  );

/** The service-validation shape (#8033), its path camelCased as the service API spells it. */
const serviceRefusal = (path: readonly string[]): Error =>
  Object.assign(
    new Error(
      `1 validation error detected: Value '' at '${path
        .map((t) => t.charAt(0).toLowerCase() + t.slice(1))
        .join('.')}' failed to satisfy constraint: Member must have length greater than or equal to 1`
    ),
    { name: 'ValidationException' }
  );

/** A model holding `""` at `path` (or `{}` when `emptyObject`). */
function modelWithEmptyAt(path: readonly string[], emptyObject = false): Record<string, unknown> {
  const root: Record<string, unknown> = { Zz8798Changed: 'd1' };
  let node = root;
  path.forEach((token, i) => {
    if (i === path.length - 1) node[token] = emptyObject ? {} : '';
    else node = (node[token] = {}) as Record<string, unknown>;
  });
  return root;
}

/** Drive one refusal at `member` through the retry; returns the sends and the outcome. */
async function drive(
  type: string,
  member: readonly string[],
  refusal: (path: readonly string[]) => Error = modelRefusal,
  emptyObject = false
) {
  const sends: Array<readonly JsonPatchOp[]> = [];
  const retried = vi.fn();
  const outcome = await sendWithEmptyKeyRetry({
    patch: [{ op: 'add', path: '/Zz8798Changed', value: 'd2' }],
    desired: { Zz8798Changed: 'd2' },
    resourceType: type,
    removable: () => Promise.resolve(() => false),
    send: (p) => {
      sends.push(p);
      return sends.length === 1 ? Promise.reject(refusal(member)) : Promise.resolve('sent');
    },
    readLiveModel: () => Promise.resolve(modelWithEmptyAt(member, emptyObject)),
    onRetry: retried,
  }).then(
    (value) => ({ value, error: undefined }),
    (error: Error) => ({ value: undefined, error })
  );
  return { sends, retried, error: outcome.error };
}

const MEMBER = /^[A-Za-z_][A-Za-z0-9_]*$/; // what a model-validation pointer names
const at = (path: readonly string[], member: readonly string[]): boolean =>
  path.length <= member.length && path.every((t, i) => t === member[i] || (t === '*' && /^\d+$/.test(member[i]!)));

async function expectNotResent(type: string, member: readonly string[], refusal = modelRefusal) {
  const { sends, retried, error } = await drive(type, member, refusal);
  expect({ type, member, sends: sends.length }).toEqual({ type, member, sends: 1 });
  expect(retried).not.toHaveBeenCalled();
  expect(error?.message.startsWith(refusal(member).message)).toBe(true); // AWS's text first
  expect(error?.message).toContain(`the empty ${member.join('.')}, which is at or under`);
  expect(error?.message).toContain('go-to-k/cdkd#8798');
  expect(error?.message).not.toMatch(/CloudFormation replaces/);
}

async function expectResent(type: string, member: readonly string[], emptyObject = false) {
  const { sends, retried } = await drive(type, member, modelRefusal, emptyObject);
  expect({ type, member, sends: sends.length }).toEqual({ type, member, sends: 2 });
  expect(sends[1]).toContainEqual({ op: 'remove', path: `/${member.join('/')}` });
  expect(retried).toHaveBeenCalledTimes(1);
}

describe('go-to-k/cdkd#8798: an empty member the read model holds under a create-only path is never re-sent', () => {
  it('the Omics refusal propagates with its cause, sent once, in either refusal shape', async () => {
    for (const type of ['AWS::Omics::Workflow', 'AWS::Omics::WorkflowVersion']) {
      const member = ['ParameterTemplate', 's', 'Description'];
      await expectNotResent(type, member);
      await expectNotResent(type, member, serviceRefusal);
      const { error } = await drive(type, member);
      expect(error?.name).toBe('ValidationException'); // never the NotUpdatable remedy
    }
  });

  it('every registry create-only path: at or below it is not re-sent; above or beside it is', async () => {
    let [held, resentAbove, resentBeside, resentSpec] = [0, 0, 0, 0];
    for (const [type, captured] of CAPTURE) {
      // The spec-replacement rows are properties Cloud Control updates in place.
      const spec = new Set((SPEC_REPLACEMENT_PATHS.get(type) ?? []).map((p) => p.join('/')));
      const paths = withoutInPlaceTags(type, captured).filter((p) => !spec.has(p.join('/')));
      const covered = (member: readonly string[]) => paths.some((p) => at(p, member));
      for (const path of paths) {
        if (!path.every((t) => MEMBER.test(t))) continue; // `*` and escapes: no pointer names them
        for (const member of [path, [...path, 'Zz8798Member']]) {
          await expectNotResent(type, member);
          held++;
        }
        if (path.length < 2) continue;
        // Beside: a sibling under the same parent that no create-only path covers.
        const sibling = [...path.slice(0, -1), 'Zz8798Sibling'];
        if (!covered(sibling)) {
          await expectResent(type, sibling);
          resentBeside++;
        }
        // Above: the empty parent object, when no create-only path covers it.
        const parent = path.slice(0, -1);
        if (!covered(parent)) {
          await expectResentEmptyParent(type, parent);
          resentAbove++;
        }
      }
      // A spec-replacement row the schema leaves mutable: Cloud Control updates it, so re-sent.
      for (const row of SPEC_REPLACEMENT_PATHS.get(type) ?? []) {
        if (!row.every((t) => MEMBER.test(t)) || covered(row)) continue;
        await expectResent(type, row);
        resentSpec++;
      }
      await expectResent(type, ['Zz8798NotCreateOnly']);
    }
    // Literal floors: the capture's counts when this was written (4861 nameable paths).
    expect(held).toBeGreaterThanOrEqual(9000);
    expect(resentBeside).toBeGreaterThanOrEqual(200);
    expect(resentAbove).toBeGreaterThanOrEqual(200);
    expect(resentSpec).toBeGreaterThanOrEqual(10);
  });

  it('an empty member only the template carries keeps the retry (the read model lacks it)', async () => {
    const member = ['ParameterTemplate', 's', 'Description'];
    const declared = { s: { Description: '' } };
    // Absent, or under an ancestor that is not an object: the read model holds no such member.
    for (const live of [{ Name: 'wf' }, { ParameterTemplate: null }, { ParameterTemplate: { s: 'x' } }]) {
      const sends: Array<readonly JsonPatchOp[]> = [];
      const retried = vi.fn();
      await sendWithEmptyKeyRetry({
        patch: [{ op: 'add', path: '/ParameterTemplate', value: declared }],
        desired: { ParameterTemplate: declared },
        resourceType: 'AWS::Omics::Workflow',
        removable: () => Promise.resolve(() => false),
        send: (p) => {
          sends.push(p);
          return sends.length === 1 ? Promise.reject(modelRefusal(member)) : Promise.resolve('sent');
        },
        readLiveModel: () => Promise.resolve(live as Record<string, unknown>),
        onRetry: retried,
      });
      expect({ live, sends: sends.length }).toEqual({ live, sends: 2 });
      expect(sends[1]).toEqual([{ op: 'add', path: '/ParameterTemplate', value: { s: {} } }]);
      expect(retried).toHaveBeenCalledTimes(1);
    }
    expect(holdsMember({ a: { b: '' } }, ['a', 'b'])).toBe(true);
    expect(holdsMember({ a: [''] }, ['a', '0'])).toBe(true);
    expect(holdsMember({ a: null }, ['a', 'b'])).toBe(false);
  });

  it('an empty ARRAY: at or below a create-only path is not re-sent; elsewhere it is', async () => {
    const listRefusal = (path: readonly string[]): Error =>
      Object.assign(
        new Error(
          `Model validation failed (#/${path.join('/')}: expected minimum item count: 1, found: 0)`
        ),
        { name: 'ValidationException' }
      );
    const run = async (type: string, member: readonly string[]) => {
      const live: Record<string, unknown> = { Zz8798Changed: 'd1' };
      let node = live;
      member.forEach((t, i) => {
        if (i === member.length - 1) node[t] = [];
        else node = (node[t] = {}) as Record<string, unknown>;
      });
      const sends: Array<readonly JsonPatchOp[]> = [];
      const error = await sendWithEmptyKeyRetry({
        patch: [{ op: 'add', path: '/Zz8798Changed', value: 'd2' }],
        desired: { Zz8798Changed: 'd2' },
        resourceType: type,
        removable: () => Promise.resolve(() => false),
        send: (p) => {
          sends.push(p);
          return sends.length === 1 ? Promise.reject(listRefusal(member)) : Promise.resolve('sent');
        },
        readLiveModel: () => Promise.resolve(live),
        onRetry: vi.fn(),
      }).then(
        () => undefined,
        (e: Error) => e
      );
      return { sends, error };
    };
    // At the create-only list itself (VpcLink SubnetIds), and below a create-only object.
    for (const [type, member] of [
      ['AWS::ApiGatewayV2::VpcLink', ['SubnetIds']],
      ['AWS::Omics::Workflow', ['ParameterTemplate', 's', 'Zz8798List']],
    ] as const) {
      const { sends, error } = await run(type, member);
      expect({ member, sends: sends.length }).toEqual({ member, sends: 1 });
      expect(error?.message).toContain(`the empty ${member.join('.')}, which is at or under`);
    }
    // Control: the same empty list beside the create-only one is re-sent without it.
    const { sends } = await run('AWS::ApiGatewayV2::VpcLink', ['Zz8798List']);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toContainEqual({ op: 'remove', path: '/Zz8798List' });
  });

  it('a `*` path matches any index, and a lookup without a type matches nothing', async () => {
    const star = async () => [['Rules', '*', 'Name']] as const;
    expect(
      await membersUnderCreateOnly('T', [['Rules', '3', 'Name'], ['Rules'], ['Rules', '3', 'Name', 'X'], ['Other']], star)
    ).toEqual([
      ['Rules', '3', 'Name'],
      ['Rules', '3', 'Name', 'X'],
    ]);
    expect(await membersUnderCreateOnly(undefined, [['Rules']], star)).toEqual([]);
  });
});

/** The empty-object refusal shape (`{}` read back above a create-only member). */
async function expectResentEmptyParent(type: string, member: readonly string[]) {
  const refusal = (path: readonly string[]): Error =>
    Object.assign(
      new Error(
        `Model validation failed (#/${path.join('/')}: expected minimum property count: 1, found: 0)`
      ),
      { name: 'ValidationException' }
    );
  const { sends, retried } = await drive(type, member, refusal, true);
  expect({ type, member, sends: sends.length }).toEqual({ type, member, sends: 2 });
  expect(sends[1]).toContainEqual({ op: 'remove', path: `/${member.join('/')}` });
  expect(retried).toHaveBeenCalledTimes(1);
}
