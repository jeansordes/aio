import { chmodSync, rmSync } from "node:fs";
import { connect, createServer, type ListenOptions, type NetConnectOpts, type Server, type Socket } from "node:net";

const command = (...args: string[]) =>
  `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`;

/** RESP AUTH then PING: true only for +OK, +PONG (a Redis still loading its data answers -LOADING). */
export function redisPing(port: number, password: string, host = "127.0.0.1", timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let reply = "";
    const socket = connect({ port, host });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.on("connect", () => socket.write(command("AUTH", password) + command("PING")));
    socket.on("data", (chunk) => {
      reply += chunk;
      if (reply.split("\r\n").length > 2) done(reply.startsWith("+OK\r\n+PONG\r\n"));
    });
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
  });
}

/** Without a host, checks every interface. */
export function portIsFree(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host }, () => server.close(() => resolve(true)));
  });
}

export type Endpoint = { host: string; port: number } | { path: string };

export type Relay = { server: Server; close(): Promise<void> };

/**
 * Forwards every connection accepted on `listen` to `target`, both ways, end of stream included. A Unix socket is created
 * readable by its owner only, replacing a stale one.
 */
export function relay(listen: Endpoint, target: Endpoint): Promise<Relay> {
  const open = new Set<Socket>();
  // Half-open: a side that finished sending may still receive the reply.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ ...(target as NetConnectOpts), allowHalfOpen: true });
    const destroy = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on("error", destroy);
      socket.on("close", () => open.delete(socket));
    }
    // Once both directions are done, nothing more can pass.
    let ended = 0;
    const halfDone = () => ++ended === 2 && destroy();
    client.on("end", halfDone);
    upstream.on("end", halfDone);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  if ("path" in listen) rmSync(listen.path, { force: true });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen as ListenOptions, () => {
      server.off("error", reject);
      if ("path" in listen) chmodSync(listen.path, 0o600);
      resolve({
        server,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            for (const socket of open) socket.destroy();
          }),
      });
    });
  });
}
