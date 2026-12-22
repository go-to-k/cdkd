export type LogLineMasker = (text: string) => string;

/**
 * Installed, not imported (utils must not import deployment). Must return `undefined` cheaply when
 * there is nothing to mask.
 */
let source: (() => LogLineMasker | undefined) | undefined;

export function installLogLineMaskerSource(next: () => LogLineMasker | undefined): void {
  if (source !== undefined) throw new Error('log line masker source is already installed');
  source = next;
}

export function currentLogLineMasker(): LogLineMasker | undefined {
  return source?.();
}
