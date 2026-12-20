# opensearch-domain-aiml

Updates of a `t3` OpenSearch 3.1 domain with serverless vector acceleration on
([#8710](https://github.com/go-to-k/cdkd/issues/8710)).

Cloud Control reads such a domain back with `AIMLOptions.S3VectorsEngine.Enabled:
false` beside the acceleration and applies every update patch on top of that
model, so `UpdateDomainConfig` received the engine setting and refused it on a
non-optimized instance type. `verify.sh` deploys the domain, updates its access
policy (step 2), drops `AIMLOptions` and checks AWS keeps the acceleration
(step 3), changes the policy again with `AIMLOptions` absent (step 4), destroys,
and checks 0 orphans. Steps 2 and 4 failed before the fix.

NOTE: OpenSearch domain create + delete are SLOW (~15-20 min each).

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
