/**
 * Arity is the moved function's parameter count (minus `this`), not the delegator's, so a dropped
 * last parameter fails.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/codebuild/map-properties.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codebuild/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codebuild/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codebuild/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/codebuild/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { CodeBuildProvider } from '../../../src/provisioning/providers/codebuild-provider.js';
import * as mapProps from '../../../src/provisioning/providers/codebuild/map-properties.js';
import * as create from '../../../src/provisioning/providers/codebuild/create.js';
import * as update from '../../../src/provisioning/providers/codebuild/update.js';
import * as del from '../../../src/provisioning/providers/codebuild/delete.js';
import * as readState from '../../../src/provisioning/providers/codebuild/read-state.js';

type Module = Record<string, unknown>;

const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['mapSource', mapProps, 'mapSource', 2],
  ['mapArtifacts', mapProps, 'mapArtifacts', 2],
  ['mapProperties', mapProps, 'mapProperties', 2],
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['createWebhook', create, 'createWebhook', 2],
  ['createWebhookOnNewProject', create, 'createWebhookOnNewProject', 2],
  ['reconcileWebhook', update, 'reconcileWebhook', 3],
  ['applyVisibility', update, 'applyVisibility', 2],
  ['update', update, 'update', 6],
  ['delete', del, 'deleteImpl', 5],
  ['readCurrentState', readState, 'readCurrentState', 5],
  ['readResourceAbsence', readState, 'readResourceAbsence', 3],
  ['recreatedCopyIdentity', readState, 'recreatedCopyIdentity', 3],
  ['import', readState, 'importImpl', 1],
];

const MODULES: Module[] = [mapProps, create, update, del, readState];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  MODULES.flatMap((m) =>
    Object.values(m).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('CodeBuildProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(CodeBuildProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((CodeBuildProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(CodeBuildProvider.prototype).length).toBe(
      own.length + 11
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of MODULES) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new CodeBuildProvider();
      const target = mod[fn] as ReturnType<typeof vi.fn>;
      const result = Symbol(`${fn} result`);
      target.mockReturnValue(result);
      const args = Array.from({ length: arity }, (_, i) => Symbol(`${method} arg ${i}`));

      const returned = (provider as unknown as Record<string, (...a: unknown[]) => unknown>)[
        method
      ]!(...args);

      expect(returned).toBe(result);
      expect(target).toHaveBeenCalledTimes(1);
      expect(target.mock.calls[0]).toEqual(args);
      expect(target.mock.contexts[0]).toBe(provider);
      for (const spy of allSpies()) if (spy !== target) expect(spy).not.toHaveBeenCalled();
    });
  }
});
