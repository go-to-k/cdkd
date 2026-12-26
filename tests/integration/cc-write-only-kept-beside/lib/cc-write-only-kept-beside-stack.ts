import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as memorydb from 'aws-cdk-lib/aws-memorydb';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * covers: AWS::MemoryDB::User
 * covers: AWS::ElastiCache::User
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::Route53Resolver::FirewallDomainList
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

    // Route 53 Resolver keeps the domains of a list whose template drops them.
    new route53resolver.CfnFirewallDomainList(this, 'DomainList', {
      name: `cdkd-wokb-fdl-${suffix}`,
      domains: phase === '1' ? ['b.example.com', 'c.example.com'] : undefined,
      tags,
    });

    // Fixed logical id: verify.sh names it in `--recreate-via-cc-api` / `--pin-cc-api`.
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
