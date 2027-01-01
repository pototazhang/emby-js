/*
 * URL 归一化和外部请求安全边界。
 *
 * 负责服务器地址和外部资源 URL 的协议/地址安全校验。
 * 这是 SSRF 防护边界；不要放宽到非 http/https，也不要绕过内网地址拦截。
 */
  isPrivateOrReservedIpv4(a, b, c, d) {
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 0 && c === 0) return true;
      if (a === 192 && b === 168) return true;
      if (a === 198 && (b === 18 || b === 19)) return true;
      if (a >= 224) return true;
      return false;
  },

  parseIpv6Groups(host) {
      let s = String(host || '').toLowerCase();
      if (!s || s.includes('%')) return null;
      const lastColon = s.lastIndexOf(':');
      if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
          const v4 = s.slice(lastColon + 1).split('.');
          if (v4.length !== 4) return null;
          const octets = v4.map((n) => (/^\d{1,3}$/.test(n) ? Number(n) : -1));
          if (octets.some((n) => n < 0 || n > 255)) return null;
          const hi = ((octets[0] << 8) | octets[1]).toString(16);
          const lo = ((octets[2] << 8) | octets[3]).toString(16);
          s = s.slice(0, lastColon + 1) + hi + ':' + lo;
      }
      const halves = s.split('::');
      if (halves.length > 2) return null;
      const left = halves[0] ? halves[0].split(':') : [];
      const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
      const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
      if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
      const rawGroups = halves.length === 2
          ? [...left, ...new Array(missing).fill('0'), ...right]
          : left;
      if (rawGroups.length !== 8) return null;
      const groups = [];
      for (const g of rawGroups) {
          if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
          groups.push(parseInt(g, 16));
      }
      return groups;
  },

  isBlockedHostname(hostname) {
      const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
      if (!host || host.includes('%')) return true;
      if (
          host === 'localhost' ||
          host.endsWith('.localhost') ||
          host.endsWith('.local') ||
          host.endsWith('.internal') ||
          host === 'metadata.google.internal' ||
          host === 'metadata' ||
          host === 'instance-data'
      ) {
          return true;
      }
      const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
      if (v4Match) {
          const octets = v4Match.slice(1).map(Number);
          if (octets.some((n) => n < 0 || n > 255)) return true;
          return this.isPrivateOrReservedIpv4(octets[0], octets[1], octets[2], octets[3]);
      }
      if (host.includes(':')) {
          const g = this.parseIpv6Groups(host);
          if (!g) return true;
          const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
          const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
          // Unspecified (::), loopback (::1), IPv4-compatible (::/96)
          if (allZeroPrefix6) return true;
          // IPv4-mapped (::ffff:0:0/96) and NAT64 well-known prefix (64:ff9b::/96)
          if (
              (allZeroPrefix5 && g[5] === 0xffff) ||
              (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0)
          ) {
              const a = (g[6] >> 8) & 0xff;
              const b = g[6] & 0xff;
              const c = (g[7] >> 8) & 0xff;
              const d = g[7] & 0xff;
              return this.isPrivateOrReservedIpv4(a, b, c, d);
          }
          // 6to4 (2002::/16) embedded IPv4
          if (g[0] === 0x2002) {
              const a = (g[1] >> 8) & 0xff;
              const b = g[1] & 0xff;
              const c = (g[2] >> 8) & 0xff;
              const d = g[2] & 0xff;
              return this.isPrivateOrReservedIpv4(a, b, c, d);
          }
          // ULA (fc00::/7), link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8)
          if ((g[0] & 0xfe00) === 0xfc00) return true;
          if ((g[0] & 0xffc0) === 0xfe80) return true;
          if ((g[0] & 0xffc0) === 0xfec0) return true;
          if ((g[0] & 0xff00) === 0xff00) return true;
          // Documentation (2001:db8::/32)
          if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
          return false;
      }
      return false;
  },

  normalizeServerUrl(value) {
      if (!value || typeof value !== 'string') return null;
      let input = value.trim();
      if (!/^https?:\/\//i.test(input)) input = 'https://' + input;
      return this.parsePublicHttpUrl(input);
  },

  parsePublicHttpUrl(value) {
      try {
          const parsed = new URL(value);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
          if (parsed.username || parsed.password) return null;
          if (this.isBlockedHostname(parsed.hostname)) return null;
          parsed.hash = ''; return parsed;
      } catch(e) { return null; }
  },

  async fetchPublicHttp(initialUrl, init = {}, maxRedirects = 3) {
      const redirectStatuses = new Set([301, 302, 303, 307, 308]);
      let current = initialUrl instanceof URL ? initialUrl : this.parsePublicHttpUrl(initialUrl);
      if (!current) return null;
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
          const res = await fetch(current.toString(), { ...init, redirect: 'manual' });
          if (redirectStatuses.has(res.status)) {
              const loc = res.headers.get('location');
              if (!loc || hop === maxRedirects) return null;
              let nextUrl = null;
              try {
                  nextUrl = this.parsePublicHttpUrl(new URL(loc, current.toString()).toString());
              } catch (e) {
                  return null;
              }
              if (!nextUrl) return null;
              current = nextUrl;
              continue;
          }
          return res;
      }
      return null;
  },
