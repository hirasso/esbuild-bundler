// @ts-check

import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { styleText } from 'node:util';
import { renderUnicodeCompact } from 'uqr';

export const reloadPath = '/__bundler/reload';

/**
 * @typedef {object} LanAccessOptions
 * @property {string} [proxyTarget] plain-http server for `url` (default http://localhost; Herd: http://localhost:60)
 * @property {number} [port] proxy port (default 3000, next free one if taken)
 * @property {string} [lanIp] host LAN IP for the printed URL (default: detected, wrong inside containers)
 * @property {number} [publicPort] host port mapped to `port`, for the printed URLs (Docker picks it in DDEV)
 */

/**
 * Make `url` reachable from other devices on the LAN (phones) in watch mode, via a proxy
 * @param {LanAccessOptions} [options]
 * @returns {import('./index.js').BundlerPlugin}
 */
export function lanAccess(options = {}) {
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

/**
 * Listen on `port`, or the next free one
 * @param {http.Server} server
 * @param {number} port
 * @returns {Promise<number>}
 */
async function listen(server, port) {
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
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(`No free port in ${port}–${port + 19}`);
}

/**
 * Proxy the site through a plain-http server: site URLs in responses point to the proxy,
 * as the browser addressed it (localhost or LAN IP). Target must be http
 * @param {string} url
 * @param {LanAccessOptions} options
 * @param {(req: http.IncomingMessage, res: http.ServerResponse) => void} addReloadClient
 */
async function startProxy(url, options, addReloadClient) {
  const { proxyTarget = 'http://localhost', port = 3000, lanIp, publicPort } = options;
  const site = URL.parse(url);
  if (!site) throw new Error(`Invalid url: ${url}`);
  const target = new URL(proxyTarget);
  /** not followed by a port: keeps the live reload URL (`<host>:<reloadPort>`) intact */
  const siteUrls = new RegExp(`https?:(\\\\?/){2}${RegExp.escape(site.host)}(?![\\w.-]|:\\d)`, 'g');

  /**
   * @param {string} text
   * @param {string} proxyHost
   */
  const rewrite = (text, proxyHost) =>
    text.replace(siteUrls, (match) => `http:${match.includes('\\') ? '\\/\\/' : '//'}${proxyHost}`);

  const server = http.createServer((req, res) => {
    if (req.url === reloadPath) return addReloadClient(req, res);
    const proxyHost = req.headers.host ?? `localhost:${port}`;
    /** forms and REST requests check these against the site */
    const headers = { ...req.headers, host: site.host, 'x-forwarded-proto': 'https', 'accept-encoding': 'identity' };
    for (const name of /** @type {const} */ (['origin', 'referer'])) {
      headers[name] &&= headers[name].replace(`http://${proxyHost}`, site.origin);
    }

    const upstream = http.request(
      { hostname: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers },
      (response) => {
        const status = response.statusCode ?? 502;
        const headers = { ...response.headers };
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
        /** @type {Buffer[]} */
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const body = Buffer.from(rewrite(Buffer.concat(chunks).toString('utf8'), proxyHost));
          delete headers['transfer-encoding'];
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
  console.log(
    [
      '',
      styleText(['bold', 'cyan'], site.host),
      `  local  ${styleText('cyan', `http://localhost:${shownPort}`)}`,
      `  LAN    ${styleText('cyan', lanUrl)}`,
    ].join('\n'),
  );
  if (shownLanIp) console.log(renderUnicodeCompact(lanUrl, { border: 1 }));
  return server;
}
