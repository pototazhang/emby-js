/*
 * Worker HTTP 路由和定时任务入口。
 *
 * 负责 `fetch()` 路由分发和 `scheduled()` 定时探测入口。
 * 新增 API 时优先在这里注册路由；管理接口必须确认是否需要 `requireAdmin()`。
 */
  async fetch(request, env) {
    const url = new URL(request.url);
    const publicShareHost = this.isPublicShareHost(request, env);
    if (publicShareHost && !this.isAllowedPublicSharePath(url.pathname)) {
      return new Response('Not Found', { status: 404 });
    }

    if (url.pathname === '/manifest.webmanifest') {
      return this.json({
          name: 'Emby 服务器探针',
          short_name: 'Emby 探针',
          start_url: '/',
          scope: '/',
          display: 'standalone',
          background_color: '#dce8fb',
          theme_color: '#dce8fb',
          icons: [
              { src: '/app-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }
          ]
      });
    }

    if (url.pathname === '/app-icon.svg') {
      return new Response(this.APP_ICON_SVG, {
          headers: {
              'Content-Type': 'image/svg+xml;charset=utf-8',
              'Cache-Control': 'public, max-age=604800'
          }
      });
    }

    if (url.pathname === '/public') {
      return new Response('Link required', { status: 404, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
    }

    if (request.method === 'GET' && /^\/public\/[a-f0-9]{24}$/i.test(url.pathname)) {
      if (this.shouldBlockPublicShareAccess(request)) {
        return new Response('海外敏感内容，大陆ip禁止访问', { status: 403, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
      }
      const token = url.pathname.split('/').pop();
      const tokenRecord = await this.getPublicShareToken(env, token);
      if (!tokenRecord || (Number(tokenRecord.expiresAt) > 0 && Number(tokenRecord.expiresAt) <= Date.now())) return new Response('Link expired', { status: 410, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
      await this.recordPublicShareView(env, token, tokenRecord, request);
      const config = await this.loadConfig(env);
      const ownerProfile = tokenRecord.telegramProfile || null;
      const publicPageState = {
          ownerProfile,
          hideCounts: Boolean(tokenRecord.hideCounts)
      };
      return new Response(this.buildPublicPage(config, publicPageState), {
          headers: {
              'Content-Type': 'text/html;charset=utf-8',
              'Cache-Control': 'no-store'
          }
      });
    }

    if (url.pathname === '/api/public/share-token' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;
      const body = await request.json().catch(() => ({}));
      const lifetime = body.lifetime === 'forever' ? 'forever' : 'hour';
      const token = this.generatePublicShareToken();
      const expiresAt = lifetime === 'forever' ? 0 : Date.now() + (60 * 60 * 1000);
      const config = await this.loadConfig(env);
      const profile = body.includeTelegramProfile ? await this.readTelegramChatProfile(env, config) : null;
      await this.storePublicShareToken(env, token, expiresAt, {
          origin: url.origin || '',
          telegramProfile: profile,
          hideCounts: Boolean(body.hideCounts)
      });
      const baseUrl = url.origin || '';
      const publicUrl = baseUrl.replace(/\/$/, '') + '/public/' + token;
      return this.json({ ok: true, token, url: publicUrl, expiresAt });
    }

    const publicTokenApiMatch = url.pathname.match(/^\/api\/public\/share-token\/([a-f0-9]{24})$/i);
    if (publicTokenApiMatch && request.method === 'DELETE') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;
      await this.deletePublicShareToken(env, publicTokenApiMatch[1]);
      return this.json({ ok: true });
    }

    if (url.pathname === '/api/public/share-stats' && request.method === 'GET') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;
      return this.json({ ok: true, items: await this.listPublicShareStats(env, url.origin || '') });
    }

    if (url.pathname === '/api/card/share-token' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;
      const body = await request.json().catch(() => ({}));
      const serverId = String(body.serverId || '');
      const config = await this.loadConfig(env);
      const clean = this.sanitizeConfig(config);
      const server = clean.servers.find((item) => String(item.id) === serverId);
      if (!server) return this.json({ ok: false, error: 'Server not found' }, 404);
      const token = this.generatePublicShareToken();
      const expiresAt = Date.now() + (60 * 60 * 1000);
      await this.storeCardShareToken(env, token, { expiresAt, serverId });
      const baseUrl = url.origin || '';
      const cardUrl = baseUrl.replace(/\/$/, '') + '/card/' + token + '.svg';
      return this.json({ ok: true, token, url: cardUrl, expiresAt });
    }

    const cardMatch = url.pathname.match(/^\/card\/([a-f0-9]{24})\.svg$/i);
    if (cardMatch && request.method === 'GET') {
      const tokenRecord = await this.getCardShareToken(env, cardMatch[1]);
      if (!tokenRecord || tokenRecord.expiresAt <= Date.now()) return new Response('Link expired', { status: 410, headers: { 'Content-Type': 'text/plain;charset=utf-8' } });
      const config = await this.loadConfig(env);
      const clean = this.sanitizeConfig(config);
      const server = clean.servers.find((item) => String(item.id) === String(tokenRecord.serverId));
      if (!server) return new Response('Not Found', { status: 404 });
      return new Response(new Blob([this.buildServerCardSvg(server, clean)], { type: 'image/svg+xml;charset=utf-8' }), {
          headers: {
              'Content-Type': 'image/svg+xml;charset=utf-8',
              'Cache-Control': 'no-store'
          }
      });
    }

    if (url.pathname === '/api/config') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      try {
          if (request.method === 'GET') {
              const config = await this.loadConfig(env);
              return this.json({ ...config, notifyEnabled: this.isTelegramEnabled(env, config), telegram: this.getTelegramConfig(env, config), logging: config.logging || { enabled: false }, publicShareBaseUrl: this.getPublicShareBaseUrl(env), publicShareWildcardDomain: this.getPublicShareWildcardDomain(env) });
          }
          if (request.method === 'POST') {
              const nextConfig = await request.json();
              const cleanConfig = this.sanitizeConfig(nextConfig);
              const latestConfig = await this.loadConfig(env);
              if (nextConfig.baseRevision && latestConfig.revision && nextConfig.baseRevision !== latestConfig.revision) {
                  return this.json({ ok: false, error: 'Config changed, reload required', latestUpdatedAt: latestConfig.updatedAt, revision: latestConfig.revision }, 409);
              }
              if (latestConfig.updatedAt && cleanConfig.updatedAt && cleanConfig.updatedAt < latestConfig.updatedAt) {
                  return this.json({ ok: false, error: 'Stale config rejected', latestUpdatedAt: latestConfig.updatedAt, revision: latestConfig.revision }, 409);
              }
              const savedConfig = await this.saveConfig(env, cleanConfig);
              return this.json({ ok: true, updatedAt: savedConfig.updatedAt, revision: savedConfig.revision });
          }
      } catch (e) {
          await this.appendRuntimeLog(env, 'error', 'config.route.error', '配置接口异常', {
              method: request.method,
              error: e && e.message ? e.message : String(e || 'config error'),
              stack: e && e.stack ? String(e.stack).split('\n').slice(0, 6).join('\n') : ''
          }).catch(() => {});
          return this.json({ ok: false, error: 'CONFIG_READ_FAILED' }, 500);
      }
    }

    if (url.pathname === '/api/logging' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      const body = await request.json().catch(() => ({}));
      const currentConfig = await this.loadConfig(env);
      const nextConfig = await this.saveConfig(env, { ...currentConfig, logging: { enabled: Boolean(body.enabled) }, updatedAt: Date.now() });
      await this.appendRuntimeLog(env, 'info', 'logs.toggle', Boolean(body.enabled) ? '运行日志已开启' : '运行日志已关闭', {}, { force: true });
      return this.json({ ok: true, logging: nextConfig.logging || { enabled: false }, updatedAt: nextConfig.updatedAt, revision: nextConfig.revision });
    }

    if (url.pathname === '/api/data/export' && request.method === 'GET') {
      const auth = this.requireStrictAdmin(request, env);
      if (auth) return auth;

      const snapshot = await this.exportKvSnapshot(env);
      const fileName = 'emby-kv-snapshot-' + new Date(snapshot.exportedAt || Date.now()).toISOString().replace(/[:]/g, '-').replace(/\.\d{3}Z$/, 'Z') + '.json';
      await this.appendRuntimeLog(env, 'info', 'data.export', '导出迁移数据快照', {
          entryCount: Array.isArray(snapshot.entries) ? snapshot.entries.length : 0,
          appVersion: snapshot.appVersion || ''
      }, { force: true });
      return new Response(JSON.stringify(snapshot, null, 2), {
          headers: {
              'Content-Type': 'application/json;charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Disposition': 'attachment; filename="' + fileName + '"'
          }
      });
    }

    if (url.pathname === '/api/data/import' && request.method === 'POST') {
      const auth = this.requireStrictAdmin(request, env);
      if (auth) return auth;

      try {
          const body = await request.json().catch(() => ({}));
          const snapshot = body && body.snapshot ? body.snapshot : body;
          const result = await this.importKvSnapshot(env, snapshot, { replace: body.replace !== false });
          if (!result.ok) return this.json(result, 400);
          const config = await this.loadConfig(env);
          await this.appendRuntimeLog(env, 'info', 'data.import', '导入迁移数据快照', {
              imported: result.imported || 0,
              skipped: result.skipped || 0,
              total: result.total || 0,
              replaced: Boolean(result.replaced)
          }, { force: true, config });
          return this.json({
              ok: true,
              imported: result.imported || 0,
              skipped: result.skipped || 0,
              total: result.total || 0,
              replaced: Boolean(result.replaced),
              config: {
                  updatedAt: config.updatedAt || 0,
                  revision: config.revision || '',
                  notifyEnabled: this.isTelegramEnabled(env, config),
                  telegram: this.getTelegramConfig(env, config),
                  logging: config.logging || { enabled: false }
              }
          });
      } catch (e) {
          await this.appendRuntimeLog(env, 'error', 'data.import.error', '导入迁移数据快照失败', { error: e && e.message ? e.message : String(e || 'Import failed') }, { force: true }).catch(() => {});
          return this.json({ ok: false, error: e && e.message ? e.message : 'Import failed' }, 400);
      }
    }

    if (url.pathname === '/api/telegram/test' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      const body = await request.json().catch(() => ({}));
      const currentConfig = await this.loadConfig(env);
      const testConfig = this.sanitizeConfig({
          ...currentConfig,
          telegram: body.telegram && typeof body.telegram === 'object' ? body.telegram : currentConfig.telegram
      });
      const result = await this.testTelegram(env, testConfig);
      await this.appendRuntimeLog(env, result.ok ? 'info' : 'warn', 'telegram.test', result.ok ? 'Telegram 测试通知发送成功' : 'Telegram 测试通知发送失败', { status: result.status || 0, error: result.error || '' }, { config: testConfig });
      return this.json(result, result.ok ? 200 : 400);
    }

    if (url.pathname === '/api/fetch-icons') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      try {
          const iconUrl = this.parsePublicHttpUrl(url.searchParams.get('url'));
          if (!iconUrl) return new Response('Invalid URL', { status: 400 });
          const r = await this.fetchPublicHttp(iconUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36' }
          });
          if (!r) return new Response('Blocked redirect', { status: 400 });
          if (!r.ok) return new Response('{}', { status: 502, headers: { 'Content-Type': 'application/json' } });
          let txt = await r.text();

          try {
              txt = txt.replace(/，/g, ',').replace(/“|”/g, '"').replace(/'/g, '"').replace(/,(\s*[}\\]])/g, '$1').trim();
              const parsedIcons = this.extractIcons(JSON.parse(txt));
              return this.json(parsedIcons);
          } catch(e) {
              const urls = txt.match(/https?:\/\/[^"'\s]+/g) || [];
              return this.json(this.extractIcons(urls));
          }
      } catch(e) { return new Response('{}', { status: 500 }); }
    }

    if (url.pathname === '/proxy-img') {
        try {
            const target = this.parsePublicHttpUrl(url.searchParams.get('url'));
            if (!target) return new Response('Missing URL', { status: 400 });
            const imgRes = await this.fetchPublicHttp(target, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36' } });
            if (!imgRes) return new Response('Blocked URL', { status: 400 });
            const h = new Headers(imgRes.headers);
            const contentType = h.get('Content-Type') || '';
            if (!contentType.startsWith('image/')) return new Response('Not an image', { status: 415 });
            h.set('Access-Control-Allow-Origin', '*');
            h.set('Cache-Control', 'public, max-age=864000');
            return new Response(imgRes.body, { status: imgRes.status, headers: h });
        } catch(e) {
            return new Response('Error Proxying Image', { status: 500 });
        }
    }

    if (url.pathname === '/api/logs') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      if (request.method === 'GET') {
          const logs = await this.readRuntimeLogs(env);
          if (url.searchParams.get('format') === 'text') {
              return new Response(this.formatRuntimeLogs(logs), {
                  headers: {
                      'Content-Type': 'text/plain;charset=utf-8',
                      'Cache-Control': 'no-store',
                      'Content-Disposition': 'attachment; filename="emby-runtime-logs.txt"'
                  }
              });
          }
          return this.json({ ok: true, logs });
      }
      if (request.method === 'DELETE') {
          await this.clearRuntimeLogs(env);
          return this.json({ ok: true, logs: await this.readRuntimeLogs(env) });
      }
    }

    if (url.pathname === '/api/ping-all' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      const requestBody = await request.json().catch(() => ({}));
      const currentConfig = await this.loadConfig(env);
      const updatedConfig = await this.runProbeLogic(env, currentConfig, { forceMedia: Boolean(requestBody.forceMedia), refreshLastPlayed: Boolean(requestBody.refreshLastPlayed), cursor: Number(requestBody.cursor) || 0, source: 'manual' });
      return this.json({ ...updatedConfig, notifyEnabled: this.isTelegramEnabled(env, updatedConfig) });
    }

    if (url.pathname === '/api/ping-single' && request.method === 'POST') {
      const auth = this.requireAdmin(request, env);
      if (auth) return auth;

      const requestBody = await request.json().catch(() => ({}));
      const serverId = requestBody.serverId;
      if (serverId === undefined || serverId === null || serverId === '') return this.json({ ok: false, error: 'Missing serverId' }, 400);
      try {
        const currentConfig = await this.loadConfig(env);
        const result = await this.runSingleProbeLogic(env, currentConfig, serverId, { forceMedia: Boolean(requestBody.forceMedia), refreshLastPlayed: Boolean(requestBody.refreshLastPlayed) });
        if (!result.ok) return this.json({ ok: false, error: result.error || 'Single ping failed' }, result.status || 500);
        const updatedConfig = result.config;
        return this.json({ ok: true, ...updatedConfig, server: result.server, notifyEnabled: this.isTelegramEnabled(env, updatedConfig) });
      } catch(e) {
        const message = e && e.message ? e.message : String(e || 'Single ping failed');
        try {
          const logConfig = await this.loadConfig(env);
          await this.appendRuntimeLog(env, 'error', 'probe.single.route.error', '单体测速接口异常', { serverId, error: message, stack: e && e.stack ? String(e.stack).split('\n').slice(0, 6).join('\n') : '' }, { config: logConfig });
        } catch(logError) {}
        return this.json({ ok: false, error: message }, 500);
      }
    }

    if (url.pathname === '/api/update/check' && request.method === 'GET') {
      const auth = this.requireStrictAdmin(request, env);
      if (auth) return auth;

      try {
          const capability = await this.getRuntimeUpdateCapability(env);
          const currentVersion = this.getCurrentRuntimeVersion(env, capability.mode);
          const logConfig = await this.loadConfig(env);
          await this.appendRuntimeLog(env, 'info', 'update.check', '开始检查程序更新', {}, { config: logConfig });
          const latestSource = await this.fetchLatestWorkerSource(env);
          const latestVersion = this.extractRuntimeVersion(latestSource, capability.mode) || 'unknown';
          const hasUpdate = latestVersion !== 'unknown' && latestVersion !== currentVersion;
          const releaseNotes = this.extractUpdateNotes(latestSource);
          await this.appendRuntimeLog(env, 'info', 'update.check.done', '程序更新检查完成', { currentVersion, latestVersion, hasUpdate }, { config: logConfig });
          return this.json({
              currentVersion,
              latestVersion,
              hasUpdate,
              releaseNotes,
              canUpdate: capability.canUpdate,
              sourceUrl: this.getUpdateRawUrl(env),
              missing: capability.missing,
              updateMode: capability.mode,
              updateTargetLabel: capability.targetLabel,
              busy: capability.busy,
              image: capability.image || ''
          });
      } catch(e) {
          const capability = await this.getRuntimeUpdateCapability(env).catch(() => ({ mode: 'worker', targetLabel: 'Cloudflare Worker', canUpdate: this.canSelfUpdate(env), missing: this.getMissingUpdateEnv(env), busy: false, image: '' }));
          const currentVersion = this.getCurrentRuntimeVersion(env, capability.mode);
          await this.appendRuntimeLog(env, 'error', 'update.check.error', '程序更新检查失败', { error: e.message || String(e) });
          return this.json({
              currentVersion,
              latestVersion: 'unknown',
              hasUpdate: false,
              releaseNotes: [],
              canUpdate: capability.canUpdate,
              error: e.message || 'Check update failed',
              missing: capability.missing,
              updateMode: capability.mode,
              updateTargetLabel: capability.targetLabel,
              busy: capability.busy,
              image: capability.image || ''
          }, 502);
      }
    }

    if (url.pathname === '/api/update/apply' && request.method === 'POST') {
      const auth = this.requireStrictAdmin(request, env);
      if (auth) return auth;

      const capability = await this.getRuntimeUpdateCapability(env);
      const currentVersion = this.getCurrentRuntimeVersion(env, capability.mode);
      if (!capability.canUpdate) {
          return this.json({ ok: false, error: 'Self update is not configured', missing: capability.missing, updateMode: capability.mode }, 400);
      }
      try {
          const logConfig = await this.loadConfig(env);
          await this.appendRuntimeLog(env, 'info', 'update.apply', '开始执行程序更新', {}, { config: logConfig });
          const latestSource = await this.fetchLatestWorkerSource(env);
          const latestVersion = this.extractRuntimeVersion(latestSource, capability.mode);
          if (!latestVersion) return this.json({ ok: false, error: 'Latest source has no runtime update version' }, 422);
          const releaseNotes = this.extractUpdateNotes(latestSource);
          if (latestVersion === currentVersion) return this.json({ ok: true, updated: false, version: currentVersion, releaseNotes, updateMode: capability.mode });

          if (capability.mode === 'docker') {
              const queued = await env.DOCKER_SELF_UPDATER.scheduleSelfUpdate({ latestVersion });
              if (!queued || queued.ok === false) {
                  return this.json({ ok: false, error: queued && queued.error ? queued.error : 'Docker update unavailable', missing: queued && queued.missing ? queued.missing : capability.missing, updateMode: 'docker' }, 400);
              }
              await this.appendRuntimeLog(env, 'info', 'update.apply.done', 'Docker 更新任务已启动', {
                  previousVersion: currentVersion,
                  version: latestVersion,
                  image: queued.image || capability.image || '',
                  alreadyRunning: Boolean(queued.alreadyRunning)
              }, { config: logConfig });
              return this.json({
                  ok: true,
                  queued: true,
                  updated: true,
                  previousVersion: currentVersion,
                  version: latestVersion,
                  releaseNotes,
                  updateMode: 'docker',
                  reloadDelayMs: 12000,
                  alreadyRunning: Boolean(queued.alreadyRunning)
              });
          }

          await this.deployWorkerSource(env, latestSource);
          await this.appendRuntimeLog(env, 'info', 'update.apply.done', '程序更新部署完成', { previousVersion: currentVersion, version: latestVersion }, { config: logConfig });
          return this.json({ ok: true, updated: true, previousVersion: currentVersion, version: latestVersion, releaseNotes, updateMode: 'worker' });
      } catch(e) {
          await this.appendRuntimeLog(env, 'error', 'update.apply.error', '程序更新失败', { error: e.message || String(e) });
          return this.json({ ok: false, error: e.message || 'Update failed' }, 502);
      }
    }

    return new Response(HTML_CONTENT, { headers: { 'Content-Type': 'text/html;charset=utf-8' } });
  },

  async scheduled(event, env, ctx) {
      ctx.waitUntil(this.maybeRunScheduledSelfUpdate(env).catch((e) => {
          console.log('[scheduled] auto update failed:', e && e.message ? e.message : String(e));
      }));
      ctx.waitUntil((async () => {
          const scheduledTime = Number(event && event.scheduledTime) || Date.now();
          const growthDayKey = this.getShanghaiDayKey(scheduledTime);
          await this.compactOversizedHistoriesIfNeeded(env);
          const config = await this.loadConfig(env, { skipHistoryNormalization: true });
          const scheduledStartedAt = Date.now();
          const scheduledWallLimitMs = 45 * 1000;
          const scheduledMaxBatches = 32;
          let statusUpdated = config;
          for (let batchIndex = 0; batchIndex < scheduledMaxBatches; batchIndex += 1) {
              statusUpdated = await this.runProbeLogic(env, statusUpdated, { source: 'scheduled', statusOnly: true });
              if (!statusUpdated.hasMore) break;
              if (Date.now() - scheduledStartedAt >= scheduledWallLimitMs) break;
          }
          if (env && env.RUNTIME_ENV === 'docker') {
              const mediaUpdated = await this.refreshAllLastPlayedIfRequested(statusUpdated, { source: 'scheduled', env, scheduledTime });
              statusUpdated = await this.saveConfig(env, mediaUpdated, { skipHistoryNormalization: true });
              const enabledMediaServers = Array.isArray(statusUpdated.servers) ? statusUpdated.servers.filter((server) => server && server.mediaStats && server.mediaStats.enabled) : [];
              const growthReady = enabledMediaServers.length > 0 && enabledMediaServers.every((server) => server.mediaStats && server.mediaStats.dailyKey === growthDayKey);
              const growthNotified = String(statusUpdated.growthLeaderboardNotifiedDayKey || '') === growthDayKey;
              if (growthReady && !growthNotified) {
                  const growthRows = this.getGrowthLeaderboardRows(statusUpdated, 5);
                  if (growthRows.length) {
                      const sent = await this.sendTelegram(env, this.buildGrowthLeaderboardMessage(growthRows, growthDayKey), statusUpdated);
                      if (sent) {
                          statusUpdated = await this.saveConfig(env, { ...statusUpdated, growthLeaderboardNotifiedDayKey: growthDayKey }, { skipHistoryNormalization: true });
                          await this.appendRuntimeLog(env, 'info', 'growth.leaderboard.notify', '每日资源增长榜单通知已发送', { dayKey: growthDayKey, topCount: growthRows.length }, { config: statusUpdated }).catch(() => {});
                      }
                  }
              }
          }
          return statusUpdated;
      })().catch((e) => this.appendRuntimeLog(env, 'error', 'probe.scheduled.error', '定时探测失败', { error: e.message || String(e) })));
  },
