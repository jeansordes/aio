import { connect, createServer } from "node:net";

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
