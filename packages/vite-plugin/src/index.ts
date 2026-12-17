import type { CustomReportMetadata } from '@lxr/core/models/custom-report-metadata';
import type { JwtClaims } from '@lxr/core/models/jwt-claims';
import type { ResolvedAuth } from '@lxr/core/auth';
import type { AddressInfo } from 'node:net';
import type { Logger, Plugin, ResolvedConfig } from 'vite';
import { openAsBlob } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import {
  decodeBearerToken,
  getLaunchUrl,
  npmPackBundle,
  pollReportState,
  readMetadataJson,
  ReportStateError,
  uploadToWorkspace,
  writeReportMetadata
} from '@lxr/core/index';
import { authenticate } from '@lxr/core/auth';
import { HttpError } from '@lxr/core/errors';
import { createProxyServer } from 'httpxy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { ZodError } from 'zod';
import { checkPackageVersions } from './helpers/check-packages';
import { resolveHostname } from './helpers/resolve-hostname';
import { printScanTable } from './helpers/render-scan-table';

// Mirror leanix/reports#643's resource CSP, but allow HTTP(S) API requests
// and Vite's inline refresh script. External script tags remain blocked.
// The local HMR connection is allowed once the actual server port is known.
const REPORT_CSP = [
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

export default function leanixPlugin(): Plugin[] {
  let logger: Logger;
  let resolvedAuth: ResolvedAuth | null = null;
  let claims: JwtClaims | null = null;
  let shouldUpload: boolean = false;
  let requiresServerConnection: boolean = false;
  let viteDevServerUrl: string;
  let launchUrl: string;
  let relayServer: ReturnType<typeof createHttpServer> | null = null;
  let metadata!: CustomReportMetadata;
  let projectRoot: string = '';

  const lxrPlugin: Plugin = {
    name: 'vite-plugin-leanix-custom-report',
    enforce: 'post',
    apply: undefined,

    async config(config, env) {
      // Use relative base so dist assets resolve correctly when index.html
      // is served from a sub-path (e.g. .../dist/index.html).
      config.base = './';

      // Custom reports are delivered and loaded as a single self-contained
      // bundle, so Vite's default 500 kB code-splitting warning doesn't apply
      // (React + a charting lib already exceed it). Raise the limit so a
      // standard report builds without noise; a report can still override it.
      config.build = {
        ...(config.build ?? {}),
        chunkSizeWarningLimit: config.build?.chunkSizeWarningLimit ?? 2000
      };

      shouldUpload = env.mode === 'upload';
      requiresServerConnection = env.command === 'serve' || shouldUpload;

      if (requiresServerConnection) {
        config.server = {
          ...(config.server ?? {}),
          host: true,
          cors: true,
          headers: {
            ...config.server?.headers,
            'Content-Security-Policy': REPORT_CSP
          }
        };
      }
    },

    async configResolved(resolvedConfig: ResolvedConfig) {
      logger = resolvedConfig.logger;
      projectRoot = resolvedConfig.root;

      try {
        metadata = readMetadataJson(join(resolvedConfig.root, 'package.json'));
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          logger.error(`💥 Could not find metadata file at "${err.path}"`);
        } else if (err instanceof ZodError) {
          logger.error(
            `💥 Found ${err.issues.length} errors while validating metadata`
          );
          for (const issue of err.issues) {
            if (issue.code === 'invalid_type') {
              const { code, expected, path, message } = issue;
              logger.error(
                ` ${message} ${path} - ${code}, expected ${expected}`
              );
            } else {
              const { code, path, message } = issue;
              logger.error(` ${message} ${path} - ${code}`);
            }
          }
        } else {
          logger.error(`💥 Unknown error`, err);
        }
        process.exit(1);
      }

      if (requiresServerConnection) {
        await checkPackageVersions(projectRoot, logger);
        try {
          resolvedAuth = await authenticate();
          if (resolvedAuth.proxyURL) {
            logger?.info(`  Using proxy: ${resolvedAuth.proxyURL}`);
          }
          claims = decodeBearerToken(resolvedAuth.bearerToken);
          if (claims !== null) {
            logger?.info(
              `  Using workspace: ${claims.principal.permission.workspaceName}`
            );
          }
        } catch (err) {
          logger?.error(
            err instanceof HttpError && err.status === 401
              ? '💥 Invalid SAP LeanIX API token'
              : `${err}`
          );
          process.exit(1);
        }
      }
    },

    configureServer(viteDevServer) {
      const { httpServer, config } = viteDevServer;

      if (httpServer === null) {
        return;
      }

      const targetHost = resolvedAuth?.host ?? '';
      const targetOrigin = `https://${targetHost}`;
      const workspaceName = claims?.principal.permission.workspaceName ?? '';

      // Start HTTP relay server with proxy middleware
      // The relay proxies requests from localhost to the LeanIX backend, enabling local development
      // of custom reports within the pathfinder-web shell.
      // The launch URL includes the workspace name in the path (e.g., localhost/{workspaceName}/reporting/dev)
      // so that the remote nginx correctly sets <base href="/{workspaceName}/">.
      // For requests without workspace prefix (e.g., /reporting/...), we prepend the workspace name.
      const proxyAgent = resolvedAuth?.proxyURL
        ? new HttpsProxyAgent(resolvedAuth.proxyURL)
        : undefined;

      const proxyRelay = createProxyServer({
        target: targetOrigin,
        changeOrigin: true,
        secure: true,
        ...(proxyAgent ? { agent: proxyAgent } : {})
      });

      proxyRelay.on('proxyReq', (proxyReq, req) => {
        // Rewrite Origin header: localhost -> LeanIX host
        proxyReq.setHeader('Origin', targetOrigin);

        // Rewrite Referer header: replace localhost prefix with LeanIX host
        const referer = req.headers.referer;
        if (referer) {
          const refererUrl = new URL(referer);
          const newReferer = `${targetOrigin}${refererUrl.pathname}${refererUrl.search}`;
          proxyReq.setHeader('Referer', newReferer);
        }

        // Pathfinder-web on localhost unfortunately sometimes generates URLs without the workspace prefix
        // So we prepend the workspace name to paths that need it
        // Root-level paths like /frontends/, /services/, /favicon, etc. should pass through unchanged
        const originalPath = proxyReq.path;
        const rootPaths = [
          '/frontends/',
          '/services/',
          '/favicon.ico',
          '/lx-frontend-meta.json',
          '/Shibboleth.sso/'
        ];
        const isRootPath = rootPaths.some((p) => originalPath.startsWith(p));
        const hasWorkspacePrefix = originalPath.startsWith(
          `/${workspaceName}/`
        );
        if (!isRootPath && !hasWorkspacePrefix && req.method === 'GET') {
          proxyReq.path = `/${workspaceName}${originalPath}`;
        }
      });

      proxyRelay.on('proxyRes', (proxyRes, req) => {
        // Rewrite CORS headers to allow localhost origin
        const requestOrigin = req.headers.origin;
        if (requestOrigin) {
          proxyRes.headers['access-control-allow-origin'] = requestOrigin;
          proxyRes.headers['access-control-allow-credentials'] = 'true';
        }
      });

      relayServer = createHttpServer(async (req, res) => {
        try {
          await proxyRelay.web(req, res);
        } catch (err) {
          // Transport-level errors (ECONNREFUSED, ECONNRESET, ENOTFOUND) reject here.
          // Handle them so a failed upstream request does not crash the relay server.
          logger?.error(`💥 Proxy relay error: ${err}`);
          if (!res.headersSent) {
            res.statusCode = 502;
            res.end('Proxy relay error');
          }
        }
      });

      // Port 4200 is explicitly listed in backend services' corsAllowlist, which is required so that
      // pathfinder-web can call them directly (absolute URLs bypass the relay proxy).
      relayServer.listen(4200, () => {
        httpServer.once('listening', () => {
          const { name: hostname } = resolveHostname(config.server.host);
          const port = (httpServer.address() as AddressInfo).port;
          viteDevServerUrl = `${config.server.https ? 'https' : 'http'}://${hostname}:${port}`;

          const ws =
            config.server.ws ??
            (typeof config.server.hmr === 'object'
              ? config.server.hmr
              : undefined);
          if (ws !== false) {
            const websocketUrl = new URL(viteDevServerUrl);
            websocketUrl.protocol = `${ws?.protocol ?? (config.server.https ? 'wss' : 'ws')}:`;
            websocketUrl.hostname = ws?.host ?? websocketUrl.hostname;
            websocketUrl.port = String(ws?.clientPort ?? ws?.port ?? port);
            config.server.headers = {
              ...config.server.headers,
              'Content-Security-Policy': REPORT_CSP.replace(
                "connect-src 'self' http: https:",
                `connect-src 'self' http: https: ${websocketUrl.origin}`
              )
            };
          }

          const relayPort = (relayServer!.address() as AddressInfo).port;
          const relayUrl = `http://${hostname}:${relayPort}`;

          launchUrl = getLaunchUrl(
            viteDevServerUrl,
            resolvedAuth!.bearerToken,
            relayUrl,
            metadata?.title
          );

          // Override Vite's resolved URLs BEFORE they are printed
          viteDevServer.resolvedUrls = {
            local: [launchUrl],
            network: []
          };
          viteDevServer.printUrls = () => {
            logger.info(
              `  Your SAP LeanIX Custom Report is running at:\n  ${launchUrl}\n`
            );
          };
        });
      });
    },

    closeWatcher() {
      if (relayServer) {
        relayServer.close();
        relayServer = null;
      }
    },

    // upload to reports service runs in buildStart (before Vite compiles anything)
    // because npmPackBundle packs from source — the compiled dist output is not needed.
    // Exiting here prevents Vite from running the build at all, so the user
    // doesn't see spurious bundle size warnings and timing output after the
    // upload completes.
    async buildStart() {
      if (!shouldUpload) return;

      if (claims === null) {
        throw new Error('Cannot upload: missing access token claims.');
      }

      const bearerToken = resolvedAuth!.bearerToken;
      const { name, version } = metadata;
      const { workspaceName } = claims.principal.permission;
      const host = resolvedAuth!.host;

      try {
        const tarball = await npmPackBundle(projectRoot);
        const bundle = await openAsBlob(tarball);
        logger?.info(
          `Uploading "${name}" v${version} to workspace "${workspaceName}"...`
        );
        logger?.info('Please wait...');
        const { customReportVersionId } = await uploadToWorkspace({
          host,
          bearerToken,
          bundle
        });
        const finalRow = await pollReportState({
          host,
          customReportVersionId,
          bearerToken,
          onUpdate: (state) => logger?.info(`  state: ${state}`)
        });
        if (finalRow.securityScan !== null) {
          printScanTable(logger, finalRow.securityScan);
        }
        logger?.info('');
        logger?.info('Upload complete 🚀');
        logger?.info(
          'Preview and enable the Custom Report in Administration > Advanced Settings > Reports:'
        );
        logger?.info(`https://${host}/${workspaceName}/admin/reports`);
      } catch (err: any) {
        logger?.error('💥 Upload failed.');
        if (err instanceof ReportStateError) {
          if (err.securityScan !== null) {
            printScanTable(logger, err.securityScan);
          }

          if (err.status === 'FAILED' && err.buildLog) {
            const lines = err.buildLog.split('\n');
            logger?.error('Build log:');
            logger?.error(
              '--------------------------------------------------------------------------'
            );
            for (const line of lines) {
              logger?.error(`  ${line}`);
            }
            logger?.error(
              '--------------------------------------------------------------------------'
            );
          }
        }
        logger?.error(`${err}`);
        process.exit(1);
      }
      process.exit(0);
    },

    // Rollup hook: called after all files have been written to disk.
    // Writes lxreport.json alongside the dist output — required by Extension Hub
    async writeBundle(options, _outputBundle) {
      // Guard: output.file mode is not supported (custom reports always use output.dir)
      if (options.dir === undefined) {
        logger?.error('💥 No output directory configured.');
        process.exit(1);
      }
      writeReportMetadata(metadata, options.dir);
    }
  };
  return [lxrPlugin];
}
