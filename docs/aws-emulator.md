---
title: Develop Locally with AWS Emulator
description: "Deploy a CDK app into AWS Emulator with cdkd, then run its functions and APIs locally under the official Lambda images, without real AWS credentials and without redeploying on each code edit."
---

# Develop Locally with AWS Emulator

[AWS Emulator](https://github.com/aws/aws-emulator) runs the AWS APIs on your
own machine. cdkd deploys your CDK app into it, and `cdkd local` runs that
app's functions and APIs against what you deployed. The `--aws-emulator`
flag configures both steps, so the whole loop runs without real AWS
credentials, shell variables or a redeploy per code edit.

> [!IMPORTANT]
> **Experimental.** The AWS Emulator target (`--aws-emulator` and its
> [mixed mode](#mixed-mode)) is experimental. From v1.0.0, an experimental
> feature is outside the
> [Compatibility Promise](public-contract.md#experimental-features): a minor
> release can change or remove it, and the release notes call that out.

Think of `--aws-emulator` as the switch for the target environment. With it,
the deploy, the state that `--from-state` reads and the calls your code makes
at run time all move to the emulator together. Without it, all three stay on
real AWS.

This page walks through that loop, what each tool contributes, and the
practical details of running the two together. The flag reference is in
[Local Execution](local-emulation.md#aws-emulator).

## The loop

::: steps
1. Start the emulator

   It listens on `https://127.0.0.1:9297` by default and writes its keys,
   certificate and `config` to `~/.aws/emulator/9297/`. See
   [Run the emulator](#run-the-emulator) for Docker and Linux.

   ```bash
   aws-emulator
   ```

2. Deploy your stack

   Resources and file assets go to the emulator. There is no separate
   bootstrap step: on an emulator with no cdkd state bucket, `cdkd deploy`
   creates the state bucket, then the asset storage for each stack's region,
   without a prompt and with an info line for each. `cdkd import` creates the
   state bucket the same way. A restarted emulator starts empty, so the next
   deploy bootstraps it again. An explicit `cdkd bootstrap --aws-emulator`
   still works, but you do not need it; see
   [Bootstrap in AWS Emulator](cli-bootstrap.md#bootstrap-in-aws-emulator).

   ```bash
   cdkd deploy --aws-emulator
   ```

3. Run your code locally against what you deployed

   `--from-state` reads the deployed names (table, bucket, queue) from cdkd's
   state in the emulator and passes them to the container as environment
   variables. The handler's own AWS calls also go to the emulator.

   ```bash
   cdkd local invoke MyStack/Handler --from-state --aws-emulator --event event.json
   cdkd local start-api --from-state --aws-emulator --watch --port 3000
   ```

4. Edit, and run again

   `cdkd local` reads your app's current code each time it runs, and
   `start-api --watch` reloads on a save. You redeploy only when the
   infrastructure changes.

5. Clean up

   Stopping the emulator also discards everything in it, because it keeps
   its resources in memory.

   ```bash
   cdkd destroy --aws-emulator
   ```
:::

Put `--aws-emulator` after the command's target. The URL is optional, so a
word right after the flag is read as the URL: `--aws-emulator MyStack/Handler`
is refused, because `MyStack/Handler` is not an `http(s)` URL. The error says
to put the flag after the target, or to write `--aws-emulator=<url>`.

### `CDKD_AWS_EMULATOR`

To avoid typing the flag, set `CDKD_AWS_EMULATOR=1`, or the emulator's URL.
Commands that accept `--aws-emulator` behave as if you had passed the flag:

```bash
export CDKD_AWS_EMULATOR=1
cdkd deploy
cdkd local invoke MyStack/Handler --from-state
```

> [!WARNING]
> In a shell that exports `CDKD_AWS_EMULATOR` for a local workload,
> `cdkd deploy` deploys into the emulator too. Set it
> per command (`CDKD_AWS_EMULATOR=1 cdkd local ...`), or unset it before you
> deploy to a real account.

## Emulator alone, or with cdkd

AWS Emulator runs deployed Lambda functions and serves deployed REST APIs on
its own. It executes the code with runtimes embedded in the emulator, not the
official AWS Lambda images, and needs no Docker. That makes "deploy, then send
the emulator requests" a complete loop, and cdkd's deploy is the fast way into
it.

`cdkd local` runs the same functions differently:

| | AWS Emulator alone | `cdkd local --aws-emulator` |
| --- | --- | --- |
| Runtime | Embedded in the emulator binary, not the declared language version | The official AWS Lambda image for the declared runtime |
| Native dependencies and layers | Not the Lambda environment | As in Lambda |
| Container-image functions, ECS, ALB, CloudFront, AgentCore | Not run: the emulator has no container runtime | Run locally |
| A code edit | Needs a redeploy | Picked up on the next run, or on save with `--watch` |
| Debugger | — | `--debug-port` on `local invoke`, `--debug-port-base` on `start-api` (Node.js) |
| Function logs | — | In your terminal |

The two do not compete: both talk to the same emulated DynamoDB, S3, SQS and
the rest. Use the emulator's own execution for a quick end-to-end request, and
`cdkd local` when the handler has to behave as it will on Lambda, or when you
are iterating on it.

### Compared with the AWS CDK CLI

The AWS CDK CLI deploys into AWS Emulator too, but it needs the shell set up
first, as the emulator's
[SDK guide](https://docs.aws.amazon.com/emulator/latest/userguide/point-sdk-to-emulator.html)
describes: `AWS_ENDPOINT_URL`, `AWS_CONFIG_FILE` and
`AWS_SHARED_CREDENTIALS_FILE` pointing at the run's files, `NODE_EXTRA_CA_CERTS`
for the certificate, and your real credentials unset. Forget one in a new
terminal, and the deploy goes to real AWS or is rejected.

cdkd needs none of it. `--aws-emulator` reads the run directory for the port
in the URL, trusts its `ca.pem`, signs with its keys and sets its region, for
that one command. Against the emulator, cdkd also polls Cloud Control every
100 ms instead of using the backoff tuned for real AWS, because the emulator
finishes operations quickly.

## A stack deployed with `cdk deploy`

If you deploy into the emulator with the AWS CDK CLI, `cdkd local` reads the
deployed names from the emulator's CloudFormation instead of cdkd's state:

```bash
cdkd local invoke MyStack/Handler --from-cfn-stack --aws-emulator
cdkd local start-api --from-cfn-stack --aws-emulator --port 3000
```

So you can keep `cdk deploy` for deploying and still use `cdkd local` to run
the code. Under `--aws-emulator`, both state flags find the stack in the
emulator whichever tool deployed it, and stop when both tools did
([details](#deploy-to-both-sides-first)).

## Where a value comes from, and where a call goes

Two flags decide what a local run does, and they answer different questions.
Take a table, a function that receives the table's name, and one line of the
handler:

```ts
const table = new dynamodb.Table(this, 'MyTable', {
  partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
});
const handler = new lambda.Function(this, 'Handler', {
  // ...
  environment: { TABLE_NAME: table.tableName }, // synthesizes to { Ref: MyTable }
});
table.grantWriteData(handler);
```

```ts
await ddb.send(new PutItemCommand({ TableName: process.env.TABLE_NAME, Item: item }));
```

1. **Where does `TABLE_NAME` come from?** In the template it is
   `{ Ref: MyTable }`, not a name. `--from-state` replaces it with the table
   name recorded when you deployed the stack. Without it, cdkd cannot know the
   name.
2. **Where does the PutItem request go?** `--aws-emulator` sends it to the
   emulator. Without the flag it goes to real AWS.

| | Without `--from-state` | With `--from-state` |
| --- | --- | --- |
| Without `--aws-emulator` | `TABLE_NAME` is dropped with a warning naming it; PutItem goes to real AWS with no table name and fails. | `TABLE_NAME` is the real table's name (from `cdkd deploy`); PutItem writes to it in real AWS. |
| With `--aws-emulator` | `TABLE_NAME` is dropped, and one hint names `--from-state`, `--from-cfn-stack` and `--env-vars`; PutItem goes to the emulator with no table name and fails. | `TABLE_NAME` is the emulator's table name (from `cdkd deploy --aws-emulator`); PutItem writes to it in the emulator. |

`--from-cfn-stack` fills the same table from the CloudFormation stack instead
of cdkd's state. A value you give `TABLE_NAME` in `--env-vars` wins in every
cell. With a `"real-aws"` exception for DynamoDB (see
[Mixed mode](#mixed-mode)), the bottom-right cell uses the real table's name
and writes to real AWS, while every other service stays on the emulator.

The same table, with the per-command details, is in
[Where a value comes from, and where a call goes](local-emulation.md#where-a-value-comes-from-and-where-a-call-goes).

## Real credentials stay out by default

Under `--aws-emulator`, with no `"real-aws"` exception, the emulator's
identity is the only one cdkd uses:

- Every AWS call cdkd makes goes to the emulator, signed with the emulator's
  keys.
- `--profile`, `--role-arn`, `CDKD_ROLE_ARN`, `AWS_PROFILE`, the
  `AWS_ACCESS_KEY_ID` triple and any `AWS_ENDPOINT_URL*` in your shell are
  ignored. A `cdkd local` command keeps its `--role-arn` / `CDKD_ROLE_ARN`
  hop, which the emulator's STS answers.
- cdkd's own process environment names the emulator's endpoint and run files,
  so a client that missed the override has no real credentials to fall back
  to.
- Containers started by `cdkd local` get the emulator's keys and nothing else.
  A handler that misses the endpoint fails with a credential error rather than
  reaching your account. A role flag such as `--assume-role` swaps in the
  role's credentials, which the emulator's STS issued, so the code runs as the
  role. The emulator checks IAM policies only on IAM and STS calls, so a
  permission the role lacks for another service, such as `ssm:GetParameter`,
  does not fail there. Run under the role on real AWS to find one
  ([details](local-emulation.md#credentials-inside-the-container)).

cdkd prints one line naming what it ignored, never the values:

```text
--aws-emulator: ignoring --profile, AWS_PROFILE, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY; every AWS call uses the emulator's keys.
```

You can therefore keep your usual profile exported while you work against the
emulator. The one exception is [mixed mode](#mixed-mode), which you turn on
by marking a service `"real-aws"`.

## Mixed mode

Sometimes a service has to stay on real AWS while everything else runs in the
emulator: Bedrock for an AI agent, since the emulator cannot run real models,
or a real secret your handler reads while its writes stay local. Keep
`--aws-emulator`, which sends every service to the emulator, and mark each
exception in the `--env-vars` file by setting its `AWS_ENDPOINT_URL_<SERVICE>`
to `"real-aws"`:

```json
{
  "Parameters": {
    "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME": "real-aws"
  }
}
```

```bash
cdkd local invoke MyStack/Handler --from-state --env-vars env.json --aws-emulator
```

`Parameters` applies to every workload; a section named by a function's
logical ID or CDK path (or an ECS container name) applies to that workload
only. A service you do not mark stays on the emulator, so a forgotten entry
fails closed: the call reaches the emulator, never your real account.

Once a workload has an exception, its container holds your real identity.
Every other call goes through a sidecar that signs it
again with the emulator's keys, so no real-key signature reaches the emulator.

### Deploy to both sides first

With an exception and a state flag, the names come from two copies of the
stack: the excepted services' resources from the real copy (the shared
stack), everything else from the emulator's (the test copy). Deploy the same
stack, with the same stack name and CDK context, to both sides:

```bash
cdkd deploy --aws-emulator  # the emulator copy
cdkd deploy                 # the real copy, for the excepted services
```

The state flag says how the **real** copy was deployed: `--from-state` for
`cdkd deploy`, `--from-cfn-stack` for `cdk deploy`. cdkd finds the emulator
copy itself, in cdkd's state or in the emulator's CloudFormation, so either
tool can deploy it:

| Shared stack (real AWS) | Test copy (AWS Emulator) | Flag | Real side reads | Emulator side reads |
| --- | --- | --- | --- | --- |
| `cdk deploy` | `cdk deploy` | `--from-cfn-stack` | CloudFormation | The emulator's CloudFormation |
| `cdk deploy` | `cdkd deploy --aws-emulator` | `--from-cfn-stack` | CloudFormation | cdkd's state in the emulator |
| `cdkd deploy` | `cdkd deploy --aws-emulator` | `--from-state` | cdkd's state in real AWS | cdkd's state in the emulator |
| `cdkd deploy` | `cdk deploy` | `--from-state` | cdkd's state in real AWS | The emulator's CloudFormation |

The run prints which one it read, once per stack:

```text
Stack MyStack: AWS Emulator copy read as deployed by --from-state.
```

If the emulator holds both a cdkd copy and a CloudFormation copy of the stack,
either could be the one you meant, so the run stops and names both. Remove one
with `cdkd destroy --aws-emulator` or `cdk destroy` against the emulator, then
run again. An explicit `--from-cfn-stack <name>` reads the emulator's
CloudFormation stack of that name only.

For example, a handler that reads a real secret and writes to a table in the
emulator:

```ts
const handler = new lambda.Function(this, 'Handler', {
  // ...
  environment: {
    SECRET_ARN: secret.secretArn, // { Ref: Secret }
    TABLE_NAME: table.tableName, // { Ref: Table }
  },
});
```

```json
{ "Parameters": { "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws" } }
```

```bash
cdk deploy MyStack                   # the shared stack, in real AWS
cdkd deploy MyStack --aws-emulator   # the test copy
cdkd local invoke MyStack/Handler --from-cfn-stack --aws-emulator --env-vars env.json
```

| Variable | Referenced type | Value comes from |
| --- | --- | --- |
| `SECRET_ARN` | `AWS::SecretsManager::Secret` (`SECRETS_MANAGER`, marked `"real-aws"`) | The shared stack: the real secret's ARN |
| `TABLE_NAME` | `AWS::DynamoDB::Table` (not marked) | The test copy: the emulator's table name |

The handler's calls follow the same split: `GetSecretValue` goes to real AWS
and `PutItem` to the emulator, so a test writes only to its own table. `Ref`
values resolve as above. An `Fn::GetAtt` value (a table's ARN, say) resolves
from a copy read from cdkd's state, which records the attributes. From a copy
read from CloudFormation, `cdkd local start-service`, `start-alb`,
`start-web-function`, `start-microvm`, `start-agentcore` and
`start-cloudfront` read it from the deployed resource on the side the record
came from. `local run-task`, `invoke`, `start-api` and `invoke-agentcore` do
not read it back: it is dropped with a warning, so set it with `--env-vars`.

When a copy is missing, a warning says so:

| Missing copy | What happens |
| --- | --- |
| The emulator's | The warning names the resources whose names could not be resolved. |
| The real one | The warning names the excepted services; their resources keep the emulator's names. |

When the real copy is missing, calls to an excepted service reach real AWS
with the emulator's names. Deploy the real copy too, or set those names with
`--env-vars`.

### One env.json, with and without the flag

A `"real-aws"` value does nothing without `--aws-emulator`: without the flag
everything already goes to real AWS. So you can keep one `env.json` and add or
drop the flag.

| `AWS_ENDPOINT_URL*` value in `--env-vars` | What happens |
| --- | --- |
| `"real-aws"` on `AWS_ENDPOINT_URL_<SERVICE>` | Under the flag, that service goes to real AWS. Without it, a no-op. |
| A literal URL on `AWS_ENDPOINT_URL_<SERVICE>` | Passed as it is and never signed again; with an exception, your real identity signs it. |
| `"real-aws"` on the bare `AWS_ENDPOINT_URL` | Refused under the flag: to send everything to real AWS, drop `--aws-emulator`. |
| `"aws-emulator"` | Refused, with how to rewrite it as `"real-aws"` exceptions. |
| A name the SDKs never read (`AWS_ENDPOINT_URL_SECRETSMANAGER`) | Refused, naming the SDK spelling (`AWS_ENDPOINT_URL_SECRETS_MANAGER`). |

### cdkd's own calls follow the exceptions

What cdkd fetches for a workload before it starts follows that workload's
exceptions too:

| cdkd's call | Goes to real AWS when the workload excepts |
| --- | --- |
| `{{resolve:secretsmanager:...}}` | `SECRETS_MANAGER` |
| `{{resolve:ssm:...}}`, `{{resolve:ssm-secure:...}}` | `SSM` |
| An SSM-typed template parameter (`valueForStringParameter`) under `--from-state` / `--from-cfn-stack` | `SSM` |
| ECS task `Secrets` on `local run-task` | The service in the secret's ARN |
| The ECR login and pull of a deployed image | `ECR` |
| An AgentCore `fromS3` code bundle | `S3` |
| A literal layer ARN | `LAMBDA` |

So an image that exists only in real ECR runs with `ECR` excepted for that
workload, while the image's own calls stay on the emulator.

On `local run-task`, `local start-service` and `local start-alb`, a value named
by its ARN, such as an ECS task secret or a
`{{resolve:...}}` reference to a full secret ARN, is fetched in the ARN's region, as ECS fetches
a task secret. A `{{resolve:...}}` reference by name is fetched in the region
of the stack that holds it. So a stack pinned to `ap-northeast-1` resolves its
secrets there even when `--region`, your profile or the emulator run says
`us-east-1`.

The full rules, including credentials, signing and limits, are in
[AWS Emulator mixed mode](local-emulation.md#aws-emulator-mixed-mode).

## Run the emulator

### macOS and Windows: Docker

AWS Emulator is published as a Linux package, so on macOS and Windows you run
it in a container. There is no prebuilt image: build one from the Dockerfile
in the emulator's
[Getting started with Docker](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-docker.html)
guide. Its entry point binds `0.0.0.0` inside the container. Publish the port
on `127.0.0.1` only, and mount the run directory, so cdkd finds the keys and
certificate at the usual path. On macOS:

```bash
PORT=9297
mkdir -p ~/.aws/emulator
docker run --rm --memory=2g --memory-swap=2g -p 127.0.0.1:$PORT:$PORT \
  -e HOME="$HOME" -v "$HOME/.aws/emulator:$HOME/.aws/emulator" \
  aws-emulator -p $PORT
```

Use `-p 127.0.0.1:9297:9297`, not `-p 9297:9297`: the short form opens the
emulator to your whole network. On Windows, use the PowerShell command from
the same guide, which mounts `$env:USERPROFILE\.aws\emulator`.

### Linux

A native install listens on `127.0.0.1` by default, which serves cdkd's own
calls. A `cdkd local` container reaches the emulator through a forwarder that
connects to the host from the Docker network, and a process listens on one
address only, so it cannot serve both your machine and the containers.

To use `cdkd local` on Linux, run the emulator in Docker instead (the image
built in [macOS and Windows: Docker](#macos-and-windows-docker)), and
publish the port on `127.0.0.1` and on the Docker bridge gateway:

```bash
mkdir -p ~/.aws/emulator
docker run --rm --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:9297:9297 -p 172.17.0.1:9297:9297 \
  -e HOME="$HOME" -v "$HOME/.aws/emulator:$HOME/.aws/emulator" \
  aws-emulator -p 9297
```

`172.17.0.1` is Docker's default bridge gateway; when cdkd cannot reach the
emulator, its error names the address it detected. Do not bind the emulator
to `0.0.0.0` on the host itself: that opens it to your network.

## Practical details

| Topic | What to know |
| --- | --- |
| TLS | cdkd and every container trust the run's `ca.pem`, so certificate verification stays on. There is no `-k` or verify-off switch. |
| S3 addressing | Keep the URL on `127.0.0.1`. cdkd rewrites `localhost` to it, and inside containers the URL stays loopback, so S3 stays path-style. |
| `--auth off` | When the emulator runs without authentication, there is no `emulator_credentials` file. cdkd notices, and containers get fixed placeholder keys. |
| Several emulators | Run each on its own port and pass its URL: `--aws-emulator https://127.0.0.1:9300`. The port selects `~/.aws/emulator/<port>/`. |
| Region | `--region`, `AWS_REGION` or `AWS_DEFAULT_REGION` when set; else, for local workloads, the stack's `env.region` or deployed region; else the run's `config` region. |
| SQS queue URLs | SQS calls stay local: 1.0.580 and later return local queue URLs, and an older emulator's real-shaped ones are rewritten; see the note below. |
| `enforceSSL` policies | Sent without their `aws:SecureTransport` `Deny` statement, with a warning; see the note below. State keeps the templated policy. |
| Docker image assets | Refused before anything is built. The emulator's ECR does not accept image pushes yet, and before 1.0.338 it returned repository URIs on the real `amazonaws.com` registry, so a push would have left your machine. File assets publish normally. |
| Resource type schemas | The emulator's CloudFormation registry lacks many types and answers the rest with a partial schema. cdkd reads which properties replace a resource, which it never reads back, and how a type takes tags from its bundled copy of the AWS registry instead, so a changed create-only property, such as an event bus `Name`, replaces the resource as on AWS. |
| Other emulators | `--aws-emulator` is specific to AWS Emulator. For LocalStack and the like, `cdkd local` forwards your `AWS_ENDPOINT_URL*` variables and `--ca-bundle`; see [Local AWS endpoints](local-emulation.md#local-aws-endpoints). |

AWS Emulator before 1.0.580 answers with real-shaped queue URLs, and the AWS
SDK for JavaScript v3 sends SQS requests to the queue URL's host; 1.0.580 and
later answer with a URL on the emulator itself. A sidecar rewrites real-shaped
URLs in the emulator's answers: always in mixed mode, and otherwise with an
`https` emulator URL whose run wrote `ca.pem`, unless one read-only
`ListQueues` at startup returns a local queue URL. With no queue in the
region yet, the sidecar starts. On the host network no sidecar runs. A
container environment variable that is exactly a real queue URL (from `--from-state`, `--from-cfn-stack` or `--env-vars`) is rewritten to the
same queue on the container's SQS endpoint, so a `SendMessage` to it lands in
the emulator. Any other real queue URL, such as one the handler reads at run
time from SSM Parameter Store, Secrets Manager or its event, fails closed: the
container's `/etc/hosts` maps the real SQS host names to `127.0.0.1`, so the
connection is refused before a signed request leaves the machine. A container
whose SQS is excepted to real AWS ([mixed mode](local-emulation.md#aws-emulator-mixed-mode))
gets neither.

In a Docker container, mind the port: it must be the same on both sides of
Docker's `-p` and in the emulator's own `-p`, because the emulator writes its
port into the run files. Do not use the emulator's `-p 0` in a container.

AWS Emulator does not evaluate the `aws:SecureTransport` condition key, so
the `Deny` statement CDK's `enforceSSL: true` adds to a queue, bucket or topic
policy denies every request there, and an EventBridge rule's deliveries to such
a queue are dropped without an error. On AWS that statement never matches an
HTTPS request, so under `--aws-emulator` cdkd sends `AWS::SQS::QueuePolicy`,
`AWS::S3::BucketPolicy` and `AWS::SNS::TopicPolicy` documents without a `Deny`
statement conditioned on `Bool` or `BoolIfExists` `aws:SecureTransport` =
`false`, and warns naming the resource. A policy holding nothing but that
statement (a queue, bucket or topic with only `enforceSSL`) is not set at all:
the queue's policy is cleared, the topic keeps its default policy, and the
bucket gets none, so an SQS event source mapping can still read the queue.
Other statements, and deploys to AWS, are unchanged.

### Calling a deployed API Gateway API

A stack output such as
`https://<api-id>.execute-api.<region>.amazonaws.com/prod/` names the real
AWS host, so a request to it leaves your machine. The emulator serves the
API on its own endpoint and picks the API by the `Host` header. Send the
request to `127.0.0.1` and put the API's host name in `Host`:

```bash
curl --cacert ~/.aws/emulator/9297/ca.pem \
  -H 'Host: <api-id>.execute-api.<region>.amazonaws.com' \
  https://127.0.0.1:9297/prod/<path>
```

Do not use `--connect-to` or `--resolve` to send the real host name to
`127.0.0.1`. The emulator's certificate covers only `localhost` and
`127.0.0.1`, so TLS verification fails. A browser cannot set `Host`, so a
web page cannot call the API this way. To serve the API to a browser, run
it with
[`cdkd local start-api --aws-emulator`](local-start-api.md) instead.

## Custom resources run on your machine

The emulator's own Lambda runtimes miss parts of the standard library, which
breaks the provider functions of common constructs such as
`autoDeleteObjects: true` and `s3deploy.BucketDeployment`. So under
`--aws-emulator`, `cdkd deploy`, `cdkd destroy`, `cdkd state destroy` and
`cdkd rollback` run the function a custom resource's `ServiceToken` points at
in the official AWS Lambda runtime image, in Docker, the way
`cdkd local invoke` does. For a `cr.Provider`, the functions that one calls
(your `onEventHandler` and `isCompleteHandler`) and its waiter state machine
run there too. The functions still exist in the emulator; only the custom
resource events run on your machine.

| Topic | What to know |
| --- | --- |
| Requirement | Docker. Without it, cdkd prints one warning and sends the event to the emulator as before. |
| Code | Read from the synthesized cloud assembly, together with the handler, runtime and layers. A custom resource inside a nested stack is resolved in that nested stack's template, at any depth. A command that does not synthesize (`cdkd state destroy`, `cdkd rollback`, or a destroy without the app) cannot find it and sends the event to the emulator, with a warning. |
| Destroy without the app | `cdkd state destroy`, or a `cdkd destroy` that did not read the app, refuses the run before it asks for confirmation or deletes anything (with `--yes` too) when a target stack, or a nested stack under it, holds custom resources backed by a Lambda function in your account. Every target is checked before the first one is destroyed, and the refusal names the top-level stacks. A custom resource backed by an SNS topic is not affected. Their Delete handlers would run in the emulator's own runtime, and the same run would delete the handler functions, so nothing could delete what the custom resources manage afterwards. Run `cdkd destroy <stack> --aws-emulator` from the app's directory, or pass `--no-local-custom-resources` to send the events to the emulator's runtime anyway. |
| Rollback | `cdkd rollback` never reads the app. When a custom resource's handler fails in the emulator's runtime, the failed rollback does not tell you to re-run it, because a re-run fails the same way. It prints `cdkd deploy <stack>` instead: deploy forward from the app's directory, with the version you want to keep. |
| Configuration | Environment variables, timeout and memory are the deployed function's. A destroy or rollback after the app changed runs the code of the app as it is now with the configuration that was deployed. |
| Runtime image | Used from the local Docker cache, else pulled once per run. When it cannot be pulled, cdkd prints one warning and sends the event to the emulator. |
| Loopback forwarder | When a handler needs the forwarder, cdkd pulls its image if missing. If that pull fails, the handler cannot start. |
| Identity | The container gets the emulator's keys, endpoint and CA only, like a `cdkd local` container. |
| Response | CDK's Node.js handlers send the response to port 443 whatever the URL says, so with an emulator on `127.0.0.1` the container gets a response URL signed for port 443 and forwards that port to the emulator. An emulator on another host keeps the URL as signed. |
| Provider framework | A `cr.Provider`'s handlers run locally too. The framework function calls your `onEventHandler` and `isCompleteHandler` through `lambda:Invoke`, and with `isCompleteHandler` it starts a Step Functions waiter. Each container cdkd starts gets a local endpoint as its Lambda and Step Functions endpoint (`AWS_ENDPOINT_URL_LAMBDA`, `AWS_ENDPOINT_URL_SFN`). A synchronous invoke of a function that the calling function's environment names with `Fn::GetAtt` or `Ref` in the same stack runs that function locally, with the rules above, including the one-time warning when it falls back to the emulator (image unavailable, function not found in the assembly). The waiter state machine runs locally when it has the shape CDK synthesizes (Lambda `Task` states with `Retry` and `Catch`), each task in the runtime image. Every other call goes to the emulator: other functions, asynchronous or version-qualified invokes, other state machines, and every other Lambda or Step Functions API. |
| Local endpoint | Used only with an emulator on `127.0.0.1`; with an emulator on another host, a `cr.Provider`'s handlers run in the emulator. If containers cannot reach the endpoint (for example, a firewall in front of the Docker bridge on Linux), cdkd prints one warning and runs the handlers in the emulator. Listens on `127.0.0.1` only (on Linux also on the Docker bridge gateway, which is where containers reach the host). A request must carry the container's token in its URL and be signed with the emulator's keys; under `--auth off` the keys are fixed placeholders, so the token and the loopback-only listener are the only gate. A call it does not run locally is signed again with the emulator's keys and sent to the emulator, never anywhere else. |
| Opt out | `--no-local-custom-resources` sends every event to the emulator's own runtime. |

## Troubleshooting

### `no AWS Emulator answers its health check`

Before anything else, cdkd checks the emulator's `/__admin/health` endpoint.
When nothing answers, the command stops with:

```text
CdkdError: --aws-emulator https://127.0.0.1:9297: no AWS Emulator answers its health check at https://127.0.0.1:9297/__admin/health (ECONNREFUSED). Check that it is running on port 9297 (`aws-emulator -p 9297`, or its Docker image published with `-p 127.0.0.1:9297:9297`), that the URL's port matches, and that it listens on an address this machine reaches (`-b`).
```

Check, in order:

- The emulator is running, and its startup line shows the port you passed.
- The port in `--aws-emulator` (or `CDKD_AWS_EMULATOR`) is the emulator's
  port. Without a URL, cdkd uses `9297`.
- In Docker, the port is published on `127.0.0.1`, and the run directory is
  mounted so `~/.aws/emulator/<port>/` exists on your machine.
- The URL starts with `https://`. AWS Emulator serves HTTPS, so an `http://`
  URL reaches the port but fails the check, and the message ends with:

  ```text
  The port answered, but not in plain HTTP (HPE_INVALID_CONSTANT): if this port is AWS Emulator, it serves HTTPS, so use --aws-emulator https://127.0.0.1:9297.
  ```

### `No cdkd state bucket found`

AWS Emulator keeps nothing across restarts. On a new or restarted emulator,
a command that only reads state (`state list`, `diff`, `drift`, `destroy`)
and `deploy --dry-run`, which creates nothing, stop with a `StateError` that
says no cdkd state bucket was found, that AWS Emulator keeps nothing across
restarts, and that a deploy without `--dry-run` creates the bucket. It ends
with a bootstrap command that carries your URL:

```bash
cdkd bootstrap --aws-emulator=https://127.0.0.1:9297
```

Run `cdkd deploy --aws-emulator` without `--dry-run`, or the printed
`cdkd bootstrap` command. Remedy commands that cdkd prints during an
`--aws-emulator` run carry the flag you typed, so a pasted command reaches the
same emulator rather than real AWS. With `CDKD_AWS_EMULATOR` set instead, the
pasted command gets it from the same shell.

### `containers cannot reach port ... on the host`

cdkd itself reached the emulator, but a `cdkd local` container could not. On
Linux this is the bind issue in [Linux](#linux): publish the port on the
Docker bridge gateway as well. On Docker Desktop, publish it on the host's
`127.0.0.1`.

### A REST API's resources fail to deploy

cdkd creates `AWS::ApiGateway::RestApi` through its own SDK provider, which
works on AWS Emulator. A REST API whose record was created through Cloud
Control in the emulator holds the identifier the emulator's Cloud Control
returned, which is not the API id, so its resources and methods fail. Destroy
that stack and deploy it again once.

Changed in v0.343.0: cdkd creates REST APIs through the SDK provider. A REST
API deployed into the emulator by an earlier release went through Cloud
Control.

### RDS cannot find a parameter group

With `--aws-emulator`, cdkd creates both `AWS::RDS::DBClusterParameterGroup`
and `AWS::RDS::DBParameterGroup` through the RDS API. A cluster or instance
in the same stack can use the group's `Ref` as its parameter group name.
On real AWS, these groups still use Cloud Control.

An earlier deploy may have left a group in the emulator's Cloud Control
store, especially with `--no-rollback`. RDS cannot find that group by its
Cloud Control ID. If you still get `DBClusterParameterGroupNotFoundFault`
or `DBParameterGroupNotFoundFault` for that ID, destroy the affected
emulator stack and deploy it again, passing `--aws-emulator` both times.

### A secret attachment adds no host or port

With `--aws-emulator`, cdkd writes what an
`AWS::SecretsManager::SecretTargetAttachment` adds to the secret itself, as
CloudFormation does on AWS: `engine`, `host`, `port` and the target's
identifier key, merged into the secret's JSON as a new version. Removing the
attachment removes those keys again. When you rename the attachment's
construct, the secret keeps the renamed attachment's keys. On real AWS, the
type still uses Cloud Control.

| Target type | Keys added |
| --- | --- |
| `AWS::RDS::DBCluster`, `AWS::DocDB::DBCluster`, `AWS::Redshift::Cluster` | `engine`, `host`, `port`, `dbClusterIdentifier` |
| `AWS::RDS::DBInstance`, `AWS::DocDB::DBInstance` | `engine`, `host`, `port`, `dbInstanceIdentifier` |
| `AWS::RedshiftServerless::Namespace` | `engine`, `host`, `port` (from its workgroup), `namespaceName` |
| `AWS::DocDBElastic::Cluster` | Nothing; cdkd warns and leaves the secret unchanged |

An attachment that an earlier deploy created through the emulator's Cloud
Control left the secret unchanged. Destroy that stack and deploy it again
once, passing `--aws-emulator` both times.

### A secret does not rotate, or has no resource policy

With `--aws-emulator`, cdkd applies an `AWS::SecretsManager::RotationSchedule`
and an `AWS::SecretsManager::ResourcePolicy` itself, as CloudFormation does on
AWS. The schedule calls `RotateSecret` with your rotation function and rules
and rotates at once unless `RotateImmediatelyOnUpdate` is `false`; removing it
turns rotation off. The policy is attached with `PutResourcePolicy`; as in
CloudFormation, a policy granting broad access is refused unless
`BlockPublicPolicy` is `false`. Removing it deletes the policy. When you
rename the construct, the secret keeps the renamed resource's policy or
rotation. On real AWS, both types still use Cloud Control.

AWS Emulator runs the rotation function. Secrets Manager refuses the schedule
unless the function's policy lets `secretsmanager.amazonaws.com` invoke it,
and an immediate rotation whose function does not complete every step leaves
the secret with a pending version, so a later change fails with `A previous
rotation isn't complete`, as on AWS.

A `HostedRotationLambda` (CDK's `hostedRotation`) is a function the
`AWS::SecretsManager-2024-09-16` transform creates on AWS, and the emulator has
none. cdkd warns, and turns rotation on only when `RotationLambdaARN` is set
too; changing a schedule to a hosted function alone turns rotation off. To test rotation in the emulator, deploy a rotation function in the stack
and pass its ARN.

A schedule or policy that an earlier deploy created through the emulator's
Cloud Control was never applied. Destroy that stack and deploy it again once,
passing `--aws-emulator` both times.

### A Lambda version or alias is missing

With `--aws-emulator`, cdkd creates an `AWS::Lambda::Version` and an
`AWS::Lambda::Alias` itself, as CloudFormation does on AWS: a version with
`PublishVersion`, then its runtime policy, provisioned concurrency and
scaling configuration; an alias with `CreateAlias`, then its provisioned
concurrency. Both wait until provisioned concurrency is `READY`. Only a
version's scaling configuration changes in place, and removing it resets the
version to Lambda's default; any other change publishes a new version. An
alias
update moves `FunctionVersion` and changes its description and routing with
`UpdateAlias`; removing `RoutingConfig` or the provisioned concurrency clears
it, and removing `Description` keeps the old one, as in CloudFormation. A
changed `Name` or `FunctionName` replaces the alias.
`Ref` returns the version or alias ARN, and `Fn::GetAtt` returns `Version`,
`FunctionArn` and `AliasArn`. With `--update-policy`, a
`CodeDeployLambdaAliasUpdate` policy starts the CodeDeploy deployment it names
and waits for it, as on AWS; the alias moves only if AWS Emulator's CodeDeploy
completes that deployment. On real AWS, both types still use Cloud Control.

A version or alias that an earlier deploy created through the emulator's
Cloud Control does not exist. Destroy that stack and deploy it again once,
passing `--aws-emulator` both times.

### A load balancer listener rule is missing

With `--aws-emulator`, cdkd creates an
`AWS::ElasticLoadBalancingV2::ListenerRule` itself with `CreateRule`, as
CloudFormation does on AWS, with its actions, conditions, transforms and
tags. An update moves a changed `Priority` with `SetRulePriorities` and
sends changed actions, conditions or transforms with `ModifyRule`; removing
`Transforms` resets them. A changed `ListenerArn` replaces the rule. `Ref`
and `Fn::GetAtt RuleArn` return the rule ARN, and `Fn::GetAtt IsDefault`
returns `false`. On real AWS, the type still uses Cloud Control.

A rule that an earlier deploy created through the emulator's Cloud Control
does not exist. Destroy that stack and deploy it again once, passing
`--aws-emulator` both times.

### `drift --revert` or a rollback refuses an OIDC action without its secret

An `authenticate-oidc` action's `ClientSecret` is write-only: AWS never
returns it, and cdkd keeps the one AWS Emulator returns out of state and of
`cdkd drift` output, for a listener rule's actions and a listener's default
actions alike. A read-back an earlier cdkd recorded keeps the secret in
state until the resource is next updated, a `cdkd drift --accept` saves the
stack, or `cdkd state refresh-observed` runs; `cdkd drift` and
`cdkd state show --json` leave it out meanwhile. An earlier `cdkd import`
could also record the emulator's secret as the resource's properties, where
cdkd cannot tell it from a secret your template declares: like one, it stays
there, and `cdkd state show` and `cdkd diff` print it, until a deploy updates
the resource. AWS Emulator also accepts an action sent without a secret,
with or without `UseExistingClientSecret`, and then leaves the secret empty.
So with `--aws-emulator`, a `cdkd drift --revert` or a rollback that would
send such an action without its secret is refused before anything is
changed. For a listener this includes a revert of the port alone, since the
update sends the default actions with it. To set the secret again, deploy a
template whose action declares the `ClientSecret` and differs from the
recorded one; to keep the resource as it is, run `cdkd drift --accept`.

### The deploy warns that the emulator stores a type without creating it

```text
--aws-emulator: AWS Emulator's Cloud Control stores AWS::Logs::MetricFilter without creating it, and cdkd has no SDK provider for it there, so MyMetricFilter will be reported created but will not exist in the emulator. Test code that reads it against AWS, or leave it out of the stack you deploy to the emulator.
```

AWS Emulator's Cloud Control accepts some resource types and returns an
identifier without creating anything, so the deploy would report the resource
created while the emulator's API cannot find it. cdkd warns before the deploy
for each such type that it has no provider for in the emulator, naming your
resources, and deploys the stack as usual. Code that reads those resources
gets a not-found error in the emulator; test that part against AWS, or leave
those resources out of the stack you deploy to the emulator.

The types cdkd warns about are the ones measured on AWS Emulator, among them
`AWS::Logs::MetricFilter`,
`AWS::Logs::SubscriptionFilter`, `AWS::CloudWatch::Dashboard`,
`AWS::Cognito::UserPoolClient`, `AWS::EC2::LaunchTemplate`,
`AWS::ElasticLoadBalancingV2::TrustStore` and `AWS::Redshift::Cluster`. The list is `EMULATOR_CC_NOOP_TYPES` in
[`emulator-cc-noop-types.ts`](https://github.com/go-to-k/cdkd/blob/main/src/provisioning/emulator-cc-noop-types.ts).

A type that goes through the emulator's Cloud Control and has not been
measured either way is listed once per deploy, in a line saying it is not
verified on AWS Emulator. If your code cannot find such a resource in the
emulator, test that part against AWS.

### An EventBridge archive is missing, or a replay finds nothing

cdkd creates `AWS::Events::Archive` through its own SDK provider, so
`aws events list-archives` lists the archive and `start-replay` can read it.
An archive created through Cloud Control in the emulator is reported created
but never reaches the EventBridge API. A stack deployed into the emulator by an
earlier release still records such an archive. A deploy that changes such an
archive fails, because the archive does not exist; destroy that stack and
deploy it again once.

### A log delivery fails with `attributes are not enriched`

The deploy fails on an `AWS::Logs::Delivery` with:

```text
Cannot resolve Fn::GetAtt [<Destination>, Arn] for AWS::Logs::DeliveryDestination: attributes are not enriched for this resource type
```

followed by `cdkd re-read the resource's attributes from AWS and the read
reports none by that name`.

cdkd creates `AWS::Logs::DeliverySource`, `AWS::Logs::DeliveryDestination` and
`AWS::Logs::Delivery` through its own SDK providers, which work on AWS
Emulator. The emulator's Cloud Control reports these types created without
making them. A source or destination whose record was created through Cloud
Control in the emulator therefore does not exist, and the delivery that reads
its `Arn` fails. Destroy that stack and deploy it again once.

Changed in v0.357.0: cdkd creates these types through its SDK providers. An
earlier release created them through Cloud Control and failed with the same
message on every deploy; a record it kept (for example after
`--no-rollback`) still fails until the stack is destroyed and deployed again.

### A large single upload fails

AWS Emulator (as of 1.0.322) refuses a single `PutObject` of 16 MiB or more: the request fails
with HTTP 413 or a reset connection. cdkd uploads a file asset larger than
5 MiB as a multipart upload, so asset publishing is not affected. A tool or
handler that sends one large `PutObject` is; use a multipart upload, such as
the SDKs' managed uploaders.

### A Python function fails with `No module named '_signal'`

A Python function that the emulator runs itself, in its embedded runtime, can
fail with `No module named '_signal'`. This is a limit of the emulator's
runtime, reported in the
[AWS Emulator issue tracker](https://github.com/aws/aws-emulator/issues).

A custom resource's provider function is not affected: cdkd runs it in the
official Lambda runtime image (see
[Custom resources run on your machine](#custom-resources-run-on-your-machine)),
so `s3deploy.BucketDeployment` (`Custom::CDKBucketDeployment`) deploys. When
you see this error from a custom resource, cdkd printed a warning naming why it
sent the event to the emulator:

- Docker is not running: start it.
- You passed `--no-local-custom-resources`: drop it.
- The command did not read the app, or the function is not in it (the
  `ServiceToken` is not a `Fn::GetAtt` of a function in the same template).
  For `cdkd state destroy` or a destroy without the app, run
  `cdkd destroy --aws-emulator` from the app's directory instead. `cdkd rollback`
  never reads the app; its custom resource events stay in the emulator, so when
  one fails, deploy forward from the app with `cdkd deploy --aws-emulator`
  rather than re-running the rollback.

Run a function of your own through `cdkd local invoke`, which uses the same
image, instead of invoking it in the emulator.

### A Node.js function fails with `Cannot find module 'https'`

The emulator's embedded Node.js runtime does not provide every Node built-in
module. `https` is one of those missing, on `nodejs20.x`, `nodejs22.x` and
`nodejs24.x` alike, and a function that loads one fails with
`Runtime.ImportModuleError: Error: Cannot find module 'https'`. This is a
limit of the emulator's runtime, reported in the
[AWS Emulator issue tracker](https://github.com/aws/aws-emulator/issues).

CDK's Node.js custom resources send their response over `https`, but cdkd runs
their provider functions in the official Lambda runtime image (see
[Custom resources run on your machine](#custom-resources-run-on-your-machine)),
so `new s3.Bucket(..., { autoDeleteObjects: true })`
(`Custom::S3AutoDeleteObjects`) deploys and empties its bucket on destroy. When
you see this error from a custom resource, the causes and remedies are the
three in
[A Python function fails with `No module named '_signal'`](#a-python-function-fails-with-no-module-named-signal).
Run a function of your own through `cdkd local invoke` instead of invoking it
in the emulator.

### A Node.js function's Kinesis call fails with `no application protocol`

A Kinesis call from a Node.js function run by `cdkd local` fails with
`The pending stream has been canceled (caused by: ... tlsv1 alert no
application protocol ...)`. The AWS SDK for JavaScript v3 Kinesis client
uses an HTTP/2-only request handler by default, and the emulator (as of
1.0.338) offers only HTTP/1.1, so the TLS handshake is refused. It is not a certificate problem: other services' calls
from the same function succeed.

Give the client an HTTP/1.1 handler. On real AWS every Kinesis call except
`SubscribeToShard` works over it too:

```ts
import { KinesisClient } from '@aws-sdk/client-kinesis';
import { NodeHttpHandler } from '@smithy/node-http-handler';

const kinesis = new KinesisClient({ requestHandler: new NodeHttpHandler() });
```

### A Docker image asset is refused

```text
--aws-emulator: Docker image asset ... cannot be published to AWS Emulator
```

A stack with a Docker image asset cannot be deployed into the emulator. Keep
container-image functions and ECS tasks in a stack you do not deploy there:
`cdkd local` builds their images on your machine, and runs them without a
deploy. To test such an app, see
[Test without deploying a test copy](local-integration-tests.md#test-without-deploying-a-test-copy).

### A Cognito token from the emulator fails verification

An ID token issued by the emulator's Cognito carries
`iss: https://127.0.0.1:<port>/<userPoolId>`. `CognitoJwtVerifier` from
`aws-jwt-verify` builds the issuer and the JWKS URL from
`cognito-idp.<region>.amazonaws.com`, so it rejects the token.

Let the app take the issuer and the JWKS URL from its configuration, and
verify with `JwtVerifier` (`JwtRsaVerifier` before `aws-jwt-verify` 5) instead
of `CognitoJwtVerifier`. In the test, point both at the emulator through
`--env-vars`. A container can reach the emulator's JWKS at
`https://127.0.0.1:<port>/<userPoolId>/.well-known/jwks.json`, in mixed mode
too.

To change neither the image nor the app's code, load a preload module in the
test only, with `NODE_OPTIONS=--import=data:text/javascript;base64,<module>`
in the `--env-vars` file. The module replaces
`CognitoJwtVerifier.parseUserPoolId` so that it returns the emulator's issuer
and JWKS URL. This relies on the library's internals: `aws-jwt-verify` 5.2 and
later call it a second time with an issuer argument, and the replacement must
pass that call to the original, or the verifier refuses the duplicate issuer.

## Related

- [Local Execution](local-emulation.md): every `cdkd local` command, and the
  `--aws-emulator` reference.
- [`cdkd local invoke`](local-invoke.md) and
  [`cdkd local start-api`](local-start-api.md).
- [Credentials and --role-arn](cli-reference-credentials.md).
- AWS Emulator user guide:
  [Pointing your AWS SDK at AWS Emulator](https://docs.aws.amazon.com/emulator/latest/userguide/point-sdk-to-emulator.html),
  [Command reference](https://docs.aws.amazon.com/emulator/latest/userguide/cli-reference.html).
