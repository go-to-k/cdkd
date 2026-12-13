import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as memorydb from 'aws-cdk-lib/aws-memorydb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * Cloud Control UPDATE of users whose write-only keys are partly left out of
 * the patch (go-to-k/cdkd#8085, a recurrence of #6788). cdkd leaves an
 * unchanged `AuthenticationMode` (MemoryDB) / `Passwords` (ElastiCache) out of
 * the patch; re-sending the other write-only key, `AccessString`, beside that
 * omission failed every MemoryDB update ("Unknown error"), while the
 * ElastiCache handler was measured to accept it.
 *
 * A secret pinned to Cloud Control switches between `SecretString` and
 * `GenerateSecretString` (go-to-k/cdkd#8241): both write-only alternatives, so
 * the removal of the one left is superseded by the other, sent whole.
 *
 * covers: AWS::MemoryDB::User
 * covers: AWS::ElastiCache::User
 * covers: AWS::SecretsManager::Secret
 *
 * Environment (verify.sh sets each phase inline):
 *   WOKB_PHASE     1: base, tagged. 2: tags removed (a Tags-only change).
 *                  3: `AccessString` changed too.
 *   WOKB_PASSWORD  the users' throwaway password, generated per run.
 *   WOKB_SUFFIX    a per-run name suffix (user names are account-wide).
 *   WOKB_SECRET    set: the secret's literal `SecretString` (a throwaway value
 *                  generated per run). Unset: `GenerateSecretString`.
 */
export class CcWriteOnlyKeptBesideStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.WOKB_PHASE ?? '1';
    const password = process.env.WOKB_PASSWORD ?? 'placeholder-password-0123456789';
    const suffix = process.env.WOKB_SUFFIX ?? 'local';
    const secretString = process.env.WOKB_SECRET;
    const accessString =
      phase === '3' ? 'on ~app::* -@all +@read +@hash' : 'on ~app::* -@all +@read';
    const tags: cdk.CfnTag[] | undefined =
      phase === '1' ? [{ key: 'phase', value: 'one' }] : undefined;

    new memorydb.CfnUser(this, 'MemoryDbUser', {
      userName: `cdkd-wokb-mdb-${suffix}`,
      accessString,
      authenticationMode: { Type: 'password', Passwords: [password] },
      tags,
    });

    new elasticache.CfnUser(this, 'ElastiCacheUser', {
      userId: `cdkd-wokb-ec-${suffix}`,
      userName: `cdkd-wokb-ec-${suffix}`,
      engine: 'redis',
      accessString,
      passwords: [password],
      tags,
    });

    // A leaf with a fixed logical id, so verify.sh can name it in
    // `--recreate-via-cc-api` / `--pin-cc-api`.
    const secret = new secretsmanager.CfnSecret(this, 'Secret', {
      description: 'cdkd cc-write-only-kept-beside',
      ...(secretString !== undefined
        ? { secretString }
        : { generateSecretString: { excludePunctuation: true, passwordLength: 24 } }),
    });
    secret.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    secret.overrideLogicalId('WokbSecret');
    new cdk.CfnOutput(this, 'SecretArn', { value: secret.ref });
  }
}
