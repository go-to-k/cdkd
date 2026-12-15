# Nested required pre-flight

Integ probe for #1802 and #8330. The deploy pre-flight refuses a present nested
property block that omits a member CloudFormation requires, before any AWS call.

## Configuration

One stack with two queues and a Gateway in the refusal phases.

- **Queue**: tag `owner=cdkd`. With `CDKD_TEST_PARTIAL=true` the tag loses its
  `Value`, which pre-flight must refuse.
- **GuardedQueue**: its partial tag sits in the unused arm of an `Fn::If`, so
  pre-flight must let it through (the fail-safe direction).
- **Gateway** appears only with `CDKD_TEST_PARTIAL=true`. Pre-flight must report
  the missing members in all seven authorizer and interceptor blocks. The clean
  deployment has no Gateway.

## Run

```bash
STATE_BUCKET=<bucket> ./verify.sh
```

Phases: refusal on a fresh stack (nothing created, no state) -> clean deploy ->
refusal on the deployed stack (live tag intact) -> destroy.
