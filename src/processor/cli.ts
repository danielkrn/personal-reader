import { runInitialProcessor } from './initial.ts';

const serviceUrl = process.env.READER_PROCESSOR_URL;
const token = process.env.READER_PROCESSOR_TOKEN;
if (!serviceUrl || !token) {
  console.error('Processor paused: set READER_PROCESSOR_URL and READER_PROCESSOR_TOKEN in the local worker environment.');
  process.exitCode = 2;
} else {
  const controller = new AbortController();
  const stop = () => controller.abort('shutdown');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await runInitialProcessor({ serviceUrl, token, signal: controller.signal,
    onStatus: (status, detail) => console.log(`${new Date().toISOString()} ${status}${detail ? ` ${detail}` : ''}`) });
}
