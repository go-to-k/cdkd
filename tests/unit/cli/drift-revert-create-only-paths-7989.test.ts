/**
 * go-to-k/cdkd#7989: which create-only paths a drift revert would change.
 */
import { describe, it, expect } from 'vite-plus/test';
import { driftedCreateOnlyPaths } from '../../../src/cli/commands/drift/revert-create-only.js';

const change = (path: string, stateValue: unknown, awsValue: unknown) => ({
  path,
  stateValue,
  awsValue,
});

describe('driftedCreateOnlyPaths (go-to-k/cdkd#7989)', () => {
  it('a change at a create-only path', () => {
    expect(driftedCreateOnlyPaths([change('DhcpOptionsId', 'a', 'b')], [['DhcpOptionsId']])).toEqual(
      ['DhcpOptionsId']
    );
  });

  it('a change under a create-only path, an array index matching `*`', () => {
    expect(
      driftedCreateOnlyPaths([change('Tags[1].Value', 'a', 'b')], [['Tags', '*', 'Value']])
    ).toEqual(['Tags/*/Value']);
    expect(
      driftedCreateOnlyPaths([change('Tags[1].Value.Inner', 'a', 'b')], [['Tags', '*', 'Value']])
    ).toEqual(['Tags/*/Value']);
    expect(driftedCreateOnlyPaths([change('A.B.C', 1, 2)], [['A']])).toEqual(['A']);
  });

  it('no create-only path touched', () => {
    expect(driftedCreateOnlyPaths([change('Description', 'a', 'b')], [['Name']])).toEqual([]);
    expect(driftedCreateOnlyPaths([change('NameSuffix', 'a', 'b')], [['Name']])).toEqual([]);
  });

  it('a container change: only when the value AT the create-only path differs', () => {
    const paths = [['Source', 'StartingPosition']];
    expect(
      driftedCreateOnlyPaths(
        [change('Source', { StartingPosition: 'LATEST' }, { StartingPosition: 'TRIM_HORIZON' })],
        paths
      )
    ).toEqual(['Source/StartingPosition']);
    expect(
      driftedCreateOnlyPaths(
        [
          change(
            'Source',
            { StartingPosition: 'LATEST', BatchSize: 1 },
            { StartingPosition: 'LATEST', BatchSize: 2 }
          ),
        ],
        paths
      )
    ).toEqual([]);
  });

  it('leaves a path it cannot walk to the update', () => {
    expect(
      driftedCreateOnlyPaths([change('Rules', [{ Id: 'a' }], [{ Id: 'b' }])], [['Rules', '*', 'Id']])
    ).toEqual([]);
    expect(driftedCreateOnlyPaths([change('Source', 'x', { A: 1 })], [['Source', 'A']])).toEqual([]);
  });

  it('each path once', () => {
    expect(
      driftedCreateOnlyPaths([change('A.x', 1, 2), change('A.y', 1, 2)], [['A'], ['B']])
    ).toEqual(['A']);
  });
});

// The class over every type cdkd carries a schema for: a drifted leaf at or
// under any create-only path is refused, whatever the type or route, and a
// drifted key no create-only path starts with never is.
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';

describe('driftedCreateOnlyPaths over every snapshot type (go-to-k/cdkd#7989)', () => {
  const types = [...CREATE_ONLY_PATHS_SNAPSHOT.entries()].filter(([, paths]) => paths.length > 0);

  it('covers the population', () => {
    expect(types.length).toBeGreaterThan(100);
  });

  it('refuses a drifted leaf at or under every create-only path', () => {
    let cases = 0;
    for (const [, paths] of types) {
      for (const path of paths) {
        const leaf = path.map((s, i) => (s === '*' ? `[0]` : i === 0 ? s : `.${s}`)).join('');
        const under = `${leaf}.Inner`;
        const want = path.join('/');
        expect(driftedCreateOnlyPaths([change(leaf, 'a', 'b')], paths)).toContain(want);
        expect(driftedCreateOnlyPaths([change(under, 'a', 'b')], paths)).toContain(want);
        cases++;
      }
    }
    expect(cases).toBeGreaterThan(400);
  });

  it('never refuses a drifted key no create-only path starts with', () => {
    for (const [, paths] of types) {
      expect(
        driftedCreateOnlyPaths([change('CdkdNotAPropertyOfAnyType', 'a', 'b')], paths)
      ).toEqual([]);
    }
  });
});
