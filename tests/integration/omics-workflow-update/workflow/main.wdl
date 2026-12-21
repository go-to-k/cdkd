version 1.0
workflow w {
  input { String s = "x" }
  call t { input: s = s }
}
task t {
  input { String s }
  command { echo ~{s} }
  runtime { docker: "public.ecr.aws/amazonlinux/amazonlinux:latest" cpu: 1 memory: "1 GiB" }
}
