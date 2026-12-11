// @ts-check

import { networkInterfaces } from 'node:os';
import { styleText } from 'node:util';
import { importPeer } from './peer.js';

/**
 * @typedef {object} BrowserSyncOptions
 * @property {string} [proxyTarget] plain-http server for `url` (default http://localhost; Herd: http://localhost:60)
 * @property {number} [port] Browsersync port (default 3000, next free one if taken)
 * @property {string} [lanIp] host LAN IP for the phone URL (default: detected, wrong inside containers)
 * @property {number} [publicPort] host port mapped to `port`, for the printed URLs (Docker picks it in DDEV)
 */

/**
 * First non-internal IPv4 address of this machine
 */
function getLanIp() {
  return Object.values(networkInterfaces())
    .flat()
    .find((net) => net?.family === 'IPv4' && !net.internal)?.address;
}

/**
 * Proxy `url` with Browsersync in watch mode, reachable on localhost and the LAN (phones)
 * Replaces the live reload banner: Browsersync injects its own client
 * @param {BrowserSyncOptions} [options]
 * @returns {import('./index.js').BundlerPlugin}
 */
export function browserSync(options = {}) {
  return {
    name: 'bundler:browser-sync',
    async devServer({ url }) {
      if (!url) throw new Error('browserSync() needs `url`');
      const bs = await startBrowserSync(url, options);
      return {
        reload: (cssFiles) => (cssFiles ? bs.reload(cssFiles) : bs.reload()),
        stop: () => bs.exit(),
      };
    },
  };
}

/**
 * Start a Browsersync proxy for the site URL
 * Target must be http: Browsersync serves https (self-signed) for https targets
 * @param {string} url
 * @param {BrowserSyncOptions} options
 */
async function startBrowserSync(url, { proxyTarget = 'http://localhost', port = 3000, lanIp, publicPort }) {
  const host = URL.parse(url)?.host;
  if (!host) throw new Error(`Invalid url: ${url}`);

  const packages = ['browser-sync', 'uqr'];
  /** @type {typeof import('browser-sync')} */
  const browserSync = (await importPeer('browser-sync', 'browserSync()', packages)).default;
  /** @type {typeof import('uqr')} */
  const { renderUnicodeCompact } = await importPeer('uqr', 'browserSync()', packages);
  const siteUrls = new RegExp(`https?:(\\\\?/){2}${host.replaceAll('.', '\\.')}`, 'g');

  /**
   * Point site URLs to the proxy, as the browser addressed it (localhost or LAN IP)
   * @param {string} text
   * @param {import('node:http').IncomingMessage} req
   */
  const rewriteUrls = (text, req) =>
    text.replace(siteUrls, (match) => {
      const slashes = match.includes('\\') ? '\\/\\/' : '//';
      return `http:${slashes}${req.headers.host ?? `localhost:${port}`}`;
    });

  const bs = browserSync.create();
  await new Promise((resolve) =>
    bs.init(
      {
        proxy: {
          target: proxyTarget,
          // @ts-expect-error @types/browser-sync: runtime also accepts a plain headers object
          reqHeaders: { host, 'x-forwarded-proto': 'https' },
          proxyRes: [
            /** @param {import('node:http').IncomingMessage} res @param {import('node:http').IncomingMessage} req */
            // @ts-expect-error @types/browser-sync: runtime args are (proxyRes, req, res)
            (res, req) => {
              if (res.headers.location) res.headers.location = rewriteUrls(res.headers.location, req);
              /** proxy is plain http */
              const cookies = res.headers['set-cookie'];
              if (cookies) res.headers['set-cookie'] = cookies.map((c) => c.replace(/;\s*secure/i, ''));
              /** a CSP would block the injected Browsersync client */
              delete res.headers['content-security-policy'];
            },
          ],
        },
        rewriteRules: [
          { match: siteUrls, fn: (req, _res, match) => rewriteUrls(match, req) },
          { match: /<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, replace: '' },
        ],
        port,
        /** proxy mode connects to `location.hostname:<port>`, wrong behind Docker's port mapping; the domain lands in a JS string literal */
        socket: { domain: "' + location.origin + '" },
        ui: false,
        open: false,
        notify: false,
        ghostMode: false,
        logLevel: 'silent',
      },
      resolve,
    ),
  );
  /** Browsersync silently picks the next free port if taken */
  const activePort = Number(bs.getOption('port'));
  if (activePort !== port) console.warn(`Port ${port} is taken, using ${activePort}`);
  const shownPort = publicPort ?? activePort;
  const shownLanIp = lanIp || getLanIp();
  const lanUrl = `http://${shownLanIp ?? '<lan-ip>'}:${shownPort}`;
  console.log(
    [
      '',
      styleText(['bold', 'cyan'], host),
      `  local  ${styleText('cyan', `http://localhost:${shownPort}`)}`,
      `  LAN    ${styleText('cyan', lanUrl)}`,
    ].join('\n'),
  );
  if (shownLanIp) console.log(renderUnicodeCompact(lanUrl, { border: 1 }));
  return bs;
}
