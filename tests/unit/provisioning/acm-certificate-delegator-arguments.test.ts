import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ acm: { send: vi.fn() } }),
}));

async function spyAll(load: () => Promise<Record<string, unknown>>) {
  const actual = await load();
  return Object.fromEntries(
    Object.entries(actual).map(([k, v]) => [k, typeof v === 'function' ? vi.fn() : v])
  );
}

vi.mock('../../../src/provisioning/providers/acm-certificate/create.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/acm-certificate/update.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/acm-certificate/delete.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/acm-certificate/read-state.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);
vi.mock('../../../src/provisioning/providers/acm-certificate/wait.js', (io) =>
  spyAll(io as () => Promise<Record<string, unknown>>)
);

import { ACMCertificateProvider } from '../../../src/provisioning/providers/acm-certificate-provider.js';
import * as create from '../../../src/provisioning/providers/acm-certificate/create.js';
import * as update from '../../../src/provisioning/providers/acm-certificate/update.js';
import * as del from '../../../src/provisioning/providers/acm-certificate/delete.js';
import * as readState from '../../../src/provisioning/providers/acm-certificate/read-state.js';
import * as wait from '../../../src/provisioning/providers/acm-certificate/wait.js';

type Module = Record<string, unknown>;

/**
 * Last column is the moved function's arity minus `this`, not the delegator's, so a dropped last
 * parameter fails.
 */
const DELEGATORS: ReadonlyArray<readonly [string, Module, string, number]> = [
  ['create', create, 'create', 4],
  ['refuseCreate', create, 'createPreflight', 4],
  ['cleanupRequestedCertificate', create, 'cleanupRequestedCertificate', 4],
  ['update', update, 'update', 6],
  ['updateTags', update, 'updateTags', 5],
  ['delete', del, 'deleteImpl', 5],
  ['readCurrentState', readState, 'readCurrentState', 4],
  ['import', readState, 'importImpl', 1],
  ['canonicalizeDriftPair', readState, 'canonicalizeDriftPair', 4],
  ['waitForCertificateIssued', wait, 'waitForCertificateIssued', 5],
  ['writeValidationRecords', wait, 'writeValidationRecords', 6],
  ['renderValidationOptions', wait, 'renderValidationOptions', 1],
];

const allSpies = (): ReturnType<typeof vi.fn>[] =>
  [create, update, del, readState, wait].flatMap((m) =>
    Object.values(m as Module).filter((v): v is ReturnType<typeof vi.fn> => vi.isMockFunction(v))
  );

describe('ACMCertificateProvider delegators hand every argument to the moved body', () => {
  beforeEach(() => {
    for (const spy of allSpies()) spy.mockReset();
  });

  it('covers every delegator the class has', () => {
    const own = Object.getOwnPropertyNames(ACMCertificateProvider.prototype).filter(
      (name) =>
        name !== 'constructor' &&
        /\breturn [\w$.]+\.call\(\s*this\b/.test(
          String((ACMCertificateProvider.prototype as unknown as Module)[name])
        )
    );
    expect(Object.getOwnPropertyNames(ACMCertificateProvider.prototype).length).toBe(
      // The 6: constructor, wrapCaughtError, regionOfArn, getAttribute, getDriftUnknownPaths,
      // getDriftReadbackKeys.
      own.length + 6
    );
    expect(own.sort()).toEqual(DELEGATORS.map(([name]) => name).sort());
  });

  it('every moved function the companions export is reached by a delegator', () => {
    for (const mod of [create, update, del, readState, wait] as Module[]) {
      const named = DELEGATORS.filter(([, m]) => m === mod).map(([, , fn]) => fn);
      const exported = Object.keys(mod).filter((k) => vi.isMockFunction(mod[k]));
      expect(exported.sort()).toEqual(named.sort());
    }
  });

  for (const [method, mod, fn, arity] of DELEGATORS) {
    it(`${method} forwards ${arity} argument(s) in order to ${fn} and returns its result`, () => {
      const provider = new ACMCertificateProvider();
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
