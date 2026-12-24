# opensearch-application-tags

Removing `Tags` from a Cloud Control-routed `AWS::OpenSearchService::Application`
([#8708](https://github.com/go-to-k/cdkd/issues/8708)).

The application reads back `IamIdentityCenterOptions` with empty ARNs. Every
Cloud Control update removed them up front, and the handler refused that as
"Invalid update request", so the Tags removal failed where CloudFormation's
update completes. `verify.sh` deploys the application with a tag, removes it,
asserts AWS no longer holds it, redeploys unchanged, destroys, and checks 0
orphans. No OpenSearch domain is needed (the application declares no data
source), so the run takes a few minutes.

A second application declares neither `AppConfigs` nor `DataSources`, and its
tag changes in the same deploy. AWS refuses a request that touches either while
`AppConfigs` is empty
([#9103](https://github.com/go-to-k/cdkd/issues/9103)).

## Run

    AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<acct> bash verify.sh
