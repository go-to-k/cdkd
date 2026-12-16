import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8402: `stop-task` takes a task ID or a run-task target.
const { stopTask, stopTargetTasks } = vi.hoisted(() => ({
  stopTask: vi.fn(async (_id: string) => {}),
  stopTargetTasks: vi.fn(async (_target: string) => {}),
}));
vi.mock('../../../src/local/detached-tasks.js', () => ({ stopTask, listTasks: vi.fn() }));
vi.mock('../../../src/local/detached-task-batch.js', () => ({ stopTargetTasks }));
// Surface the action's error instead of exiting the process.
vi.mock('../../../src/utils/error-handler.js', () => ({
  withErrorHandling: (fn: unknown) => fn,
}));

const { registerTaskCommands } = await import('../../../src/cli/commands/local-detached-tasks.js');

async function stop(args: string[]): Promise<void> {
  const local = new Command('local').exitOverride();
  registerTaskCommands(local);
  for (const c of local.commands) c.exitOverride();
  await local.parseAsync(['stop-task', ...args], { from: 'user' });
}

const id = '0123456789abcdef0123456789abcdef';

beforeEach(() => {
  stopTask.mockClear();
  stopTargetTasks.mockClear();
});

describe('cdkd local stop-task <task-id-or-target>', () => {
  it('stops one task by its 32-hex ID', async () => {
    await stop([id]);
    expect(stopTask).toHaveBeenCalledExactlyOnceWith(id);
    expect(stopTargetTasks).not.toHaveBeenCalled();
  });
  it('stops every recorded task of anything else, as a target', async () => {
    await stop(['MyStack/Worker']);
    expect(stopTargetTasks).toHaveBeenCalledExactlyOnceWith('MyStack/Worker');
    // Not hex, or not 32 characters: a target, never an ID.
    await stop([id.toUpperCase()]);
    await stop([id.slice(1)]);
    expect(stopTargetTasks).toHaveBeenCalledTimes(3);
    expect(stopTask).not.toHaveBeenCalled();
  });
  it('requires the argument', async () => {
    await expect(stop([])).rejects.toThrow(/missing required argument/);
    expect(stopTask).not.toHaveBeenCalled();
    expect(stopTargetTasks).not.toHaveBeenCalled();
  });
});
