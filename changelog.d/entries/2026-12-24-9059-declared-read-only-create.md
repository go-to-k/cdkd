- **A template that declares a read-only property no longer fails the Cloud Control create**
  ([#9059](https://github.com/go-to-k/cdkd/issues/9059), `src/provisioning/cloud-control/declared-read-only.ts`,
  `create.ts`, `src/deployment/unsettled-convergence.ts`). In some Regions Cloud Control refuses such a create with
  `Invalid desired state: readOnlyProperties [...] cannot be specified`, for example `Compliance` on an
  `AWS::Config::ConfigRule`, where CloudFormation ignores the value. cdkd now creates the resource once more without the
  values Cloud Control names, and a warning names the properties. Where CloudFormation does apply the value (a DLM
  policy's `CrossRegionCopyConfiguration`, a Signer profile's `ProfileName`, a CodeArtifact repository's `DomainOwner`),
  the create still fails and the error says why. A declared read-only identifier, such as an AppConfig application's
  `ApplicationId`, is never sent: in the Regions that accept it, cdkd recorded the declared value as the physical id, so
  `Ref` was wrong and `cdkd destroy` left the resource in AWS. A deploy that changes only a read-only value no longer
  leaves the property unsettled, and an update no longer sends read-only values inside list elements.
