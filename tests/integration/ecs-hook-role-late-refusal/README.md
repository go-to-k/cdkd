# ecs-hook-role-late-refusal

ECS accepts a service, then fails its deployment when it cannot assume the
role of a lifecycle hook. For a role the same deploy has just written, cdkd
creates the service again (#9346). A real propagation race cannot be forced,
so the first arm uses a role that trusts ECS only under a condition no request
meets: ECS refuses it every time, with the same event.

`verify.sh`:

1. `never`: the deploy creates the service more than once and at most four
   times, then fails naming the role and leaves no service;
2. `other-service`: the role does not trust ECS, so the service is created
   once and the deploy fails;
3. `good`: the deploy succeeds with a role that is seconds old;
4. destroys the stack and checks the service, the cluster and the state.

`desiredCount` is 0: no task starts. Run with
`/run-integ ecs-hook-role-late-refusal`.
