/// <reference types="node" />

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import { afterAll, afterEach, beforeEach, expect, vi } from 'vite-plus/test';

import {
  isConstructable,
  wrapConstructableImplementation,
  type MockableImplementation,
} from './constructable-implementation.js';
import { installEventLoopWatchdog } from './event-loop-watchdog.js';
import { installStreamFence } from './stream-fence.js';
import { providerClassesRequested } from '../src/provisioning/register-providers.js';
import { resetInjectedAwsRegionForTests } from '../src/utils/injected-aws-region.js';

/**
 * Scrub proxy variables: with one set, AWS client configs gain `requestHandler` and `credentials`,
 * breaking exact-shape assertions.
 */
for (const name of [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  // Any of these S3 addressing inputs turns S3 clients path-style, which changes URLs a test may
  // pin.
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_S3',
  'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS',
  'CDK_S3_FORCE_PATH_STYLE',
  'CDKD_CR_S3_ENDPOINT_URL',
]) {
  delete process.env[name];
}

/** Keep the SDK region chain empty (no config file, no IMDS): tests assume the `us-east-1` default. */
process.env['AWS_CONFIG_FILE'] = '/nonexistent/cdkd-unit-test-aws-config';
// The SDK merges the credentials file's profile into the region lookup too.
process.env['AWS_SHARED_CREDENTIALS_FILE'] = '/nonexistent/cdkd-unit-test-aws-credentials';
process.env['AWS_EC2_METADATA_DISABLED'] = 'true';
delete process.env['AWS_REGION'];
delete process.env['AWS_DEFAULT_REGION'];
// Reset only if loaded (the module pulls all of cdk-local). Handle is on globalThis: under
// `--no-isolate` the factory may not rerun.
type EmulatorDefaultRegion = typeof import('../src/utils/emulator-default-region.js');
const holder = globalThis as { cdkdEmulatorDefaultRegion?: EmulatorDefaultRegion };
vi.mock('../src/utils/emulator-default-region.js', async (importOriginal) => {
  holder.cdkdEmulatorDefaultRegion = await importOriginal<EmulatorDefaultRegion>();
  return holder.cdkdEmulatorDefaultRegion;
});
// The credential needle set is module-global: without a reset, one case's key masks a later case's
// writes.
type CreateOnlyCredentialCopies =
  typeof import('../src/deployment/secret-redaction/create-only-credential-copies.js');
const credentialNeedles = globalThis as { cdkdCreateOnlyCredentialCopies?: CreateOnlyCredentialCopies };
vi.mock('../src/deployment/secret-redaction/create-only-credential-copies.js', async (importOriginal) => {
  credentialNeedles.cdkdCreateOnlyCredentialCopies = await importOriginal<CreateOnlyCredentialCopies>();
  return credentialNeedles.cdkdCreateOnlyCredentialCopies;
});
// Stubbed: the real notice uses its own KMS client and the user's cache home.
vi.mock('../src/cli/commands/deploy/noecho-mac-key-notice.js', () => ({
  printNoEchoMacKeyNotices: vi.fn(async () => undefined),
}));

// Loading provider classes can exceed the test timeout: do it at module scope. Register FIRST so
// this afterEach throw runs last.
const DEFAULT_TEST_TIMEOUT_MS = 5_000;
let providerClassesLoadedBeforeTest = false;
beforeEach(() => {
  providerClassesLoadedBeforeTest = providerClassesRequested();
});
afterEach(({ task }) => {
  if (providerClassesLoadedBeforeTest || !providerClassesRequested()) return;
  const timeout = task.timeout ?? DEFAULT_TEST_TIMEOUT_MS;
  if (timeout === 0 || timeout > DEFAULT_TEST_TIMEOUT_MS) return;
  throw new Error(
    'This test made the first loadProviderClasses() call in its file, which imports every ' +
      'SDK provider (~1.7 s, past the 5 s test timeout on a busy host). Add ' +
      '`await loadProviderClasses();` at module scope (src/provisioning/register-providers.js).'
  );
});

afterEach(() => {
  resetInjectedAwsRegionForTests();
  holder.cdkdEmulatorDefaultRegion?.resetEmulatorDefaultRegionForTests();
  credentialNeedles.cdkdCreateOnlyCredentialCopies?.resetCreateOnlyCredentialNeedles();
});

const originalViFn = vi.fn.bind(vi);

const wrapMockImplementationSetters = <T extends ReturnType<typeof originalViFn>>(mock: T): T => {
  const mockImplementation = mock.mockImplementation.bind(mock);
  type MockImplementationArg = Parameters<typeof mockImplementation>[0];
  mock.mockImplementation = ((implementation: MockImplementationArg) =>
    mockImplementation(
      wrapConstructableImplementation(implementation) as MockImplementationArg
    )) as T['mockImplementation'];

  const mockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  type MockImplementationOnceArg = Parameters<typeof mockImplementationOnce>[0];
  mock.mockImplementationOnce = ((implementation: MockImplementationOnceArg) =>
    mockImplementationOnce(
      wrapConstructableImplementation(implementation) as MockImplementationOnceArg
    )) as T['mockImplementationOnce'];

  return mock;
};

vi.fn = ((implementation?: MockableImplementation) => {
  if (typeof implementation === 'function' && !isConstructable(implementation)) {
    return wrapMockImplementationSetters(
      originalViFn(wrapConstructableImplementation(implementation) as never)
    );
  }

  return wrapMockImplementationSetters(originalViFn(implementation as never));
}) as typeof vi.fn;

installStreamFence();

installEventLoopWatchdog();

const originalExit = process.exit;

// No-op, not throw: a throw in an async action becomes an unhandled rejection that vitest still
// reports.
(process as unknown as { exit: (code?: number) => never }).exit = ((_code?: number): never => {
  return undefined as never;
}) as never;

(globalThis as Record<string, unknown>).__cdkd_test_original_exit__ = originalExit;


/**
 * Real-AWS fence at the network layer, since dummy credentials still transact. Deliberately no
 * env-var kill switch.
 */

const AWS_FENCE_MARKER = '[cdkd unit-test AWS fence]';

const AWS_ENDPOINT_SUFFIXES = [
  'amazonaws.com',
  'amazonaws.com.cn',
  'c2s.ic.gov',
  'sc2s.sgov.gov',
  'csp.hci.ic.gov',
  'cloud.adc-e.uk',
  'amazonaws.eu',
  'api.aws',
  'on.aws',
] as const;

const AWS_METADATA_HOSTS = [
  '169.254.169.254',
  'fd00:ec2::254',
  '169.254.170.2',
  '169.254.170.23',
  'fd00:ec2::23',
] as const;

const normalizeHost = (raw: string): string => {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close !== -1) {
      return host.slice(1, close);
    }
  }
  const colon = host.indexOf(':');
  if (colon !== -1 && host.indexOf(':', colon + 1) === -1) {
    host = host.slice(0, colon);
  }
  return host.endsWith('.') ? host.slice(0, -1) : host;
};

const isAwsHost = (raw: string): boolean => {
  const host = normalizeHost(raw);
  if (host.length === 0) {
    return false;
  }
  if ((AWS_METADATA_HOSTS as readonly string[]).includes(host)) {
    return true;
  }
  return AWS_ENDPOINT_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
};

/**
 * Explicit map: package names don't derive from hosts, and a wrong `vi.mock` target is silently
 * inert. Read rows from the installed SDK.
 */
const AWS_SDK_PACKAGE_BY_SERVICE_LABEL: Readonly<
  Record<string, { readonly package: string; readonly client: string } | undefined>
> = {
  'application-autoscaling': {
    package: '@aws-sdk/client-application-auto-scaling',
    client: 'ApplicationAutoScalingClient',
  },
  cloudformation: {
    package: '@aws-sdk/client-cloudformation',
    client: 'CloudFormationClient',
  },
  route53: { package: '@aws-sdk/client-route-53', client: 'Route53Client' },
  sts: { package: '@aws-sdk/client-sts', client: 'STSClient' },
};

const sdkPackageForHost = (
  host: string
): { readonly package: string; readonly client: string } | undefined => {
  const label = normalizeHost(host).split('.')[0];
  return label === undefined ? undefined : AWS_SDK_PACKAGE_BY_SERVICE_LABEL[label];
};

const AWS_FENCE_VIA_SEPARATOR = ' (via ';

const formatAwsFenceViolation = (host: string, via: string, origin: string): string =>
  `${host}${AWS_FENCE_VIA_SEPARATOR}${via}) — from ${origin}`;

const hostFromAwsFenceViolation = (entry: string): string | undefined => {
  const cut = entry.indexOf(AWS_FENCE_VIA_SEPARATOR);
  return cut > 0 ? entry.slice(0, cut) : undefined;
};

const awsFenceRemedyLines = (hosts: readonly string[]): readonly string[] => {
  const distinct = [...new Set(hosts.map((host) => normalizeHost(host)))].filter(
    (host) => host.length > 0
  );
  const [first] = distinct;
  const mapped =
    distinct.length === 1 && first !== undefined ? sdkPackageForHost(first) : undefined;

  const remedy =
    mapped !== undefined && first !== undefined
      ? [
          'Remedy: mock the SDK PACKAGE the escaping client is constructed from, not',
          'only the shared client factory. The refused endpoint',
          `  ${first}`,
          `is served by ${mapped.package}:`,
          '',
          `  vi.mock('${mapped.package}', () => ({`,
          `    ${mapped.client}: vi.fn(() => ({ send: sendMock })),`,
          '    // ...plus every Command the code under test constructs, e.g.',
          '    // SomeCommand: vi.fn((input) => ({ input })),',
          '  }));',
        ]
      : [
          'Remedy: mock the SDK PACKAGE the escaping client is constructed from, not',
          ...(distinct.length > 1
            ? [
                'only the shared client factory. Several endpoints were refused, so this',
                'message names no single package:',
                ...distinct.map((host) => `  ${host}`),
              ]
            : distinct.length === 1
              ? [
                  'only the shared client factory. This fence has no package mapping for',
                  ...distinct.map((host) => `  ${host}`),
                ]
              : ['only the shared client factory. This report names no endpoint,']),
          'so read the specifier off the `new <Service>Client(...)` call the stack',
          'trace points at and mock THAT string verbatim. Do NOT spell it from the',
          'host: the SDK re-hyphenates several service names, so a derived name may',
          'name no package at all — and a mis-spelled vi.mock target is silently',
          'INERT, which leaves the run green and still transacting.',
          ...(distinct.some((host) => (AWS_METADATA_HOSTS as readonly string[]).includes(host))
            ? [
                '',
                'A link-local address here is the default credential chain, which only',
                'runs because a real client was constructed; the same remedy applies.',
              ]
            : []),
          '',
          "  vi.mock('<the specifier the provider imports>', () => ({",
          '    <Service>Client: vi.fn(() => ({ send: sendMock })),',
          '  }));',
        ];

  return [
    'Tests run under vitest must never transact with AWS. A call that succeeds',
    'creates real, billable resources in whatever account the runner is',
    'authenticated to, and the test still reports green (issue #2081).',
    '',
    'This almost always means an SDK client escaped its mock. Mocking',
    "'src/utils/aws-clients.js' does NOT isolate a provider that builds its own",
    'client — `new Route53Client({ region })` inside the provider ignores that mock',
    'entirely. The converse is just as true: when the escaping client comes FROM',
    "that factory, mocking 'src/utils/aws-clients.js' is the fix and a package mock",
    'is not. Find the construction site before choosing which one to add.',
    '',
    ...remedy,
    '',
    'tests/unit/provisioning/route53-provider.test.ts shows the established shape',
    'for a package mock.',
    '',
    'If the code under test genuinely needs real AWS, it does not belong in the',
    'vitest suite at all: cdkd covers real AWS with the shell-driven integration',
    'tests under tests/integration/, run via `/run-integ`. There is no env-var',
    'bypass for this fence.',
    '',
    'A test that asserts ON the fence calls `expectAwsFenceViolation()` from',
    'tests/setup.ts, once per test, BEFORE the call it expects to be refused.',
  ];
};

class UnitTestAwsNetworkError extends Error {
  constructor(host: string, via: string) {
    super(
      [
        `${AWS_FENCE_MARKER} a test tried to reach real AWS at "${host}" (via ${via}).`,
        '',
        ...awsFenceRemedyLines([host]),
      ].join('\n')
    );
    this.name = 'UnitTestAwsNetworkError';
    Object.setPrototypeOf(this, UnitTestAwsNetworkError.prototype);
  }
}

/**
 * Node merges URL and options: an own `hostname` key (even undefined or empty) overrides the
 * URL's; then `hostname || host`.
 */
const hasOwnKey = (target: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

const hostFromRequestArgs = (args: readonly unknown[]): string | undefined => {
  let hostname: string | undefined;
  let host: string | undefined;
  for (const arg of args.slice(0, 2)) {
    if (typeof arg === 'string') {
      try {
        hostname = new URL(arg).hostname;
      } catch {
        // Not a URL — Node would reject it too; leave the seed alone.
      }
      continue;
    }
    if (arg instanceof URL) {
      hostname = arg.hostname;
      continue;
    }
    if (arg !== null && typeof arg === 'object') {
      const options = arg as { hostname?: unknown; host?: unknown };
      if (hasOwnKey(options, 'hostname')) {
        hostname =
          typeof options.hostname === 'string' && options.hostname.length > 0
            ? options.hostname
            : undefined;
      }
      if (typeof options.host === 'string' && options.host.length > 0) {
        host = options.host;
      }
    }
  }
  return hostname ?? host;
};

const hostFromSocketConnectArgs = (args: readonly unknown[]): string | undefined => {
  // `net.createConnection()` passes `socket.connect` a normalized array, so options arrive nested
  // one level deep.
  const flattened = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const [first, second] = flattened;
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return typeof second === 'string' ? second : undefined;
  }
  // Only `host`: `net` has no `hostname` option and connects to localhost if given one.
  if (first !== null && typeof first === 'object') {
    const options = first as { host?: unknown };
    if (typeof options.host === 'string' && options.host.length > 0) {
      return options.host;
    }
  }
  return undefined;
};

type AnyFn = (...args: never[]) => unknown;

const fenceModuleRequestFn = (
  moduleExports: object,
  key: 'request' | 'get',
  label: string
): void => {
  const target = moduleExports as Record<string, unknown>;
  const original = target[key] as AnyFn;
  if (typeof original !== 'function') {
    return;
  }
  const fenced = function fencedAwsRequest(this: unknown, ...args: unknown[]): unknown {
    const host = hostFromRequestArgs(args);
    if (host !== undefined && isAwsHost(host)) {
      throw recordAwsFenceViolation(normalizeHost(host), `${label}.${key}()`);
    }
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  };
  target[key] = fenced;
};

// Install once per worker: this file reruns per test file, but Node builtins are cached, so
// wrappers would stack.
const FENCE_INSTALLED_KEY = '__cdkd_aws_network_fence_installed__';
const FENCE_VIOLATIONS_KEY = '__cdkd_aws_network_fence_violations__';
const FENCE_EXPECTED_KEY = '__cdkd_aws_network_fence_violation_expected__';
// vitest does not clear `currentTestName` when a test ends, so track separately whether a test
// body is running.
const FENCE_IN_TEST_KEY = '__cdkd_aws_network_fence_in_test__';
const fenceHost = globalThis as Record<string, unknown>;

const fenceViolations = (): string[] => {
  const existing = fenceHost[FENCE_VIOLATIONS_KEY];
  if (Array.isArray(existing)) {
    return existing as string[];
  }
  const created: string[] = [];
  fenceHost[FENCE_VIOLATIONS_KEY] = created;
  return created;
};

/**
 * Record as well as throw: a bare `rejects.toThrow()` swallows the refusal, and only the ledger
 * audit then fails the test.
 */
const recordAwsFenceViolation = (host: string, via: string): UnitTestAwsNetworkError => {
  fenceViolations().push(formatAwsFenceViolation(host, via, currentTestOrigin()));
  return new UnitTestAwsNetworkError(host, via);
};

const currentTestOrigin = (): string => {
  try {
    const state = expect.getState() as { testPath?: unknown; currentTestName?: unknown };
    const rawPath = typeof state.testPath === 'string' ? state.testPath : undefined;
    const cwd = `${process.cwd()}/`;
    const file =
      rawPath !== undefined && rawPath.startsWith(cwd) ? rawPath.slice(cwd.length) : rawPath;
    const name =
      fenceHost[FENCE_IN_TEST_KEY] === true &&
      typeof state.currentTestName === 'string' &&
      state.currentTestName.length > 0
        ? state.currentTestName
        : undefined;
    if (file !== undefined && name !== undefined) {
      return `${file} > ${name}`;
    }
    if (file !== undefined) {
      return `${file} (outside any test — module top level or a beforeAll/afterAll hook)`;
    }
    if (name !== undefined) {
      return name;
    }
  } catch {
    // `expect.getState()` is unavailable outside a vitest run; fall through.
  }
  return 'an unidentified test (vitest expect state unavailable)';
};

export const auditAwsFenceViolations = (
  violations: readonly string[],
  expected: boolean
): string | undefined => {
  if (expected) {
    if (violations.length === 0) {
      return (
        `${AWS_FENCE_MARKER} expectAwsFenceViolation() was armed for this test, but the ` +
        'fence never fired. Either the call under test no longer reaches AWS, or the ' +
        'arming call belongs in a different test.'
      );
    }
    return undefined;
  }

  if (violations.length === 0) {
    return undefined;
  }

  const refusedHosts = violations
    .map((violation) => hostFromAwsFenceViolation(violation))
    .filter((host): host is string => host !== undefined);

  return [
    `${AWS_FENCE_MARKER} this test file reached real AWS. The call was REFUSED, but the`,
    'assertion around it did not notice — a bare `rejects.toThrow()` is satisfied by',
    'the refusal itself, so the escape would otherwise have stayed invisible.',
    '',
    `Refused ${violations.length === 1 ? 'call' : `calls (${violations.length})`}:`,
    ...violations.map((violation) => `  - ${violation}`),
    '',
    ...awsFenceRemedyLines(refusedHosts),
  ].join('\n');
};

export const drainAwsFenceViolations = (): string[] => fenceViolations().splice(0);

export const drainAwsFenceExpectation = (): boolean => {
  const expected = fenceHost[FENCE_EXPECTED_KEY] === true;
  fenceHost[FENCE_EXPECTED_KEY] = false;
  return expected;
};

export const expectAwsFenceViolation = (): void => {
  fenceHost[FENCE_EXPECTED_KEY] = true;
};

beforeEach(() => {
  fenceHost[FENCE_IN_TEST_KEY] = true;
});

const runAwsFenceAudit = (): void => {
  fenceHost[FENCE_IN_TEST_KEY] = false;
  const violations = drainAwsFenceViolations();
  const message = auditAwsFenceViolations(violations, drainAwsFenceExpectation());
  if (message !== undefined) {
    throw new Error(message);
  }
};

afterEach(runAwsFenceAudit);

// Catches violations after the last `afterEach`. Registered in the setup file so it runs after the
// test file's own `afterAll`.
afterAll(runAwsFenceAudit);

if (fenceHost[FENCE_INSTALLED_KEY] !== true) {
  fenceHost[FENCE_INSTALLED_KEY] = true;

  fenceModuleRequestFn(https, 'request', 'node:https');
  fenceModuleRequestFn(https, 'get', 'node:https');
  fenceModuleRequestFn(http, 'request', 'node:http');
  fenceModuleRequestFn(http, 'get', 'node:http');

  // Layer 2 backstop: catches NAMED imports of http `request` (IMDS), http2, tls and undici
  // `fetch`, which bypass layer 1.
  const originalSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function fencedAwsSocketConnect(
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    const host = hostFromSocketConnectArgs(args);
    if (host !== undefined && isAwsHost(host)) {
      const error = recordAwsFenceViolation(
        normalizeHost(host),
        'net.Socket.prototype.connect()'
      );
      // Destroy the already-created socket before throwing, or each refusal leaves a live handle.
      this.destroy();
      throw error;
    }
    return (originalSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
}
