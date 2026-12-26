---
title: cdkd local start-cloudfront
description: "Serve a CloudFront distribution from your CDK app on localhost: its CloudFront Functions, cache-behaviour routing, S3 origins, Lambda Function URL and Web Function origins, and Lambda@Edge."
---

# cdkd local start-cloudfront

`cdkd local start-cloudfront [target]` serves one CloudFront distribution on a
local port. Each request goes through the same stages as on CloudFront: the
viewer-request function, the origin, then the viewer-response function. Use it
to check a rewrite function, a cache-behaviour path pattern or a
single-page-app fallback in seconds.

A distribution made of S3 origins and CloudFront Functions needs no Docker.
Docker is needed only when the distribution has a Lambda Function URL origin,
a Lambda Web Function endpoint origin or a Lambda@Edge function, because cdkd
runs those functions in local containers.

## Serve a distribution

Given a static site in `MyStack`, deployed from the local `site/` directory:

```ts
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';

const bucket = new s3.Bucket(this, 'SiteBucket');
new s3deploy.BucketDeployment(this, 'DeploySite', {
  sources: [s3deploy.Source.asset('site')],
  destinationBucket: bucket,
});
new cloudfront.Distribution(this, 'MyDistribution', {
  defaultBehavior: {
    origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
  },
  defaultRootObject: 'index.html',
});
```

serve it on a fixed port:

```bash
cdkd local start-cloudfront MyStack/MyDistribution --port 8080
```

cdkd prints a `CloudFront distribution serving on` line with the address. From
another terminal:

```bash
curl -i http://127.0.0.1:8080/            # the default root object
curl -i http://127.0.0.1:8080/app.js      # any file under site/
```

The files come from the copy of `site/` that synthesis placed in the app's
output directory (`cdk.out`), so nothing is read from AWS and the stack does
not have to be deployed.

More invocations:

```bash
# pick a distribution from a list
cdkd local start-cloudfront

# serve an origin from a directory
cdkd local start-cloudfront MyStack/MyDistribution --origin SiteOrigin=./dist

# back cf.kvs() with a file
cdkd local start-cloudfront MyStack/MyDistribution \
  --kvs-file RoutesKvs=./routes.json

# deployed bucket and store, reload on edits
cdkd local start-cloudfront MyStack/MyDistribution --from-cfn-stack --watch
```

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[target]` | picker | The distribution to serve. |
| `--port <port>` | `0` (auto) | Port the server listens on. |
| `--host <host>` | `127.0.0.1` | Address the server binds to. |
| `--origin <originId=dir>` | — | Serve one origin from a local directory. Repeatable. |
| `--kvs-file <key=file.json>` | — | Answer `cf.kvs()` reads from a local JSON file. Repeatable. |
| `--tls` | off | Serve HTTPS. |
| `--tls-cert <path>` | — | PEM server certificate. Requires `--tls-key`. |
| `--tls-key <path>` | — | PEM private key. Requires `--tls-cert`. |
| `--from-state` | off | Read the stack from cdkd's S3 state. |
| `--from-cfn-stack [name]` | off | Read the deployed CloudFormation stack. |
| `--cache-origin` | off | Keep objects read from a deployed S3 origin in memory. |
| `--assume-role [arn]` | off | Run a Lambda origin under its deployed execution role. |
| `--emulate-role-via <arn>` | — | Role to emulate the execution role through when its assume is refused. See [When the role does not trust you](local-emulation.md#when-the-role-does-not-trust-you). |
| `--no-assume-role` | — | Explicitly decline the role assumption. |
| `--env-vars <file>` | — | Override the environment of Function URL and Web Function origins. |
| `--watch` | off | Reload the distribution when the source changes. |
| `--no-pull` | off | Skip `docker pull` for a Lambda's base image. |

Each of these flags is explained in the section for the feature it belongs to:
[Origins](#origins), [`cf.kvs()`](#cf-kvs-keyvaluestore-reads),
[State sources](#state-sources) and
[`--watch`](#watch-hot-reload-of-the-routing-model). The rest need only a
line each:

- `--tls` alone uses a self-signed certificate that cdkd generates, which
  requires `openssl` on `PATH`. `--tls-cert` and `--tls-key` supply your own
  certificate, and each implies `--tls`.
- Without `--assume-role`, a Lambda container gets your own credentials.
- `--no-pull` has no effect on a distribution without a Lambda function.
- `--env-vars` takes the same JSON file as the other `cdkd local` commands:
  `{"Parameters": {...}}` for every origin, or
  `{"<LogicalId or construct path>": {"KEY": "VALUE"}}` for one (the backing
  function, or the Web Function revision an endpoint serves). A `null` value
  removes the variable. Lambda@Edge functions are not affected, because they
  cannot carry environment variables in AWS.

The command also accepts the common flags listed in
[Local Execution](local-emulation.md), except `--container-host`. The flags that read cdkd's own
state work as [State sources](#state-sources) describes.

> [!NOTE]
> Under `--role-arn`, the Function URL and Lambda@Edge containers and
> everything cdkd resolves for them (the container's credentials,
> `{{resolve:...}}` references, what `--from-cfn-stack` reads and any
> `--assume-role` hop) use your own identity, not the role. No startup warning
> applies. When your own credentials are not a static access key, the
> containers receive none and cdkd warns once. Under `--from-state`, a
> deployed S3 origin's objects and KeyValueStore entries are also read as you.
> See [Credentials and --role-arn](cli-reference-credentials.md#role-arn-with-cdkd-local).

## Target resolution

The target names one `AWS::CloudFront::Distribution`. You can write it as a
CDK construct path (`MyStack/MyDistribution`), as a prefix of one, or as a
stack-qualified logical ID (`MyStack:MyDistribution`).
Each run serves one distribution. [Local Execution](local-emulation.md)
describes the target forms in full.

## What runs locally

cdkd reproduces the parts of a distribution that decide which response a
viewer gets: routing, functions and origins. It does not reproduce the
content-delivery network itself, so nothing is cached at an edge.

| Part of the distribution | How it is served | Docker |
| --- | --- | --- |
| CloudFront Functions | Inside the cdkd process, in a sandbox | No |
| Lambda@Edge, all four stages | One warm container per function | Yes |
| Lambda Function URL origins | The Lambda function in a container | Yes |
| Lambda Web Function endpoint origins | The endpoint's revision in a container | Yes |
| S3 origins | From local files, or from the deployed bucket | No |
| Path routing | By the cache behaviours' path patterns | No |
| `DefaultRootObject`, `CustomErrorResponses` | Applied | No |
| Response headers policies | Applied, except Server-Timing and AWS-managed policies | No |
| Other custom origins | Not fetched | — |
| CDN caching, edge locations, cache keys | Not reproduced | — |

Routing follows the distribution: a request is matched against the ordered
`CacheBehaviors[]` and falls back to `DefaultCacheBehavior`, with the `*` and
`?` wildcards CloudFront uses in path patterns.

A cache behaviour with restricted viewer access (`TrustedKeyGroups` or
`TrustedSigners`) answers every request 403 with CloudFront's `MissingKey`
error, before any function or origin runs. Signed URLs and signed cookies are
not verified locally, so cdkd denies the request rather than serving it
unsigned. A warning at startup names the behaviour.

`CustomErrorResponses` are what give a single-page app its fallback, where an
unknown path returns `index.html`. That works locally as it does deployed.

As on CloudFront, a URI that ends in `/` is not given an index document. Only
the root path resolves to `DefaultRootObject`.

### Response headers policies

A cache behaviour's response headers policy is applied to the origin's
responses and to responses a Lambda@Edge request stage generates, after the
viewer-response function and the Lambda@Edge response stages:

| Policy section | Local behaviour |
| --- | --- |
| CORS | A matching `OPTIONS` preflight is answered before the origin, without the policy's other headers; other responses get the CORS headers |
| Security headers | Added: `Strict-Transport-Security`, `Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `X-XSS-Protection` |
| Custom headers | Added |
| Remove headers | Removed first, so a header the policy also adds is still sent |
| Server-Timing | Not added: its metrics describe CloudFront's edge and cache |

A header with `Override` set replaces the origin's header; without it, the
header is added only when the origin sent none. `Strict-Transport-Security` is
sent over plain HTTP too, so a test can assert on it, though browsers ignore
it there.

A response a viewer-request CloudFront Function generates does not get the
policy's headers. A header whose value is not a literal in the template, such
as a CDK token, is skipped with a warning. An AWS-managed policy cannot be read
locally, so it is not applied.

## Origins

cdkd serves an S3 origin from the files your app deploys to the bucket. It
finds them by following the template from the origin to its bucket, from the
bucket to the `BucketDeployment` that fills it, and from there to the copy of
the source directory in `cdk.out`. In the example above that chain ends at
`site/`, and no flag is needed.

When the chain cannot be followed, cdkd prints a warning at startup and
answers requests for that origin with `502`. There are two such cases, and the
same flag handles both:

- **An S3 bucket with no `BucketDeployment` in the app**, because the files
  are uploaded some other way.
- **A custom origin that is neither S3, a Lambda Function URL nor a Lambda
  Web Function endpoint**, such as an API on another domain. cdkd does not
  fetch from it.

`--origin <id>=<dir>` serves that origin from a local directory:

```bash
cdkd local start-cloudfront MyStack/MyDistribution --origin SiteOrigin=./dist
```

`<id>` is the origin's `Origins[].Id` in the distribution, matched exactly.
CDK generates these IDs with a hash suffix, so copy the ID from the startup
warning: for an unresolved S3 origin, the warning prints the whole flag with
the ID filled in.

For an S3 bucket you can also pass `--from-state` or `--from-cfn-stack`, which
reads the files from the deployed bucket. See [State sources](#state-sources).

### Lambda Function URL origins with `AWS_IAM`

A Function URL whose `AuthType` is not a literal `NONE` is served the way
CloudFront can reach it:

| Origin access control | Locally |
| --- | --- |
| None, or `SigningBehavior: never` | Every request gets 403 `{"Message":"Forbidden"}`, as from Lambda |
| `always` | Every request is served |
| Any other, or one whose `SigningBehavior` the template does not show | A request carrying its own `Authorization` header gets 403; one without is served |

cdkd warns at startup about each origin it denies or restricts.

### Lambda Web Function endpoint origins

An origin whose domain is an `AWS::Lambda::WebFunctionEndpoint`'s `DomainName`
(an `HttpOrigin` on `endpoint.getAtt('DomainName')`, usually with an origin
access control of origin type `lambda`) is run locally. cdkd starts the
endpoint's revision the way
[`cdkd local start-web-function`](local-start-web-function.md) does and
forwards each origin request to it:

- The revision is the one the endpoint's weights pick. A weighted split across
  revisions is not reproduced; cdkd warns about it at startup.
- An endpoint whose `AuthType` is not `ApplicationManaged` is served only
  behind an origin access control that signs `always-amz-auth`, the one
  signing behaviour Lambda supports for these origins, or behind one whose
  `SigningBehavior` the template does not show, which is assumed to sign.
  Otherwise every request to the origin gets 403
  `{"Message":"Forbidden"}`, and cdkd warns at startup.
- The container gets the revision's `ServiceConfig` environment and its code
  from `cdk.out`, including code uploaded with an `extract: false`
  `BucketDeployment`.
- The request keeps its method, path, query string, body and viewer headers,
  with the client address appended to `X-Forwarded-For`. The origin access
  control's signing is skipped.
- The response goes through the viewer-response function, the Lambda@Edge
  response stages and the response headers policy, as on CloudFront.
- A server that cannot be reached answers `502`, and one slower than the
  origin's read timeout answers `504`.

The server runs at the runtime's cloud architecture (`linux/arm64`); this
command has no `--platform` flag.

A distribution with such an origin needs Docker: when Docker is unavailable or
the revision's server does not start, the command fails at startup. To serve
the rest of the distribution without it, stand in for the origin with
`--origin <id>=<dir>`, which serves a local directory and starts no container.

### Files outside the origin directory

A file is served only when it resolves inside its origin directory. A `../` in
the request path and a symbolic link that leads out of the directory are not
followed.

The origin directory itself must be inside the app's output directory, with
the one exception described next. [Local Execution](local-emulation.md) has
the rules on what cdkd trusts in the synthesized output for every command.

### Absolute `BucketDeployment` sources

This section applies only if you synthesize with `cdk synth --no-staging`.
That option makes a `BucketDeployment` source an absolute path to your
original folder, outside the output directory, where a normal synthesis copies
the folder in.

cdkd serves such an origin, with a warning that names it, only when the folder
passes all four of these checks:

1. The folder is inside your project. The project is the git work tree that
   holds the output directory. It can also be the current directory, when the
   current directory contains the output directory or is itself the root of a
   git work tree.
2. The project root is not your home directory or a directory that contains
   it.
3. No directory between the project root and the folder is a credential or
   version-control directory. The list is given below.
4. The folder is not one of these: `/`, your home directory or a directory
   that contains it, the project root itself, or a directory that contains
   the output directory. These are compared as real paths, after symbolic
   links are resolved.

The directories in check 3 are `.git`, `.hg`, `.svn`, `.ssh`, `.aws`,
`.gnupg`, `.docker`, `.kube`, `.config`, `.azure`, `.gcloud`, `.terraform`,
`.npm`, `.pnpm-store`, `.yarn`, `.cache` and `.local`, compared without regard
to letter case. Other hidden build folders, such as `docs/.vitepress/dist`,
are accepted.

An origin accepted this way never serves a hidden entry such as `/.env` or
`/.git/...`. The one exception is a `.well-known` path segment.

> [!WARNING]
> These checks limit which folder can be served. They do not prove the folder
> is yours. If you run cdkd from a folder that holds several repositories, a
> sibling repository's folders are in scope, and the list of credential
> directories is not exhaustive.

## CloudFront Functions

cdkd runs the distribution's CloudFront Functions inside its own process, so
they need no Docker and no deployment. Both the `cloudfront-js-1.0` and
`cloudfront-js-2.0` runtimes are supported, and an `async` handler under `2.0`
is awaited.

A `viewer-request` function runs before the origin, and what it returns
decides what happens next:

- **A request object.** The request, as the function rewrote it, goes to the
  origin.
- **An object with a `statusCode`.** cdkd sends that response, for example a
  redirect or a fixed body, and does not contact the origin.

A `viewer-response` function runs on the origin's response before it is sent
to the client.

### Function errors and limits

- **A function returns nothing, or something that is not an object.** The
  request or response continues unchanged.
- **The code declares no `handler` function.** It fails to compile, and the
  error names the function.
- **Synchronous code runs longer than 5 seconds.** That request fails. The
  server keeps running.
- **The code calls `cf.fetch`.** This `cloudfront-js-2.0` API is not
  available locally.

## `cf.kvs()`: KeyValueStore reads

A CloudFront Function reads its KeyValueStore through `cf.kvs()`. Locally you
choose where those reads are answered from:

| Source | Flag |
| --- | --- |
| A local JSON file, with no AWS calls | `--kvs-file <key>=<file.json>` |
| The deployed store, read on demand | `--from-state` or `--from-cfn-stack` |

The file is one JSON object that maps each key to its value:

```json
{ "/old-path": "/new-path", "/promo": "/campaigns/2026" }
```

```bash
cdkd local start-cloudfront MyStack/MyDistribution \
  --kvs-file RoutesKvs=./routes.json
```

`<key>` in the flag names the `AWS::CloudFront::KeyValueStore` resource. It
can be the resource's logical ID, its construct path (`MyStack/RoutesKvs`) or
its construct ID (`RoutesKvs`).

### Edge cases

- **The key matches no store, or a construct ID matches several.** cdkd fails
  at startup and lists the candidates.
- **Neither flag is given.** `cf.kvs()` still returns a handle, and the error
  appears on the first read.
- **Methods other than `get` and `exists`.** `meta()` and `count()` reject
  with an error.

## State sources

`--from-state` (a stack deployed with `cdkd deploy`) and `--from-cfn-stack
[name]` (a deployed CloudFormation stack) make cdkd read the deployed stack,
for the parts of a distribution that exist only after a deploy. The two are
mutually exclusive. With either, cdkd:

- reads an S3 origin's files from the deployed bucket when no `BucketDeployment`
  in the app fills it; one it fills is still served from the deployment's
  source in `cdk.out`,
- answers `cf.kvs()` reads from the deployed KeyValueStore,
- resolves the environment variables of Function URL origin Lambda functions,
  Web Function endpoint origin revisions and Lambda@Edge functions. Under
  `--from-cfn-stack`, an `Fn::GetAtt` in them is read from the deployed
  resource, as
  [What each flag can resolve](local-emulation-value-resolution.md#what-each-flag-can-resolve)
  describes.

```bash
cdkd local start-cloudfront MyStack/MyDistribution --from-state
cdkd local start-cloudfront MyStack/MyDistribution --from-cfn-stack
```

`--state-bucket` and `--state-prefix` choose where `--from-state` reads cdkd's
state. `--stack-region` sets the region of the state record, and of the
CloudFormation client under `--from-cfn-stack`.

### Caching objects from the deployed bucket

Under a state source, cdkd reads an S3 origin served from the deployed bucket
from S3 on every request, so you always see the bucket's current content. `--cache-origin`
keeps each object in memory after the first read, which is faster. The cache
lasts until a `--watch` reload or a restart.

Without a state source there is nothing to cache, so `--cache-origin` does
nothing and a warning says so.

## `--watch`: hot reload of the routing model

`--watch` synthesizes the app again on every source change and swaps in the
new routing without closing the port, so a browser tab or a test run keeps its
address.

```bash
cdkd local start-cloudfront MyStack/MyDistribution --port 8080 --watch
```

A reload replaces the cache behaviours, the origins and the CloudFront
Functions. It also reads the `--kvs-file` files again and clears the
`--cache-origin` cache.

Changes under `cdk.out`, `node_modules` and `.git` are ignored. The
`watch.include` and `watch.exclude` settings in `cdk.json` are honoured.

### What a reload does not change

- **Lambda containers.** The containers behind Function URL origins, Web
  Function endpoint origins and Lambda@Edge functions are not rebuilt. Restart the command to pick up a
  change to their code.
- **A Lambda@Edge association added since startup.** It is skipped with a
  warning. Restart to pick it up.
- **A Web Function endpoint origin added since startup.** Requests for it
  answer `502` with a message to restart the command.
- **Anything, when synthesis fails.** cdkd prints a warning and the previous
  version keeps serving.

## Limitations

- Custom origins that are neither S3, a Lambda Function URL nor a Lambda Web
  Function endpoint are not fetched. Point `--origin` at a directory to stand in for one.
- The `cloudfront-js-2.0` `cf.fetch` API is not available.
- A Lambda@Edge function that cannot be started is skipped with a warning, and
  its stage does not run. The rest of the distribution is served.
- CloudFront's caching, edge locations and cache keys are not modelled.
  `--cache-origin` is a read cache for S3 objects only.

## Exit codes

| Code | Meaning |
| --- | --- |
| `1` | An error. |
| `130` | Stopped by {kbd:ctrl+c}, or the picker was cancelled. |
| `143` | Stopped by `SIGTERM`. |

An error here is a distribution that does not exist, a synthesis failure, a
`--kvs-file` key that cannot be resolved, a Lambda or Web Function container
that failed to start, or a refused state flag.

Stopping the command closes the server and removes every Lambda container. The
[CLI Reference](cli-reference.md) has the exit-code table for every command.

## Related

- [`cdkd local invoke`](local-invoke.md): how the Lambda behind a Function
  URL origin or a Lambda@Edge stage is run
- [`cdkd local start-web-function`](local-start-web-function.md): how the
  revision behind a Web Function endpoint origin is run
- [`cdkd local start-api`](local-start-api.md): for a distribution whose
  origin is an API
- [`cdkd local start-alb`](local-start-alb.md): the Application Load Balancer
  front door
- [Local Execution](local-emulation.md): choosing a command, value
  resolution, and the flags every command shares
- [CLI Reference](cli-reference.md): every command and the full exit-code
  table
