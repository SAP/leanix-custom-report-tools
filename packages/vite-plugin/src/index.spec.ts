import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import type {
  ConfigEnv,
  Plugin,
  ResolvedConfig,
  UserConfig,
  ViteDevServer
} from 'vite';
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
  "connect-src 'self' http: https:",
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

  it('serves the policy with the actual Vite port and keeps the HMR client', async () => {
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
      const response = await fetch(`http://localhost:${port}/`);
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Custom-Header')).toBe('preserved');
      expect(response.headers.get('Content-Security-Policy')).toBe(
        BASE_CSP.replace(
          "connect-src 'self' http: https:",
          `connect-src 'self' http: https: ws://localhost:${port}`
        )
      );
      expect(await response.text()).toContain('/@vite/client');
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [{}, 'ws://localhost:5180'],
    [{ https: {} }, 'wss://localhost:5180'],
    [{ ws: false }, null],
    [{ ws: { port: 24678 } }, 'ws://localhost:24678'],
    [
      { hmr: { host: 'hmr.example.com', protocol: 'wss', clientPort: 443 } },
      'wss://hmr.example.com'
    ],
    [
      {
        ws: {
          host: 'hmr.example.com',
          protocol: 'wss',
          port: 24678,
          clientPort: 443
        }
      },
      'wss://hmr.example.com'
    ],
    [{ ws: { host: '[::1]', clientPort: 24678 } }, 'ws://[::1]:24678']
  ] satisfies [UserConfig['server'], string | null][])(
    'allows HTTP(S) connections and only the resolved HMR WebSocket origin for %j',
    async (serverOptions, websocketOrigin) => {
      const config: UserConfig = {
        server: {
          ...serverOptions,
          port: 5173,
          headers: { 'X-Custom-Header': 'preserved' }
        }
      };
      const plugin = await configure(config);
      const resolvedConfig = {
        ...config,
        root: process.cwd(),
        logger: { info: vi.fn(), error: vi.fn() }
      } as unknown as ResolvedConfig;
      if (typeof plugin.configResolved !== 'function')
        throw new Error('Missing configResolved hook');
      await plugin.configResolved.call({} as never, resolvedConfig);

      const httpServer = Object.assign(new EventEmitter(), {
        address: () => ({ port: 5180 })
      });
      const server = {
        httpServer,
        config: resolvedConfig
      } as unknown as ViteDevServer;
      if (typeof plugin.configureServer !== 'function')
        throw new Error('Missing configureServer hook');
      await plugin.configureServer.call({} as never, server);
      httpServer.emit('listening');

      expect(config.server?.headers).toEqual({
        'X-Custom-Header': 'preserved',
        'Content-Security-Policy': websocketOrigin
          ? BASE_CSP.replace(
              "connect-src 'self' http: https:",
              `connect-src 'self' http: https: ${websocketOrigin}`
            )
          : BASE_CSP
      });
    }
  );
});
