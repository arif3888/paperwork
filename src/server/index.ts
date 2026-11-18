import { app } from './app.ts';
import { closePdfEngine } from './documents.ts';

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? '127.0.0.1';
const server = app.listen(port, host, () =>
  console.log(`Paperwork is ready at http://${host}:${port}`),
);
server.requestTimeout = 90000;
server.on('error', (error) => {
  console.error('Could not start Paperwork:', error);
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close((error) => {
      if (error) {
        console.error('Could not stop Paperwork cleanly:', error);
        process.exitCode = 1;
      }
      void closePdfEngine().catch((engineError: unknown) => {
        console.error('Could not stop the PDF engine cleanly:', engineError);
        process.exitCode = 1;
      });
    });
  });
}
