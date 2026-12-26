import { Command, Option } from 'commander';
import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { ECRClient } from '@aws-sdk/client-ecr';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { KMSClient } from '@aws-sdk/client-kms';
import { commonOptions, statePrefixOption } from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { withErrorHandling, normalizeAwsError, CdkdError } from '../../utils/error-handler.js';
import { bootstrapDestroyCommand } from './bootstrap-destroy.js';
import { DEFAULT_STATE_PREFIX } from './state-file-keys.js';
import { setAwsClients, AwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  foldRegionOption,
  rawCliRegion,
  reconcileMarkerRegionWithLegacyDefault,
  regionNeedsReconciliation,
  resolveEffectiveRegion,
} from '../region-options.js';
import { getDefaultStateBucketName } from '../config-loader.js';
import {
  assetKeyOnStateBucketError,
  effectiveAssetBucketName,
  ensureAssetStorage,
  getBootstrapMarkerKey,
  parseBootstrapMarker,
  validateAssetBucketName,
  validateContainerRepoName,
  ADOPT_EXISTING_ASSET_STORAGE_FLAG,
  type BootstrapMarker,
} from '../../assets/asset-storage.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { rebuildClientForBucketRegion } from '../../utils/bucket-region-client.js';
import {
  applyStateBucketEncryption,
  configureStateBucket,
  createStateBucket,
} from './bootstrap-state-bucket.js';
import { resolveBucketKmsKey } from './bootstrap-kms-key.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import { reportNoEchoMacKey } from './bootstrap-noecho-mac-key.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  ADOPT_EXISTING_STATE_BUCKET_FLAG,
  INCLUDE_FOREIGN_OBJECTS_FLAG,
  stateBucketAdoptionBasis,
  stateBucketTagWarning,
  writeStateBucketOwnershipTag,
} from './state-bucket-ownership.js';

async function bootstrapCommand(options: {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  force: boolean;
  assets: boolean;
  assetBucket?: string;
  containerRepo?: string;
  adoptExistingAssetStorage?: boolean;
  adoptExistingStateBucket?: boolean;
  stateKmsKeyId?: string;
  bootstrapKmsKeyId?: string;
  statePrefix?: string;
  verbose: boolean;
}): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  logger.info('Starting cdkd bootstrap...');
  logger.debug('Options:', options);

  // Raw `--region` spelling is only for ensureAssetStorage (marker read/write pair); all else
  // needs the folded region.
  const rawRegion = rawCliRegion(options.region);
  foldRegionOption(options);

  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  // Resolve region before building clients, the same way gc and destroy do, so clients and marker
  // key agree.
  const effective = await resolveEffectiveRegion(options);

  // `let`: reconciliation may replace the bag, and the `finally` must destroy the current one.
  let awsClients = new AwsClients({
    region: effective.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  let s3Client = awsClients.s3;

  let bucketName: string;
  let accountId: string;

  if (options.stateBucket) {
    bucketName = options.stateBucket;
    const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
    accountId = identity.Account!;
  } else {
    logger.info('No --state-bucket specified, resolving default bucket name...');
    const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
    accountId = identity.Account!;
    bucketName = getDefaultStateBucketName(accountId);
    logger.info(`Using default state bucket: ${bucketName}`);
  }

  // Backend may destroy and replace its client, so release it via `destroyClient()`, not the probe
  // client.
  let region = effective.region;
  if (regionNeedsReconciliation(effective)) {
    const probeBackend = new S3StateBackend(
      new S3Client({
        ...awsClientDefaults({ profile: options.profile }),
        ...s3ClientDefaults(),
        region: effective.region,
        ...(options.profile && { profile: options.profile }),
      }),
      { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
      { region: effective.region, ...(options.profile && { profile: options.profile }) }
    );
    try {
      region = await reconcileMarkerRegionWithLegacyDefault({
        effective,
        probe: probeBackend,
        markerKeyFor: getBootstrapMarkerKey,
        logger,
      });
    } finally {
      probeBackend.destroyClient();
    }
  }

  if (region !== effective.region) {
    const held = new AwsClients({
      region,
      ...(options.profile && { profile: options.profile }),
    });
    awsClients.destroy();
    awsClients = held;
    setAwsClients(awsClients);
    s3Client = awsClients.s3;
  }

  // An existing state bucket may be in another region than --region (301), so state-bucket calls
  // use its own region.
  const rebuiltStateBucketClient = await rebuildClientForBucketRegion(s3Client, bucketName, {
    ...(options.profile && { profile: options.profile }),
  });
  const stateBucketS3 = rebuiltStateBucketClient ?? s3Client;

  const stateBucketSetup = {
    s3: stateBucketS3,
    bucketName,
    accountId,
    report: (message: string) => logger.info(message),
  };

  try {
    let bucketExists = false;
    try {
      await stateBucketS3.send(
        new HeadBucketCommand({ Bucket: bucketName, ExpectedBucketOwner: accountId })
      );
      bucketExists = true;
      logger.info(`Bucket ${bucketName} already exists`);
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'NotFound' || err.name === 'NoSuchBucket') {
        logger.debug(`Bucket ${bucketName} does not exist, will create`);
      } else {
        throw normalizeAwsError(error, { bucket: bucketName, operation: 'HeadBucket' });
      }
    }

    const kmsClient = new KMSClient({
      ...awsClientDefaults({ profile: options.profile }),
      region,
      ...(options.profile && { profile: options.profile }),
    });
    const scanS3Client = new S3Client({
      ...awsClientDefaults({ profile: options.profile }),
      ...s3ClientDefaults(),
      region,
      ...(options.profile && { profile: options.profile }),
    });
    const scanBackend = new S3StateBackend(
      scanS3Client,
      { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
      { region, ...(options.profile && { profile: options.profile }) }
    );
    try {
      await reportNoEchoMacKey({
        kms: kmsClient,
        region,
        bucketName,
        prefix: DEFAULT_STATE_PREFIX,
        ...(bucketExists && {
          stacks: {
            list: () => scanBackend.listStacks(),
            read: async (stackName: string, stackRegion: string) =>
              (await scanBackend.getState(stackName, stackRegion, { readOnly: true }))?.state,
          },
        }),
        report: (message) => logger.info(message),
        debug: (message) => logger.debug(message),
      });
    } finally {
      kmsClient.destroy();
      scanBackend.destroyClient();
    }

    // Resolve the KMS key before any bucket write: S3 accepts any string and fails only at the
    // first PutObject.
    let stateKmsKeyArn: string | undefined;
    if (options.stateKmsKeyId !== undefined) {
      const bucketRegion = await stateBucketS3.config.region();
      const stateKms = new KMSClient({
        ...awsClientDefaults({ profile: options.profile }),
        region: bucketRegion,
        ...(options.profile && { profile: options.profile }),
      });
      try {
        stateKmsKeyArn = await resolveBucketKmsKey({
          kms: stateKms,
          key: options.stateKmsKeyId,
          bucketRegion,
          bucketLabel: 'state bucket',
        });
      } finally {
        stateKms.destroy();
      }
    }
    // The asset bucket lives in the bootstrap region (ensureAssetStorage refuses one elsewhere).
    let assetKmsKeyArn: string | undefined;
    if (options.bootstrapKmsKeyId !== undefined) {
      await refuseAssetKeyOnStateBucket({
        bucketName,
        bucketExists,
        accountId,
        markerRegion: rawRegion ?? region,
        assetBucketName: options.assetBucket,
        region,
        profile: options.profile,
      });
      const assetKms = new KMSClient({
        ...awsClientDefaults({ profile: options.profile }),
        region,
        ...(options.profile && { profile: options.profile }),
      });
      try {
        assetKmsKeyArn = await resolveBucketKmsKey({
          kms: assetKms,
          key: options.bootstrapKmsKeyId,
          bucketRegion: region,
          bucketLabel: 'asset bucket',
        });
      } finally {
        assetKms.destroy();
      }
    }

    // Before the first change to an existing bucket: one holding objects cdkd did not write is not
    // reconfigured unless cdkd tagged it or the flag adopts it. A plain re-run changes nothing.
    // An existing bucket is tagged only after its change succeeded, so a refusal changes nothing.
    const tagStateBucket = async (): Promise<void> => {
      const tagged = await writeStateBucketOwnershipTag(stateBucketS3, bucketName, accountId);
      if (!tagged.ok) logger.warn(safeMsg`${stateBucketTagWarning(bucketName, tagged.reason)}`);
    };
    if (bucketExists && (options.force || stateKmsKeyArn !== undefined)) {
      await stateBucketAdoptionBasis({
        s3: stateBucketS3,
        bucket: bucketName,
        accountId,
        adopt: options.adoptExistingStateBucket === true,
        change: options.force ? '--force' : '--state-kms-key-id',
        ...(options.statePrefix !== undefined && { statePrefix: options.statePrefix }),
      });
    }

    let skipStateBucketConfig = false;
    if (bucketExists) {
      if (!options.force) {
        if (stateKmsKeyArn !== undefined) {
          await applyStateBucketEncryption({
            ...stateBucketSetup,
            region,
            created: false,
            kmsKeyArn: stateKmsKeyArn,
          });
          await tagStateBucket();
        }
        if (!options.assets) {
          if (stateKmsKeyArn !== undefined) {
            logger.info('\n✓ Bootstrap completed successfully');
            return;
          }
          logger.warn(
            `Bucket ${bucketName} already exists. Use --force to reconfigure (this will not delete existing state)`
          );
          return;
        }
        logger.info(
          stateKmsKeyArn !== undefined
            ? `State bucket ${bucketName} already exists — skipping the rest of its reconfiguration (use --force to reconfigure)`
            : `State bucket ${bucketName} already exists — skipping reconfiguration (use --force to reconfigure)`
        );
        skipStateBucketConfig = true;
      } else {
        logger.info('--force specified, continuing with existing bucket');
      }
    } else {
      await createStateBucket({ ...stateBucketSetup, region });
      await tagStateBucket();
    }

    if (!skipStateBucketConfig) {
      await configureStateBucket({
        ...stateBucketSetup,
        region,
        created: !bucketExists,
        ...(stateKmsKeyArn !== undefined && { kmsKeyArn: stateKmsKeyArn }),
      });
      if (bucketExists) await tagStateBucket();
    }

    let assetStorage: { assetBucket: string; containerRepo: string } | undefined;
    if (options.assets) {
      logger.info('\nSetting up cdkd asset storage...');
      const ecrClient = new ECRClient({
        ...awsClientDefaults({ profile: options.profile }),
        region,
        ...(options.profile && { profile: options.profile }),
      });
      // Dedicated client: S3StateBackend may destroy and rebuild the one it owns.
      const markerS3Client = new S3Client({
        ...awsClientDefaults({ profile: options.profile }),
        ...s3ClientDefaults(),
        region,
        ...(options.profile && { profile: options.profile }),
      });
      const stateBackend = new S3StateBackend(
        markerS3Client,
        { bucket: bucketName, prefix: DEFAULT_STATE_PREFIX },
        { region, ...(options.profile && { profile: options.profile }) }
      );
      try {
        assetStorage = await ensureAssetStorage({
          s3Client,
          ecrClient,
          stateBackend,
          accountId,
          region: rawRegion ?? region,
          force: options.force,
          ...(options.assetBucket && { assetBucketName: options.assetBucket }),
          ...(options.containerRepo && { containerRepoName: options.containerRepo }),
          ...(options.adoptExistingAssetStorage === true && { adoptExisting: true }),
          stateBucketName: bucketName,
          cloudFormation: () =>
            new CloudFormationClient({
              ...awsClientDefaults({ profile: options.profile }),
              region,
              ...(options.profile && { profile: options.profile }),
            }),
          ...(assetKmsKeyArn !== undefined && {
            kms: { keyArn: assetKmsKeyArn, stateBucketName: bucketName },
          }),
        });
      } finally {
        ecrClient.destroy();
        markerS3Client.destroy();
      }
    } else {
      logger.info(
        '\n--no-assets specified — skipping cdkd asset storage. Deploys in this region ' +
          'keep publishing assets to the CDK bootstrap bucket/repo.'
      );
    }

    logger.info('\n✓ Bootstrap completed successfully');
    logger.info(`\nState bucket: ${bucketName}`);
    if (assetStorage) {
      logger.info(`Asset bucket: ${assetStorage.assetBucket}`);
      logger.info(`Container-asset repository: ${assetStorage.containerRepo}`);
    }
    if (assetKmsKeyArn !== undefined) {
      logger.info(
        '\nEvery identity that reads an asset needs kms:Decrypt on the asset bucket key: the ' +
          'deploying identity (Lambda code and layers, Step Functions / API Gateway / AppSync ' +
          'definitions), and roles that read assets at run time (Glue jobs, CodeBuild projects, ' +
          'BucketDeployment). cdkd does not edit the key policy; see docs/cli-bootstrap.md.'
      );
    }
    logger.info(`Region: ${region}`);
    if (assetStorage) {
      logger.info(
        `\ncdkd asset storage is now ON for region ${region}: deploys in this region ` +
          `publish assets to the cdkd-owned bucket/repo (out of 'cdk gc' reach) instead ` +
          `of the CDK bootstrap storage. The first deploy of each existing stack with ` +
          `assets will show a one-time UPDATE re-pointing asset references — content is ` +
          `identical, no replacement.`
      );
    }
    logger.info('\nYou can now use cdkd deploy with:');
    logger.info(`  --state-bucket ${bucketName}`);
    logger.info(`  --region ${region}`);
  } finally {
    rebuiltStateBucketClient?.destroy();
    awsClients.destroy();
  }
}

// The asset bucket can be the state bucket; resolve its name as ensureAssetStorage does.
async function refuseAssetKeyOnStateBucket(args: {
  bucketName: string;
  bucketExists: boolean;
  accountId: string;
  markerRegion: string;
  assetBucketName: string | undefined;
  region: string;
  profile: string | undefined;
}): Promise<void> {
  let marker: BootstrapMarker | null = null;
  if (args.assetBucketName === undefined && args.bucketExists) {
    const backend = new S3StateBackend(
      new S3Client({
        ...awsClientDefaults({ profile: args.profile }),
        ...s3ClientDefaults(),
        region: args.region,
        ...(args.profile && { profile: args.profile }),
      }),
      { bucket: args.bucketName, prefix: DEFAULT_STATE_PREFIX },
      { region: args.region, ...(args.profile && { profile: args.profile }) }
    );
    try {
      const key = getBootstrapMarkerKey(args.markerRegion);
      const body = await backend.getRawObject(key);
      if (body !== null) {
        try {
          marker = parseBootstrapMarker(body, key);
        } catch (error) {
          if (error instanceof CdkdError && error.code === 'UNSUPPORTED_BOOTSTRAP_MARKER_VERSION') {
            throw error;
          }
          // ensureAssetStorage rewrites a malformed marker with the default names.
          marker = null;
        }
      }
    } finally {
      backend.destroyClient();
    }
  }
  const assetBucket = effectiveAssetBucketName(
    args.assetBucketName,
    marker,
    args.accountId,
    args.markerRegion
  );
  if (assetBucket === args.bucketName) throw assetKeyOnStateBucketError(assetBucket);
}

interface BootstrapCommandOptions {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  force: boolean;
  assets: boolean;
  assetBucket?: string;
  containerRepo?: string;
  adoptExistingAssetStorage?: boolean;
  adoptExistingStateBucket?: boolean;
  stateKmsKeyId?: string;
  bootstrapKmsKeyId?: string;
  destroy: boolean;
  includeStateBucket: boolean;
  includeForeignObjects?: boolean;
  statePrefix?: string;
  yes: boolean;
  verbose: boolean;
}

export function createBootstrapCommand(): Command {
  const cmd = new Command('bootstrap')
    .description(
      'Bootstrap cdkd by creating the S3 state bucket plus cdkd-owned asset storage ' +
        '(asset bucket + container-asset ECR repo) for the region. With --destroy, ' +
        "tear down the region's asset storage instead. Reports an existing NoEcho value MAC key " +
        '(alias/cdkd-noecho-mac; deploys create it when they need it) and whether a stack uses it.'
    )
    .option(
      '--state-bucket <bucket>',
      'Name of S3 bucket to create for state storage (default: cdkd-state-{accountId})'
    )
    .option(
      '--force',
      'Create: force reconfiguration of an existing bucket. Destroy: delete the asset ' +
        'storage even when deployed stacks still reference it',
      false
    )
    .option(
      '--no-assets',
      'Skip cdkd asset storage (asset bucket / ECR repo / marker) — deploys keep ' +
        'publishing assets to the CDK bootstrap bucket/repo'
    )
    .option(
      '--asset-bucket <name>',
      'Custom name for the cdkd asset bucket (default: cdkd-assets-{accountId}-{region}). ' +
        'Written into the bootstrap marker; re-bootstrapping a region with a different ' +
        'name is refused'
    )
    .option(
      '--container-repo <name>',
      'Custom name for the container-asset ECR repository ' +
        '(default: cdkd-container-assets-{accountId}-{region}). Written into the ' +
        'bootstrap marker; re-bootstrapping a region with a different name is refused'
    )
    .option(
      ADOPT_EXISTING_ASSET_STORAGE_FLAG,
      'Adopt an existing asset bucket / container repo that cdkd did not create (no ' +
        'cdkd:asset-storage tag, no marker naming it) and tag it as cdkd-owned. Without it such ' +
        'storage is refused, because gc and --destroy delete what cdkd owns',
      false
    )
    .option(
      ADOPT_EXISTING_STATE_BUCKET_FLAG,
      'With --force or --state-kms-key-id: reconfigure an existing state bucket that holds objects ' +
        'cdkd did not write, and tag it as cdkd-owned. Without it such a bucket is refused',
      false
    )
    .option(
      '--state-kms-key-id <key>',
      'Encrypt the state bucket with this KMS key (key id, key ARN, alias name or alias ARN; ' +
        "an enabled, customer managed, symmetric key in the bucket's region). Applies to an existing bucket " +
        'without --force. Default: the bucket keeps its current default encryption (SSE-S3 for a new bucket)'
    )
    .option(
      '--bootstrap-kms-key-id <key>',
      'Encrypt the cdkd asset bucket with this KMS key (key id, key ARN, alias name or alias ARN; ' +
        'an enabled, customer managed, symmetric key in the bootstrap region). Applies to an existing ' +
        'bucket without --force. Every identity that reads assets needs kms:Decrypt on the key. ' +
        'Default: the bucket keeps its current default encryption (SSE-S3 for a new bucket)'
    )
    .option(
      '--destroy',
      "Tear down the region's cdkd asset storage (empty + delete the asset bucket, " +
        'force-delete the container-asset ECR repo, then delete the bootstrap marker ' +
        'last). The state bucket is kept unless --include-state-bucket is also passed',
      false
    )
    .option(
      '--include-state-bucket',
      'With --destroy: also delete the S3 state bucket. Refused while any stack state ' +
        'exists or any other region is still opted in to asset storage',
      false
    )
    .option(
      INCLUDE_FOREIGN_OBJECTS_FLAG,
      'With --destroy --include-state-bucket: also delete objects in the state bucket that cdkd ' +
        'did not write. Without it such a bucket is refused, and the refusal lists them',
      false
    )
    .addOption(
      statePrefixOption(
        "The state prefix your stacks use (default cdkd). The state bucket's ownership check " +
          '(--force, --state-kms-key-id, --include-state-bucket) counts region-less legacy ' +
          'state files under it as cdkd’s'
      )
    )
    .addOption(
      new Option(
        '--region <region>',
        'AWS region to bootstrap, or to tear down with --destroy (defaults to AWS_REGION, ' +
          "AWS_DEFAULT_REGION, the profile's region, else us-east-1; an inferred region keeps " +
          'existing us-east-1 asset storage)'
      )
    )
    .action(
      withErrorHandling(async (options: BootstrapCommandOptions): Promise<void> => {
        if (options.destroy) {
          if (options.stateKmsKeyId !== undefined) {
            throw new CdkdError(
              '--state-kms-key-id cannot be combined with --destroy (it configures the state ' +
                'bucket, which the teardown deletes or keeps as it is).',
              'INVALID_OPTIONS'
            );
          }
          if (options.bootstrapKmsKeyId !== undefined) {
            throw new CdkdError(
              '--bootstrap-kms-key-id cannot be combined with --destroy (it configures the asset ' +
                'bucket, which the teardown deletes).',
              'INVALID_OPTIONS'
            );
          }
          if (options.includeForeignObjects === true && !options.includeStateBucket) {
            throw new CdkdError(
              `${INCLUDE_FOREIGN_OBJECTS_FLAG} needs --include-state-bucket: it widens what ` +
                'deleting the state bucket deletes.',
              'INVALID_OPTIONS'
            );
          }
          if (options.adoptExistingStateBucket === true) {
            throw new CdkdError(
              `${ADOPT_EXISTING_STATE_BUCKET_FLAG} cannot be combined with --destroy: the ` +
                'teardown never deletes objects cdkd did not write, flag or not.',
              'INVALID_OPTIONS'
            );
          }
          if (
            options.assetBucket !== undefined ||
            options.containerRepo !== undefined ||
            options.adoptExistingAssetStorage === true
          ) {
            throw new CdkdError(
              `--asset-bucket / --container-repo / ${ADOPT_EXISTING_ASSET_STORAGE_FLAG} cannot be combined with --destroy. ` +
                "The teardown reads the region's asset storage names from the " +
                'bootstrap marker.',
              'INVALID_OPTIONS'
            );
          }
          if (!options.assets) {
            throw new CdkdError(
              '--no-assets cannot be combined with --destroy. The teardown scope is ' +
                'the asset storage itself; use --include-state-bucket to also delete ' +
                'the state bucket.',
              'INVALID_OPTIONS'
            );
          }
          await bootstrapDestroyCommand({
            ...(options.stateBucket && { stateBucket: options.stateBucket }),
            ...(options.region && { region: options.region }),
            ...(options.profile && { profile: options.profile }),
            // `!== undefined`: an empty `--role-arn ""` must be refused, or this destructive
            // command runs as the caller.
            ...(options.roleArn !== undefined && { roleArn: options.roleArn }),
            force: options.force,
            includeStateBucket: options.includeStateBucket,
            ...(options.includeForeignObjects === true && { includeForeignObjects: true }),
            ...(options.statePrefix !== undefined && { statePrefix: options.statePrefix }),
            yes: options.yes,
            verbose: options.verbose,
          });
          return;
        }
        if (options.includeStateBucket) {
          throw new CdkdError(
            '--include-state-bucket requires --destroy (it opts the state bucket ' +
              'into the teardown).',
            'INVALID_OPTIONS'
          );
        }
        if (options.includeForeignObjects === true) {
          throw new CdkdError(
            `${INCLUDE_FOREIGN_OBJECTS_FLAG} requires --destroy --include-state-bucket.`,
            'INVALID_OPTIONS'
          );
        }
        if (
          !options.assets &&
          (options.assetBucket !== undefined ||
            options.containerRepo !== undefined ||
            options.adoptExistingAssetStorage === true)
        ) {
          throw new CdkdError(
            `--asset-bucket / --container-repo / ${ADOPT_EXISTING_ASSET_STORAGE_FLAG} cannot be combined with --no-assets ` +
              '(the flags name the asset storage that --no-assets skips).',
            'INVALID_OPTIONS'
          );
        }
        if (!options.assets && options.bootstrapKmsKeyId !== undefined) {
          throw new CdkdError(
            '--bootstrap-kms-key-id cannot be combined with --no-assets (it encrypts the asset ' +
              'bucket that --no-assets skips). Use --state-kms-key-id for the state bucket.',
            'INVALID_OPTIONS'
          );
        }
        // `!== undefined`: explicit empty names must reach the validator and be rejected.
        if (options.assetBucket !== undefined) {
          validateAssetBucketName(options.assetBucket);
        }
        if (options.containerRepo !== undefined) {
          validateContainerRepoName(options.containerRepo);
        }
        // CDK-shaped --asset-bucket / --container-repo are refused by ensureAssetStorage, which
        // knows whether the region's marker already names them.
        if (options.stateKmsKeyId !== undefined && options.stateKmsKeyId.trim() === '') {
          throw new CdkdError(
            '--state-kms-key-id needs a KMS key id, ARN or alias.',
            'INVALID_OPTIONS'
          );
        }
        if (options.bootstrapKmsKeyId !== undefined && options.bootstrapKmsKeyId.trim() === '') {
          throw new CdkdError(
            '--bootstrap-kms-key-id needs a KMS key id, ARN or alias.',
            'INVALID_OPTIONS'
          );
        }
        await bootstrapCommand(options);
      })
    );

  commonOptions.forEach((opt) => cmd.addOption(opt));

  return cmd;
}
