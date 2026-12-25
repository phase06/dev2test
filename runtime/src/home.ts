// The folder with the runtime's data, which one runtime at a time may use. The others would overwrite its files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const HOME = path.resolve(process.env.CREW_HOME || path.join(os.homedir(), '.crew'));
fs.mkdirSync(HOME, { recursive: true });

/** Quitting takes a while: it saves, and ends what the runtime started. */
const MAX_WAIT = 10000;

/**
 * What a runtime listens on for as long as it uses HOME. The system lets go of it when the process ends,
 * however it ends, so a crash leaves no lock behind that someone has to judge or remove.
 */
function lockAddress() {
  const real = fs.realpathSync.native(HOME);
  const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\crew-${hash(real.toLowerCase())}`;
  const f = path.join(real, 'lock.sock');
  return Buffer.byteLength(f) < 100 ? f : path.join(os.tmpdir(), `crew-${hash(real)}.sock`); // a socket's path has a limit
}

/** The error code, or '' when it worked. */
const outcome = (s: net.Server | net.Socket, ok: string) =>
  new Promise<string>((resolve) => s.once(ok, () => resolve('')).once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message)));

async function claim(address: string): Promise<string> {
  const server = net.createServer((s) => s.destroy());
  const failed = outcome(server.listen(address), 'listening');
  server.unref();
  if ((await failed) !== 'EADDRINUSE' || process.platform === 'win32') return failed;
  // Elsewhere the socket's file outlives a crash. Then nobody answers.
  const probe = net.connect(address);
  const dead = (await outcome(probe, 'connect')) === 'ECONNREFUSED';
  probe.destroy();
  if (!dead) return failed;
  fs.rmSync(address, { force: true });
  return claim(address);
}

async function lock() {
  const address = lockAddress();
  let failed = await claim(address);
  if (failed === 'EADDRINUSE') console.log(`Waiting for another Crew runtime to let go of the data in ${HOME}`);
  for (const end = Date.now() + MAX_WAIT; failed === 'EADDRINUSE' && Date.now() < end; failed = await claim(address)) await new Promise((r) => setTimeout(r, 100));
  if (failed === 'EADDRINUSE') {
    const why = `another Crew runtime uses the data in ${HOME}. Stop it first, or set CREW_HOME to another folder.`;
    console.error(`Could not start: ${why}`);
    await new Promise((r) => (process.send ? process.send({ failed: why }, r) : r(0)));
    process.exit(1);
  }
  // Some network and shared folders cannot hold a socket.
  if (failed) console.warn(`Cannot tell whether another Crew runtime uses the data in ${HOME} (${failed}). Make sure that none does.`);
}

// These only print something, and do so while a runtime runs too.
if (!process.argv.includes('--token') && !process.argv.includes('--help')) await lock();
