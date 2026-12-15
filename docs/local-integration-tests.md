---
title: Run Integration Tests with cdkd local
description: "Test your handlers against the resources you deployed: deploy the stack once, run the code with cdkd local and --from-state, and assert on what it returns, in CI or in an AWS Lambda MicroVM."
---

# Run Integration Tests with cdkd local

An integration test of a handler runs your code against real resources: the
table it writes to, the secret it reads, the queue it sends to. With
`cdkd local` you deploy the stack once and run the handler on your own machine
or a CI runner, against the deployed resources. A code change needs no
redeploy, and no `.env` file lists the resource names.

```bash
# deploy the resources once
cdkd deploy MyStack

# run the handler against them, with the deployed names filled in
cdkd local invoke MyStack/Handler --from-state --event event.json

# assert on the handler's return value, the last line on stdout
cdkd local invoke MyStack/Handler --from-state --event event.json | tail -1 | jq -e '.status == "ok"'
```

## How a test run works

::: steps

1. Deploy the stack

   `cdkd deploy` creates the resources and records their names and ARNs in
   cdkd's state. With the AWS CDK CLI, `cdk deploy` and `--from-cfn-stack`
   play the same part.

2. Run the handler locally

   `cdkd local invoke --from-state` synthesizes your app, reads the state and
   replaces each `Ref` or `Fn::GetAtt` in the function's environment with the
   deployed value. A `{{resolve:secretsmanager:...}}` or `{{resolve:ssm:...}}`
   reference is resolved too. The handler runs in a Lambda container and
   calls the real resources.

3. Assert on the result

   The handler's return value is the last line on stdout. Check it, then read
   back what the handler changed, such as the item it wrote.

4. Change the code and run again

   The handler's code comes from your working tree on every run, so steps 2
   and 3 repeat without a deploy. Deploy again only when the stack's resources
   change.

:::

What `--from-state` and `--from-cfn-stack` can resolve, and what happens
to a value they cannot, is in
[Value resolution in local execution](local-emulation-value-resolution.md#from-state-and-from-cfn-stack-resolving-deployed-values).

## Assert on the handler's result

`cdkd local invoke` exits `0` whenever the function answered, including when
the handler threw. A thrown handler answers with an error payload, as it does
on AWS. Check the payload, not only the exit code:

```bash
result="$(cdkd local invoke MyStack/Handler --from-state --event event.json | tail -1)"
echo "${result}" | jq -e 'has("errorType") | not' >/dev/null || { echo "handler failed: ${result}"; exit 1; }
echo "${result}" | jq -e '.status == "ok"' >/dev/null
```

Exit code `1` means cdkd itself failed: Docker is missing, the image could not
be pulled, or the target was not found. See
[`cdkd local invoke` exit codes](local-invoke.md#exit-codes).

The same pattern works for the other local commands. A test of an API starts
`cdkd local start-api --from-state` in the background and sends requests to
it; see [`cdkd local start-api`](local-start-api.md).

## Keep writes out of real AWS

A test that writes to a shared table or bucket leaves data behind. With
[AWS Emulator](aws-emulator.md) mixed mode, the handler reads the services you
choose from real AWS and sends everything else to the emulator:

```json
{
  "Parameters": {
    "AWS_ENDPOINT_URL_SECRETS_MANAGER": "real-aws"
  }
}
```

```bash
cdkd deploy MyStack --aws-emulator   # the emulator copy
cdkd deploy MyStack                  # the real copy
cdkd local invoke MyStack/Handler --from-state --env-vars env.json --aws-emulator --event event.json
```

Here the handler reads the real secret, and its DynamoDB writes go to the
emulator's table. The `"real-aws"` entries are the only lines the file needs;
the names still come from state. A service you do not list stays on the
emulator, so a forgotten entry never reaches your account. The rules are in
[Mixed mode](aws-emulator.md#mixed-mode).

## Run the tests in GitHub Actions

GitHub's Ubuntu runners have Docker, so the commands above run as they are.
The job's credentials are the ones the handler uses, so the job's role needs:

| For | Permissions |
| --- | --- |
| `--from-state` | `s3:ListBucket` and `s3:GetObject` on cdkd's state bucket, and `sts:GetCallerIdentity` |
| `--from-cfn-stack` | `cloudformation:ListStackResources` and `cloudformation:DescribeStacks` on the stack, and `cloudformation:ListExports` for `Fn::ImportValue` |
| SSM-typed template parameters | `ssm:GetParameters` on the named parameters |
| `{{resolve:...}}` references | `secretsmanager:GetSecretValue` or `ssm:GetParameter(s)` on the referenced values |
| The handler's own calls | Whatever the handler calls, such as `dynamodb:PutItem` on the table |

To run the handler under its deployed execution role instead, and catch a
permission the role lacks, add `--assume-role`; see
[Credentials inside the container](local-emulation.md#credentials-inside-the-container).

```yaml
on: pull_request
permissions: { id-token: write, contents: read }
jobs:
  integration:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::123456789012:role/integration-tests
          aws-region: us-east-1
      - run: npx cdkd local invoke MyStack/Handler --from-state --event test/event.json | tail -1 | jq -e '.status == "ok"'
```

The stack is deployed beforehand, by a deploy job or a
[per-PR environment](ci-per-pr.md).

## Run the tests in an AWS Lambda MicroVM

A Lambda MicroVM is a short-lived VM that runs your command and is then
discarded. Running the tests there moves the AWS permissions off the CI
runner:

| | GitHub Actions runner | Lambda MicroVM |
| --- | --- | --- |
| Holds the AWS permissions | The job's role | The MicroVM's execution role |
| The caller needs | Every permission the tests use | `lambda:RunMicrovm` on the image and `iam:PassRole` on the execution role |
| Credentials on the CI runner | The job's session | None for the tests |

The caller still decides which command the MicroVM runs, so it can do whatever
the execution role allows. The gain is that the permissions live in one role,
used the same way from CI and from your machine, and never reach the runner.

### What the MicroVM image needs

- Node.js, Docker and your app's dependencies, or a step that installs them.
- `AdditionalOsCapabilities: ['ALL']` on the `AWS::Lambda::MicrovmImage`.
  The Docker daemon needs root capabilities inside the VM; they stay inside
  the VM's isolation boundary.
- A way to send the command in and read its output, such as a small HTTP
  server on an ingress port.

The MicroVM's execution role is the identity cdkd and the handler use. It
needs the permissions in the GitHub Actions table above, plus deploy
permissions if the MicroVM also runs `cdkd deploy`.

### Differences from your machine

| What | In a MicroVM |
| --- | --- |
| `docker run --memory` | Can fail to start the container, because Docker cannot apply the limit in the VM's cgroup setup. Leave the flag out, for example when you start AWS Emulator. |
| A function of the other architecture | Fails with `exec format error`: Docker in the VM cannot emulate another architecture. A function's `Architectures` must match the VM's, and CDK's default is `x86_64`. |
| AWS Emulator | No prebuilt image exists, so build it in the MicroVM image, or at the start of the run. Start it as in [Run the emulator: Linux](aws-emulator.md#linux). |

## Related

- [Local Execution](local-emulation.md): every `cdkd local` command
- [Value resolution in local execution](local-emulation-value-resolution.md):
  what `--from-state` and `--from-cfn-stack` fill in
- [Develop Locally with AWS Emulator](aws-emulator.md): the emulator and
  mixed mode
- [Create Per-PR Environments in CI](ci-per-pr.md): a stack per pull request
  to test against
- [`cdkd local start-microvm`](local-start-microvm.md): the opposite
  direction, running a MicroVM image from your app on your machine
