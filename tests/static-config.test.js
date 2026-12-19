import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const read = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const PAGES = ['index.html', ...readdirSync('public').filter(name => name.endsWith('.html')).map(name => `public/${name}`)];

describe('production configuration', () => {
  test('Netlify uses a frozen lockfile and does not cache sw.js as an immutable asset', () => {
    const config = readFileSync('netlify.toml', 'utf8');
    expect(config).toContain('bun install --frozen-lockfile');
    expect(config).toContain('for = "/sw.js"');
    expect(config).toContain('for = "/assets/*.js"');
    expect(config).not.toContain('for = "/*.js"');
  });

  test('static buttons declare their type', () => {
    const html = readFileSync('index.html', 'utf8');
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.filter(button => !/\btype=/.test(button))).toEqual([]);
  });

  test('service worker cache version is explicitly bumped', () => {
    const sw = readFileSync('public/sw.js', 'utf8');
    expect(sw).toContain("const CACHE_NAME = '0node-v7'");
  });

  test('the service worker never caches the API', () => {
    expect(read('public/sw.js')).toMatch(/pathname\.startsWith\('\/api\/'\)\) return;/);
  });

  test('staking minimum and rent are read from the active RPC', () => {
    const staking = readFileSync('src/modules/staking.js', 'utf8');
    expect(staking).toContain('rpc.getStakeMinimumDelegation().send()');
    expect(staking).toContain('rpc.getMinimumBalanceForRentExemption(STAKE_ACCOUNT_SPACE).send()');
    expect(staking).not.toContain('const MIN_STAKE =');
  });

  test('every RPC client goes through the Retry-After guard', () => {
    const staking = read('src/modules/staking.js');
    expect(staking.match(/createSolanaRpc\w*\(/g)).toEqual(['createSolanaRpcFromTransport(']);
    expect(staking.match(/createDefaultRpcTransport\(/g)).toHaveLength(1);
    expect(staking).toContain('restingTransport(url, createDefaultRpcTransport({ url }), endpointRests)');
  });

  test('nothing is requested past the Retry-After guard', () => {
    const files = ['src/main.js', 'public/theme.js', ...['src/modules', 'netlify/lib', 'netlify/functions'].flatMap(dir => readdirSync(dir).map(name => `${dir}/${name}`))];
    const bare = files.filter(file => /(?<![\w.])fetch\(|XMLHttpRequest|sendBeacon|new (?:WebSocket|EventSource)\b/.test(read(file).replace(/^\s*\/\/.*$/gm, '')));
    expect(files.length).toBeGreaterThan(12);
    expect(bare).toEqual(['src/modules/rests.js']);
  });

  test('getProgramAccounts never relies on jsonParsed output', () => {
    // The free indexed RPCs answer getProgramAccounts with raw base64 only.
    const staking = readFileSync('src/modules/staking.js', 'utf8');
    const calls = staking.split('.getProgramAccounts(').slice(1);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.slice(0, 160)).not.toContain('jsonParsed');
  });

  test('unknown paths get a real 404 page instead of a soft-404 home page', () => {
    const config = readFileSync('netlify.toml', 'utf8');
    expect(config).not.toMatch(/from = "\/\*"\s+to = "\/index\.html"/);
    expect(readFileSync('public/404.html', 'utf8')).toContain('<meta name="robots" content="noindex">');
    expect(config).toMatch(/from = "\/security\.txt"\s+to = "\/\.well-known\/security\.txt"\s+status = 301/);
  });

  test('sitemap lists real pages only', () => {
    const urls = readFileSync('public/sitemap.xml', 'utf8').match(/<loc>[^<]+<\/loc>/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter(url => url.includes('#'))).toEqual([]);
  });

  test('every inline script is allowed by its CSP hash and nothing else is', () => {
    const csp = read('netlify.toml').match(/Content-Security-Policy = "([^"]+)"/)[1];
    const scriptSrc = csp.split(';').map(part => part.trim()).find(part => part.startsWith('script-src'));
    expect(scriptSrc).not.toMatch(/unsafe-|https?:|data:|\*/);
    const hashes = PAGES.flatMap(page => [...read(page).matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)])
      .map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
    expect(new Set(scriptSrc.match(/'sha256-[^']+'/g))).toEqual(new Set(hashes));
  });

  test('pages load nothing from other origins and have no inline handlers', () => {
    for (const page of PAGES) {
      const html = read(page);
      expect(html).not.toMatch(/<(?:script|img|iframe|source)\b[^>]*\bsrc=["'](?:https?:)?\/\//);
      expect(html).not.toMatch(/<link\b(?=[^>]*rel="(?:stylesheet|preload|icon|manifest)")[^>]*href=["'](?:https?:)?\/\//);
      expect(html).not.toMatch(/<[^>]+\son[a-z]+=/i);
      for (const [link] of html.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) expect(link).toContain('noopener');
    }
  });

  test('every page sets the theme before its styles and keeps the switch', () => {
    for (const page of PAGES) {
      const html = read(page);
      expect(html.indexOf('<script src="/theme.js">')).toBeGreaterThan(html.indexOf('name="theme-color"'));
      expect(html.indexOf('rel="stylesheet"')).toBeGreaterThan(html.indexOf('/theme.js'));
      expect(html).toContain('id="theme-btn"');
    }
  });

  test('files precached by the service worker exist', () => {
    const assets = read('public/sw.js').match(/STATIC_ASSETS = \[([^\]]+)\]/)[1].match(/'\/[^']+'/g).map(item => item.slice(1, -1));
    expect(assets.length).toBeGreaterThan(3);
    expect(assets.filter(asset => !existsSync(`public${asset.split('?')[0]}`))).toEqual([]);
  });

  test('every page asks for the same version of the logo', () => {
    // sw.js answers from its cache first: an unversioned logo stays old for returning visitors.
    const files = [...PAGES, 'public/sw.js', 'public/manifest.json', 'src/modules/staking.js'];
    const links = files.flatMap(file => read(file).match(/\/logo(?:-app)?\.(?:svg|png|ico)[^"'\s)]*/g) ?? []);
    expect(links.length).toBeGreaterThan(20);
    expect(new Set(links.map(link => link.split('?')[1]))).toEqual(new Set(['v=2']));
    expect(existsSync('public/logo.png')).toBe(true); // the address published on-chain
  });

  test('every storage key is disclosed in the privacy notice', () => {
    const code = ['public/theme.js', ...readdirSync('src/modules').map(name => `src/modules/${name}`)].map(read).join('\n');
    const keys = new Set(code.match(/(?<=')0node[-_][a-z_-]+(?=')/g));
    expect(keys.size).toBeGreaterThan(4);
    const notice = read('public/privacy.html');
    expect([...keys].filter(key => !notice.includes(`<code>${key}</code>`))).toEqual([]);
  });

  test('ids used by the modules exist in the page', () => {
    const html = read('index.html');
    const dynamic = new Set(['retry-stakes', 'retry-empty-stakes', 'stake-modal-overlay', 'split-amount-input', 'split-confirm-btn', 'split-hint', 'split-max-btn', 'validator-list', 'validator-search-input']);
    const code = readdirSync('src/modules').map(name => read(`src/modules/${name}`)).join('\n');
    const ids = new Set([...code.matchAll(/(?:\$|getElementById)\('([a-z-]+)'\)|(?:elId|hostId): '([a-z-]+)'/g)].map(match => match[1] ?? match[2]));
    expect(ids.size).toBeGreaterThan(20);
    expect([...ids].filter(id => !dynamic.has(id) && !html.includes(`id="${id}"`))).toEqual([]);
  });

  test('CI and Netlify pin the same Bun version', () => {
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8').match(/bun-version: ([\d.]+)/)?.[1];
    const netlify = readFileSync('netlify.toml', 'utf8').match(/BUN_VERSION = "([\d.]+)"/)?.[1];
    expect(ci).toBeTruthy();
    expect(ci).toBe(netlify);
  });

  test('mainnet RPC list has an indexed endpoint and no browser-blocked provider', () => {
    const staking = readFileSync('src/modules/staking.js', 'utf8');
    expect(staking).toMatch(/indexedEndpoints: \[\s*'https:\/\//);
    // api.mainnet-beta.solana.com answers 403 to every browser Origin.
    expect(staking).not.toContain("'https://api.mainnet-beta.solana.com'");
  });
});
