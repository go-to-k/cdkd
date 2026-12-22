import type { DockerCacheOption } from '../types/assets.js';

/** Warnings judge this exact rendered string (nothing is quoted); argv and judge must both use it. */
export function cacheOptionToFlag(option: DockerCacheOption): string {
  let flag = `type=${option.type}`;
  if (option.params) {
    for (const [k, v] of Object.entries(option.params)) {
      flag += `,${k}=${v}`;
    }
  }
  return flag;
}
