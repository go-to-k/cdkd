import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { SSMClient } from '@aws-sdk/client-ssm';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  DELETE_BLOCKER_INVENTORY,
  type DeleteBlockerRow,
  type DeleteCall,
} from '../../../src/provisioning/delete-blocker-inventory.js';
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
 * the named command is sent, the delete settles, or ten fake minutes pass;
 * its pending timers are then dropped, and any later send of that run is
 * refused, so a waiter left behind never reaches the next row.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REGION = 'us-east-1';

/** Both SHRINK-ONLY, literals the check does not derive from the inventory. */
const NOOP_COUNT = 4;
const TESTED_COUNT = 2;

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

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
  readonly error?: unknown;
}

/** What `type`'s registered `delete()` sends for case `c`, up to `until`. */
async function runDelete(type: string, c: DeleteCase, until?: string): Promise<Outcome> {
  const run: Run = { sent: [], responses: c.responses ?? {}, done: false };
  let settled = false;
  let error: unknown;
  vi.useFakeTimers();
  try {
    void runs
      .run(run, () =>
        registry
          .getProvider(type)
          .delete('Probe', c.physicalId ?? 'probe-id', type, c.properties ?? {}, {
            expectedRegion: REGION,
          })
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
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  return { sent: run.sent, error };
}

function quoted(text: string, needle: string): boolean {
  return ["'", '"', '`'].some((q) => text.includes(`${q}${needle}${q}`));
}

/** Every reason `row`'s delete call is not what its provider does. */
async function deleteCallProblems(type: string, call: DeleteCall, c: DeleteCase = {}): Promise<string[]> {
  if (call.kind === 'tested') {
    const full = join(repoRoot, call.test.file);
    if (!existsSync(full)) return [`${call.test.file} does not exist`];
    if (call.test.title.length < 15) return [`"${call.test.title}" is shorter than 15 characters`];
    return quoted(readFileSync(full, 'utf8'), call.test.title)
      ? []
      : [`${call.test.file} has no string literal "${call.test.title}"`];
  }
  if (call.kind === 'sends' && !/^[A-Z][A-Za-z0-9]+Command$/.test(call.command)) {
    return [`"${call.command}" is not an SDK command class name`];
  }
  const outcome = await runDelete(type, c, call.kind === 'sends' ? call.command : undefined);
  const threw =
    outcome.error === undefined
      ? ''
      : ` (it threw: ${outcome.error instanceof Error ? outcome.error.message.slice(0, 200) : String(outcome.error)})`;
  const sent = outcome.sent.length > 0 ? outcome.sent.join(', ') : 'nothing';
  if (call.kind === 'sends') {
    return outcome.sent.includes(call.command) ? [] : [`delete() sent ${sent}, never ${call.command}${threw}`];
  }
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

    it('does not credit a run with a send that happens after it ended', async () => {
      // A DynamoDB delete polls DescribeTable after DeleteTable: stopping at
      // DeleteTable leaves that waiter, whose later sends must not land.
      const first = await runDelete('AWS::DynamoDB::Table', {}, 'DeleteTableCommand');
      expect(first.sent).toContain('DeleteTableCommand');
      const second = await runDelete('AWS::BedrockAgentCore::Browser', {});
      expect(second.sent).toEqual([]);
    });
  });
});
