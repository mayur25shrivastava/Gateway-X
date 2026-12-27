import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';

/**
 * The rate limiter is Lua running inside Redis, so its tests must run against a REAL Redis, not a
 * mock. Use REDIS_TEST_URL if given (e.g. a CI service container); otherwise start a throwaway
 * `redis-server` on a free port for the duration of the run.
 */
let child: ChildProcess | undefined;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

export async function setup(): Promise<void> {
  if (process.env.REDIS_TEST_URL) return;

  const port = await freePort();
  child = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
    stdio: 'ignore',
  });
  const failed = new Promise<never>((_, reject) =>
    child!.once('error', () =>
      reject(new Error('redis-server is not installed. Install it, or set REDIS_TEST_URL=redis://host:port to use an existing Redis.')),
    ),
  );

  const ready = (async () => {
    for (let i = 0; i < 100; i++) {
      const ok = await new Promise<boolean>((resolve) => {
        const sock = net.connect(port, '127.0.0.1');
        sock.once('connect', () => (sock.destroy(), resolve(true)));
        sock.once('error', () => resolve(false));
      });
      if (ok) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('redis-server did not start in time');
  })();

  await Promise.race([ready, failed]);
  process.env.REDIS_TEST_URL = `redis://127.0.0.1:${port}`;
}

export async function teardown(): Promise<void> {
  child?.kill('SIGTERM');
}
