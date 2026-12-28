import net from 'node:net';

// Below the ranges Linux (32768) and macOS (49152) give out by themselves: a port from there can go to any other test
// between the moment it is found free and the moment the program under test listens on it.
const FIRST = 20_000, COUNT = 10_000;

/** A port of 127.0.0.1 for a program that has to be told its port before it starts. */
export async function freePort(): Promise<number> {
  for (;;) {
    const port = FIRST + Math.floor(Math.random() * COUNT), server = net.createServer();
    const free = await new Promise<boolean>((resolve, reject) => {
      server.once('error', (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
}
