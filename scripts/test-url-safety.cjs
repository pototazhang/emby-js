#!/usr/bin/env node
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'emby.js'), 'utf8');
const cjsSource = source.replace(/\bexport\s+default\s*\{/, 'const __worker = {') + '\nmodule.exports = __worker;\n';

const sandbox = {
  module: { exports: {} },
  exports: {},
  URL,
  Headers,
  Response,
  Request,
  fetch: global.fetch,
  console,
  setTimeout,
  clearTimeout,
};
vm.runInNewContext(cjsSource, sandbox, { filename: 'emby.js' });
const worker = sandbox.module.exports;

const blockedUrls = [
  'http://127.0.0.1:8787/app-icon.svg',
  'http://[::1]:8787/app-icon.svg',
  'http://[0:0:0:0:0:0:0:1]:8787/app-icon.svg',
  'http://[::]:8787/app-icon.svg',
  'http://[::ffff:127.0.0.1]:8787/app-icon.svg',
  'http://[::ffff:7f00:1]:8787/app-icon.svg',
  'http://[::ffff:169.254.169.254]/latest/meta-data/',
  'http://[::ffff:10.0.0.1]/admin',
  'http://[::ffff:192.168.1.1]/',
  'http://[::ffff:172.16.0.1]/',
  'http://[64:ff9b::127.0.0.1]/',
  'http://[2002:7f00:0001::]/',
  'http://[fc00::1]/',
  'http://[fd12:3456:789a::1]/',
  'http://[fe80::1]/',
  'http://[ff02::1]/',
  'http://0.0.0.0/',
  'http://0.1.2.3/',
  'http://100.64.0.1/',
  'http://169.254.169.254/latest/meta-data/',
  'http://2130706433/',
  'http://0x7f000001/',
  'http://localhost./',
  'http://foo.localhost/',
  'http://service.internal/',
  'http://printer.local/',
  'http://metadata.google.internal/',
  'http://user:pass@example.com/icon.png',
  'file:///etc/passwd',
  'gopher://127.0.0.1:6379/',
];

for (const u of blockedUrls) {
  assert.strictEqual(
    worker.parsePublicHttpUrl(u),
    null,
    `Expected parsePublicHttpUrl(${JSON.stringify(u)}) to return null`
  );
}

const allowedUrls = [
  'https://example.com/icon.png',
  'http://1.1.1.1/logo.svg',
  'https://[2606:4700:4700::1111]/icon.png',
  'https://[::ffff:1.1.1.1]/icon.png',
  'https://emby.media:8920/web/index.html',
];

for (const u of allowedUrls) {
  const parsed = worker.parsePublicHttpUrl(u);
  assert.ok(parsed instanceof URL, `Expected parsePublicHttpUrl(${JSON.stringify(u)}) to succeed`);
}

// Verify fetchPublicHttp blocks redirects to internal/loopback targets and allows public redirects.
(async () => {
  const calls = [];
  sandbox.fetch = async (url, opts) => {
    calls.push({ url, redirect: opts && opts.redirect });
    if (url === 'https://public.example/redirect-internal') {
      return new Response('', { status: 302, headers: { location: 'http://[::ffff:127.0.0.1]:8787/app-icon.svg' } });
    }
    if (url === 'https://public.example/redirect-public') {
      return new Response('', { status: 302, headers: { location: 'https://cdn.example/icon.svg' } });
    }
    if (url === 'https://cdn.example/icon.svg') {
      return new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    }
    if (url === 'https://cdn.example/cached.svg') {
      return new Response(null, { status: 304 });
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  const blockedRedirect = await worker.fetchPublicHttp('https://public.example/redirect-internal');
  assert.strictEqual(blockedRedirect, null, 'Redirect to IPv4-mapped loopback must be blocked');
  assert.strictEqual(calls[0].redirect, 'manual');

  const okRedirect = await worker.fetchPublicHttp('https://public.example/redirect-public');
  assert.ok(okRedirect && okRedirect.status === 200, 'Redirect to public HTTPS URL must succeed');

  const notModified = await worker.fetchPublicHttp('https://cdn.example/cached.svg');
  assert.ok(notModified && notModified.status === 304, '304 Not Modified must pass through without redirect rejection');

  console.log(`PASS: ${blockedUrls.length} blocked SSRF vectors, ${allowedUrls.length} allowed public URLs, 3 redirect/304 policy tests`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
