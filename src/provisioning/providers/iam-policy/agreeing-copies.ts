const readsWithAgreeingCopies = new WeakSet<object>();

export function markCopiesAgreed(read: object): void {
  readsWithAgreeingCopies.add(read);
}

export function readHadAgreeingCopies(read: object): boolean {
  return readsWithAgreeingCopies.has(read);
}
