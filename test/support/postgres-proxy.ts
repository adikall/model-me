import net from 'node:net';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';

export interface PostgresProxy {
  /** The same address, reached through the proxy. */
  through: (connectionString: string) => string;
  /** Ends every connection and refuses new ones until `restore`. */
  cut: () => void;
  restore: () => void;
  /** Lets the first COMMIT after a statement containing `after` reach the server, and loses its answer with the connection. */
  loseCommitAfter: (after: string) => void;
  /** Everything clients sent, decrypted. */
  sent: () => string;
  close: () => Promise<void>;
}

/** A loopback proxy in front of the test PostgreSQL. With `secure` it ends TLS itself and the server sees a plain connection, as Neon's does. */
export async function startPostgresProxy(target: string, secure?: { key: string; cert: string }): Promise<PostgresProxy> {
  const upstreamAt = new URL(target);
  const sockets = new Set<net.Socket>();
  let refusing = false;
  let armed: string | undefined;
  let sent = '';
  const relay = (client: net.Socket): void => {
    const server = net.connect(Number(upstreamAt.port), upstreamAt.hostname);
    sockets.add(server);
    let seen = false;
    let losing = false;
    client.on('data', (data: Buffer) => {
      const text = data.toString('latin1');
      sent += text;
      if (armed !== undefined && text.includes(armed)) seen = true;
      if (seen && text.includes('COMMIT\0')) {
        losing = true;
        armed = undefined;
      }
      server.write(data);
    });
    server.on('data', (data: Buffer) => {
      if (losing) client.destroy();
      else client.write(data);
    });
    for (const [one, other] of [[client, server], [server, client]] as const) {
      one.on('error', () => undefined);
      one.on('close', () => { sockets.delete(one); other.destroy(); });
    }
  };
  const listener = net.createServer((raw) => {
    sockets.add(raw);
    raw.on('error', () => undefined);
    if (refusing) {
      raw.destroy();
      return;
    }
    if (!secure) {
      relay(raw);
      return;
    }
    // The client asks for TLS first. Without that request it gets a plain relay.
    raw.once('data', (first: Buffer) => {
      if (first.length === 8 && first.readUInt32BE(4) === 80877103) {
        raw.write('S');
        relay(new tls.TLSSocket(raw, { isServer: true, key: secure.key, cert: secure.cert }));
      } else {
        relay(raw);
        raw.emit('data', first);
      }
    });
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address() as AddressInfo;
  const drop = (): void => { for (const socket of sockets) socket.destroy(); };
  return {
    through: (connectionString) => {
      const url = new URL(connectionString);
      url.hostname = '127.0.0.1';
      url.port = String(port);
      return url.toString();
    },
    cut: () => { refusing = true; drop(); },
    restore: () => { refusing = false; },
    loseCommitAfter: (after) => { armed = after; },
    sent: () => sent,
    close: () => new Promise((resolve) => { drop(); listener.close(() => { resolve(); }); }),
  };
}
