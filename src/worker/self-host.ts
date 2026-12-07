import { accessRoute, health } from './access';
import { getSession, verifiedClientFingerprint } from './auth';
import { apiError, assertSameOrigin, HttpError, json, readJson, withSecurityHeaders } from './http';
import { type RelayEnv } from './relay/profile';
import { RelayFailure } from './relay/protocol';
import { active, cancelSetup, confirmSetup, setPaused, startSetup, status } from './relay/store';
import { resolveMail, syncMailbox } from './relay/sync';
import { superviseMailboxes } from './relay/listener';

async function handle(request: Request, env: RelayEnv) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (env.ADMIN_CERT_HOST) {
    if (url.hostname !== env.ADMIN_CERT_HOST && path === '/' && request.method === 'GET')
      return Response.redirect(`https://${env.ADMIN_CERT_HOST}/`, 302);
    if (url.hostname !== env.ADMIN_CERT_HOST || !verifiedClientFingerprint(request, env.ADMIN_CERT_FINGERPRINTS))
      throw new HttpError(403, 'device_required', '请使用已登记的设备证书打开管理页。');
    if (path === '/api/health' && request.method === 'GET') return health(env);
    if (path === '/api/session' && request.method === 'GET')
      return json({ authenticated: true, user: { email: env.ADMIN_EMAIL }, admin: true, edition: 'imap', deviceAccess: true });
  }
  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
  if (!env.ADMIN_CERT_HOST) {
    if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET)
      throw new HttpError(503, 'setup_required', '请先设置实例的管理员密码和会话密钥。');
    const access = accessRoute(request, env, 'imap');
    if (access) return access;
    if (!(await getSession(request, env.ADMIN_EMAIL, env.SESSION_SECRET, env.ADMIN_CERT_FINGERPRINTS)).authenticated)
      throw new HttpError(401, 'authentication_required', '请先登录转发设置。');
  }
  if (request.method === 'GET' && path === '/api/relay') return json(await status(env));
  if (request.method !== 'POST') throw new HttpError(404, 'not_found', '找不到此接口。');
  assertSameOrigin(request);
  const data = await readJson<Record<string, unknown>>(request);
  if (path === '/api/relay/setup') await startSetup(env, data);
  else if (path === '/api/relay/confirm') await confirmSetup(env, data?.id, data?.code);
  else if (path === '/api/relay/cancel') await cancelSetup(env, data?.id);
  else if (path === '/api/relay/pause') await setPaused(env, data?.sourceId, data?.paused);
  else if (path === '/api/relay/check') {
    if (data?.sourceId !== undefined && typeof data.sourceId !== 'string')
      throw new HttpError(400, 'invalid_source', '请选择要检查的来源邮箱。');
    const source = await active(env, data?.sourceId);
    if (source) {
      if (source.paused) throw new HttpError(409, 'source_paused', '请恢复中转后再检查新信。');
      await syncMailbox(env, source.slot);
    } else if (data?.sourceId !== undefined) {
      throw new HttpError(404, 'source_not_found', '找不到这个来源邮箱。');
    }
  }
  else if (path === '/api/relay/resolve') await resolveMail(env, data);
  else throw new HttpError(404, 'not_found', '找不到此接口。');
  return json(await status(env));
}

export default {
  async fetch(request: Request, env: RelayEnv) {
    try {
      return withSecurityHeaders(await handle(request, env));
    } catch (error) {
      const safe =
        error instanceof RelayFailure
          ? new HttpError(
              422,
              'mail_connection',
              error.issue === 'oauth'
                ? 'Google 授权无法刷新，请重新授权。'
                : '无法连接邮箱，请检查服务商设置。',
            )
          : error;
      return withSecurityHeaders(apiError(safe, crypto.randomUUID()));
    }
  },
  async scheduled(event: ScheduledController, env: RelayEnv) {
    await superviseMailboxes(env, event.scheduledTime);
  },
} satisfies ExportedHandler<RelayEnv>;
