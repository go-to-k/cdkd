/**
 * Translates cdk-local's build error to cdkd's class: the top-level handler keys exit code on
 * `instanceof CdkdError`.
 */
import {
  architectureToPlatform,
  buildContainerImage as buildContainerImageImpl,
  LocalInvokeBuildError as CdkLocalLocalInvokeBuildError,
  type BuildContainerImageOptions,
} from 'cdk-local/internal';
import { LocalInvokeBuildError } from '../utils/error-handler.js';

export { architectureToPlatform };
export type { BuildContainerImageOptions };

/**
 * Required: if absent, the engine bounds to the manifest dir and refuses a Stage's
 * `../asset.<hash>`. Pass the app outdir.
 */
export type ContainedBuildContainerImageOptions = BuildContainerImageOptions & {
  assetOutdir: string;
};

export async function buildContainerImage(
  asset: Parameters<typeof buildContainerImageImpl>[0],
  cdkOutDir: string,
  options: ContainedBuildContainerImageOptions
): Promise<string> {
  // The engine already warns about a manifest `source.executable`; a second warning here would
  // duplicate it.
  try {
    return await buildContainerImageImpl(asset, cdkOutDir, options);
  } catch (e) {
    if (e instanceof CdkLocalLocalInvokeBuildError) {
      throw new LocalInvokeBuildError(e.message);
    }
    throw e;
  }
}
