import { AsyncLocalStorage } from 'node:async_hooks';
import { withStackAccessKeys } from '../../../src/deployment/stack-access-keys.js';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { SSMClient } from '@aws-sdk/client-ssm';
import {
  DELETE_BLOCKER_INVENTORY,
  type DeleteBlockerRow,
  type DeleteCall,
} from '../../../src/provisioning/delete-blocker-inventory.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { fakeValue } from './sdk-wire-harness.js';
import { DELETE_CASES, type DeleteCase } from './delete-blocker-delete-call-cases.js';

/**
 * go-to-k/cdkd#7318: a delete-blocker row with no blockers names the SDK
 * command its type's `delete()` sends, and this runs the REGISTERED provider's
 * `delete()` to check it. #7293's `SubnetNetworkAclAssociation` delete was a
 * no-op under a row naming `ReplaceNetworkAclAssociation`, which nothing read.
 *
 * Every SDK client shares smithy's `Client.prototype.send`, so one stub
 * answers them all: each command from its operation's output schema (as the
 * sdk-wire harness does), merged with the case's `responses`. A run ends once
 * the named command is sent, the delete settles, or ten fake minutes pass.
 * A waiter it leaves on a fake timer never fires once real timers return, and
 * a send of an ended run (a continuation still in the microtask queue) is
 * refused, so neither reaches the next row.
 *
 * It matches the command CLASS only, not its input: it catches a delete that
 * sends nothing or the wrong call (#7293), not one sending the right call with
 * a wrong argument, which the provider's own unit tests pin.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REGION = 'us-east-1';

/** Both SHRINK-ONLY, literals the check does not derive from the inventory. */
const NOOP_COUNT = 5;
const TESTED_COUNT = 2;

const { realAws, emulator } = loadProviderRegistries();

interface Run {
  readonly sent: string[];
  readonly responses: Record<string, Record<string, unknown>>;
  done: boolean;
}
const runs = new AsyncLocalStorage<Run>();

interface SentCommand {
  readonly constructor: { readonly name: string };
  readonly schema?: unknown;
}

function stubbedSend(command: SentCommand): Promise<unknown> {
  const run = runs.getStore();
  if (run === undefined || run.done) {
    return Promise.reject(Object.assign(new Error('the delete-call probe has ended'), { name: 'ProbeEnded' }));
  }
  const name = command.constructor.name;
  run.sent.push(name);
  const generated = Array.isArray(command.schema) ? fakeValue(command.schema[5]) : undefined;
  return Promise.resolve({ ...(generated as object), ...run.responses[name], $metadata: {} });
}

const smithyClient = Object.getPrototypeOf(SSMClient.prototype) as {
  send: (command: SentCommand) => Promise<unknown>;
};

beforeEach(() => {
  vi.stubEnv('AWS_REGION', REGION);
  vi.spyOn(smithyClient, 'send').mockImplementation(stubbedSend);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

interface Outcome {
  readonly sent: readonly string[];
  readonly settled: boolean;
  readonly error?: unknown;
}

/** What `type`'s registered `delete()` sends for case `c`, up to `until`. */
async function runDelete(type: string, c: DeleteCase, until?: string): Promise<Outcome> {
  const registry = realAws.getProviderType(type) === 'sdk' ? realAws : emulator;
  const run: Run = { sent: [], responses: c.responses ?? {}, done: false };
  let settled = false;
  let error: unknown;
  vi.useFakeTimers();
  try {
    // Every real delete runs inside a stack operation's access-key scope; here no state records a key.
    void runs
      .run(run, () =>
        withStackAccessKeys(
          false,
          () =>
            registry
              .getProvider(type)
              .delete('Probe', c.physicalId ?? 'probe-id', type, c.properties ?? {}, {
                expectedRegion: REGION,
                ...(c.recordedAttributes && { recordedAttributes: c.recordedAttributes }),
              }),
          async () => ({ records: [] })
        )
      )
      .then(
        () => (settled = true),
        (e: unknown) => {
          settled = true;
          error = e;
        }
      );
    for (let i = 0; i <= 600; i++) {
      await vi.advanceTimersByTimeAsync(i === 0 ? 0 : 1000);
      if (settled || (until !== undefined && run.sent.includes(until))) break;
    }
  } finally {
    run.done = true;
    vi.useRealTimers();
  }
  return { sent: run.sent, settled, error };
}

/** Whether `text` holds an `it(...)` titled `title` (not `it.skip`, not a `describe`). */
function hasTest(text: string, title: string): boolean {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bit\\(\\s*(['"\`])${escaped}\\1`).test(text);
}

/** `sent` as `A, B x3`: a waiter polls the same read hundreds of times. */
function summarize(sent: readonly string[]): string {
  if (sent.length === 0) return 'nothing';
  const counts = new Map<string, number>();
  for (const name of sent) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? `${name} x${n}` : name)).join(', ');
}

/** Every reason `row`'s delete call is not what its provider does. */
async function deleteCallProblems(type: string, call: DeleteCall, c: DeleteCase = {}): Promise<string[]> {
  if (call.kind === 'tested') {
    const full = join(repoRoot, call.test.file);
    if (!existsSync(full)) return [`${call.test.file} does not exist`];
    if (call.test.title.length < 15) return [`"${call.test.title}" is shorter than 15 characters`];
    return hasTest(readFileSync(full, 'utf8'), call.test.title)
      ? []
      : [`${call.test.file} has no it(...) titled "${call.test.title}"`];
  }
  if (call.kind === 'sends' && !/^[A-Z][A-Za-z0-9]+Command$/.test(call.command)) {
    return [`"${call.command}" is not an SDK command class name`];
  }
  const outcome = await runDelete(type, c, call.kind === 'sends' ? call.command : undefined);
  const threw =
    outcome.error === undefined
      ? ''
      : ` (it threw: ${outcome.error instanceof Error ? outcome.error.message.slice(0, 200) : String(outcome.error)})`;
  const sent = summarize(outcome.sent);
  if (call.kind === 'sends') {
    return outcome.sent.includes(call.command) ? [] : [`delete() sent ${sent}, never ${call.command}${threw}`];
  }
  if (!outcome.settled) return [`a noop row's delete() never settled (it sent ${sent})`];
  return outcome.sent.length === 0 && outcome.error === undefined
    ? []
    : [`a noop row's delete() sent ${sent}${threw}`];
}

const unblocked = DELETE_BLOCKER_INVENTORY.filter((r) => r.blockers.length === 0);
const withCall = (r: DeleteBlockerRow): [string, DeleteCall] => [r.type, r.deleteCall!];
const ofKind = (kind: DeleteCall['kind']) => unblocked.filter((r) => r.deleteCall?.kind === kind);

describe('the delete call of every unblocked delete-blocker row (#7318)', () => {
  it('names a delete call on exactly the rows with no blockers', () => {
    expect(unblocked.filter((r) => r.deleteCall === undefined).map((r) => r.type)).toEqual([]);
    expect(
      DELETE_BLOCKER_INVENTORY.filter((r) => r.blockers.length > 0 && r.deleteCall).map((r) => r.type)
    ).toEqual([]);
    // A floor: an inventory that lost its rows passes every per-row case.
    expect(ofKind('sends').length).toBeGreaterThanOrEqual(120);
  });

  it('keeps the noop and tested rows shrink-only', () => {
    expect(
      ofKind('noop').map((r) => r.type),
      'a delete that sends nothing is a bug unless CloudFormation removes nothing too; after ' +
        'making one send its call, lower NOOP_COUNT'
    ).toHaveLength(NOOP_COUNT);
    expect(
      ofKind('tested').map((r) => r.type),
      'name the command the delete sends instead; after converting one, lower TESTED_COUNT'
    ).toHaveLength(TESTED_COUNT);
  });

  it('has a case only for a row that sends a command', () => {
    const sends = new Set(ofKind('sends').map((r) => r.type));
    expect(Object.keys(DELETE_CASES).filter((t) => !sends.has(t))).toEqual([]);
  });

  it.each(unblocked.filter((r) => r.deleteCall?.kind !== 'tested').map(withCall))(
    '%s: delete() does what its row says',
    async (type, call) => {
      expect(await deleteCallProblems(type, call, DELETE_CASES[type])).toEqual([]);
    }
  );

  it.each(ofKind('tested').map(withCall))('%s: the test pinning its delete exists', async (type, call) => {
    expect(await deleteCallProblems(type, call)).toEqual([]);
  });

  describe('the check rejects what it guards against', () => {
    const PARAMETER = 'AWS::SSM::Parameter';

    it('accepts the command a real delete sends', async () => {
      expect(await deleteCallProblems(PARAMETER, { kind: 'sends', command: 'DeleteParameterCommand' })).toEqual([]);
    });

    it.each<[string, string, DeleteCall]>([
      ['a command the delete never sends', PARAMETER, { kind: 'sends', command: 'DeleteQueueCommand' }],
      ['a noop claim for a delete that sends', PARAMETER, { kind: 'noop' }],
      ['a command a no-op delete never sends', 'AWS::BedrockAgentCore::Browser', { kind: 'sends', command: 'DeleteBrowserCommand' }],
      ['a name that is no command class', PARAMETER, { kind: 'sends', command: 'ssm:DeleteParameter' }],
      [
        'a test title the file lacks',
        PARAMETER,
        { kind: 'tested', test: { file: 'tests/unit/provisioning/delete-blocker-inventory.test.ts', title: 'a title no unit test spells anywhere' } },
      ],
      [
        'a missing test file',
        PARAMETER,
        { kind: 'tested', test: { file: 'tests/unit/no-such.test.ts', title: 'no test is titled like this one' } },
      ],
    ])('rejects %s', async (_label, type, call) => {
      expect((await deleteCallProblems(type, call)).length).toBeGreaterThan(0);
    });

    it('refuses, and does not record, a send of a run that has ended', async () => {
      const ended: Run = { sent: [], responses: {}, done: true };
      const command = { constructor: { name: 'DeleteTableCommand' } };
      await expect(runs.run(ended, () => stubbedSend(command))).rejects.toThrow('has ended');
      expect(ended.sent).toEqual([]);
    });

    it('rejects a noop row whose delete never settles', async () => {
      const browser = 'AWS::BedrockAgentCore::Browser';
      vi.spyOn(realAws.getProvider(browser), 'delete').mockReturnValue(new Promise(() => {}));
      expect(await deleteCallProblems(browser, { kind: 'noop' })).toEqual([
        "a noop row's delete() never settled (it sent nothing)",
      ]);
    });

    it('finds a tested row only by an it(...) title', async () => {
      const call = (title: string): DeleteCall => ({
        kind: 'tested',
        test: { file: 'tests/unit/provisioning/delete-blocker-inventory.test.ts', title },
      });
      expect(await deleteCallProblems('X', call('accounts for every registered SDK-provider type exactly once'))).toEqual([]);
      // A describe() title, not a test.
      expect(await deleteCallProblems('X', call('the check rejects what it guards against'))).toHaveLength(1);
    });
  });
});
