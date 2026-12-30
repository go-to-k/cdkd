/**
 * A state save that records a re-created copy waits until this run's re-create links are durable
 * (#9741): else a re-run finds the record back on that id with nothing saying this run re-created
 * it. A held save is owed, and the state counts as unsaved, until a later state write lands.
 */
export interface HeldStateSave {
  /** True when the state write landed; false when it was held or failed. */
  save(): Promise<boolean>;
  owed(): boolean;
}

export function heldStateSave(deps: {
  declined: () => boolean;
  linksSaved: () => Promise<boolean>;
  /** Writes the state; answers whether it landed. */
  write: () => Promise<boolean>;
  markUnsaved: () => void;
}): HeldStateSave {
  let owed = false;
  return {
    async save() {
      if (!deps.declined() && !(await deps.linksSaved())) {
        owed = true;
        deps.markUnsaved();
        return false;
      }
      const landed = await deps.write();
      // Only a held save's debt carries: a plain failed write is the caller's, as before.
      owed = owed && !landed;
      return landed;
    },
    owed: () => owed,
  };
}
