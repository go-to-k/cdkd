/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
export function instanceProfileReadbackKeys(): string[] {
  return ['InstanceProfileName', 'Path', 'Roles'];
}
