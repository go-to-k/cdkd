---
title: Integration-Test Your App's Code with cdkd local
description: "Test the code your CDK app runs, such as Lambda functions and ECS tasks, against a copy of its stack in AWS Emulator, with the secrets of your shared development stack resolved at run time: no .env file, no secret values in your repository or CI."
---

# Integration-Test Your App's Code with cdkd local

This page is about testing your application code: the code your CDK app
runs, such as Lambda functions, APIs and ECS tasks. It is not about testing
the CDK app's infrastructure or how cdkd deploys it.

An integration test runs that code against real services: the table a
function writes to, the secret it reads. With `cdkd local` the test deploys a
copy of your stack into [AWS Emulator](aws-emulator.md), runs the code against
that copy, and takes the values the emulator cannot provide, such as a real
API key in Secrets Manager, from the development stack your team already
deployed.

Each `cdkd local` command runs one kind of code:

| Code under test | Run it with |
| --- | --- |
| A Lambda function, invoked once | [`cdkd local invoke`](local-invoke.md) |
| An API Gateway API or Function URL and its Lambda functions | [`cdkd local start-api`](local-start-api.md) |
| An ECS task that runs and exits | [`cdkd local run-task`](local-run-task.md) |
| An ECS service | [`cdkd local start-service`](local-start-service.md) |
| An Application Load Balancer and the services behind it | [`cdkd local start-alb`](local-start-alb.md) |
| A CloudFront distribution and its origins | [`cdkd local start-cloudfront`](local-start-cloudfront.md) |
| A Bedrock AgentCore Runtime, invoked once | [`cdkd local invoke-agentcore`](local-invoke-agentcore.md) |
| A Bedrock AgentCore Runtime, kept running | [`cdkd local start-agentcore`](local-start-agentcore.md) |
| A Lambda Web Function | [`cdkd local start-web-function`](local-start-web-function.md) |
| A Lambda MicroVM | [`cdkd local start-microvm`](local-start-microvm.md) |

Most examples below use `cdkd local invoke`. Every command in the table takes
the same `--from-state`, `--aws-emulator` and `--env-vars` flags. What the
`--env-vars` file can set differs by command; each command's page has its
shape.

> [!NOTE]
> A stack with a Docker image asset cannot be deployed into AWS Emulator.
> Keep container-image functions and ECS tasks in a stack you do not deploy
> there: `cdkd local` builds their images on your machine. See
> [A Docker image asset is refused](aws-emulator.md#a-docker-image-asset-is-refused),
> or [test without deploying a test copy](#test-without-deploying-a-test-copy).

```bash
# deploy a test copy of the stack into AWS Emulator
cdkd deploy MyStack --aws-emulator

# run the handler (writes go to the emulator, the secret comes from the
# shared stack) and assert on its return value, the last line on stdout
cdkd local invoke MyStack/Handler --from-state --aws-emulator --env-vars env.json --event event.json | tail -1 | jq -e '.status == "ok"'
```

What you no longer maintain:

- **No `.env` file.** Table names, queue URLs and ARNs come from the
  deployed stacks. Only the values you deliberately replace with local ones
  stay in `--env-vars`; see
  [Values you replace on purpose](#values-you-replace-on-purpose).
- **No secret values in your files or your CI settings.** Secrets stay in
  the shared stack. The handler reads one there through its ARN, or cdkd
  resolves a `{{resolve:secretsmanager:...}}` reference when the container
  starts. cdkd never writes the value to a file, and the test needs only
  permission to read it.
- **No real AWS resources created by the test.** The test copy lives in the
  emulator, which keeps nothing after it stops. Only calls to the services you
  mark `"real-aws"` reach real AWS; see
  [What reaches real AWS](#what-reaches-real-aws).

## Two copies of the stack

| Copy | Where | Deployed by | The test uses it for |
| --- | --- | --- | --- |
| Shared stack | Real AWS | Your team, with `cdkd deploy` or `cdk deploy`, before any test runs | The values of the services you mark `"real-aws"`, such as secrets |
| Test copy | AWS Emulator | The test run, with `cdkd deploy --aws-emulator` | Everything else: the handler's tables, queues and buckets |

The shared stack is the development environment you already work against.
The test reads from it and never deploys to it, so the test needs no deploy
permissions in real AWS.

The two copies hold the same resources under different physical names: CDK
generates a name such as `MyStack-TableCD117FA1-<suffix>` at each deploy. So
`--from-state` reads both records, and gives each variable the name from the
copy its service goes to.

The state flag names how the SHARED stack was deployed. The test copy is
found in the emulator whichever tool deployed it:

| Shared stack deployed with | Flag | cdkd reads the shared stack from |
| --- | --- | --- |
| `cdkd deploy` | `--from-state` | cdkd's state in real AWS |
| `cdk deploy` | `--from-cfn-stack` | The CloudFormation stack in real AWS |

For a shared stack deployed with `cdk deploy`, swap the flag in every command
on this page:

```bash
cdkd local invoke MyStack/Handler --from-cfn-stack --aws-emulator --env-vars env.json --event event.json
```

Deploy both copies from the same app, with the same stack name and CDK
context, so the two records describe the same resources. The rules for
reading two copies are in
[Deploy to both sides first](aws-emulator.md#deploy-to-both-sides-first).

## Write the test

::: steps

1. Mark the services that stay on real AWS

   In an `--env-vars` file, set `AWS_ENDPOINT_URL_<SERVICE>` to `"real-aws"`
   for each service whose values come from the shared stack. Every other
   service goes to the emulator.

   ```json
   {
     "Parameters": {
       "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws"
     }
   }
   ```

   The file holds markers, not values, so it can be committed. `Parameters`
   applies to every function; a section named by a function's logical ID or
   CDK path marks services for that function only.

2. Start AWS Emulator and deploy the test copy

   Start the emulator as in [Run the emulator](aws-emulator.md#run-the-emulator),
   then deploy:

   ```bash
   cdkd deploy MyStack --aws-emulator
   ```

   A fresh emulator is bootstrapped by this first deploy. A
   `{{resolve:...}}` reference in a resource property is resolved against the
   emulator at this deploy, so a secret or parameter the stack does not create
   must exist in the emulator first.

3. Run the handler and assert

   ```bash
   cdkd local invoke MyStack/Handler --from-state --aws-emulator \
     --env-vars env.json --event test/event.json | tail -1 | jq -e '.status == "ok"'
   ```

   The function declares `SECRET_ARN` and `TABLE_NAME` in its environment,
   from the secret and the table. `--from-state` fills `SECRET_ARN` with the
   shared stack's secret and `TABLE_NAME` with the test copy's table. The
   handler reads the real secret and writes to the emulator's table.

   When the shared stack's state cannot be read, cdkd warns and keeps the
   emulator's names for the marked services, which then fail against real
   AWS. Treat that warning as a failed setup.

4. Read back what the handler changed

   Query the emulator for what the handler wrote, such as the table item,
   with an AWS client pointed at its endpoint, or invoke a second handler
   that reads it back.

:::

The handler's code is synthesized from your working tree on every run, so a
code change needs no redeploy of either copy. The exception is
`-a <pre-synthesized cdk.out>`, which runs what that directory holds.

## Assert on the handler's result

`cdkd local invoke` exits `0` whenever the function answered, including when
the handler threw. A thrown handler answers with an error payload, as it does
on AWS, so check the payload as well as the exit code. For a handler that
returns a JSON object with a `status` field:

```bash
set -euo pipefail   # a cdkd failure fails the pipeline
result="$(cdkd local invoke MyStack/Handler --from-state --aws-emulator \
  --env-vars env.json --event test/event.json | tail -1)"
# print only the error type: the message can carry a value the handler read
echo "${result}" | jq -e 'has("errorType") | not' >/dev/null \
  || { echo "handler failed: $(echo "${result}" | jq -r .errorType)"; exit 1; }
echo "${result}" | jq -e '.status == "ok"' >/dev/null
```

Exit code `1` means cdkd itself failed, for example Docker is missing or the
target was not found; see [`cdkd local invoke`](local-invoke.md#exit-codes).

To test an API, start
`cdkd local start-api --from-state --aws-emulator --env-vars env.json` in the
background and send requests to it; see
[`cdkd local start-api`](local-start-api.md).

## Which values need a state flag

A value fixed at synth, such as a constant from your config or a string built
from one, is already in the template cdkd synthesizes, so it reaches the code
with no state flag. `--from-state` and `--from-cfn-stack` are needed only for
values a deploy decides:

| Value in the template | Without a state flag | With `--from-state` | With `--from-cfn-stack` |
| --- | --- | --- | --- |
| A literal, or a string built from literals | Passed as it is | Passed as it is | Passed as it is |
| `Ref` of a resource | Dropped with a warning naming the variable | The deployed value | The deployed value |
| `Fn::GetAtt` of a resource | Dropped with a warning naming the variable | The deployed value | Read back from the deployed resource; if still unresolved, filled from a Lambda's deployed environment or dropped with a warning naming the cause |
| An SSM-typed parameter, such as `valueForStringParameter` | Dropped with a warning naming the variable | The parameter's value | The parameter's value |

Synthesize with the same CDK context (`-c`) as the shared stack's deploy, or
the literals can differ from the deployed ones.
[Value resolution in local execution](local-emulation-value-resolution.md)
has every case.

## Values you replace on purpose

Some values should not come from the shared stack: the database and Redis
hosts and their credentials when the test uses local containers, or a switch
that puts the app in a local mode. Set those, and only those, in the
`--env-vars` file:

```json
{
  "Api": {
    "DB_HOST": "host.docker.internal",
    "DB_PASSWORD": "test",
    "REDIS_HOST": "host.docker.internal"
  }
}
```

For an ECS task the file is keyed by container name (`Api` above). A key the
file gives wins over the stack's value. For an ECS task, a key
listed under the container's `secrets` is then not fetched from AWS at all;
`--verbose` logs `Secret <container>.<KEY> not fetched: --env-vars gives this
key.` For a Lambda function, the key skips the state lookup the same way.

## Test without deploying a test copy

A stack with a Docker image asset cannot be deployed into AWS Emulator, and an
ECS service often has one. Such an app can still be tested: deploy nothing to
the emulator, create the emulator resources the test needs in its setup, and
take every other value from the shared stack.

::: steps

1. Mark the services that stay on real AWS

   ```json
   {
     "Parameters": {
       "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws",
       "AWS_ENDPOINT_URL_SSM": "real-aws",
       "AWS_ENDPOINT_URL_KMS": "real-aws"
     }
   }
   ```

   Every other service, such as Cognito, goes to the emulator.

2. Create the emulator resources in the test setup

   Start the emulator as in [Run the emulator](aws-emulator.md#run-the-emulator).
   With an AWS SDK pointed at the emulator, create what the code calls, such
   as a Cognito user pool and a test user. A value the app holds as a fixed
   string, such as the user pool ID, goes in the `--env-vars` file with the
   ID the setup created.

3. Run the code with the shared stack's values

   ```bash
   cdkd local run-task MyStack/ApiTask --aws-emulator --from-cfn-stack \
     --env-vars env.json --detach
   ```

:::

With no copy of the stack in the emulator, a stack whose other resources the
code references gets a warning that it `could not be read from AWS Emulator`,
naming the resources that `stay unresolved`. That warning is
expected here. The marked services' values still come from the shared stack;
the other resources stay unresolved, so give any of them the code needs in
`--env-vars`.

## Test a long-running service

An API server in an ECS task keeps running, so start it detached, run the
tests against it, and stop it:

```bash
set -euo pipefail
# clear what an earlier run left behind
cdkd local stop-task MyStack/ApiTask
# returns once the task is healthy, or fails naming the container
cdkd local run-task MyStack/ApiTask --aws-emulator --from-cfn-stack \
  --env-vars env.json --detach
trap 'cdkd local stop-task MyStack/ApiTask' EXIT
npm run test:integration   # sends HTTP requests to the task's published port
```

`--detach` waits until the task is healthy before it returns:

| Health source | Used when |
| --- | --- |
| The containers' `HealthCheck` | An essential container defines one. |
| The load balancer target group's health check | No essential container defines one, and an ECS service in the stack puts the task behind an ALB or NLB target group. |
| None | Neither exists: `--detach` returns once the containers start. |

If an essential container reports unhealthy or exits, or `--wait-timeout`
passes, `run-task` exits non-zero, names the container and keeps the task for
inspection. `--no-wait` returns as soon as the containers start.
`stop-task <target>` stops every recorded task of that target started on the
same Docker engine; see
[List and stop retained tasks](local-run-task.md#list-and-stop-retained-tasks).

## What reaches real AWS

| Call | Goes to |
| --- | --- |
| cdkd reading the shared stack (its cdkd state, or its CloudFormation stack) | Real AWS, read only |
| cdkd's own lookups for a marked service, such as a `{{resolve:...}}` reference | Real AWS; see [cdkd's own calls follow the same routing](local-emulation.md#cdkd-s-own-calls-follow-the-same-routing) |
| The handler calling a service marked `"real-aws"` | Real AWS, with real credentials, writes included |
| The handler calling any other service | The emulator |
| `cdkd deploy --aws-emulator` | The emulator |

Mark only services the handler reads from. A write to a marked service, such
as `PutSecretValue`, changes the shared stack's resource. An SDK too old to
read `AWS_ENDPOINT_URL` sends unmarked calls to real AWS as well; see the
[mixed mode limits](local-emulation.md#limits).

## Permissions in real AWS

The test's identity needs only reads:

| For | Permissions |
| --- | --- |
| Reading a shared stack deployed with `cdkd deploy` (`--from-state`) | `s3:ListBucket` and `s3:GetBucketLocation` on cdkd's state bucket, `s3:GetObject` on its objects, plus `kms:Decrypt` when a customer managed key encrypts the bucket |
| A secret, with `SECRETS_MANAGER` marked | `secretsmanager:GetSecretValue`, plus `kms:Decrypt` when a customer managed key encrypts it |
| A `{{resolve:ssm:...}}` reference, with `SSM` marked | `ssm:GetParameter`; `ssm-secure` adds `kms:Decrypt` |
| An SSM-typed template parameter, with `SSM` marked | `ssm:GetParameters` |
| Reading a shared stack deployed with `cdk deploy` (`--from-cfn-stack`) | `cloudformation:ListStackResources` and `cloudformation:DescribeStacks` on the stack; for an `Fn::GetAtt` the listing does not carry, `cloudformation:DescribeType`, `cloudformation:GetResource` and the permissions the type's Cloud Control read handler requires (for an SQS queue, `sqs:GetQueueAttributes` and `sqs:ListQueueTags`) |

The handler's calls to a service you do not mark go to the emulator, so they
need no permission in real AWS. The account lookup, `sts:GetCallerIdentity`,
needs no permission either.

## Credentials inside the container

In mixed mode, a container that keeps a `"real-aws"` exception gets your real
credentials. A container with no exception gets only the emulator's keys.

For `cdkd local run-task`:

| cdkd run with | The container gets |
| --- | --- |
| `--profile <name>`, on your machine | The access-key variables, plus a credentials file named by `AWS_SHARED_CREDENTIALS_FILE` that holds profile `<name>`; no `AWS_PROFILE` |
| No `--profile`, such as an IAM role in CI | The access-key variables only: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` for temporary credentials |

A container that takes a real task role through `--assume-task-role` gets the
role's keys and no credentials file.

So read credentials with the SDK's default chain in the app, not a fixed
profile such as `fromNodeProviderChain({ profile })`: the default chain uses
the access-key variables in both rows. Code that names a profile explicitly
works only in the first row. Pass `--profile` on your machine from the same
setting the app uses locally, such as the environment variable holding your
development profile name, and omit it in CI so the role's credentials are
used. A Lambda function run with `--profile` gets that profile instead; see
[`cdkd local invoke`](local-invoke.md).

A CI step that unsets the `AWS_*` variables before running cdkd also removes
an IAM role's `AWS_CONTAINER_CREDENTIALS_*` or `AWS_WEB_IDENTITY_TOKEN_FILE`,
and cdkd then finds no credentials. Leave them set.

## Run the tests in GitHub Actions

GitHub's Ubuntu runners have Docker. The job builds the emulator image, starts
it, deploys the test copy and runs the tests:

```yaml
on: pull_request
permissions: {}
jobs:
  integration:
    runs-on: ubuntu-latest
    environment: integration-tests   # the role's trust policy names this environment
    permissions: { id-token: write, contents: read }
    steps:
      - uses: actions/checkout@v7
        with: { persist-credentials: false }
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::123456789012:role/integration-tests-read
          aws-region: us-east-1
      # test/emulator/Dockerfile is the one from the emulator's Docker guide
      - run: docker build -t aws-emulator test/emulator
      # the Linux command from "Run the emulator", with -d, then wait for the port
      - run: ./test/start-emulator.sh
      - run: npx cdkd deploy MyStack --aws-emulator
      - run: ./test/integration.sh      # the assertions, calling npx cdkd local invoke
```

The role needs only the reads in
[Permissions in real AWS](#permissions-in-real-aws).

### Code you do not trust

The test runs the pull request's code: the CDK app when cdkd synthesizes it,
and the handler. cdkd hands the handler real credentials for the marked
services, and any step of the job can use the job's role, so a pull request
that reads the shared stack's secret can print it. Where the code runs does not
change this; which role it runs with does. Split the runs by trust:

| Code | The role | The test |
| --- | --- | --- |
| Not trusted, such as a pull request from someone outside the team | No AWS permissions | `--aws-emulator` without `"real-aws"` markers; a placeholder secret in the emulator |
| Trusted, such as a protected branch or a GitHub environment | The read-only role above | Mixed mode, with the shared stack's values |

Restrict the read-only role's trust policy to the branches or the GitHub
environment you trust. A `pull_request` run's OIDC token names the pull
request, not a branch, so a trusted pull request run needs a GitHub
environment, with `environment:` on the job and the environment in the trust
policy. GitHub gives no OIDC token to pull requests from forks.

## Run the tests in an AWS Lambda MicroVM

A Lambda MicroVM is a VM you start with an image and an execution role, send
requests to, and terminate. Running the tests there keeps the role that reads
the shared stack off GitHub: the CI job only starts the MicroVM, and the
MicroVM's execution role does the reads.

| | GitHub Actions runner | Lambda MicroVM |
| --- | --- | --- |
| Holds the test's AWS permissions | The job's role | The MicroVM's execution role |
| The CI job's role can | Read the shared stack's secrets | Start, reach and stop the MicroVM |
| Credentials on the CI runner, visible to every step and action in the job | The job's session | None that read the shared stack |
| The same identity from your machine | A separate setup | Start the same MicroVM |

### The MicroVM must run only the tests

The CI role is narrower only when the MicroVM decides for itself what it runs:

- It accepts nothing but a test run, such as "run the tests of this commit". A
  MicroVM that runs any command it is sent lets the CI job use everything its
  execution role allows, which is the same as giving the job that role.
- It checks the commit before running it, for example that the commit is
  reachable from a protected branch. Otherwise whoever starts the run can name
  any commit the repository can fetch, a fork's pull request included, and
  that code runs with the execution role.

With both checks in the MicroVM, a leaked CI credential or a compromised step
in the workflow can start a run of trusted code, but cannot read the secrets.
The code under test still can: it runs inside the MicroVM with its role. So
the gain applies to trusted code, and
[code you do not trust](#code-you-do-not-trust) still runs with no AWS
permissions.

### What the caller needs

- `lambda:RunMicrovm` on the image, and `iam:PassRole` on the execution role
- `lambda:PassNetworkConnector` on the ingress and egress connectors
- `lambda:CreateMicrovmAuthToken`, to reach the MicroVM's ingress port
- `lambda:TerminateMicrovm`, to stop it when the run ends

### What the MicroVM image needs

- Node.js, Docker and the AWS Emulator image, or steps that install them.
- `AdditionalOsCapabilities: ['ALL']` on the `AWS::Lambda::MicrovmImage`, for
  the Docker daemon. The tests use the Docker socket to start containers, which
  makes them root-equivalent inside the VM whatever user they run as. The
  capabilities stay inside the VM, which is discarded after the run.
- An egress connector, to reach AWS APIs and pull the Lambda base images, and
  an ingress connector with a small server that starts a test run.

### Differences from your machine

| What | In a MicroVM |
| --- | --- |
| `docker run --memory` | Can fail to start the container: Docker cannot apply the limit in the VM's cgroup setup. Start the emulator without it. |
| A function of the other architecture | Fails with `exec format error`: Docker in the VM cannot emulate another architecture. The function's `Architectures` must match the MicroVM image's architecture; CDK's default is `x86_64`. |

## Related

- [Develop Locally with AWS Emulator](aws-emulator.md): the emulator and
  mixed mode
- [Value resolution in local execution](local-emulation-value-resolution.md):
  what `--from-state` and `--from-cfn-stack` fill in
- [Local Execution](local-emulation.md): every `cdkd local` command
- [Create Per-PR Environments in CI](ci-per-pr.md): deploying a stack per
  pull request with cdkd
- [`cdkd local start-microvm`](local-start-microvm.md): the opposite
  direction, running a MicroVM image from your app on your machine
