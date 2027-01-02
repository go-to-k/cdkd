/** Kept apart from the lock code: `index.ts` loads this before it answers a bare `--version`. */
let taken = false;

export function noteStackLockTaken(): void {
  taken = true;
}

/** This run took a stack lock, so it must reach its own end: state saved, lock released. */
export function stackLockTaken(): boolean {
  return taken;
}
