import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  connectThroughSocks5,
  parseSocks5ProxyUrl,
  resolveTelegramTransport,
  Socks5HttpsAgent,
} from './proxy.js';

const servers: net.Server[] = [];
const temporaryFiles: string[] = [];
const temporaryDirectories: string[] = [];
after(() => {
  for (const file of temporaryFiles) fs.rmSync(file, { force: true });
  for (const directory of temporaryDirectories) fs.rmSync(directory, { force: true, recursive: true });
  return Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

test('both service env profiles select the WARP SOCKS5 transport', () => {
  const profiles = [
    { name: 'zalo-tg.service', env: { LOCAL_BOT_API: '0', TELEGRAM_PROXY_URL: 'socks5h://10.99.232.73:1080', TELEGRAM_PROXY_REQUIRED: '1' } },
    { name: 'zalo-tg-2.service', env: { LOCAL_BOT_API: '0', TELEGRAM_PROXY_URL: 'socks5h://10.99.232.73:1080', TELEGRAM_PROXY_REQUIRED: '1' } },
  ];
  for (const profile of profiles) {
    const transport = resolveTelegramTransport({
      localServer: profile.env.LOCAL_BOT_API === '1' ? 'http://localhost:8081' : null,
      proxyUrl: profile.env.TELEGRAM_PROXY_URL,
      proxyRequired: profile.env.TELEGRAM_PROXY_REQUIRED === '1',
    });
    assert.equal(transport.mode, 'socks5', profile.name);
    assert.deepEqual(transport.proxy, { host: '10.99.232.73', port: 1080 }, profile.name);
  }
});

test('proxy config fails closed on local API conflict or missing required proxy', () => {
  assert.throws(
    () => resolveTelegramTransport({ localServer: 'http://localhost:8081', proxyUrl: 'socks5://10.99.232.73:1080', proxyRequired: true }),
    /cannot be combined with LOCAL_BOT_API=1/,
  );
  assert.throws(
    () => resolveTelegramTransport({ localServer: null, proxyUrl: null, proxyRequired: true }),
    /TELEGRAM_PROXY_URL is missing/,
  );
});

test('proxy URL rejects unsupported scheme and authentication', () => {
  assert.throws(() => parseSocks5ProxyUrl('http://10.99.232.73:1080'), /must use socks5/);
  assert.throws(() => parseSocks5ProxyUrl('socks5://user:pass@10.99.232.73:1080'), /credentials are unsupported/);
  assert.equal(resolveTelegramTransport({ localServer: null, proxyUrl: null, proxyRequired: false }).mode, 'direct');
});

test('SOCKS5 handshake forwards the target hostname and port', async () => {
  let target = '';
  const server = net.createServer((socket) => {
    socket.once('data', (greeting) => {
      assert.deepEqual([...greeting], [0x05, 0x01, 0x00]);
      socket.write(Buffer.from([0x05, 0x00]));
      socket.once('data', (request) => {
        const length = request[4];
        target = `${request.subarray(5, 5 + length).toString()}:${request.readUInt16BE(5 + length)}`;
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 443]));
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const socket = await connectThroughSocks5({ host: '127.0.0.1', port: address.port }, 'api.telegram.org', 443);
  socket.destroy();
  assert.equal(target, 'api.telegram.org:443');
});

test('SOCKS5 timeout and auth failure are explicit', async () => {
  const timeoutServer = net.createServer();
  servers.push(timeoutServer);
  await new Promise<void>((resolve) => timeoutServer.listen(0, '127.0.0.1', () => resolve()));
  const timeoutAddress = timeoutServer.address();
  assert.ok(timeoutAddress && typeof timeoutAddress === 'object');
  await assert.rejects(
    () => connectThroughSocks5({ host: '127.0.0.1', port: timeoutAddress.port }, 'api.telegram.org', 443, 30),
    /timed out/,
  );

  const authServer = net.createServer((socket) => socket.once('data', () => socket.end(Buffer.from([0x05, 0x02]))));
  servers.push(authServer);
  await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()));
  const authAddress = authServer.address();
  assert.ok(authAddress && typeof authAddress === 'object');
  await assert.rejects(
    () => connectThroughSocks5({ host: '127.0.0.1', port: authAddress.port }, 'api.telegram.org', 443, 500),
    /requires username\/password/,
  );
});

test('HTTPS requests use SOCKS5 tunnel and TLS verification can be controlled by request options', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-proxy-test-'));
  const keyFile = path.join(tempDir, 'key.pem');
  const certFile = path.join(tempDir, 'cert.pem');
  temporaryFiles.push(keyFile, certFile);
  temporaryDirectories.push(tempDir);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=api.telegram.org', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });

  const httpsServer = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (_request, response) => {
    response.end('through-warp');
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  const httpsAddress = httpsServer.address();
  assert.ok(httpsAddress && typeof httpsAddress === 'object');
  servers.push(httpsServer);

  const proxyServer = net.createServer((proxySocket) => {
    proxySocket.once('data', (greeting) => {
      assert.deepEqual([...greeting], [0x05, 0x01, 0x00]);
      proxySocket.write(Buffer.from([0x05, 0x00]));
      proxySocket.once('data', (request) => {
        const length = request[4];
        assert.equal(request.subarray(5, 5 + length).toString(), 'api.telegram.org');
        assert.equal(request.readUInt16BE(5 + length), httpsAddress.port);
        const upstream = net.createConnection({ host: '127.0.0.1', port: httpsAddress.port }, () => {
          proxySocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 443]));
          proxySocket.pipe(upstream).pipe(proxySocket);
        });
      });
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  servers.push(proxyServer);
  const proxyAddress = proxyServer.address();
  assert.ok(proxyAddress && typeof proxyAddress === 'object');

  const body = await new Promise<string>((resolve, reject) => {
    const request = https.get({
      host: 'api.telegram.org',
      port: httpsAddress.port,
      path: '/',
      agent: new Socks5HttpsAgent({ host: '127.0.0.1', port: proxyAddress.port }),
      rejectUnauthorized: false,
    }, (response) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => resolve(data));
    });
    request.on('error', reject);
  });
  assert.equal(body, 'through-warp');
});
