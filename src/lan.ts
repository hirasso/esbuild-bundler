import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { styleText } from 'node:util';
import { renderUnicodeCompact } from 'uqr';
import type { BundlerPlugin, DevServerEnv } from './index.ts';

export const reloadPath = '/__bundler/reload';

export type LanAccessOptions = {
  /** plain-http server for `url` (default http://localhost; Herd: http://localhost:60) */
  proxyTarget?: string;
  /** proxy port (default 3000, next free one if taken) */
  port?: number;
  /** host LAN IP for the printed URL (default: detected, wrong inside containers) */
  lanIp?: string;
  /** host port mapped to `port`, for the printed URLs (Docker picks it in DDEV) */
  publicPort?: number;
};

/**
 * Make `url` reachable from other devices on the LAN (phones) in watch mode, via a proxy
 */
export function lanAccess(options: LanAccessOptions = {}): BundlerPlugin {
  return {
    name: 'bundler:lan-access',
    async devServer({ url, addReloadClient }) {
      if (!url) throw new Error('lanAccess() needs `url`');
      const server = await startProxy(url, options, addReloadClient);
      return {
        stop() {
          server.closeAllConnections();
          server.close();
        },
      };
    },
  };
}

/**
 * First non-internal IPv4 address of this machine
 */
function getLanIp() {
  return Object.values(networkInterfaces())
    .flat()
    .find((net) => net?.family === 'IPv4' && !net.internal)?.address;
}

/** content types whose site URLs get rewritten */
const textTypes = /^(text\/|application\/([\w.-]+\+)?(json|javascript|xml))/;

/** about a single connection (browser–proxy, proxy–site): never forwarded */
const hopByHopHeaders = ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function withoutHopByHopHeaders<T extends http.IncomingHttpHeaders>(headers: T): T {
  const result = { ...headers };
  for (const name of hopByHopHeaders) delete result[name];
  return result;
}

/**
 * Listen on `port`, or the next free one
 */
async function listen(server: http.Server, port: number): Promise<number> {
  for (let candidate = port; candidate < port + 20; candidate++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(candidate, () => {
          server.off('error', reject);
          resolve(undefined);
        });
      });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(`No free port in ${port}–${port + 19}`);
}

/**
 * Proxy the site through a plain-http server: site URLs in responses point to the proxy,
 * as the browser addressed it (localhost or LAN IP). Target must be http
 */
async function startProxy(url: string, options: LanAccessOptions, addReloadClient: DevServerEnv['addReloadClient']) {
  const { proxyTarget = 'http://localhost', port = 3000, lanIp, publicPort } = options;
  const site = URL.parse(url);
  if (!site) throw new Error(`Invalid url: ${url}`);
  const target = new URL(proxyTarget);
  /** not followed by a port: keeps the live reload URL (`<host>:<reloadPort>`) intact */
  const siteUrls = new RegExp(`https?:(\\\\?/){2}${RegExp.escape(site.host)}(?![\\w.-]|:\\d)`, 'g');

  const rewrite = (text: string, proxyHost: string) =>
    text.replace(siteUrls, (match) => `http:${match.includes('\\') ? '\\/\\/' : '//'}${proxyHost}`);

  const server = http.createServer((req, res) => {
    if (req.url === reloadPath) return addReloadClient(req, res);
    const proxyHost = req.headers.host ?? `localhost:${port}`;
    /** forms and REST requests check these against the site */
    const headers = { ...withoutHopByHopHeaders(req.headers), host: site.host, 'x-forwarded-proto': site.protocol.slice(0, -1), 'accept-encoding': 'identity' };
    for (const name of ['origin', 'referer'] as const) {
      headers[name] &&= headers[name].replace(`http://${proxyHost}`, site.origin);
    }

    const upstream = http.request(
      { hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers },
      (response) => {
        /** always set on client responses */
        const status = response.statusCode!;
        const headers = withoutHopByHopHeaders(response.headers);
        /** would block inline scripts and the reload client */
        delete headers['content-security-policy'];
        if (headers.location) headers.location = rewrite(headers.location, proxyHost);
        /** the proxy is plain http */
        headers['set-cookie'] &&= headers['set-cookie'].map((cookie) => cookie.replace(/;\s*secure/gi, ''));

        const hasBody = req.method !== 'HEAD' && status !== 204 && status !== 304;
        if (!hasBody || !textTypes.test(headers['content-type'] ?? '')) {
          res.writeHead(status, headers);
          response.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.from(rewrite(Buffer.concat(chunks).toString('utf8'), proxyHost));
          headers['content-length'] = String(body.length);
          res.writeHead(status, headers);
          res.end(body);
        });
      },
    );
    upstream.on('error', (error) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`lanAccess(): ${proxyTarget} not reachable (${error.message})`);
    });
    req.pipe(upstream);
  });

  const activePort = await listen(server, port);
  if (activePort !== port) console.warn(`Port ${port} is taken, using ${activePort}`);
  const shownPort = publicPort ?? activePort;
  const shownLanIp = lanIp || getLanIp();
  const lanUrl = `http://${shownLanIp ?? '<lan-ip>'}:${shownPort}`;
  const qrCode = shownLanIp ? ['', ...renderUnicodeCompact(lanUrl, { border: 1 }).trimEnd().split('\n')] : [];
  console.log(
    [
      '',
      `local  ${styleText('cyan', `http://localhost:${shownPort}`)}`,
      `LAN    ${styleText('cyan', lanUrl)}`,
      ...qrCode,
    ]
      /** like esbuild's build output */
      .map((line) => (line ? `  ${line}` : line))
      .join('\n'),
  );
  return server;
}
