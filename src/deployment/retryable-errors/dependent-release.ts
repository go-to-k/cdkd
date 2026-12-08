/**
 * Delete refusals naming a dependent that the same run has just deleted: AWS
 * has accepted the dependent's delete, yet still reports the resource as held
 * by it for a few seconds. CloudFormation waits these out; a destroy that
 * surfaces the first refusal leaves the resource for a second run
 * (go-to-k/cdkd#7874). `isRetryableTransientError` (`./transient.ts`) reads
 * this list beside `RETRYABLE_ERROR_MESSAGE_PATTERNS` (`./patterns.ts`), so
 * every delete loop (`cdkd destroy`, the deploy engine's, the rollback
 * replay's) retries them on its bounded budget.
 *
 * Each entry is a REGEX anchored on the service's whole sentence, because the
 * bare phrase each one ends in is also another service's TERMINAL or
 * deliberately excluded refusal: ELBv2 says `cannot be deleted because it is
 * currently associated with another service` for a load balancer another
 * service still uses (measured below: no lag after that service lets go, so
 * the refusal means the association still exists), and `is in use.` is
 * also DynamoDB's `ResourceInUseException`, which
 * `src/provisioning/dynamodb-index-busy-delete.ts` budgets on its own and
 * relies on the retry tables NOT matching, and EC2's refusal of an address
 * another interface holds.
 *
 * Measured in us-west-2 on 2026-12-08 (an internal ALB, an HTTPS listener
 * with a self-signed imported certificate and mutual TLS in `verify` mode, a
 * target group; three trials): after `DeleteListener` returned, each delete
 * below was sent every 0.5 s.
 *
 *  - ELBv2 `DeleteTrustStore` (`TrustStoreInUse`, the Cloud Control route):
 *    refused for 6.15 s, 6.21 s and 7.64 s.
 *  - ACM `DeleteCertificate` (`ResourceInUseException`, the SDK route):
 *    refused for 6.12 s, 7.36 s and 6.05 s.
 *  - IAM `DeleteServerCertificate` (`DeleteConflict`, the Cloud Control
 *    route), the listener's certificate an IAM server certificate: refused
 *    for 5.40 s, 6.96 s and 7.06 s.
 *  - ELBv2 `DeleteTargetGroup`: accepted on the first call all three times
 *    (0.8 s), so its `is currently in use by a listener or a rule` refusal
 *    has no entry here: it means a listener or rule that still exists.
 *  - ELBv2 `DeleteLoadBalancer` of a network load balancer right after
 *    `DeleteVpcEndpointServiceConfigurations` returned: accepted on the first
 *    call all three times (0.74 s).
 *
 * The windows fit the smallest budget that reads this list, `cdkd destroy`'s
 * 5 s, 10 s and 20 s retries. A hold that does not clear (a certificate a
 * CloudFront distribution in another stack still uses) is refused the same
 * way and surfaces after that budget.
 *
 * The other delete refusals of this class are substrings in
 * `RETRYABLE_ERROR_MESSAGE_PATTERNS` (`DependencyViolation`, `because it is in
 * use`, `has dependencies and cannot be deleted`), since their wording is not
 * shared with a terminal refusal.
 */
export const DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS: readonly RegExp[] = [
  // "Trust store with ARN 'arn:aws:elasticloadbalancing:<region>:<acct>:
  // truststore/<name>/<id>' is currently associated"
  /Trust store with ARN '[^']+' is currently associated/,
  // "Certificate arn:aws:acm:<region>:<acct>:certificate/<id> in account
  // <acct> is in use." The account clause is optional: the wording
  // tests/unit/provisioning/acm-certificate-provider.test.ts records for the
  // same refusal has none.
  /Certificate arn:\S+ (?:in account \d+ )?is in use/,
  // IAM `DeleteConflict`: "Certificate: <server certificate id> is currently
  // in use by arn:aws:elasticloadbalancing:<region>:<acct>:loadbalancer/...
  // Please remove it first before deleting it from IAM."
  /Certificate: \S+ is currently in use by arn:[\w-]+:elasticloadbalancing:/,
];
