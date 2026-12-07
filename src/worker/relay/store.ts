import { Buffer } from 'node:buffer';
import { maxRelaySources, type MailboxProfile, type MailboxStatus, type RelayIssue } from '../../shared/mailbox';
import { HttpError } from '../http';
import { openCredential, sealCredential } from './credentials';
import { googleEnabled, parseSetup, sourceKey, type RelayEnv } from './profile';
import { latestUid, mailboxAuth, RelayFailure, sendRelay, withInbox, type Passwords } from './protocol';

export type Route = {
  slot: string;
  paused: number;
  listener_epoch: number;
  generation: string;
  source_key: string;
  profile: string;
  credential: string;
  uid_validity: string;
  last_uid: number;
  expires_at: number;
  confirmation: string;
  lock_until: number;
  in_flight: number | null;
  problem: RelayIssue | null;
  listener_mode: 'connecting' | 'idle' | 'poll' | null;
  listener_until: number;
  checked_at: number | null;
  sent_at: number | null;
};
export function active(env: RelayEnv, sourceId?: string) {
  if (sourceId !== undefined)
    return env.DB.prepare("SELECT * FROM mailbox_relay WHERE slot GLOB 'active*' AND slot=?")
      .bind(sourceId)
      .first<Route>();
  return env.DB.prepare("SELECT * FROM mailbox_relay WHERE slot GLOB 'active*' ORDER BY rowid LIMIT 1")
    .first<Route>();
}

export async function status(env: RelayEnv): Promise<MailboxStatus> {
  const now = Date.now();
  const [activeRows, pendingRows] = await Promise.all([
    env.DB.prepare("SELECT * FROM mailbox_relay WHERE slot GLOB 'active*' ORDER BY rowid").all<Route>(),
    env.DB.prepare(
      `SELECT generation AS id, COALESCE(target_slot,'active') AS sourceId,
      json_extract(profile,'$.address') AS address, json_extract(profile,'$.destination') AS destination
      FROM mailbox_relay WHERE slot GLOB 'pending*' AND expires_at>? ORDER BY rowid`,
    ).bind(now).all<MailboxStatus['pendingSources'][number]>(),
  ]);
  const sources = activeRows.results.map((row) => {
    const busy = row.lock_until > now;
    return {
      id: row.slot,
      profile: JSON.parse(row.profile) as MailboxProfile,
      generation: row.generation,
      uidValidity: row.uid_validity,
      inFlight: row.in_flight,
      checkedAt: row.checked_at,
      sentAt: row.sent_at,
      busy,
      paused: row.paused === 1,
      listener: !row.paused && row.listener_until > now ? row.listener_mode : null,
      issue: row.problem ?? (row.in_flight && !busy ? ('uncertain' as const) : null),
    };
  });
  const pendingSources = pendingRows.results;
  return {
    googleEnabled: googleEnabled(env),
    senderAddress: env.RELAY_FROM,
    sources,
    pendingSources,
    active: sources[0] ?? null,
    pending: pendingSources[0] ?? null,
  };
}

export async function setPaused(env: RelayEnv, sourceId: unknown, paused: unknown) {
  if (typeof sourceId !== 'string' || typeof paused !== 'boolean')
    throw new HttpError(400, 'invalid_source', '请选择要更新的来源邮箱。');
  const result = await env.DB.prepare("UPDATE mailbox_relay SET paused=? WHERE slot GLOB 'active*' AND slot=?")
    .bind(paused ? 1 : 0, sourceId).run();
  if (!result.meta.changes)
    throw new HttpError(404, 'source_not_found', '找不到这个来源邮箱。');
}

export async function cancelSetup(env: RelayEnv, id: unknown) {
  if (typeof id !== 'string') throw new HttpError(400, 'invalid_setup', '找不到待确认的设置。');
  await env.DB.prepare("DELETE FROM mailbox_relay WHERE slot GLOB 'pending*' AND generation=?")
    .bind(id).run();
}

export async function routeAuth(env: RelayEnv, row: Route, p: MailboxProfile) {
  const secret = await openCredential(env, { address: row.generation, credential: row.credential });
  return mailboxAuth(env, p, JSON.parse(secret) as Passwords);
}

async function codeHash(id: string, value: string) {
  return Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id + '/' + value)),
  ).toString('hex');
}

export async function startSetup(env: RelayEnv, data: Record<string, unknown>) {
  const { profile, passwords } = parseSetup(data, env);
  const generation = crypto.randomUUID();
  const id = data.sourceId;
  if (id !== null && id !== undefined && typeof id !== 'string')
    throw new HttpError(400, 'invalid_source', '请选择来源邮箱。');
  const previous = id === null ? null : await active(env, id);
  if (typeof id === 'string' && !previous)
    throw new HttpError(404, 'source_not_found', '找不到要修改的来源邮箱。');
  const targetSlot = previous?.slot ?? (id === undefined ? 'active' : 'active:' + generation);
  const pendingSlot = targetSlot === 'active' ? 'pending' : 'pending:' + targetSlot.slice('active:'.length);
  const { results } = await env.DB.prepare(
    "SELECT slot, lower(json_extract(profile,'$.address')) AS address FROM mailbox_relay WHERE slot GLOB 'active*'",
  ).all<{ slot: string; address: string }>();
  if (!previous && results.length >= maxRelaySources)
    throw new HttpError(409, 'source_limit', `此实例已经添加了 ${maxRelaySources} 个来源邮箱。`);
  if (results.some((r) => r.slot !== targetSlot && r.address === profile.address.toLowerCase()))
    throw new HttpError(409, 'source_exists', '此邮箱已接入，请在该邮箱的设置中编辑。');
  const credential = await sealCredential(env, generation, JSON.stringify(passwords));
  const auth = await mailboxAuth(env, profile, passwords);
  let baseline: { validity: string; uid: number };
  try {
    baseline = await withInbox(profile, auth, async (client, validity) => ({
      validity,
      uid: await latestUid(client),
    }));
  } catch {
    throw new HttpError(422, 'imap_failed', '无法打开收件箱，请检查 IMAP 服务、服务器和授权信息。');
  }
  const code = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM mailbox_relay WHERE slot GLOB 'pending*' AND expires_at<=?").bind(Date.now()),
    env.DB.prepare(
      `INSERT OR REPLACE INTO mailbox_relay
      (slot,generation,source_key,profile,credential,uid_validity,last_uid,confirmation,expires_at,target_slot)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      pendingSlot,
      generation,
      sourceKey(profile),
      JSON.stringify(profile),
      credential,
      baseline.validity,
      baseline.uid,
      await codeHash(generation, code),
      Date.now() + 15 * 60_000,
      targetSlot,
    ),
  ]);
  try {
    await sendRelay(env, profile, auth, {
      subject: '确认 OpenPostway 中转收件地址',
      text: '请在发起设置的页面输入确认码 ' + code + '。此码 15 分钟内有效。',
    });
  } catch (error) {
    if (error instanceof RelayFailure && error.issue === 'uncertain') {
      // The server may have accepted DATA; a code that arrives must still be usable.
      throw new HttpError(
        502,
        'confirmation_uncertain',
        'SMTP 未确认发送结果。请刷新并检查目标邮箱，收到确认码即可继续。',
      );
    }
    await cancelSetup(env, generation);
    throw new HttpError(422, 'smtp_failed', 'SMTP 未接受确认邮件，请检查发信服务器、凭证和目标地址。');
  }
}

export async function confirmSetup(env: RelayEnv, id: unknown, code: unknown) {
  if (typeof id !== 'string' || typeof code !== 'string' || !/^[0-9a-f]{12}$/i.test(code.trim())) {
    throw new HttpError(400, 'invalid_code', '请输入目标邮箱收到的 12 位确认码。');
  }
  const now = Date.now();
  // Any older pending record still targets the original slot. Keep the existing cursor for the
  // same mailbox, including mail processed while the owner was entering the confirmation code.
  const [change] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO mailbox_relay
    (slot,generation,source_key,profile,credential,uid_validity,last_uid)
    SELECT COALESCE(p.target_slot,'active'),p.generation,p.source_key,p.profile,p.credential,p.uid_validity,p.last_uid
    FROM mailbox_relay p
    WHERE p.slot GLOB 'pending*' AND p.generation=? AND p.confirmation=? AND p.expires_at>?
    AND NOT EXISTS (SELECT 1 FROM mailbox_relay a WHERE a.slot GLOB 'active*'
      AND a.slot<>COALESCE(p.target_slot,'active')
      AND lower(json_extract(a.profile,'$.address'))=lower(json_extract(p.profile,'$.address')))
    AND ((SELECT count(*) FROM mailbox_relay WHERE slot GLOB 'active*')<?
      OR EXISTS (SELECT 1 FROM mailbox_relay WHERE slot=COALESCE(p.target_slot,'active')))
    ON CONFLICT(slot) DO UPDATE SET generation=excluded.generation, profile=excluded.profile, credential=excluded.credential,
      uid_validity=CASE WHEN source_key=excluded.source_key THEN uid_validity ELSE excluded.uid_validity END,
      last_uid=CASE WHEN source_key=excluded.source_key THEN last_uid ELSE excluded.last_uid END,
      checked_at=CASE WHEN source_key=excluded.source_key THEN checked_at ELSE NULL END,
      sent_at=CASE WHEN source_key=excluded.source_key THEN sent_at ELSE NULL END,
      source_key=excluded.source_key, lock_id=NULL, lock_until=0, problem=NULL,
      listener_epoch=-1, listener_token=NULL, listener_until=0, listener_mode=NULL
    WHERE lock_until<=? AND in_flight IS NULL`,
    ).bind(id, await codeHash(id, code.trim().toUpperCase()), now, maxRelaySources, now),
    env.DB.prepare(
      `DELETE FROM mailbox_relay WHERE slot GLOB 'pending*' AND generation=?
      AND EXISTS (SELECT 1 FROM mailbox_relay WHERE slot GLOB 'active*' AND generation=?)`,
    ).bind(id, id),
  ]);
  if (!change.meta.changes)
    throw new HttpError(
      409,
      'confirmation_failed',
      '无法启用中转。请核对确认码、该邮箱的状态以及实例可添加的邮箱数量。',
    );
}
