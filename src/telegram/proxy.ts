import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import https from 'node:https';
import type { ClientRequestArgs } from 'node:http';
import { URL } from 'node:url';

const DEFAULT_TIMEOUT_MS = 15_000;

export type Socks5ProxyEndpoint = {
  host: string;
  port: number;
};

export type TelegramTransport =
  | { mode: 'local'; apiRoot: string }
  | { mode: 'direct'; apiRoot: 'https://api.telegram.org' }
  | {
      mode: 'socks5';
      apiRoot: 'https://api.telegram.org';
      proxy: Socks5ProxyEndpoint;
    };

export function parseSocks5ProxyUrl(raw: string): Socks5ProxyEndpoint {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error) {
    throw new Error(
      `TELEGRAM_PROXY_URL is not a valid URL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') {
    throw new Error('TELEGRAM_PROXY_URL must use socks5:// or socks5h://');
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'TELEGRAM_PROXY_URL credentials are unsupported because the WARP proxy has no authentication',
    );
  }
  if (!['', '/'].includes(parsed.pathname) || parsed.search || parsed.hash) {
    throw new Error('TELEGRAM_PROXY_URL must contain only scheme, host, and port');
  }
  if (!parsed.hostname) {
    throw new Error('TELEGRAM_PROXY_URL is missing the proxy host');
  }

  const port = parsed.port ? Number(parsed.port) : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('TELEGRAM_PROXY_URL has an invalid proxy port');
  }
  return { host: parsed.hostname.replace(/^\[|\]$/g, ''), port };
}

export function resolveTelegramTransport(options: {
  localServer: string | null;
  proxyUrl: string | null;
  proxyRequired: boolean;
}): TelegramTransport {
  if (options.localServer && options.proxyUrl) {
    throw new Error(
      'TELEGRAM_PROXY_URL cannot be combined with LOCAL_BOT_API=1. Set LOCAL_BOT_API=0 to use the SOCKS5 proxy directly.',
    );
  }
  if (options.proxyRequired && !options.proxyUrl) {
    throw new Error('TELEGRAM_PROXY_REQUIRED=1 but TELEGRAM_PROXY_URL is missing');
  }
  if (options.localServer) return { mode: 'local', apiRoot: options.localServer };
  if (options.proxyUrl) {
    return {
      mode: 'socks5',
      apiRoot: 'https://api.telegram.org',
      proxy: parseSocks5ProxyUrl(options.proxyUrl),
    };
  }
  return { mode: 'direct', apiRoot: 'https://api.telegram.org' };
}

function connectRequest(host: string, port: number): Buffer {
  const hostBytes = Buffer.from(host, 'utf8');
  if (hostBytes.length > 255) throw new Error('SOCKS5 target hostname is too long');
  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]),
    hostBytes,
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
  ]);
}

export function connectThroughSocks5(
  proxy: Socks5ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<net.Socket> {
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65_535) {
    return Promise.reject(new Error('SOCKS5 target port is invalid'));
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    return Promise.reject(new Error('SOCKS5 connection timeout must be a positive integer'));
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: proxy.host, port: proxy.port });
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'connect' = 'greeting';
    let settled = false;
    const timer = setTimeout(() => {
      fail(new Error(`SOCKS5 proxy connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = () => {
      clearTimeout(timer);
      settled = true;
    };
    const fail = (error: Error) => {
      if (settled) return;
      finish();
      socket.destroy();
      reject(error);
    };
    const consume = (length: number) => {
      const result = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      return result;
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (!settled) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const response = consume(2);
          if (response[0] !== 0x05) {
            fail(new Error('SOCKS5 proxy returned an invalid version'));
            return;
          }
          if (response[1] === 0x02) {
            fail(new Error('SOCKS5 proxy requires username/password authentication'));
            return;
          }
          if (response[1] !== 0x00) {
            fail(
              new Error(
                `SOCKS5 proxy requires unsupported authentication method 0x${response[1].toString(16).padStart(2, '0')}`,
              ),
            );
            return;
          }
          stage = 'connect';
          socket.write(connectRequest(targetHost, targetPort));
        }

        if (stage === 'connect') {
          if (buffer.length < 5) return;
          const addressType = buffer[3];
          let addressLength: number;
          if (addressType === 0x01) addressLength = 4;
          else if (addressType === 0x04) addressLength = 16;
          else if (addressType === 0x03) addressLength = 1 + buffer[4];
          else {
            fail(new Error('SOCKS5 proxy returned an invalid address type'));
            return;
          }
          const responseLength = 4 + addressLength + 2;
          if (buffer.length < responseLength) return;
          const response = consume(responseLength);
          if (response[1] !== 0x00) {
            fail(
              new Error(
                `SOCKS5 proxy connection failed with code 0x${response[1].toString(16).padStart(2, '0')}`,
              ),
            );
            return;
          }
          finish();
          socket.off('data', onData);
          resolve(socket);
        }
      }
    };

    socket.on('data', onData);
    socket.once('error', fail);
    socket.once('connect', () => socket.write(Buffer.from([0x05, 0x01, 0x00])));
  });
}

export class Socks5HttpsAgent extends https.Agent {
  private readonly proxy: Socks5ProxyEndpoint;
  private readonly timeoutMs: number;

  constructor(proxy: Socks5ProxyEndpoint, timeoutMs = DEFAULT_TIMEOUT_MS) {
    super({ keepAlive: true, keepAliveMsecs: 10_000 });
    this.proxy = proxy;
    this.timeoutMs = timeoutMs;
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (error: Error | null, stream: Duplex) => void,
  ): net.Socket | null | undefined {
    const targetHost = String(options.hostname ?? options.host ?? '');
    const targetPort = Number(options.port ?? 443);
    connectThroughSocks5(this.proxy, targetHost, targetPort, this.timeoutMs)
      .then((socket) => {
        const secureSocket = tls.connect({
          socket,
          host: targetHost,
          port: targetPort,
          servername: targetHost,
          ca: (options as ClientRequestArgs & { ca?: string | Buffer }).ca,
          rejectUnauthorized: (options as ClientRequestArgs & { rejectUnauthorized?: boolean }).rejectUnauthorized !== false,
        });
        let callbackCalled = false;
        const finish = (error?: Error) => {
          if (callbackCalled) return;
          callbackCalled = true;
          if (error) callback?.(error, secureSocket);
          else callback?.(null, secureSocket);
        };
        secureSocket.setTimeout(this.timeoutMs, () => {
          secureSocket.destroy(
            new Error(`TLS connection timed out after ${this.timeoutMs}ms`),
          );
        });
        secureSocket.once('secureConnect', () => finish());
        secureSocket.once('error', (error) => finish(error));
      })
      .catch((error: unknown) =>
        callback?.(error instanceof Error ? error : new Error(String(error)), undefined as never),
      );
    return undefined;
  }
}
