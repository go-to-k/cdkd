- **A CloudFront distribution that keeps a removed `OriginSSLProtocols` settles**
  (issue [#9794](https://github.com/go-to-k/cdkd/issues/9794)). cdkd keeps an
  origin's TLS protocols when the template drops them, but then took its own
  choice for a change AWS had not applied: every later deploy sent the
  distribution again, and `cdkd drift` exited 1. A provider now reports what it
  kept (`keptMembers`), and the check accepts it. A declared value AWS did not
  apply is still reported. The same went for a Lambda@Edge association's
  `IncludeBody`, an Auto Scaling lifecycle hook's settings, a DB proxy's `Auth`
  description, a Fraud Detector event variable's settings, a load balancer,
  listener or target group attribute the template does not list, and a list
  declared as `[]` that CloudFormation leaves alone (security groups, ECS
  `ClusterSettings`, listener `AlpnPolicy` and `Certificates`, hosted zone
  `VPCs`). A value only a failed update sent is not taken as kept. A distribution
  an older cdkd left in this state settles with the next deploy.

  Sending an unsettled property again also no longer resets values only AWS filled
  in. The previous side of such an update is what AWS holds, so a provider took
  each value the template never named for a removed one: the distribution's
  `HttpVersion` went from `http2` to `http1.1`, with warnings for `Staging` and
  `IPV6Enabled`. cdkd now leaves out members that neither the record, the
  template nor an earlier update named, for every type it updates through its own
  provider. State records the names of members an unsettled update
  dropped, so a removal AWS did not apply is still sent again. New
  `src/deployment/aws-filled-members.ts`, `src/deployment/kept-members.ts` and
  `src/provisioning/kept-list-members.ts`; fixture
  `cc-to-sdk-reroute-cloudfront-distribution`.
