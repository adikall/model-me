import type http from 'node:http';
import type { Socket } from 'node:net';

export interface ConnectionDrain {
  /** Open connections currently tracked. Returns to zero when every client has gone. */
  tracked: () => number;
  /**
   * Stops accepting connections and resolves when every connection has closed: idle ones at
   * once, busy ones as soon as their last response has been written in full. After
   * `graceMs`, whatever is still open is cut off and `onGraceElapsed` is called first.
   */
  drain: (graceMs: number, onGraceElapsed?: () => void) => Promise<void>;
}

/**
 * Tracks requests per connection so shutdown can close each connection the moment it has
 * nothing in flight. `server.closeIdleConnections()` alone is not enough: it runs once, and
 * a keep-alive connection that finishes its request afterwards would stay open until the
 * keep-alive timeout.
 *
 * Call this before the server starts listening.
 */
export function trackConnections(server: http.Server): ConnectionDrain {
  /** Requests in flight per open socket. A socket is removed when it closes and never re-added. */
  const active = new Map<Socket, number>();
  let draining = false;

  const closeIfIdle = (socket: Socket): void => {
    // destroySoon sends what is still buffered and a FIN before destroying, so a response
    // that has just been written is never truncated.
    if (draining && active.get(socket) === 0) socket.destroySoon();
  };

  server.on('connection', (socket) => {
    active.set(socket, 0);
    socket.once('close', () => active.delete(socket));
  });

  // Prepended: the application's own listener may answer synchronously, and the
  // `Connection: close` header has to be set before any header is sent.
  server.prependListener('request', (req, res) => {
    const socket = req.socket;
    const count = active.get(socket);
    if (count === undefined) return; // the socket has already closed
    active.set(socket, count + 1);
    if (draining && !res.headersSent) res.setHeader('Connection', 'close');
    res.once('close', () => {
      // A response can close after its socket did (a client abort). The socket is then no
      // longer tracked and must not be put back.
      const remaining = active.get(socket);
      if (remaining === undefined) return;
      active.set(socket, remaining - 1);
      closeIfIdle(socket);
    });
  });

  return {
    tracked: () => active.size,
    drain: async (graceMs, onGraceElapsed) => {
      draining = true;
      const closed = new Promise<void>((resolve) => server.close(() => { resolve(); }));
      for (const socket of [...active.keys()]) closeIfIdle(socket);
      const force = setTimeout(() => {
        onGraceElapsed?.();
        server.closeAllConnections();
      }, graceMs);
      try {
        await closed;
      } finally {
        clearTimeout(force);
      }
    },
  };
}
