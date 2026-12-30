- **A stack that includes a file asset with `AWS::Include` can be deployed**
  (issue [#9770](https://github.com/go-to-k/cdkd/issues/9770)). cdkd
  expands macros before it publishes assets, so a snippet from
  `new Asset(...).s3ObjectUrl`, such as an OpenAPI file for a `SpecRestApi`,
  was not in the bucket and every `cdkd deploy` and `cdkd diff` stopped with
  `S3 key [...] does not exist`. cdkd now gives the expansion a temporary copy
  of the snippet in the state bucket and deletes it afterwards; `cdkd diff`
  still publishes nothing. This covers resource-level and top-level includes,
  in root and nested stacks. A transform inside a resource's `Metadata` is
  expanded too, as CloudFormation does. New `src/synthesis/include-snippets.ts`, used by
  `src/synthesis/macro-expander.ts`; fixture `macro-include-asset`.
