/**
 * A proxy that needs a login. The real half needs Linux, where Chrome takes the proxy from the environment; elsewhere
 * it is skipped.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ChromeLauncher, findChrome } from '../src/chrome/launcher.js';
import { proxyAuthorityArgs, proxyLogins } from '../src/chrome/proxy-login.js';
import { ManagedTab } from '../src/chrome/tab.js';

describe('the proxy in the environment', () => {
  it('has a login only when its address holds one', () => {
    expect(proxyLogins({ HTTPS_PROXY: 'http://a%40b:p%3Aw@proxy.test:8080' })).toEqual([
      { origin: 'http://proxy.test:8080', username: 'a@b', password: 'p:w' },
    ]);
    for (const HTTPS_PROXY of [undefined, '', 'http://proxy.test:8080', 'proxy.test'])
      expect(proxyLogins({ HTTPS_PROXY })).toEqual([]);
    expect(proxyAuthorityArgs({})).toEqual([]);
  });
});

describe.runIf(process.platform === 'linux' && findChrome().path)('a real Chrome', () => {
  const before = process.env['HTTP_PROXY'];
  afterEach(() => {
    if (before === undefined) delete process.env['HTTP_PROXY'];
    else process.env['HTTP_PROXY'] = before;
  });

  it('logs in to the proxy, and never to a site that asks for a password', async () => {
    const login = `Basic ${Buffer.from('user:made-up').toString('base64')}`;
    const sites: { url: string | undefined; authorization: string | undefined }[] = [];
    const proxy = http.createServer((request, response) => {
      if (request.headers['proxy-authorization'] !== login) {
        response.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"' }).end();
        return;
      }
      sites.push({ url: request.url, authorization: request.headers.authorization });
      if (request.url === 'http://asks.test/')
        response.writeHead(401, { 'www-authenticate': 'Basic realm="site"' }).end('no');
      else response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Open</title>');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const open = async (url: string, value: string): Promise<string> => {
      process.env['HTTP_PROXY'] = value;
      const launcher = new ChromeLauncher();
      try {
        const tab = await ManagedTab.open(launcher, 'visitor');
        await tab.act({ kind: 'navigate', url });
        return (await tab.snapshot()).title;
      } finally {
        await launcher.closeAll();
      }
    };
    try {
      expect(await open('http://site.test/', `http://user:made-up@${address}`)).toBe('Open');
      await open('http://asks.test/', `http://user:made-up@${address}`);
      expect(sites.map((one) => one.url)).toContain('http://asks.test/');
      expect(sites.filter((one) => one.authorization)).toEqual([]);
      sites.length = 0;
      await open('http://site.test/', `http://user:wrong@${address}`);
      await open('http://site.test/', `http://${address}`);
      expect(sites).toEqual([]);
    } finally {
      proxy.close();
    }
  }, 90_000);
});
