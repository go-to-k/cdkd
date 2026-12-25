---
title: cdkd local run-task
description: "Run one ECS task definition from your CDK app on local Docker, with its secrets resolved, its containers started in DependsOn order and the ECS metadata endpoint available."
---

# cdkd local run-task

`cdkd local run-task <target>` starts every container of one ECS task
definition on your Docker host and streams their logs. It exits when the
task's essential container exits, with that container's exit code. It is the
ECS counterpart of [`cdkd local invoke`](local-invoke.md).

For a service that stays up and restarts its replicas, use
[`cdkd local start-service`](local-start-service.md).

## Run a task

Suppose `MyStack` has this task definition. Its image is built from a
`Dockerfile` in `app/`, and the server in it listens on port 8080:

```ts
import * as ecs from 'aws-cdk-lib/aws-ecs';

const taskDef = new ecs.FargateTaskDefinition(this, 'TaskDef');
taskDef.addContainer('web', {
  image: ecs.ContainerImage.fromAsset('app'),
  portMappings: [{ containerPort: 8080 }],
  environment: { LOG_LEVEL: 'debug' },
});
```

With Docker running, run the task by its construct path:

```bash
cdkd local run-task MyStack/TaskDef
```

cdkd builds the image, starts the container and streams its output with a
`[web]` prefix. It also publishes the container port on your machine, so you
can call the server from another terminal:

```bash
curl http://127.0.0.1:8080/
```

The command returns when the essential container exits. Press {kbd:ctrl+c} to
stop the task earlier; cdkd then removes its containers and network.

More invocations:

```bash
# override container variables
cdkd local run-task MyStack/TaskDef --env-vars overrides.json

# deployed values and secrets
cdkd local run-task MyStack/TaskDef --from-state

# containers run as the task role
cdkd local run-task MyStack/Worker --assume-task-role

# start, wait until healthy, and return with a task ID for cleanup
cdkd local run-task MyStack/Worker --detach

# stream logs and keep the task containers for inspection
cdkd local run-task MyStack/Worker --keep-running
```

Docker is required. The first run also pulls the ECS metadata sidecar image,
`amazon/amazon-ecs-local-container-endpoints`: the `latest-arm64` tag when the
Docker engine is arm64 (such as on Apple silicon), `latest-amd64` otherwise.
`--platform` and the task's `RuntimePlatform` do not change it. Docker pulls
the tag even with `--no-pull` if it is not cached, so cache it before working
offline.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `<target>` | — | The `AWS::ECS::TaskDefinition` to run. Required. |
| `--assume-task-role [arn]` | off | Give the containers the task role's credentials, or those of the ARN you pass. See [AWS credentials in containers](#aws-credentials-in-containers). |
| `--emulate-role-via <arn>` | — | Role to emulate the task role through when its assume is refused. See [When the role does not trust you](local-emulation.md#when-the-role-does-not-trust-you). |
| `--detach` | off | Start the containers, wait until the task is healthy, report the task ID and exit. See [Waiting until the task is healthy](#waiting-until-the-task-is-healthy). |
| `--no-wait` | off | With `--detach`, exit as soon as the containers start. |
| `--wait-timeout <seconds>` | `300` | With `--detach`, how long to wait for the task to become healthy. |
| `--json` | off | Write the task ID and the health result as JSON. Requires `--detach`. |
| `--keep-running` | off | Wait for the task to exit and leave its containers in place. |
| `--cluster <name>` | `cdkd-local` | Cluster name the metadata endpoint reports, and the prefix of the Docker network name. |
| `--host-port <containerPort=hostPort>` | — | Publish a container port on a different host port. Repeat the flag for more ports. See [Reaching a container from the host](#reaching-a-container-from-the-host). |
| `--platform <platform>` | from `RuntimePlatform.CpuArchitecture` | Force `linux/amd64` or `linux/arm64` for both the image build or pull and `docker run`. |
| `--no-pull` | off | Skip `docker pull` for every container image and the sidecar. |
| `--ecr-role-arn <arn>` | — | Role to assume before authenticating to ECR, for another account's registry. No effect with `--no-pull`. |
| `--image-override <task=dockerfile or dockerfile>` | — | Build the task's image from a local Dockerfile instead. |
| `--image-build-arg <KEY=VAL>` | — | `docker build --build-arg` for the override build. |
| `--image-build-secret <id=src>` | — | `docker build --secret` for the override build. |
| `--image-target <stage or task=stage>` | — | `docker build --target` for the override build. |
| `--image-context <dir or task=dir>` | the Dockerfile's directory | `docker build` context for the override build. |
| `--no-interactive-overrides` | off | Do not prompt for a Dockerfile at startup. |
| `--strict-overrides` | off | Refuse to start while the task still runs a registry image. |

The command also accepts every
[common flag](local-emulation.md#common-flags). Three of them behave in a
way specific to this command:

- `--env-vars` is keyed by container name. A `Secrets` entry whose key the
  file gives is not fetched from AWS.
- `--container-host` is the IP that published ports bind to.
- `--profile` credentials are passed to the containers.

This command spells the role flag `--assume-task-role` only. `start-service`
and `start-alb` also accept `--assume-role`.

## Target resolution

`<target>` names the task definition. You can write it in three ways:

```bash
# CDK display path
cdkd local run-task MyStack/MyService/TaskDef

# stack name, a colon, the logical ID
cdkd local run-task MyStack:MyServiceTaskDefXYZ1234

# bare name, single-stack app only
cdkd local run-task TaskDef
```

A path prefix is enough: `MyStack/MyService/TaskDef` finds the resource at
`MyStack/MyService/TaskDef/Resource`. See
[Naming the target](local-emulation.md#naming-the-target).

## Networking

Each run creates one Docker network for the task. The task's containers and
the ECS metadata sidecar join it, and the containers' ports are published on
your machine.

```text diagram=local-run-task-network
              Your machine
          127.0.0.1:<hostPort>
            │              │   published ports
            ▼              ▼
   ┌────────────────┐  ┌────────────────┐
   │ Task container │  │ Sibling        │   each reachable by its
   │                │  │ container      │   container name
   └───────┬────────┘  └───────┬────────┘
           │ metadata,         │
           ▼ credentials       ▼
   ┌─────────────────────────────────────┐
   │ ECS metadata sidecar  169.254.170.2 │
   └─────────────────────────────────────┘
   network cdkd-local-task-<random>, subnet 169.254.170.0/24
```

Inside the network:

- **Container to container.** Each container reaches the others by their
  `ContainerDefinitions[].Name`.
- **Task metadata.** Every container has
  `ECS_CONTAINER_METADATA_URI_V4=http://169.254.170.2/v4/<container-name>`
  set, as on ECS.
- **Credentials.** With `--assume-task-role`, every container also has
  `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds` set. The sidecar holds the
  assumed role's credentials and serves them there, so an AWS SDK in the
  container runs as the task role.
- **Your machine.** A container reaches it as
  [`host.docker.internal`](local-emulation.md#reaching-a-server-on-the-host),
  where the Docker daemon supports that name.

The network is named `cdkd-local-task-<random>`, or
`<cluster>-task-<random>` when you pass `--cluster`. Its subnet is always
`169.254.170.0/24`: AWS SDKs read task-role credentials only from
`169.254.170.2`. So only one `run-task` can be active at a time, and a
`run-task` cannot run beside a `start-service` or `start-alb` started with
`--assume-role`, which takes the same subnet. The second run fails to create
its network.

### Reaching a container from the host

cdkd publishes every `PortMappings` entry on `--container-host`, which is
`127.0.0.1` by default. The host port is the entry's `HostPort` when it has
one, and the container port otherwise. A task with container port `8080`
therefore answers at `127.0.0.1:8080` once its container is up.

`--host-port <containerPort=hostPort>` moves one container port to another
host port, replacing the entry's `HostPort` when it has one. It applies to
every container that publishes that container port.

```bash
cdkd local run-task MyStack/MyService/TaskDef --host-port 80=8080 --host-port 443=8443
```

- cdkd warns and ignores the flag when no container publishes the container
  port.
- The run stops before any container starts when the flag would publish one
  host port from two port mappings of the same protocol, as it does for two
  containers that share a container port.

Before the containers start, cdkd logs where each container port answers. For
a `HostPort` of `0` it says that Docker assigns the port, without the number.

### Networking edge cases

**Two tasks at once.** The subnet is fixed, so only one `run-task` can run at
a time. When the first one is a recorded `--detach` or `--keep-running` task
whose network still exists, the second refuses before synthesis and names that
task (see [Lifecycle and teardown](#lifecycle-and-teardown)).
Otherwise it fails at `docker network create` with a message naming the subnet
in use. `start-service` shares one network across all the services
in a run, so it is not affected.

**`awsvpc` network mode.** The task gets a Docker bridge network, and cdkd
prints a warning. There is no network interface per task, and security groups
are not enforced.

**A host port below 1024.** `docker run` fails where publishing a port below
1024 needs root, as it does under rootless Docker. Move the port with
`--host-port`, for example `--host-port 80=8080`.
[`cdkd local start-service`](local-start-service.md) remaps privileged ports
without the flag.

## AWS credentials in containers

Containers get their AWS credentials from the metadata sidecar, as tasks do
on ECS. Which credentials the sidecar hands out depends on the flags:

```bash
# your default credential chain
cdkd local run-task MyStack/Worker

# the task definition's TaskRoleArn
cdkd local run-task MyStack/Worker --assume-task-role
cdkd local run-task MyStack/Worker \
  --assume-task-role arn:aws:iam::123456789012:role/WorkerRole

# the dev profile's credentials
cdkd local run-task MyStack/Worker --profile dev
```

- With no flag, the containers get whatever the default credential chain
  resolves on your machine.
- `--assume-task-role` assumes the role once at startup and gives the
  containers its temporary credentials. Use it to see IAM errors locally on
  real AWS; AWS Emulator checks IAM policies only on IAM and STS calls.
- `--profile <name>` gives the containers the profile's credentials. They
  come from the sidecar, and also from a read-only credentials file mounted
  in every container, where they are stored under `[<name>]`.

When you pass both, `--assume-task-role` wins over `--profile`.

Under [`--aws-emulator`](local-emulation.md#aws-emulator) alone, no real
credential reaches the task: no credentials file is mounted, and `--profile`
adds nothing. The containers get the emulator's keys. With
`--assume-task-role`, cdkd assumes the role in the emulator (deploy it there
with `cdkd deploy --aws-emulator`, and let its trust policy allow the
emulator's own identity), and every container and the sidecar get the role's
credentials instead, so `sts get-caller-identity` answers with the role's
emulator ARN. In [mixed mode](local-emulation.md#aws-emulator-mixed-mode),
calls to the emulator are signed with its keys whatever the container holds,
so the role is assumed in real AWS, and only for a container that marks STS as
an exception (`AWS_ENDPOINT_URL_STS` set to `"real-aws"`). That container
gets the role as its real identity. A container that marks only other
services gets your own identity, as without the flag. When no container marks
STS, cdkd warns that the flag has no effect.

In mixed mode, `--profile <name>` also mounts the read-only credentials file
into a container that keeps an exception and runs as your own identity, with
`AWS_SHARED_CREDENTIALS_FILE` pointing at it, so code that calls
`fromIni({ profile: '<name>' })` resolves the same credentials as the env keys.
`AWS_PROFILE` is not set there: the AWS SDK for JavaScript v3 would then skip
the env keys, and on a native Linux Docker engine a container user with
another UID cannot read the file, which is mode `0600` and owned by you. A
container that takes the task role gets no file. A container that keeps no
exception gets no file, no `AWS_SHARED_CREDENTIALS_FILE` and no real keys.

With a loopback AWS endpoint (`--aws-emulator`, or a forwarded
`AWS_ENDPOINT_URL` on `127.0.0.1`), cdkd starts each task container's forwarder
first and waits until it can reach the endpoint. The container then starts in
the forwarder's network namespace, so its first AWS call already goes through.
The forwarder holds the container's network identity: its network aliases,
published ports, host mappings and links. Docker allows none of them on a
container that shares another container's network. The container's sidecar
credentials and its aliases work as before. Two things change:

- The task metadata endpoint reports no networks for the container.
- The container cannot listen on the endpoint's own port, because the
  forwarder holds it on `127.0.0.1`. When the essential container exits with
  an error and maps that port, cdkd prints a warning that names the clash.

### Credential edge cases

**A `TaskRoleArn` cdkd cannot resolve.** The bare `--assume-task-role` needs
a `TaskRoleArn` that is a literal ARN or a reference to an `AWS::IAM::Role`
in the same stack. For any other shape the command stops with an error telling
you to pass the ARN.

A role CDK names for you is deployed as `<Stack>-<LogicalId>-<suffix>`, and
only the deployed stack knows that name. With `--from-state` or
`--from-cfn-stack`, cdkd reads the role's deployed ARN from there. Under
`--from-cfn-stack` it builds the ARN from the role name and the template's
`Path`, so a `Path` that is not a literal string cannot be used.

Otherwise cdkd turns the reference into
`arn:<partition>:iam::<account>:role/<RoleLogicalId>`, using the partition and
account ID of your identity. That is the right role only when its name is its
logical ID, so cdkd prints a warning that says why it could not read the
deployed name, and AssumeRole fails for a role CDK named. The fix is a state
source, or the ARN itself. In
[mixed mode](local-emulation.md#aws-emulator-mixed-mode) the role is assumed in
real AWS, so cdkd reads it from the state record only when IAM is a
`"real-aws"` exception under `Parameters`.

**The `--profile` credentials file.** cdkd writes a mode-`0600` file in a
private temporary directory and normally removes it at the end of the run.
A task that outlives the run (`--detach`, or a `--keep-running` task retained
for debugging) keeps it mounted until `local stop-task` removes the containers
and the file. Without a task record, the run names the file: delete it after
removing the containers.

**The AWS wiring files.** Under `--aws-emulator` or `--ca-bundle` the
containers also mount a CA bundle, and in some setups a Java trust store and a
sidecar config, each from its own temporary directory. A run removes them at
exit. A task that outlives the run (`--detach`, or a `--keep-running` task
retained for debugging) keeps them for its containers, so a container that
restarts still finds them, and `local stop-task` removes them with the task.
Without a task record (a Docker client other than `docker`), the run prints
their directories so you can remove them after the containers. It also warns
with the directory when one could not be handed over to `local stop-task`;
remove that one yourself after the containers.

## Images

cdkd gets each container's image in one of three ways, depending on where
the image lives:

| Image | How cdkd gets it |
| --- | --- |
| A public image (`public.ecr.aws/...`, `docker.io/...`, `nginx:latest`) | `docker pull`, skipped by `--no-pull`. |
| A private ECR image | `docker login` to that registry, then `docker pull`. |
| A CDK asset (`ContainerImage.fromAsset`, `DockerImageAsset`) | `docker build` from the cloud assembly, tagged `cdkd-local-run-task-<asset-hash>`, plus `-<arch>` when the task or `--platform` sets a platform. |

An ECR pull from another region works without extra flags. A pull from
another account uses your own credentials, which works when the repository
policy grants you access. When it does not, pass `--ecr-role-arn <arn>` to
assume a role in the target account.

An image from `ContainerImage.fromEcrRepository(repo)`, where `repo` is in
the same stack, needs `--from-state` or `--from-cfn-stack` so that cdkd can
find the deployed repository's name, or `--image-override` to build it
locally instead.
[Images in cdkd local run-task](local-run-task-images.md) covers that case,
which registry hosts count as ECR, and how an asset image is recognized.

### Building the image from a local Dockerfile

A registry image (ECR or public) runs the bytes that were pushed, so local
source edits never reach the container. `--image-override` builds the task's
image from a Dockerfile in your working copy instead, and runs that:

```bash
# the task's essential container, from a local Dockerfile
cdkd local run-task MyStack/TaskDef --from-state \
  --image-override MyStack/TaskDef=./web/Dockerfile

# a monorepo: the Dockerfile sits below the build context it needs
cdkd local run-task MyStack/TaskDef \
  --image-override TaskDef=apps/web/Dockerfile --image-context TaskDef=.
```

The override replaces the image of the task's essential container (the first
one, when none is marked essential). The key before `=` is the target you
passed, the task definition's logical id, `Stack:LogicalId`, or its construct
id. In a terminal, cdkd asks for a Dockerfile at startup whenever the task's
image is a registry image, and a bare `--image-override <dockerfile>` asks
which task it is for. `--no-interactive-overrides` turns both questions off.
With `--detach --json`, cdkd turns off these prompts. Use an explicit
`--image-override <task>=<dockerfile>` mapping to override the image in this
mode. The other flags work as in
[Image overrides for local ECS services](local-start-service-image-overrides.md).

When the image stays a registry image, cdkd warns that local edits will not
take effect; `--strict-overrides` makes that an error.

## Environment variables and secrets

In a CDK app, a container's `Environment` values and `Secrets` are usually
references: `table.tableName` is a `Ref`, and
`ecs.Secret.fromSecretsManager(secret)` is a `Ref` to the secret's ARN.
Without a state flag cdkd cannot resolve them, so the container sees an empty
variable or a missing secret. Pass the flag that matches how the stack was
deployed:

```bash
# deployed with cdkd deploy
cdkd local run-task MyStack/TaskDef --from-state

# deployed with the AWS CDK CLI
cdkd local run-task MyStack/TaskDef --from-cfn-stack
```

[Where values come from](local-emulation.md#where-values-come-from) explains
the flags. On this command they resolve the following:

| Reference | Result |
| --- | --- |
| `Ref`, `Fn::Sub`, `Fn::Join`, pseudo parameters | Resolved under either flag. |
| `Fn::GetAtt` | Resolved under `--from-state`. Under `--from-cfn-stack`, read from the deployed resource through Cloud Control, as [Value resolution in local execution](local-emulation-value-resolution.md#what-each-flag-can-resolve) describes; dropped with a warning naming the cause when the read fails. |
| `Fn::ImportValue`, `Fn::GetStackOutput` | Resolved from the active state source, also when nested inside `Fn::Join`, `Fn::Sub` or `Fn::Select`. With neither flag, a warning names both. |
| `{{resolve:...}}` in `Environment` | Looked up before any container starts. |
| `{{resolve:...}}` in `Command`, `EntryPoint` or a health-check command | Refused. Move it to `Environment` or `Secrets`. |
| A secret attribute (`AWS::IAM::AccessKey`'s `SecretAccessKey`, a masked custom resource attribute, a nested stack output carrying a child's secret) in `Command`, `EntryPoint` or a health-check command | Refused. Move it to `Environment` or `Secrets`. |
| A `Ref` (or a `${Id}` of `Fn::Sub`) to an `AWS::AppSync::ApiKey`, or its `Arn`, both holding the key, in `Command`, `EntryPoint` or a health-check command | Refused. Move it to `Environment` or `Secrets`. |
| A secret attribute or such a `Ref` in `Environment` | Resolved, and kept off the `docker run` command line. |
| Any secret above as a `Secrets` `ValueFrom` (a nested stack output only when its stack records it as a secret) | Dropped with a warning naming the resource, not the value. |
| Under `--from-cfn-stack`, a custom resource attribute or a nested stack output (`Outputs.<Name>`) read from the deployed resource, which may be a secret | In `Environment`, resolved and kept off the `docker run` command line. In `Command`, `EntryPoint` or a health-check command, or a volume's `Host.SourcePath`, refused. As a `Secrets` `ValueFrom`, used only when it resolves to a Secrets Manager or SSM parameter ARN; otherwise dropped with a warning that does not show the value. |
| Any such secret in a volume's `Host.SourcePath` | Refused. |

Where the table says a value is dropped or warned about, an element of
`Command`, `EntryPoint` or a health-check command is refused instead (see
below).

These references resolve in `Environment`, `Secrets`, and in each element of
`Command`, `EntryPoint` and a health-check command.

When cdkd cannot resolve an `Environment` or `Secrets` value, it drops the
value, prints a warning that names it, and continues the run. An element of
`Command`, `EntryPoint` or a health-check command that cannot be resolved
(no state flag, a resource missing from state, a producer output that is not
deployed) stops the run before any container starts, and the error names the
container and the element's index: running without the argument would run a
different command than the deployed task.

### Values another stack exports

The secret check also covers a value another stack exports, read through
`Fn::ImportValue` (or, under `--from-state`, `Fn::GetStackOutput`). A value
holding a secret of the producer stack (an `AWS::AppSync::ApiKey`'s key, a
secret attribute above) is treated like a secret in the consumer's own state:

- refused in `Command`, `EntryPoint` or a health-check command;
- resolved off the command line in `Environment`;
- dropped as a `Secrets` `ValueFrom`.

A value cdkd cannot check is handled the same way, with one exception: as a
`Secrets` `ValueFrom`, it is kept when it is a well-formed Secrets Manager or
SSM parameter ARN, since an ARN names the secret rather than holding it. In
every case, passing the value through `Environment` instead keeps it
resolving. A value recorded as
the secret mask (`***`) is refused in `Command`, `EntryPoint` or a
health-check command.

#### Under `--from-state`

cdkd reads the producer stack's state, its nested stacks' state, and the state
of every stack the producer itself reads across stacks. A value it cannot check
is one whose state record it cannot read, or an exports-index entry the
producer no longer exports. One upstream record cdkd cannot use withholds
every value of the producer that re-exports from it, and the refusal says why:

- unreadable: it names the upstream stack and region. Retry, or upgrade cdkd
  when a newer version wrote the record.
- recorded masked: the upstream's stack name is stored as `***`, so cdkd
  cannot find its state.
- too deep: the upstream lies beyond the 32-level re-export bound.

#### Under `--from-cfn-stack`

cdkd makes these CloudFormation calls to judge the value:

| Call | What it reads |
| --- | --- |
| `cloudformation:ListExports` | The export's value, and the stack that exports it. The value itself needs only this call. |
| `cloudformation:ListStackResources` | That stack's resources and its nested stacks' resources (an `AWS::AppSync::ApiKey`'s physical ID ends in the key). |
| `cloudformation:DescribeStacks` | That stack's outputs, to find the output behind the export. |
| `cloudformation:GetTemplate` | That stack's template (and each nested stack's), to trace what the output reads. |

The trace follows `NoEcho` parameters, attributes that are secret by type or
by name, any custom-resource attribute, nested stack outputs and re-exports.
Each branch of an `Fn::If` is read, so an output whose other branch reads a
secret is judged a secret too.

A value cdkd cannot check fails closed, and the refusal names the reason.
Some of the reasons:

- a `ListStackResources`, `DescribeStacks` or `GetTemplate` call that fails,
  such as for a missing permission (the refusal names the call and the stack);
- a template that is not JSON (a YAML template cannot be read);
- a re-export whose export name is computed, or an export the producer no
  longer declares;
- a producer tree past the 32-level bound or past 256 stacks.

A failed `ListExports` call is different: cdkd warns, and the value does not
resolve at all, so it is handled like any other unresolved value (see above).

#### Limits

The check does not cover:

- under `--from-state`, a secret the producer received as a stack parameter,
  which its state does not record as one; under `--from-cfn-stack`, one
  received as a parameter that is not `NoEcho`;
- a key the producer transforms (`Fn::Base64`, `Fn::Select` of `Fn::Split`);
- under `--from-state`, a value the producer re-exports from a stack cdkd does
  not manage, or reads cross-account (`RoleArn`) or through the CloudFormation
  fallback, which its state does not record.

Under `--from-cfn-stack`, `Fn::GetStackOutput` has no CloudFormation
equivalent and does not resolve.

### Secrets

Once the references are resolved, cdkd fetches each `Secrets` entry from
Secrets Manager or SSM at startup and sets it as an environment variable in
the container. A secret that cannot be fetched stops the run, with an error
naming the container and the secret.

[Secrets in cdkd local run-task](local-run-task-secrets.md) lists the
`ValueFrom` forms cdkd accepts and the secret names it refuses to forward.

## Container start ordering

cdkd starts containers in `DependsOn` order. Containers with no dependency
between them start in template order. A dependency cycle is an error that
names the cycle.

Before cdkd starts a container, it waits for each of the container's
dependencies to reach the declared `Condition`:

| `Condition` | cdkd waits until the dependency |
| --- | --- |
| `START` | Has been started. |
| `COMPLETE` | Has exited, with any code. |
| `SUCCESS` | Has exited `0`. A non-zero exit is an error naming both containers. |
| `HEALTHY` | Reports `healthy` from its health check. Polled every second, for at most five minutes. |

## Volumes

cdkd maps each `Volumes[]` entry of the task definition to a Docker mount:

| `Volumes[]` entry | Locally |
| --- | --- |
| `Host: { SourcePath: '/some/path' }` | A bind mount of that host path. |
| `Host` with no `SourcePath` | A new anonymous Docker volume for each container that mounts it. |
| `DockerVolumeConfiguration` | A new Docker volume for each run, with the specified `Driver` and `DriverOpts`. |
| `EFSVolumeConfiguration` | Error. |
| `FSxWindowsFileServerVolumeConfiguration` | Error. |

- You create the host path of a bind mount yourself. cdkd warns when it is
  missing.
- Both `task` and `shared` scopes create a fresh volume on every run. Existing
  Docker volumes are left alone.
- Normal foreground teardown, `local stop-task` and cleanup after a task
  record fails to save remove the task's Docker volumes, including anonymous
  volumes.
- In place of an EFS volume, bind-mount a local directory at the same
  container path.

A `SourcePath` that is an `Fn::Sub` or `Fn::Join` is resolved like an
environment value.

## Lifecycle and teardown

One container drives the task: the first container marked essential. When no
container sets `essential: false`, that is the first container in the
template. The task ends when that container exits:

1. The essential container exits.
2. cdkd stops the other containers, giving them a ten-second grace period,
   and removes them.
3. cdkd removes the sidecar and the network.
4. cdkd exits with the essential container's exit code.

{kbd:ctrl+c} or `SIGTERM` runs the same teardown, including for anything
still being created, then exits `130` or `143`. A second signal exits at once
and skips the remaining cleanup. See [Stopping a server](local-emulation.md#stopping-a-server).

### `--detach` and `--keep-running`

| Flag | What `run-task` does |
| --- | --- |
| `--detach` | Waits until the task is healthy, then exits, leaving the task resources in place and skipping log streaming. With `--no-wait`, exits as soon as the containers start. |
| `--keep-running` | Streams logs, waits for the essential container to exit, and returns its exit code while leaving the task containers in place. |

With Docker, both modes report the task ID and the `cdkd local stop-task` command for
cleanup. With `--keep-running`, cdkd still attempts to remove the metadata
sidecar and network during teardown. Resources that remain in use can stay
behind and be cleaned up later with `local stop-task`.

If cdkd cannot save the task record, `run-task` exits with an error and
automatically cleans up the resources it created.

Every task network uses the same endpoint subnet (see [Networking](#networking)),
so only one task can run at a time. While a recorded task's network still
exists, `run-task` refuses before synthesis. The error names each such task's
ID and target, and the `cdkd local stop-task <target>` command that removes it.
For a target that cannot be pasted as it is, or that looks like a task ID, the
command names the task ID instead.
`run-task` never stops that task itself: it may be one you detached on purpose.

Podman, nerdctl and finch retain the manual cleanup workflow. With these
clients, or if the Docker engine ID cannot be read at launch, cdkd warns
that the task is untracked and rejects `--detach --json`
before starting containers. Remove the containers, network, volumes and any
temporary credentials file yourself after use.

### Waiting until the task is healthy

With `--detach`, `run-task` returns only once the task is healthy, so a script
can test against it right away. It takes the health from:

1. Each essential container that defines a `HealthCheck`. cdkd polls it as it
   polls a `HEALTHY` dependency, until every such container reports `healthy`.
2. Otherwise, the health check of the load balancer target group the task is
   registered in: the `AWS::ECS::Service` in the same template whose
   `TaskDefinition` is the target, its `LoadBalancers[].TargetGroupArn`, and
   that target group's `HealthCheckPath`, `HealthCheckPort`,
   `HealthCheckProtocol` and `Matcher.HttpCode`. A property the template leaves
   out takes the Elastic Load Balancing default: path `/` and the traffic
   port. An Application Load Balancer target group (`HTTP`, `HTTPS`) checks `HTTP`
   for code `200`. A Network Load Balancer one (`TCP`, `TLS`,
   `UDP`, `TCP_UDP`, `QUIC`, `TCP_QUIC`) checks `TCP`, and codes `200-399` when its check is set to
   HTTP(S). `traffic-port` is the service's `ContainerPort`. cdkd requests that
   path on the port published on `--container-host`, the port Docker assigned
   when the host port is `0`, until the code matches. Each request gives up
   at the wait's deadline. HTTPS skips certificate checks, as a target group
   does. A TCP check needs a connection that stays
   open, because Docker's port publisher accepts a connection even while
   nothing listens in the container. When more than one registration could be
   waited on, or one cannot be, a warning names the one cdkd waits on.

A container `HealthCheck` wins over the target group. With neither, or when
the target group's settings are not literal values in the template, cdkd prints
one info line saying there was nothing to wait on and why, and returns as soon
as the containers start. A service in another stack is not followed. The
probe runs on this machine, so with `DOCKER_HOST` pointing at another
machine there is no target group to wait on.

The wait fails, and `run-task` exits `1`, when a container reports
`unhealthy`, an essential container exits, or `--wait-timeout` passes. Every
container `HealthCheck` must report `healthy` in the same poll. The
error names the container and is followed by its last 20 log lines. The task
stays running for inspection, and the message gives the `local stop-task`
command that removes it. A signal during the wait exits at once and also
leaves the task in place.

`--no-wait` returns as soon as the containers start.

## List and stop retained tasks

Run these commands as the same local user and with the same Docker engine
used to start the task. Listing and stopping use local task records under
`~/.cdkd/local/tasks` and Docker. Both work from any directory and require
neither synthesis nor AWS access. Task records contain no secret values.
The only task-management flag is `--json` on `local list-tasks`.

For retained tasks, `run-task`, `list-tasks` and `stop-task` each select the
active Docker context at startup and keep using it for that invocation, even
if the default context changes. Explicit connection settings take precedence.

Tasks started by older cdkd versions that did not write these records
require manual Docker cleanup. The list skips unreadable or unsupported
records with a warning on stderr. Stopping one of those tasks fails without
removing its record.

```bash
# find the task ID for a detached or retained task
cdkd local list-tasks

# remove the resources for that task
cdkd local stop-task 0123456789abcdef0123456789abcdef

# remove every recorded task of a target
cdkd local stop-task MyStack/Worker
```

`stop-task` reads a 32-character lowercase hexadecimal argument as a task ID.
It reads anything else as a target and stops every recorded task of it. The
target must match exactly what `run-task` received, which is the `TARGET`
column of `list-tasks`.

Each local task ID is 32 lowercase hexadecimal characters. `stop-task`
removes the task's remaining containers, forwarding containers, metadata
sidecar, Docker network, task-owned volumes, any remaining temporary
`--profile` credentials file and the AWS wiring files the containers mount. It preserves host bind mounts and Docker
images.

Stopping a task is idempotent. A valid task ID that has no record succeeds,
and so does a target that matches no record, with an info line.
If the task was started on a different Docker engine, `stop-task` refuses
cleanup. If cleanup fails, cdkd retains the record so you can retry the same
command after resolving the error. A target stops every matching task it can,
then reports every failure together and exits `1`. A task of the target
started on another Docker engine is such a failure, even when every task on
this engine was stopped. It warns about a record it cannot read, because it
cannot tell that record's target. If a temporary credentials file or an AWS wiring
file remains, use the original temporary directory (`TMPDIR`) when stopping the task.

### JSON output

`cdkd local run-task <target> --detach --json` writes a single JSON object to
stdout once the wait ends, healthy or not, with `taskId` as its string field
and a `health` object. With `--no-wait`, `taskId` is the only field. Progress and
diagnostics go to stderr. `run-task` accepts `--json` only with `--detach`.

```json
{"taskId":"0123456789abcdef0123456789abcdef","health":{"status":"healthy","source":"target-group","containers":["web"],"url":"http://127.0.0.1:8080/health"}}
```

| `health` field | Meaning |
| --- | --- |
| `status` | `healthy`; `none` when there was nothing to wait on; `unhealthy`, `exited` or `timeout` when the wait failed. |
| `source` | `container-health-check` or `target-group`. Absent for `none`. |
| `containers` | With `healthy`, the containers waited on. |
| `container` | With a failure, the container it names. |
| `exitCode` | With `exited`, that container's exit code. |
| `url` | With `target-group`, the address cdkd probed. |
| `reason` | With `none`, why there was nothing to wait on. |

`cdkd local list-tasks --json` writes a single JSON array to stdout. Each
entry describes one recorded task, and an empty list is `[]`.

| Field | Type | Meaning |
| --- | --- | --- |
| `taskId` | string | The local task ID to pass to `stop-task`. |
| `target` | string | The target passed to `run-task`. |
| `status` | string | `RUNNING`, `STOPPED` or `UNKNOWN`. |
| `createdAt` | ISO 8601 string | When the task was created. |
| `mode` | string | `detach` or `keep-running`. |

| Status | Meaning |
| --- | --- |
| `RUNNING` | At least one task container is running. |
| `STOPPED` | All task containers have stopped or been removed. |
| `UNKNOWN` | The current Docker engine differs from the original engine, or cdkd could not determine the container status. |

### Clean up from a script

Use `jq` to read the ID and a POSIX shell trap to stop the task when the
script exits.

```sh
task_id=
cleanup() {
  status=$?
  if [ -n "$task_id" ]; then
    cdkd local stop-task "$task_id" || exit 1
  fi
  exit "$status"
}
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# clear what an earlier run of this script left behind
cdkd local stop-task MyStack/Worker || exit 1
# a failed health wait exits 1 but keeps the task: read its ID first
task=$(cdkd local run-task MyStack/Worker --detach --json)
started=$?
task_id=$(printf '%s\n' "$task" | jq -er '.taskId') || exit 1
[ "$started" -eq 0 ] || exit "$started"
cdkd local list-tasks --json
```

## Limitations

| Not emulated | What to do |
| --- | --- |
| `AWS::ECS::Service`, `DesiredCount`, `LaunchType` | Use [`cdkd local start-service`](local-start-service.md). |
| Load-balancer target groups and listener rules | Use [`cdkd local start-alb`](local-start-alb.md). |
| Service Connect and Cloud Map discovery | Use [`cdkd local start-service`](local-start-service.md) with several services. |
| Auto Scaling and deployment strategy | Not meaningful for one local task. |
| Fargate and EC2 launch-type differences (PID namespace, `awsvpc`-only rules, the ephemeral-storage cap) | Local Docker cannot enforce them. |
| A network interface per task and security groups under `awsvpc` | Check security-group behaviour against a real deploy. |
| EFS and FSx volumes | Bind-mount a local directory at the same container path. |
| ECS Exec | Use `docker exec`. |
| The `awslogs` log driver | Not needed. Output is already streamed to your terminal. |
| The X-Ray sidecar's AWS-API mocking | Run the daemon yourself. |
| App Mesh and Envoy | Not meaningful locally. |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The essential container exited `0`, or `--detach` started the containers and they became healthy, or had nothing to wait on. |
| `1` | The essential container exited `1`, or cdkd failed: Docker unavailable, target not found, network creation failed, a secret could not be fetched, an unsupported volume type, or the `--detach` health wait failed. |
| `130` | {kbd:ctrl+c}. |
| `143` | Stopped by `SIGTERM`, after the same teardown. |
| `N` | Any other code the essential container exited with. |

Exit code `1` can mean either a container failure or a cdkd failure. Read the
error line to tell them apart. The full cross-command table is in
[Exit codes](cli-reference-exit-codes.md).

## In this section

- [Images in cdkd local run-task](local-run-task-images.md): images that
  reference the stack, which registry hosts are treated as ECR, and which
  images are built as CDK assets
- [Secrets in cdkd local run-task](local-run-task-secrets.md): the
  `ValueFrom` forms, how a secret reaches the container, and the secret names
  that are not forwarded

## Related

- [`cdkd local start-service`](local-start-service.md): keep `DesiredCount`
  replicas of an ECS service running
- [`cdkd local start-alb`](local-start-alb.md): put a local load balancer in
  front of those services
- [`cdkd local invoke`](local-invoke.md): the Lambda equivalent
- [Local Execution](local-emulation.md): choosing a command, value
  resolution, and the flags every command shares
- [CLI Reference](cli-reference.md): every cdkd command
