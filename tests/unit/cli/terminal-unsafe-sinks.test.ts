import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const rl = vi.hoisted(() => ({
  question: vi.fn(async (_text: string) => 'n'),
  close: vi.fn(),
}));
vi.mock('node:readline/promises', () => ({ createInterface: vi.fn(() => rl) }));

const tasks = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../../src/local/detached-tasks.js', () => ({
  listTasks: vi.fn(async () => tasks.rows),
  stopTask: vi.fn(),
}));

const { confirmOrRefuse, promptYesNo } = await import(
  '../../../src/cli/commands/confirm-prompt.js'
);
const { printPerServerRouteTables } = await import(
  '../../../src/cli/commands/local-start-api/servers.js'
);
const { createLocalCommand } = await import('../../../src/cli/commands/local-invoke.js');
const { writeStdout, writeStderr } = await import('../../../src/utils/terminal-write.js');
const { containerLogPrefix } = await import('../../../src/local/ecs-task-runner/containers.js');
const { confirmAutoAssetStorageCreate } = await import('../../../src/cli/commands/deploy/helpers.js');
const { releaseStdoutForPayload } = await import('../../../src/utils/logger.js');

const CSI = '\x1b[2J';
const BEL = '\x07';
const tainted = (label: string): string => `${label}${CSI}${BEL}`;
/** Bare control characters: displaySafe blanks each one, then trims. */
const flattened = (label: string): string => `${label}${BEL}\x1b\n`;

function stdoutWrites(): { text: () => string; restore: () => void } {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return {
    text: () => spy.mock.calls.map((c) => String(c[0])).join(''),
    restore: () => spy.mockRestore(),
  };
}

describe('confirmation prompts strip terminal control at the sink', () => {
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  beforeEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    rl.question.mockClear();
  });
  afterEach(() => {
    if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });

  it('confirmOrRefuse keeps the prompt text and its suffix', async () => {
    await confirmOrRefuse(`Write state for ${tainted('Stack')}?\nSecond line`, {
      refusal: 'refused',
    });
    expect(rl.question).toHaveBeenCalledWith('Write state for Stack ?\nSecond line [y/N] ');
  });

  it('the asset-storage prompt keeps its quotes and flattens the region onto one line', async () => {
    await confirmAutoAssetStorageCreate({
      assetRegion: 'us-east-1\n',
      accountId: '111122223333',
      yes: false,
    });
    const prompt = String(rl.question.mock.calls[0]?.[0]);
    expect(prompt).toContain("Region 'us-east-1 ' has no cdkd asset storage yet.");
    expect(prompt).not.toContain('\n');
  });

  it('promptYesNo keeps cdkd colour codes but drops a foreign sequence', async () => {
    await promptYesNo(`\x1b[1mRegion\x1b[0m ${tainted('r')}`);
    expect(rl.question).toHaveBeenCalledWith('\x1b[1mRegion\x1b[0m r  [Y/n] ');
  });
});

describe('callers render template values on one line', () => {
  it('the container log prefix', () => {
    expect(containerLogPrefix(`app\n${CSI}`)).toBe('[app  [2J] ');
  });
});

describe('writeStdout / writeStderr', () => {
  it('pass newlines and tabs through and strip other control characters', () => {
    const out = stdoutWrites();
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      writeStdout(`a\tb\n${tainted('c')}\n`);
      writeStderr(tainted('d'));
      expect(out.text()).toBe('a\tb\nc \n');
      expect(err.mock.calls.map((c) => String(c[0]))).toEqual(['d ']);
    } finally {
      out.restore();
      err.mockRestore();
    }
  });
});

describe('local start-api route table', () => {
  it('renders template values without terminal control and keeps the columns aligned', () => {
    const out = stdoutWrites();
    try {
      printPerServerRouteTables([
        {
          group: {
            displayName: flattened('Api'),
            routes: [
              {
                route: {
                  method: flattened('GET'),
                  pathPattern: flattened('/a'),
                  source: 'rest-v1',
                  stage: flattened('prod'),
                  lambdaLogicalId: flattened('Fn'),
                },
              },
              {
                route: {
                  method: 'POST',
                  pathPattern: '/longer-path',
                  source: 'rest-v1',
                  stage: 'prod',
                  restV1Integration: { kind: 'http', uri: flattened('https://example.com') },
                },
              },
              {
                route: {
                  method: 'GET',
                  pathPattern: '/b',
                  source: 'http-api',
                  lambdaLogicalId: 'Fn2',
                },
              },
            ],
          },
          server: { host: '127.0.0.1', port: 3000 },
        },
      ] as never);
      const text = out.text();
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
      expect(text).toBe(
        '\nApi  (http://127.0.0.1:3000)\n' +
          'Discovered routes:\n' +
          '  GET     /a            to Fn  (REST v1, stage "prod")\n' +
          '  GET     /b            to Fn2  (HTTP API)\n' +
          "  POST    /longer-path  to [HTTP https://example.com]  (REST v1, stage prod)\n" +
          '\n'
      );
    } finally {
      out.restore();
    }
  });
});

describe('local list-tasks', () => {
  afterEach(() => releaseStdoutForPayload());

  async function run(args: string[]): Promise<string> {
    const local = createLocalCommand();
    local.exitOverride();
    const out = stdoutWrites();
    try {
      await local.parseAsync(args, { from: 'user' });
      return out.text();
    } finally {
      out.restore();
    }
  }

  const row = {
    taskId: '0123456789abcdef0123456789abcdef',
    status: 'running',
    mode: 'detach',
    createdAt: '2026-12-25T00:00:00.000Z',
    target: tainted('Stack/Task'),
  };

  it('--json escapes control characters and still parses to the same rows', async () => {
    tasks.rows = [row];
    const text = await run(['list-tasks', '--json']);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd().includes('\n')).toBe(false);
    expect(JSON.parse(text)).toEqual([row]);
  });

  it('the table flattens the target onto its row', async () => {
    tasks.rows = [{ ...row, target: flattened('Stack/Task') }];
    const text = await run(['list-tasks']);
    expect(text.split('\n')).toHaveLength(3);
    expect(text).toMatch(/ {2}Stack\/Task\n$/);
    expect(text).not.toContain('\x1b');
  });
});
