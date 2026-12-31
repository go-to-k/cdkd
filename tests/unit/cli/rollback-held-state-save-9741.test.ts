import { describe, expect, it } from 'vite-plus/test';
import { heldStateSave } from '../../../src/cli/commands/rollback/held-state-save.js';

function chain(links: boolean[], writes: boolean[]) {
  let saved = true;
  const log: string[] = [];
  const held = heldStateSave({
    declined: () => false,
    linksSaved: async () => links.shift() ?? true,
    write: async () => {
      saved = false;
      const landed = writes.shift() ?? true;
      log.push(landed ? 'landed' : 'failed');
      saved = landed;
      return landed;
    },
    markUnsaved: () => (saved = false),
  });
  return { held, saved: () => saved, log };
}

describe('a state save held for the re-create links (#9741)', () => {
  it('holds the write and counts the state unsaved while the links fail', async () => {
    const c = chain([false], []);
    expect(await c.held.save()).toBe(false);
    expect(c.log, 'state landed before its links').toEqual([]);
    expect(c.saved(), 'a held save still read as saved').toBe(false);
    expect(c.held.owed()).toBe(true);
  });

  it('stays owed when the next state write fails, and clears only once one lands', async () => {
    const c = chain([false, true, true], [false, true]);
    await c.held.save();
    expect(await c.held.save()).toBe(false);
    expect(c.held.owed(), 'the debt cleared before a state write landed').toBe(true);
    expect(c.saved()).toBe(false);
    expect(await c.held.save()).toBe(true);
    expect(c.held.owed()).toBe(false);
    expect(c.saved()).toBe(true);
  });

  it('a failed write with no held save owes nothing, as before', async () => {
    const c = chain([], [false]);
    expect(await c.held.save()).toBe(false);
    expect(c.held.owed()).toBe(false);
  });

  it('writes as before once the rewrite was declined', async () => {
    const calls: string[] = [];
    const held = heldStateSave({
      declined: () => true,
      linksSaved: async () => (calls.push('links'), false),
      write: async () => (calls.push('write'), true),
      markUnsaved: () => calls.push('unsaved'),
    });
    expect(await held.save()).toBe(true);
    expect(calls).toEqual(['write']);
  });
});
