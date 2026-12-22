import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { displayIdent } from '../utils/display-safe.js';
import { AssetError } from '../utils/error-handler.js';

export function refuseDockerAssetUnderAwsEmulator(assetName: string): void {
  if (!awsEndpointOverrideActive()) return;
  throw new AssetError(
    `--aws-emulator: Docker image asset ${displayIdent(assetName)} cannot be published to ` +
      'AWS Emulator: its ECR registry does not accept image pushes yet (and before 1.0.338 its ' +
      'repository URI named the real amazonaws.com registry, so a push would reach real AWS). ' +
      'Docker image assets (container Lambda functions, ECS ' +
      'task images) are not supported under --aws-emulator; deploy only stacks without them.'
  );
}
