import { createSocket } from 'node:dgram';
import http, { type RequestListener } from 'node:http';
import https from 'node:https';
import net, { type AddressInfo, type Socket } from 'node:net';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TLSSocket } from 'node:tls';
import type { IssuedCertificate } from './pki.js';

/**
 * Local servers for the tests. They listen on 127.0.0.1 with a random free port and are closed
 * automatically when the test that started them ends. No test ever leaves this machine.
 */
export interface TestServer {
  readonly port: number;
  /** How many TCP connections were ever opened. 0 proves that nobody even tried. */
  connectionCount(): number;
  /** Resolves when every connection is closed; fails if one is still open after `withinMs`. */
  allConnectionsClosed(withinMs?: number): Promise<void>;
}

export const startHttpServer = (t: TestContext, handler: RequestListener) => listen(t, http.createServer(handler));

export const startTcpServer = (t: TestContext, onConnection: (socket: Socket) => void) =>
  listen(t, net.createServer(onConnection));

/** `serverNames` collects the SNI host name of every completed TLS handshake. */
export async function startHttpsServer(t: TestContext, certificate: IssuedCertificate, handler: RequestListener) {
  const serverNames: Array<string | false | null | undefined> = [];
  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, handler);
  server.on('secureConnection', (socket: TLSSocket) => serverNames.push(socket.servername));
  return { ...(await listen(t, server)), serverNames };
}

async function listen(t: TestContext, server: net.Server): Promise<TestServer> {
  const open = new Set<Socket>();
  let count = 0;
  server.on('connection', (socket: Socket) => {
    count += 1;
    open.add(socket);
    socket.on('error', () => {}); // clients under test hang up on purpose
    socket.once('close', () => open.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    port: (server.address() as AddressInfo).port,
    connectionCount: () => count,
    async allConnectionsClosed(withinMs = 1_000) {
      const giveUpAt = performance.now() + withinMs;
      while (open.size > 0) {
        if (performance.now() > giveUpAt) throw new Error(`${open.size} connection(s) still open after ${withinMs} ms`);
        await sleep(10);
      }
    },
  };
}

/** A port on which nothing listens. */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export type DnsZone = Readonly<Record<string, { A?: string[]; AAAA?: string[]; rcode?: number } | 'silent'>>;

/**
 * A minimal DNS server (UDP). Answers from `zone`; unknown names get NXDOMAIN; 'silent' names get
 * no answer at all, like a dead or hostile DNS server. Returns the address for `createDnsResolver`.
 */
export async function startDnsServer(t: TestContext, zone: DnsZone) {
  const NXDOMAIN = 3;
  const TYPES = { 1: 'A', 28: 'AAAA' } as const;
  const queries: string[] = [];
  const socket = createSocket('udp4');

  socket.on('message', (query, client) => {
    const labels: string[] = [];
    let offset = 12;
    for (let length = query[offset]!; length > 0; length = query[offset]!) {
      labels.push(query.toString('latin1', offset + 1, offset + 1 + length));
      offset += 1 + length;
    }
    const question = query.subarray(12, offset + 5); // name, terminating 0, type, class
    const name = labels.join('.').toLowerCase();
    const type = TYPES[query.readUInt16BE(offset + 1) as keyof typeof TYPES];
    queries.push(`${type} ${name}`);

    const entry = zone[name];
    if (entry === 'silent') return;
    const records = type ? (entry?.[type] ?? []) : [];

    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2); // same transaction id
    header.writeUInt16BE(0x8180 | (entry ? (entry.rcode ?? 0) : NXDOMAIN), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(records.length, 6);
    const answers = records.map((address) => {
      const data = type === 'A' ? Buffer.from(address.split('.').map(Number)) : ipv6Bytes(address);
      const fixed = Buffer.from([0xc0, 0x0c, 0, type === 'A' ? 1 : 28, 0, 1, 0, 0, 0, 60, 0, data.length]);
      return Buffer.concat([fixed, data]);
    });
    socket.send(Buffer.concat([header, question, ...answers]), client.port, client.address);
  });

  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  return { address: `127.0.0.1:${socket.address().port}`, queries };
}

/** Expects all 8 groups to be written out, e.g. "fd00:0:0:0:0:0:0:1". */
function ipv6Bytes(address: string): Buffer {
  const bytes = Buffer.alloc(16);
  address.split(':').forEach((group, index) => bytes.writeUInt16BE(parseInt(group, 16), index * 2));
  return bytes;
}
