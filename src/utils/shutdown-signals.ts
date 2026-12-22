export type ShutdownSignal = 'SIGINT' | 'SIGTERM';

export function shutdownSignalExitCode(signal: ShutdownSignal): 130 | 143 {
  return signal === 'SIGINT' ? 130 : 143;
}

export function onShutdownSignals(handler: (signal: ShutdownSignal) => void): () => void {
  const onSigint = (): void => handler('SIGINT');
  const onSigterm = (): void => handler('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  return (): void => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };
}
