let session;
exports.ssExports = {
  init: (rtSession) => {
    session = rtSession;
  },
  onProcessStarted: () => true,
  onProcessTerminate: () => session?.processEnding(),
  onHealthCheck: () => true,
};
