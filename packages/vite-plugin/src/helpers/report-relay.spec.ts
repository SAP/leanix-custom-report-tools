import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReportRelay, LOCAL_REPORT_PATH } from './report-relay';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  if (server.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
}

describe('Report development relay', () => {
  let backend: Server;
  let report: Server;
  let relay: Server;
  let relayPort: number;
  let backendOrigin: string;
  let backendRequests: Array<{
    path?: string;
    origin?: string;
    referer?: string;
  }>;
  const logger = { error: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    backendRequests = [];
    backend = createServer((req, res) => {
      backendRequests.push({
        path: req.url,
        origin: req.headers.origin,
        referer: req.headers.referer
      });
      res.end('backend');
    });
    report = createServer((req, res) => {
      if (req.url === `${LOCAL_REPORT_PATH}broken`) req.socket.destroy();
      else res.end(`report:${req.url}`);
    });
    backendOrigin = `http://localhost:${await listen(backend)}`;
    await listen(report);
    relay = createReportRelay({
      targetOrigin: backendOrigin,
      workspaceName: 'test-workspace',
      reportServer: report,
      logger
    });
    relayPort = await listen(relay);
  });

  afterEach(async () => {
    await Promise.all([close(relay), close(report), close(backend)]);
  });

  function get(path: string, headers: Record<string, string | undefined> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        { hostname: 'localhost', port: relayPort, path, headers },
        async (res) => {
          let body = '';
          for await (const chunk of res) body += chunk;
          resolve({ status: res.statusCode!, body });
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('serves the local report and its modules through the separate sandbox origin', async () => {
    const headers = {
      Host: `sandbox.localhost:${relayPort}`,
      Origin: `http://sandbox.localhost:${relayPort}`
    };
    expect(await get(LOCAL_REPORT_PATH, headers)).toEqual({
      status: 200,
      body: `report:${LOCAL_REPORT_PATH}`
    });
    expect(await get(`${LOCAL_REPORT_PATH}src/main.tsx`, headers)).toEqual({
      status: 200,
      body: `report:${LOCAL_REPORT_PATH}src/main.tsx`
    });
    expect(backendRequests).toEqual([]);
  });

  it('preserves backend workspace routing and Origin/Referer rewriting on the shell origin', async () => {
    await get('/reports/dev', {
      Origin: `http://localhost:${relayPort}`,
      Referer: `http://localhost:${relayPort}/reports/dev?type=Application`
    });
    await get('/services/reports/v1/session');
    expect(backendRequests).toEqual([
      {
        path: '/test-workspace/reports/dev',
        origin: backendOrigin,
        referer: `${backendOrigin}/reports/dev?type=Application`
      },
      {
        path: '/services/reports/v1/session',
        origin: backendOrigin,
        referer: undefined
      }
    ]);
  });

  it.each([
    { Host: 'sandbox.localhost.evil.example' },
    { Host: 'evil.example' },
    { Host: 'sandbox.localhost', Origin: 'https://evil.example' },
    { Host: 'sandbox.localhost', Origin: 'null' }
  ])('rejects untrusted report request headers: %j', async (headers) => {
    expect((await get(LOCAL_REPORT_PATH, headers)).status).toBe(403);
  });

  it('does not expose backend APIs on the report sandbox origin', async () => {
    expect(
      (
        await get('/services/pathfinder/v1/factSheets', {
          Host: `sandbox.localhost:${relayPort}`
        })
      ).status
    ).toBe(403);
    expect(
      (
        await get('/services/pathfinder/v1/factSheets', {
          Host: `SANDBOX.LOCALHOST:${relayPort}`
        })
      ).status
    ).toBe(403);
    expect(backendRequests).toEqual([]);
  });

  it('returns 503 before the local report server is listening', async () => {
    await close(report);
    expect(
      (await get(LOCAL_REPORT_PATH, { Host: `sandbox.localhost:${relayPort}` }))
        .status
    ).toBe(503);
  });

  it('returns 502 for report transport errors without crashing the relay', async () => {
    expect(
      (
        await get(`${LOCAL_REPORT_PATH}broken`, {
          Host: `sandbox.localhost:${relayPort}`
        })
      ).status
    ).toBe(502);
    expect(
      (await get(LOCAL_REPORT_PATH, { Host: `sandbox.localhost:${relayPort}` }))
        .status
    ).toBe(200);
    expect(logger.error).toHaveBeenCalled();
  });

  it('forwards report HMR WebSocket upgrades', async () => {
    report.on('upgrade', (req, socket) => {
      const accept = createHash('sha1')
        .update(
          req.headers['sec-websocket-key']! +
            '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
        )
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.end(Buffer.from([0x81, 3, 104, 109, 114]));
    });
    const message = await new Promise<string>((resolve, reject) => {
      const socket = new WebSocket(
        `ws://localhost:${relayPort}${LOCAL_REPORT_PATH}?token=test`
      );
      socket.addEventListener(
        'message',
        (event) => resolve(String(event.data)),
        { once: true }
      );
      socket.addEventListener('error', reject, { once: true });
    });
    expect(message).toBe('hmr');
  });
});

it('serves a real Vite report, its modules, and the HMR client through the sandbox relay path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'leanix-report-relay-'));
  let vite: Awaited<ReturnType<typeof createViteServer>> | undefined;
  let relay: Server | undefined;
  try {
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'index.html'),
      '<script type="module" src="/src/main.ts"></script>'
    );
    await writeFile(
      join(root, 'src/main.ts'),
      'document.body.textContent = "local report";'
    );
    vite = await createViteServer({
      configFile: false,
      root,
      base: LOCAL_REPORT_PATH,
      server: { host: 'localhost', port: 0 },
      logLevel: 'silent'
    });
    await vite.listen();
    relay = createReportRelay({
      targetOrigin: 'http://localhost:1',
      workspaceName: 'test-workspace',
      reportServer: vite.httpServer!,
      logger: { error: vi.fn() }
    });
    const port = await listen(relay);
    async function read(path: string) {
      return new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = request(
            {
              hostname: 'localhost',
              port,
              path,
              headers: { Host: `sandbox.localhost:${port}` }
            },
            async (res) => {
              let body = '';
              for await (const chunk of res) body += chunk;
              resolve({ status: res.statusCode!, body });
            }
          );
          req.on('error', reject);
          req.end();
        }
      );
    }
    const html = await read(LOCAL_REPORT_PATH);
    expect(html.status).toBe(200);
    expect(html.body).toContain(`${LOCAL_REPORT_PATH}src/main.ts`);
    expect(html.body).toContain(`${LOCAL_REPORT_PATH}@vite/client`);
    expect((await read(`${LOCAL_REPORT_PATH}src/main.ts`)).body).toContain(
      'local report'
    );
    expect((await read(`${LOCAL_REPORT_PATH}@vite/client`)).status).toBe(200);
  } finally {
    await vite?.close();
    if (relay) await close(relay);
    await rm(root, { recursive: true, force: true });
  }
});
