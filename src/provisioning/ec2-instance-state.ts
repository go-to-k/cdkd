export function isSettledInstanceState(stateName: string | undefined): boolean {
  return stateName !== undefined && stateName !== 'pending';
}

export function isSettledButNotRunningInstanceState(stateName: string | undefined): boolean {
  return isSettledInstanceState(stateName) && stateName !== 'running';
}
