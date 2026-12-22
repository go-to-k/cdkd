export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const metadata = {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/plain',
      'X-Stream-Test': 'on',
    },
  };
  responseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

  for (let i = 0; i < 5; i++) {
    responseStream.write(`hello-${i}\n`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  responseStream.end();
});
