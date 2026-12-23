import 'reflect-metadata';

// Processing handlers are registered when their modules are implemented.
process.stdout.write('ClipFlow worker started; no handlers registered\n');
const idle = setInterval(() => {}, 60_000);

const shutdown = (): void => {
  process.stdout.write('ClipFlow worker stopped\n');
  clearInterval(idle);
  process.exitCode = 0;
};

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
