import { Command, Option } from 'commander';
import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { ECRClient } from '@aws-sdk/client-ecr';
import { KMSClient } from '@aws-sdk/client-kms';
import { commonOptions } from '../options.js';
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
  effectiveAssetBucketName,
  ensureAssetStorage,
  getBootstrapMarkerKey,
  parseBootstrapMarker,
  validateAssetBucketName,
  validateContainerRepoName,
  type BootstrapMarker,
} from '../../assets/asset-storage.js';
import { safeMsg } from '../../utils/display-safe.js';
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

/**
 * Bootstrap command implementation
 *
 * Creates the S3 bucket for state management and (unless --no-assets) the
 * cdkd-owned asset storage for the region: asset bucket + container-asset
 * ECR repo + the per-region bootstrap marker that flips deploys in this
 * region from legacy (CDK bootstrap destinations) to cdkd-assets mode
 * (issue #1002, design at docs/design/1002-cdkd-asset-storage.md).
 */
async function bootstrapCommand(options: {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  force: boolean;
  assets: boolean;
  assetBucket?: string;
  containerRepo?: string;
  stateKmsKeyId?: string;
  bootstrapKmsKeyId?: string;
  verbose: boolean;
}): Promise<void> {
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
  }

  logger.info('Starting cdkd bootstrap...');
  logger.debug('Options:', options);

  // Issue #2065 - fold `--region` ONCE, at the boundary, so no raw spelling
  // reaches an SDK client. Rationale (and why this is per-command rather than
  // per-consumer) in `src/cli/region-options.ts`.
  //
  // The user's EXACT spelling is captured FIRST, for `ensureAssetStorage` ALONE
  // (see its call site below). That call's existing-marker READ is paired with
  // its marker WRITE, and `src/assets/asset-storage.ts` states the pairing rests
  // on both using the same spelling; folding it would move the WRITE key, so a
  // user holding a marker at `cdkd-bootstrap/US-EAST-1.json` would stop having
  // their recorded custom asset names reused and a conflicting name would stop
  // being refused - a second marker and a second set of storage instead.
  // Aligning the write side, and with it the asset bucket / ECR repo NAMES the
  // same value builds, is issue #1820's lane.
  //
  // Scoping the raw spelling to that ONE argument is the point, and a first cut
  // of this change got it wrong by assigning it to `region` wholesale. Every
  // other reader of `region` here wants it CANONICAL, and two of them fail
  // loudly on a raw one: the `CreateBucket` guard at `region !== 'us-east-1'`
  // would add a `LocationConstraint` for the one region S3 forbids it in (issue
  // #1888's defect, re-created here), and the ECR / S3 / state-backend clients
  // below would sign for a region SigV4 rejects.
  const rawRegion = rawCliRegion(options.region);
  foldRegionOption(options);

  // Resolve --role-arn / CDKD_ROLE_ARN before any AWS call.
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  // Initialize AWS clients with region/profile
  // Issue #2029 - the WRITE side of the marker pair. `cdkd gc` and
  // `cdkd bootstrap --destroy` READ the key this command writes, and all three
  // resolve through `resolveEffectiveRegion` +
  // `reconcileMarkerRegionWithLegacyDefault` so they cannot drift apart. The
  // final value is settled below, once the account id (and with it the state
  // bucket the marker lives in) is known.
  //
  // This runs ABOVE the client bag on purpose. The bag used to be built as
  // `...(options.region && { region })` - flag-only, SDK chain otherwise - and
  // leaving it that way while `region` gained two new sources made the CLIENT
  // and the VALUE resolve differently, which is the very incoherence this issue
  // is about. Two concrete failures came out of a review of that shape:
  // `AWS_DEFAULT_REGION=ap-northeast-1` with a us-east-1 profile created the
  // state bucket in ap-northeast-1 through a us-east-1 client, so the very next
  // `PutBucketVersioning` took a 301 and bootstrap died leaving a bucket with no
  // versioning, no encryption and no deny-external-access policy - which a
  // re-run then SKIPS as "already exists"; and on the hold path
  // `ensureAssetStorage`'s HeadBucket ran cross-region against the asset bucket
  // it was meant to reuse.
  const effective = await resolveEffectiveRegion(options);

  // `let`, because the reconciliation below may move the region and this bag
  // must follow it — the `finally` at the end of the command destroys whichever
  // bag is current, so a `const` here would destroy the discarded one and leak
  // the live one.
  let awsClients = new AwsClients({
    region: effective.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  let s3Client = awsClients.s3;

  // Resolve bucket name: use provided value or generate default from account info
  let bucketName: string;
  let accountId: string;

  if (options.stateBucket) {
    bucketName = options.stateBucket;
    // Still need accountId for bucket policy
    const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
    accountId = identity.Account!;
  } else {
    logger.info('No --state-bucket specified, resolving default bucket name...');
    const identity = await awsClients.sts.send(new GetCallerIdentityCommand({}));
    accountId = identity.Account!;
    bucketName = getDefaultStateBucketName(accountId);
    logger.info(`Using default state bucket: ${bucketName}`);
  }

  // Reconcile BEFORE the bucket is created or configured, so every later use of
  // `region` - the `CreateBucket` LocationConstraint, the ECR client, the marker
  // key - sees one settled value. The probe reads through a throwaway backend
  // because the real one is built from the reconciled region; on a FIRST
  // bootstrap the bucket does not exist yet and the read fails, which the
  // helper treats as "no marker to hold" (see its own note).
  // Built ONLY when the reconciliation can actually move the answer. For a
  // NAMED region it returns on its first line, and constructing an S3 client
  // plus a state backend to reach that line is pure waste — the same principle
  // `region-effective.test.ts` already pins for the STS probe.
  //
  // The backend OWNS the client it is given and may destroy and replace it
  // (`rebuildClientForBucketRegion` fires exactly in the cross-region case this
  // change targets), so the probe client is deliberately NOT destroyed here: a
  // `finally` would destroy the dead original and leak the live replacement.
  // `destroyClient()` asks the backend to release whichever client it holds.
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

  // Rebuild when the reconciliation moved the region, so the clients that
  // CREATE and CONFIGURE the buckets speak to the same region the names are
  // built from. `gc.ts` / `bootstrap-destroy.ts` do the same.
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

  // The state bucket is account-scoped and single-region, while --region
  // picks where the ASSET storage lives — an EXISTING state bucket may
  // therefore be in a different region than --region (e.g. bucket in
  // us-east-1, `cdkd bootstrap --region ap-northeast-1` to opt that region
  // into asset storage). HeadBucket and the config PUTs against a
  // cross-region bucket fail with a 301 PermanentRedirect, so resolve the
  // bucket's actual region first and use a bucket-scoped client for every
  // STATE-bucket call. For a not-yet-existing bucket the probe falls back
  // to the client's own region (resolveBucketRegion never throws), so a
  // first-time bootstrap still creates the bucket in --region. The ASSET
  // bucket / ECR repo below keep using the --region clients.
  const rebuiltStateBucketClient = await rebuildClientForBucketRegion(s3Client, bucketName, {
    ...(options.profile && { profile: options.profile }),
  });
  const stateBucketS3 = rebuiltStateBucketClient ?? s3Client;

  // The state-bucket create / configure calls, shared with the
  // `--aws-emulator` auto-bootstrap (go-to-k/cdkd#6186).
  const stateBucketSetup = {
    s3: stateBucketS3,
    bucketName,
    accountId,
    report: (message: string) => logger.info(message),
  };

  try {
    // Check if bucket already exists.
    //
    // The HeadBucket pre-check is the same call site that produces the
    // AWS SDK v3 synthetic `UnknownError` when the bucket lives in a
    // different region than the client. Routing the error through
    // `normalizeAwsError` turns "UnknownError" into a concrete message
    // ("different region", "access denied", etc.).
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

    // go-to-k/cdkd#7270: the NoEcho value MAC key is no longer created here
    // (the first deploy that needs one does); an existing one is reported,
    // with how to retire it when no stack of this bucket uses it. Before the
    // early return below, so re-running bootstrap on an existing bucket says
    // it. Never fails the bootstrap.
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
      // The backend owns its client and may have replaced it.
      scanBackend.destroyClient();
    }

    // go-to-k/cdkd#8829: resolve --state-kms-key-id in the state bucket's region
    // BEFORE any bucket write. S3 takes any string as the key and fails only at
    // the first PutObject, so a wrong key must be refused here.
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

    // Skip the state-bucket configuration PUTs (versioning / encryption /
    // policy) when the bucket already exists and --force was not passed.
    // --state-kms-key-id is itself a request to change the encryption, so on an
    // existing bucket it applies that one setting without --force.
    // Unlike the pre-#1002 flow this no longer returns early — the asset
    // storage step below must still run so an existing user can opt a
    // region into cdkd-assets mode by simply re-running bootstrap.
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
    }

    if (!skipStateBucketConfig) {
      await configureStateBucket({
        ...stateBucketSetup,
        region,
        created: !bucketExists,
        ...(stateKmsKeyArn !== undefined && { kmsKeyArn: stateKmsKeyArn }),
      });
    }

    // cdkd-owned asset storage (issue #1002): asset bucket + container-asset
    // ECR repo + the per-region bootstrap marker. Skipped under --no-assets
    // (explicit opt-out for users who want to keep CDK bootstrap storage,
    // e.g. custom-synthesizer users).
    let assetStorage: { assetBucket: string; containerRepo: string } | undefined;
    if (options.assets) {
      logger.info('\nSetting up cdkd asset storage...');
      const ecrClient = new ECRClient({
        ...awsClientDefaults({ profile: options.profile }),
        region,
        ...(options.profile && { profile: options.profile }),
      });
      // The marker lives in the state bucket, which may be in a different
      // region than --region (the state bucket is account-scoped and
      // single-region). S3StateBackend resolves the bucket's actual region
      // before the write — it OWNS (and may destroy/rebuild) its client, so
      // it gets a dedicated one instead of sharing awsClients.s3. The
      // `prefix` is irrelevant here (the marker is written via prefix-free
      // putRawObject) but the constructor requires one.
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
          // The ONE raw-spelling consumer (see the capture at the top of this
          // function): its marker read is paired with its marker write. Falls
          // back to the settled region when the user NAMED none - there is no
          // exact spelling to preserve in that case, and the reconciliation's
          // answer is what the pair must agree on.
          region: rawRegion ?? region,
          force: options.force,
          // Issue #1011 — custom names override the conventional ones for
          // the probe, the creates, and the marker body. Re-bootstrap with
          // names that differ from an existing marker's is a hard error
          // inside ensureAssetStorage.
          ...(options.assetBucket && { assetBucketName: options.assetBucket }),
          ...(options.containerRepo && { containerRepoName: options.containerRepo }),
          ...(assetKmsKeyArn !== undefined && { kmsKeyArn: assetKmsKeyArn }),
        });
      } finally {
        ecrClient.destroy();
        // If the backend rebuilt its client for the state bucket's region it
        // already destroyed this one; a second destroy is a safe no-op.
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

/**
 * The asset bucket can be the state bucket (`--asset-bucket`, a marker, or a `--state-bucket`
 * named like the default asset bucket): `--bootstrap-kms-key-id` would then rewrite the state
 * bucket's encryption, so it is refused before any write. The name resolves as ensureAssetStorage
 * resolves it.
 */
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
        } catch {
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
  if (assetBucket === args.bucketName) {
    throw new CdkdError(
      safeMsg`The asset bucket ${assetBucket} is also the state bucket, so --bootstrap-kms-key-id ` +
        "would change the state bucket's encryption. Use --state-kms-key-id for the state bucket, " +
        'or give the asset storage its own bucket.',
      'INVALID_OPTIONS'
    );
  }
}

/**
 * Options shared by the create and destroy dispatch below. The destroy
 * fields (`destroy` / `includeStateBucket`) are consumed by the action's
 * dispatcher only; `bootstrapCommand` never sees them.
 */
interface BootstrapCommandOptions {
  stateBucket?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  force: boolean;
  assets: boolean;
  assetBucket?: string;
  containerRepo?: string;
  stateKmsKeyId?: string;
  bootstrapKmsKeyId?: string;
  destroy: boolean;
  includeStateBucket: boolean;
  yes: boolean;
  verbose: boolean;
}

/**
 * Create bootstrap command
 */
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
    .addOption(
      // Bootstrap-specific: needs to know which region to create the bucket
      // in. After PR 5, `--region` is removed from `commonOptions` and only
      // re-added explicitly here — every other command resolves the region
      // from `AWS_REGION` / profile.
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
          // Custom names only shape the CREATE side; teardown reads the
          // names from the marker, so passing them here signals a
          // misunderstanding — reject rather than silently ignore.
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
          if (options.assetBucket !== undefined || options.containerRepo !== undefined) {
            throw new CdkdError(
              '--asset-bucket / --container-repo cannot be combined with --destroy. ' +
                "The teardown reads the region's asset storage names from the " +
                'bootstrap marker.',
              'INVALID_OPTIONS'
            );
          }
          // `--no-assets` only shapes the CREATE side; on the destroy side
          // the asset storage IS the target, so the combination signals a
          // misunderstanding — reject rather than silently ignore.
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
            // `!== undefined`, not truthiness (issue #2348): `--role-arn ""` is an
            // explicit value `applyRoleArnIfSet` refuses; dropping it here ran
            // this DESTRUCTIVE command as the caller (or as `CDKD_ROLE_ARN`).
            ...(options.roleArn !== undefined && { roleArn: options.roleArn }),
            force: options.force,
            includeStateBucket: options.includeStateBucket,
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
        // `--no-assets` skips the asset-storage leg entirely, so naming it
        // is contradictory — reject rather than silently ignore the names.
        if (
          !options.assets &&
          (options.assetBucket !== undefined || options.containerRepo !== undefined)
        ) {
          throw new CdkdError(
            '--asset-bucket / --container-repo cannot be combined with --no-assets ' +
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
        // Reject malformed names BEFORE any AWS call (clearer than the
        // service-side InvalidBucketName / InvalidParameterException).
        // `!== undefined` (not truthiness): an explicit empty value like
        // --asset-bucket="" must reach the validator and be rejected, not
        // be silently treated as flag-absent.
        if (options.assetBucket !== undefined) {
          validateAssetBucketName(options.assetBucket);
        }
        if (options.containerRepo !== undefined) {
          validateContainerRepoName(options.containerRepo);
        }
        // `!== undefined`: an explicit empty value must be refused, not read as absent.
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

  // Add common options (--profile, --verbose, --yes)
  commonOptions.forEach((opt) => cmd.addOption(opt));

  return cmd;
}
