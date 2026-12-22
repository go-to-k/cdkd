/**
 * defineProperty: isTTY is typed boolean but absent without a terminal; restore absence with
 * delete, not undefined.
 */
export function setStdinIsTty(value: boolean | undefined): void {
  if (value === undefined) {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
    return;
  }
  Object.defineProperty(process.stdin, 'isTTY', {
    value,
    configurable: true,
    writable: true,
  });
}
