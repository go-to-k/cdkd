/**
 * go-to-k/cdkd#8754: Cloud Control refuses every in-place update of a type
 * whose top-level `required` list holds a key that is write-only and
 * create-only (a DataZone project's `DomainIdentifier`): the read model never
 * holds the key, so a patch without it fails model validation, and a patch
 * adding it is a create-only change.
 *
 * The population is derived here from the RAW registry captures, not from the
 * generated snapshots the code reads, and every registry type is walked: each
 * type of the shape must be refused by the deploy's plan check and by
 * `cdkd drift --revert`, and no other type may gain a refusal.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';
import {
  CC_UPDATE_REFUSED_MEMBERS,
  ccUpdateRefusedRevertReason,
  findCcUpdateRefusedMembers,
  requiredWriteOnlyCreateOnlyKeys,
} from '../../../src/provisioning/cc-update-refused-members.js';

type TypesOf<T> = { types: Record<string, T> };
const fixture = <T>(name: string): Record<string, T> =>
  (JSON.parse(readFileSync(`tests/fixtures/${name}`, 'utf8')) as TypesOf<T>).types;

const REQUIRED = fixture<string[][]>('cfn-registry-top-level-required.json');
const CREATE_ONLY = fixture<string[][]>('cfn-registry-create-only-paths.json');
const SECRET_PATHS = fixture<{ writeOnly?: string[][] }>('cfn-registry-secret-paths.json');

const topLevel = (paths: string[][] | undefined): Set<string> =>
  new Set((paths ?? []).filter((path) => path.length === 1).map((path) => path[0]!));

/** Every registry type, with its required write-only create-only top-level keys. */
const POPULATION = new Map<string, string[]>();
for (const [type, required] of Object.entries(REQUIRED)) {
  const writeOnly = topLevel(SECRET_PATHS[type]?.writeOnly);
  const createOnly = topLevel(CREATE_ONLY[type]);
  const keys = [...topLevel(required)].filter((key) => writeOnly.has(key) && createOnly.has(key));
  if (keys.length > 0) POPULATION.set(type, keys);
}

/** A bag declaring every required key of the type. */
function bagOf(type: string): Record<string, unknown> {
  return Object.fromEntries([...topLevel(REQUIRED[type])].map((key) => [key, 'v']));
}

function updateOf(type: string): {
  changes: Map<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
} {
  const bag = bagOf(type);
  return {
    changes: new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: type,
          desiredProperties: { ...bag, Description: 'new' },
          propertyChanges: [
            { path: 'Description', oldValue: 'old', newValue: 'new', requiresReplacement: false },
          ],
        },
      ],
    ]),
    stateResources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        provisionedBy: 'cc-api',
        properties: { ...bag, Description: 'old' },
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
  };
}

describe('every type with a required write-only create-only top-level key (#8754)', () => {
  it('derives a non-empty population from the captures, the measured type in it', () => {
    // A literal floor the derivation does not read: 22 types at the
    // 2026-12-20 schema refresh. A refresh may add types, never empty it.
    expect(POPULATION.size).toBeGreaterThanOrEqual(22);
    expect(POPULATION.get('AWS::DataZone::Project')).toEqual(['DomainIdentifier']);
    expect(Object.keys(REQUIRED).length).toBeGreaterThan(1000);
  });

  it('names the same keys the code derives, for every registry type', () => {
    const mismatched = Object.keys(REQUIRED).filter(
      (type) =>
        JSON.stringify([...requiredWriteOnlyCreateOnlyKeys(type)].sort()) !==
        JSON.stringify([...(POPULATION.get(type) ?? [])].sort())
    );
    expect(mismatched).toEqual([]);
  });

  it("refuses each one's in-place Cloud Control update at the plan, and nothing else", () => {
    const wrong: string[] = [];
    for (const type of Object.keys(REQUIRED)) {
      const { refused } = findCcUpdateRefusedMembers({
        ...updateOf(type),
        routesToCloudControl: () => true,
      });
      const keys = POPULATION.get(type);
      if (keys === undefined) {
        // A listed row may still apply to the bag (none does for a bag of
        // required keys alone); a derived one never may.
        if (refused.length > 0 && !CC_UPDATE_REFUSED_MEMBERS.has(type)) wrong.push(`${type}: refused`);
        continue;
      }
      const derived = refused.filter((hit) => hit.row.paths.every((path) => path.length === 1));
      if (derived.length !== 1) {
        wrong.push(`${type}: ${derived.length} derived refusals`);
        continue;
      }
      if (derived[0]!.row.member !== keys.join(', ')) wrong.push(`${type}: ${derived[0]!.row.member}`);
    }
    expect(wrong).toEqual([]);
  });

  it("refuses each one's drift revert, and no other type's", () => {
    const wrong: string[] = [];
    for (const type of Object.keys(REQUIRED)) {
      const reason = ccUpdateRefusedRevertReason('R', type, bagOf(type));
      const keys = POPULATION.get(type);
      if (keys === undefined) {
        if (reason !== undefined && !CC_UPDATE_REFUSED_MEMBERS.has(type)) wrong.push(type);
      } else if (reason === undefined || !reason.includes(keys.join(', '))) {
        wrong.push(`${type}: ${reason}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('leaves an update the route sends to an SDK provider, and a replacement, alone', () => {
    for (const type of POPULATION.keys()) {
      expect(
        findCcUpdateRefusedMembers({ ...updateOf(type), routesToCloudControl: () => false }).refused
      ).toEqual([]);
      const { changes, stateResources } = updateOf(type);
      const change = changes.get('R')!;
      changes.set('R', {
        ...change,
        propertyChanges: [{ ...change.propertyChanges![0]!, requiresReplacement: true }],
      });
      expect(
        findCcUpdateRefusedMembers({ changes, stateResources, routesToCloudControl: () => true })
          .refused
      ).toEqual([]);
    }
  });
});
