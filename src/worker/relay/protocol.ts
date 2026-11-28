import { Buffer } from 'node:buffer';
import { createSocketsTransport, ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { smtpSocket } from './smtp-socket';
import type { MailboxProfile, RelayIssue } from '../../shared/mailbox';
import { readOriginal } from '../resend';
import type { RelayEnv } from './profile';

export class RelayFailure extends Error {
  constructor(readonly issue: RelayIssue) {
    super(issue);
  }
}

export type Passwords = { imapPassword: string; smtpPassword: string };
export type MailAuth = Passwords | { accessToken: string };

export async function mailboxAuth(
  env: RelayEnv,
  profile: MailboxProfile,
  passwords: Passwords,
): Promise<MailAuth> {
  if (profile.auth !== 'google') return passwords;
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: env.GMAIL_CLIENT_ID!,
        client_secret: env.GMAIL_CLIENT_SECRET!,
        refresh_token: env.GMAIL_REFRESH_TOKEN!,
      }),
    });
    const result = await response.json<{ access_token?: string }>();
    if (response.ok && result.access_token) return { accessToken: result.access_token };
  } catch {
    /* Surface only the provider and action that failed. */
  }
  throw new RelayFailure('oauth');
}

export async function withInbox<T>(
  p: MailboxProfile,
  auth: MailAuth,
  use: (client: ImapFlow, validity: string) => Promise<T>,
  signal?: AbortSignal,
) {
  const { connect } = await import('cloudflare:sockets');
  const client = new ImapFlow({
    transport: createSocketsTransport((address, options) =>
      connect(address, {
        secureTransport: options?.secureTransport ?? 'off',
        allowHalfOpen: options?.allowHalfOpen ?? false,
      }),
    ),
    host: p.imap.host,
    port: p.imap.port,
    secure: p.imap.tls === 'implicit',
    doSTARTTLS: p.imap.tls === 'starttls',
    auth:
      'accessToken' in auth
        ? { user: p.imapUser, accessToken: auth.accessToken }
        : { user: p.imapUser, pass: auth.imapPassword },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    clientInfo: { name: 'OpenPostway' },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: signal ? 7 * 60_000 : 30_000,
  });
  client.on('error', () => {});
  const close = () => client.close();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', close, { once: true });
  try {
    await client.connect();
    if (
      p.provider === '163' &&
      client.capabilities.has('ID') &&
      'run' in client &&
      typeof client.run === 'function'
    ) {
      // Coremail may require ID again after authentication, and SELECT rather than EXAMINE.
      await client.run('ID', client.clientInfo);
    }
    const box = await client.mailboxOpen('INBOX', { readOnly: p.provider !== '163' });
    if (!box.uidValidity) throw new RelayFailure('imap');
    return await use(client, String(box.uidValidity));
  } finally {
    signal?.removeEventListener('abort', close);
    client.close();
  }
}

export async function latestUid(client: ImapFlow) {
  const box = client.mailbox;
  if (!box) throw new RelayFailure('imap');
  if (box.uidNext > 0) return box.uidNext - 1;
  if (!box.exists) return 0;
  const newest = await client.fetchOne(String(box.exists), { uid: true });
  if (!newest || !newest.uid) throw new RelayFailure('imap');
  return newest.uid;
}

export async function upcoming(client: ImapFlow, after: number, probeEmpty = false) {
  const box = client.mailbox;
  if (!box || !client.usable) throw new RelayFailure('imap');
  if (!box.exists && !probeEmpty) return [];
  // EXISTS updates the count, but does not carry a fresh UIDNEXT on a live connection.
  // Fetch metadata separately; issuing nested FETCHes inside an ImapFlow iterator deadlocks.
  const uids: number[] = [];
  for await (const item of client.fetch(String(after + 1) + ':*', { uid: true }, { uid: true })) {
    if (item.uid > after) {
      uids.push(item.uid);
      uids.sort((a, b) => a - b);
      if (uids.length > 10) uids.pop();
    }
  }
  return uids;
}

const maxBytes = 12 * 1024 * 1024;

export async function readNewMail(client: ImapFlow, uid: number, p: MailboxProfile, sender = p.address) {
  const item = await client.fetchOne(
    String(uid),
    { source: { maxLength: maxBytes + 1 }, size: true },
    { uid: true },
  );
  if (!item) {
    if (!client.usable) throw new RelayFailure('imap');
    return null; // Expunged between listing and reading on a healthy connection.
  }
  if ((item.size ?? 0) > maxBytes || (item.source?.length ?? 0) > maxBytes)
    throw new RelayFailure('oversize');
  if (!item.source?.length || (item.size !== undefined && item.source.length < item.size))
    throw new RelayFailure('imap');
  try {
    const { original, author, subject, replyTo, body } = await readOriginal(item.source, [p.address, sender], p.address);
    if (original.headers.some((h) => ['x-openpostway-relay', 'x-agentic-mailbox-relay'].includes(h.key.toLowerCase()))) return null;
    return {
      subject,
      replyTo: replyTo ?? undefined,
      author,
      ...body,
      attachments: original.attachments.map((part, i) => ({
        filename: part.filename ?? 'attachment-' + (i + 1),
        contentType: part.mimeType,
        content: Buffer.from(part.content as ArrayBuffer),
        cid: part.contentId?.replace(/^<|>$/g, ''),
        contentDisposition:
          part.disposition === 'inline' || part.related ? ('inline' as const) : ('attachment' as const),
      })),
    };
  } catch {
    throw new RelayFailure('message');
  }
}

type Content = NonNullable<Awaited<ReturnType<typeof readNewMail>>> | { subject: string; text: string };

export async function sendRelay(env: RelayEnv, p: MailboxProfile, auth: MailAuth, content: Content, messageId?: string) {
  if (env.RELAY_FROM) {
    if (!env.EMAIL || env.RELAY_FROM.toLowerCase() === p.destination.toLowerCase()) throw new RelayFailure('rejected');
    const original = 'attachments' in content ? content : undefined;
    try {
      await env.EMAIL.send({
        from: p.name ? { name: p.name, email: env.RELAY_FROM } : env.RELAY_FROM,
        to: p.destination, subject: content.subject, text: content.text, html: original?.html,
        replyTo: original?.replyTo,
        headers: { 'Auto-Submitted': 'auto-generated', 'X-OpenPostway-Relay': '1',
          'X-Agentic-Mailbox-Original-To': p.address,
          ...(original?.author ? { 'X-Agentic-Mailbox-Original-From': original.author } : {}) },
        attachments: original?.attachments.map((part): EmailAttachment => {
          const file = { filename: part.filename, type: part.contentType, content: part.content };
          return part.contentDisposition === 'inline' && part.cid
            ? { ...file, disposition: 'inline', contentId: part.cid }
            : { ...file, disposition: 'attachment' };
        }),
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'E_RATE_LIMIT_EXCEEDED' || code === 'E_DAILY_LIMIT_EXCEEDED') throw new RelayFailure('smtp');
      throw new RelayFailure(code?.startsWith('E_') && !['E_INTERNAL_SERVER_ERROR', 'E_DELIVERY_FAILED'].includes(code) ? 'rejected' : 'uncertain');
    }
    return;
  }
  return sendSmtp(p, auth, content, messageId);
}

async function sendSmtp(p: MailboxProfile, auth: MailAuth, content: Content, messageId?: string) {
  const transport = nodemailer.createTransport({
    getSocket: smtpSocket(p.smtp),
    host: p.smtp.host,
    port: p.smtp.port,
    secure: true,
    auth:
      'accessToken' in auth
        ? { type: 'OAuth2', user: p.smtpUser, accessToken: auth.accessToken }
        : { user: p.smtpUser, pass: auth.smtpPassword },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 25_000,
  });
  try {
    await transport.sendMail({
      ...content,
      from: { name: p.name, address: p.address },
      to: p.destination,
      envelope: { from: p.address, to: [p.destination] },
      messageId,
      headers: { 'Auto-Submitted': 'auto-generated', 'X-OpenPostway-Relay': '1' },
    });
  } catch (error) {
    if (error instanceof RelayFailure) throw error;
    const e = error as { code?: string; responseCode?: number; command?: string; timeoutType?: string };
    if ((e.responseCode ?? 0) >= 500 && ['RCPT TO', 'DATA'].includes(e.command ?? '')) {
      throw new RelayFailure('rejected');
    }
    const rejected =
      (e.responseCode && e.responseCode >= 400) ||
      ['EAUTH', 'EDNS', 'EENVELOPE', 'ERELAYCONNECT'].includes(e.code ?? '') ||
      ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT'].includes(e.timeoutType ?? '');
    throw new RelayFailure(rejected ? 'smtp' : 'uncertain');
  } finally {
    transport.close();
  }
}
