import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { createProxyServer } from 'httpxy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { Logger } from 'vite';

export const LOCAL_REPORT_PATH = '/local-report/';
export const LOCAL_REPORT_HOST = 'sandbox.localhost';

function reportRequestAllowed(req: IncomingMessage): boolean {
  try {
    const target = new URL(`http://${req.headers.host}`);
    if (
      target.hostname !== 'localhost' &&
      target.hostname !== LOCAL_REPORT_HOST
    )
      return false;
    if (target.username || target.password) return false;
    return !req.headers.origin || req.headers.origin === target.origin;
  } catch {
    return false;
  }
}

export function createReportRelay({
  targetOrigin,
  workspaceName,
  proxyURL,
  reportServer,
  logger
}: {
  targetOrigin: string;
  workspaceName: string;
  proxyURL?: string;
  reportServer: Pick<Server, 'address'>;
  logger: Pick<Logger, 'error'>;
}): Server {
  const backend = createProxyServer({
    target: targetOrigin,
    changeOrigin: true,
    secure: true,
    ...(proxyURL ? { agent: new HttpsProxyAgent(proxyURL) } : {})
  });
  const report = createProxyServer({ changeOrigin: true });

  backend.on('proxyReq', (proxyReq, req) => {
    proxyReq.setHeader('Origin', targetOrigin);
    const referer = req.headers.referer;
    if (referer) {
      const url = new URL(referer);
      proxyReq.setHeader(
        'Referer',
        `${targetOrigin}${url.pathname}${url.search}`
      );
    }
    const originalPath = proxyReq.path;
    const rootPaths = [
      '/frontends/',
      '/services/',
      '/favicon.ico',
      '/lx-frontend-meta.json',
      '/Shibboleth.sso/'
    ];
    if (
      !rootPaths.some((path) => originalPath.startsWith(path)) &&
      !originalPath.startsWith(`/${workspaceName}/`) &&
      req.method === 'GET'
    ) {
      proxyReq.path = `/${workspaceName}${originalPath}`;
    }
  });
  backend.on('proxyRes', (proxyRes, req) => {
    if (req.headers.origin) {
      proxyRes.headers['access-control-allow-origin'] = req.headers.origin;
      proxyRes.headers['access-control-allow-credentials'] = 'true';
    }
  });

  const reportTarget = () => {
    const address = reportServer.address();
    return address && typeof address !== 'string'
      ? `http://localhost:${address.port}`
      : null;
  };

  const relay = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith(LOCAL_REPORT_PATH)) {
        if (!reportRequestAllowed(req)) {
          res.writeHead(403).end('Report origin is not allowed');
          return;
        }
        const target = reportTarget();
        if (!target) {
          res.writeHead(503).end('Report dev server is not ready');
          return;
        }
        await report.web(req, res, { target });
      } else if (
        new URL(`http://${req.headers.host}`).hostname === LOCAL_REPORT_HOST
      ) {
        res.writeHead(403).end('The report sandbox only serves report assets');
      } else {
        await backend.web(req, res);
      }
    } catch (error) {
      logger.error(`💥 Proxy relay error: ${error}`);
      if (!res.headersSent) res.writeHead(502).end('Proxy relay error');
      else res.end();
    }
  });

  relay.on('upgrade', (req, socket, head) => {
    const target = reportTarget();
    if (
      !req.url?.startsWith(LOCAL_REPORT_PATH) ||
      !reportRequestAllowed(req) ||
      !target
    ) {
      socket.destroy();
      return;
    }
    report
      .ws(req, socket as Socket, { target }, head)
      .catch((error: unknown) => {
        logger.error(`💥 Report HMR proxy error: ${error}`);
        socket.destroy();
      });
  });
  return relay;
}
