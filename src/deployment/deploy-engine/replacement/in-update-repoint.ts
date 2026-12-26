/**
 * A provider replacing inside its own `update()` creates the copy first, then deletes the resource
 * the record names. Before that delete, one save points the record at the copy and lists the old
 * resource superseded, so a kill at any later point leaves every live copy named by a record.
 */
import type { ReplacementCopy } from '../../../types/resource.js';

export interface InUpdateRepointSide {
  /** Points the record at `copy` and lists the old resource; `false` when it cannot be listed. */
  repoint(copy: ReplacementCopy): Promise<boolean>;
  /** The record names the old resource again, and its entry leaves. */
  putBack(): void;
  /** The old resource's entry leaves; the record stays as it is. */
  drop(): void;
  save(): Promise<void>;
  /** The `destroyUnsettled` marker save naming the record: the guard when nothing is listed. */
  mark(): Promise<void>;
  unsaved(error: unknown): Error;
}

export interface InUpdateRepoint {
  readonly beforeOldDelete: (copy: ReplacementCopy) => Promise<void>;
  /** `update()` returned: the step builds its own record over the re-pointed one. */
  settle(): void;
  /** `update()` threw after the re-point: the record names the old resource again, marked. */
  undo(): Promise<void>;
  /** `settle` once `sent` resolves, `undo` before it rejects. */
  settling<T>(sent: Promise<T>): Promise<T>;
  /** `send`, each call `settling`. */
  around<A extends unknown[], T>(send: (...args: A) => Promise<T>): (...args: A) => Promise<T>;
}

export function inUpdateRepoint(side: InUpdateRepointSide): InUpdateRepoint {
  let repointed: ReplacementCopy | undefined;
  const self: InUpdateRepoint = {
    beforeOldDelete: async (copy) => {
      if (repointed !== undefined) {
        side.putBack();
        repointed = undefined;
      }
      if (!(await side.repoint(copy))) {
        await side.mark();
        return;
      }
      try {
        await side.save();
      } catch (error) {
        side.putBack();
        throw side.unsaved(error);
      }
      repointed = copy;
    },
    settle: () => {
      if (repointed !== undefined) side.drop();
      repointed = undefined;
    },
    undo: async () => {
      const copy = repointed;
      if (copy === undefined) return;
      repointed = undefined;
      side.putBack();
      try {
        await side.mark();
      } catch {
        // The re-point save is what S3 holds: keep it in memory too, so later saves match it.
        if (await side.repoint(copy)) repointed = copy;
      }
    },
    settling: async (sent) => {
      try {
        const value = await sent;
        self.settle();
        return value;
      } catch (error) {
        await self.undo();
        throw error;
      }
    },
    around:
      (send) =>
      (...args) =>
        self.settling(send(...args)),
  };
  return self;
}
