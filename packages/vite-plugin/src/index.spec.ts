import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import type { ConfigEnv, Plugin, UserConfig, ViteDevServer } from 'vite';
import { getLaunchUrl } from '@lxr/core/index';
import leanixPlugin from './index';

const { relayServer } = vi.hoisted(() => ({
  relayServer: {
    listen: vi.fn((_port: number, callback: () => void) => callback()),
    address: vi.fn(() => ({ port: 4200 })),
    close: vi.fn()
  }
}));

vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:http')>()),
  createServer: vi.fn(() => relayServer)
}));
vi.mock('httpxy', () => ({
  createProxyServer: vi.fn(() => ({ on: vi.fn(), web: vi.fn() }))
}));
vi.mock('@lxr/core/auth', () => ({
  authenticate: vi.fn(async () => ({
    host: 'test.leanix.net',
    bearerToken: 'test-token'
  }))
}));
vi.mock('@lxr/core/index', () => ({
  readMetadataJson: vi.fn(() => ({
    name: 'test-report',
    version: '1.0.0',
    title: 'Test'
  })),
  decodeBearerToken: vi.fn(() => ({
    principal: { permission: { workspaceName: 'test' } }
  })),
  getLaunchUrl: vi.fn(() => 'http://localhost:4200/test/reporting/dev')
}));
vi.mock('./helpers/check-packages', () => ({ checkPackageVersions: vi.fn() }));

const BASE_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' https://cdn.jsdelivr.net/npm/@sap-theming/",
  "connect-src 'self' http: https: ws: wss:",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  'sandbox allow-scripts allow-same-origin allow-downloads'
].join('; ');

async function configure(
  config: UserConfig = {},
  command: ConfigEnv['command'] = 'serve',
  mode = 'development'
): Promise<Plugin> {
  const plugin = leanixPlugin()[0];
  if (typeof plugin.config !== 'function')
    throw new Error('Missing config hook');
  await plugin.config.call({} as never, config, { command, mode });
  return plugin;
}

describe('development report CSP', () => {
  it('allows HTTP(S) API requests but not external scripts and preserves user headers', async () => {
    const config: UserConfig = {
      server: {
        port: 5173,
        headers: {
          'X-Custom-Header': 'preserved',
          'Content-Security-Policy': 'default-src *'
        }
      }
    };
    await configure(config);
    expect(config.server).toMatchObject({
      port: 5173,
      host: true,
      cors: true,
      headers: {
        'X-Custom-Header': 'preserved',
        'Content-Security-Policy': BASE_CSP
      }
    });
  });

  it('does not add the development policy to a normal build', async () => {
    const config: UserConfig = {
      server: { headers: { 'X-Custom-Header': 'preserved' } }
    };
    await configure(config, 'build', 'production');
    expect(config.server?.headers).toEqual({ 'X-Custom-Header': 'preserved' });
  });

  it('serves the policy and keeps the HMR client', async () => {
    const root = await mkdtemp(join(tmpdir(), 'report-csp-'));
    let server: ViteDevServer | undefined;
    try {
      await writeFile(
        join(root, 'index.html'),
        '<!doctype html><h1>Report</h1>'
      );
      server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: leanixPlugin(),
        server: { port: 0, headers: { 'X-Custom-Header': 'preserved' } }
      });
      await server.listen();
      const { port } = server.httpServer!.address() as AddressInfo;
      expect(getLaunchUrl).toHaveBeenCalledWith(
        `http://sandbox.localhost:${port}`,
        'test-token',
        'http://localhost:4200',
        'Test'
      );
      const response = await fetch(`http://sandbox.localhost:${port}/`);
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Custom-Header')).toBe('preserved');
      expect(response.headers.get('Content-Security-Policy')).toBe(BASE_CSP);
      expect(await response.text()).toContain('/@vite/client');
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
