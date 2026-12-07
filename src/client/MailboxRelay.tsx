import { useEffect, useState, type FormEvent } from 'react';
import {
  maxRelaySources,
  presetHosts,
  type ActiveRelay,
  type MailboxProfile,
  type MailboxStatus,
  type Provider,
  type RelayIssue,
  type Server,
} from '../shared/mailbox';
import { api } from './api';

const providers: Record<Provider, string> = {
  gmail: 'Gmail',
  qq: 'QQ 邮箱',
  '163': '网易 163',
  custom: '其他邮箱 / 自有域名邮箱',
};
const listening = {
  idle: '正在监听来信 · IMAP IDLE',
  poll: '正在检查来信 · 每 10 秒',
  connecting: '正在连接收件箱',
};
const issues: Record<RelayIssue, string> = {
  imap: '读取收件箱失败。请检查 IMAP 服务和授权，下一次检查会重试。',
  oauth: 'Google 授权已失效，请重新授权后再检查。',
  rejected: '发信服务器拒收此信。可以检查收件地址、附件或服务商限制后重试，也可以跳过。',
  smtp: 'SMTP 未接受邮件，请检查发信凭证或目标地址。下次检查会重试。',
  reset: '服务商已重建收件箱。确认后将以当前邮件为起点，只处理中转恢复后的新信。',
  uncertain: 'SMTP 的最终回执缺失。请先在目标邮箱找这封信，再选择下一步。',
  oversize: '这封邮件超过 12 MiB 的单封处理上限，请到原邮箱查看。',
  message: '无法解析这封邮件。请到原邮箱查看。',
};

function ServerFields({ kind, existing }: { kind: 'imap' | 'smtp'; existing?: Server }) {
  const label = kind.toUpperCase();
  return (
    <fieldset className="server-fields">
      <legend>{label} 服务器</legend>
      <label>
        主机名
        <input
          required
          name={kind + 'Host'}
          defaultValue={existing?.host}
          placeholder={kind + '.example.com'}
        />
      </label>
      <div className="field-pair">
        <label>
          端口
          <input
            name={kind + 'Port'}
            type="number"
            required
            min={1}
            max={65535}
            defaultValue={existing?.port ?? (kind === 'imap' ? 993 : 465)}
          />
        </label>
        <label>
          加密方式
          <select name={kind + 'Tls'} defaultValue={existing?.tls ?? 'implicit'}>
            <option value="implicit">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </label>
      </div>
    </fieldset>
  );
}

function Setup({
  active,
  destination,
  google,
  busy,
  submit,
}: {
  active?: MailboxProfile;
  destination?: string;
  google: boolean;
  busy: boolean;
  submit: (body: object) => void;
}) {
  const [provider, setProvider] = useState<Provider>(active?.provider ?? 'gmail');
  const [auth, setAuth] = useState<'google' | 'password'>(active?.auth ?? 'password');
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const read = (key: string) => String(form.get(key) ?? '');
    const server = (kind: string) => ({
      host: read(kind + 'Host'),
      port: Number(read(kind + 'Port')),
      tls: read(kind + 'Tls'),
    });
    submit({
      provider,
      address: read('address'),
      destination: read('destination'),
      name: read('name'),
      auth: provider === 'gmail' ? auth : 'password',
      password: read('password'),
      smtpPassword: read('smtpPassword'),
      imap: server('imap'),
      smtp: server('smtp'),
      imapUser: read('imapUser'),
      smtpUser: read('smtpUser'),
    });
  }
  return (
    <form onSubmit={save}>
      <fieldset disabled={busy}>
        <label>
          邮箱服务商
          <select
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value as Provider);
              setAuth('password');
            }}
          >
            {(['gmail', 'qq', '163', 'custom'] as const).map((p) => (
              <option key={p} value={p}>
                {providers[p]}
              </option>
            ))}
          </select>
        </label>
        <label>
          中转邮箱
          <input type="email" name="address" required defaultValue={active?.address} autoComplete="off" />
        </label>
        {provider === 'custom' ? (
          <div className="mail-servers">
            <ServerFields kind="imap" existing={active?.provider === 'custom' ? active.imap : undefined} />
            <ServerFields kind="smtp" existing={active?.provider === 'custom' ? active.smtp : undefined} />
          </div>
        ) : (
          <p className="field-hint">
            {presetHosts[provider].imap} · {presetHosts[provider].smtp}
          </p>
        )}
        {provider === 'gmail' && google && (
          <label>
            授权方式
            <select value={auth} onChange={(e) => setAuth(e.target.value as typeof auth)}>
              <option value="password">应用专用密码</option>
              <option value="google">已配置的 Google OAuth 授权</option>
            </select>
          </label>
        )}
        {(provider !== 'gmail' || auth === 'password') && (
          <label>
            {provider === 'gmail' ? 'Google 应用专用密码' : '客户端授权码或专用密码'}
            <input type="password" name="password" autoComplete="new-password" required maxLength={2048} />
          </label>
        )}
        {provider === 'custom' && (
          <details>
            <summary>单独设置登录名或发信密码</summary>
            <label>
              IMAP 用户名
              <input name="imapUser" defaultValue={active?.imapUser} placeholder="默认使用中转邮箱地址" />
            </label>
            <label>
              SMTP 用户名
              <input name="smtpUser" defaultValue={active?.smtpUser} placeholder="默认使用中转邮箱地址" />
            </label>
            <label>
              SMTP 密码
              <input
                name="smtpPassword"
                type="password"
                autoComplete="new-password"
                placeholder="默认使用上方的授权码"
              />
            </label>
          </details>
        )}
        <label>
          发件人显示名（选填）
          <input name="name" maxLength={80} defaultValue={active?.name} placeholder="邮件助手" />
        </label>
        <label>
          目标邮箱
          <input name="destination" type="email" required defaultValue={active?.destination ?? destination} />
        </label>
        <p className="field-hint">确认码会寄到目标邮箱。新接入的邮箱从当前收件箱末尾开始中转。</p>
        <button className="primary">{busy ? '正在连接…' : '连接并发送确认码'}</button>
      </fieldset>
    </form>
  );
}

export default function MailboxRelay() {
  const [state, setState] = useState<MailboxStatus>();
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ source?: ActiveRelay }>();
  const [error, setError] = useState('');

  async function load() {
    setState(await api<MailboxStatus>('/api/relay'));
  }
  useEffect(() => {
    void load().catch((err) => setError(err.message));
  }, []);

  async function action(path: string, data: object) {
    setBusy(true);
    setError('');
    try {
      setState(
        await api<MailboxStatus>('/api/relay/' + path, { method: 'POST', body: JSON.stringify(data) }),
      );
      if (path === 'setup') setEditor(undefined);
    } catch (err) {
      setError((err as Error).message);
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  const sources = state?.sources ?? [];
  const pending = state?.pendingSources ?? [];
  const canAdd = sources.length + pending.filter((p) => !sources.some((s) => s.id === p.sourceId)).length < maxRelaySources;
  const openEditor = editor ?? (state && !sources.length && !pending.length ? {} : undefined);

  function resolve(route: ActiveRelay, choice: string) {
    void action('resolve', {
      sourceId: route.id,
      generation: route.generation,
      validity: route.uidValidity,
      uid: route.inFlight,
      action: choice,
    });
  }

  return (
    <main className="settings mailbox-settings">
      <h1>邮箱中转</h1>
      {state?.senderAddress && <p>统一代发地址 {state.senderAddress}</p>}
      {error && <p role="alert">{error}</p>}
      {!state &&
        (error ? (
          <button
            onClick={() =>
              void load()
                .then(() => setError(''))
                .catch((err) => setError(err.message))
            }
          >
            重新连接
          </button>
        ) : (
          <p role="status">正在读取设置…</p>
        ))}
      {state && (sources.length > 0 || pending.length > 0) && (
        <div className="mail-actions">
          <button className="primary" disabled={busy || !canAdd} onClick={() => setEditor({})}>
            添加来源邮箱
          </button>
          {!canAdd && <p>此实例可管理 {maxRelaySources} 个来源邮箱。</p>}
        </div>
      )}
      {openEditor && state && (
        <section aria-labelledby="source-editor-heading">
          <h2 id="source-editor-heading">{openEditor.source ? '修改中转设置' : '连接邮箱'}</h2>
          <Setup
            key={openEditor.source?.id ?? 'new-source'}
            active={openEditor.source?.profile}
            destination={sources[0]?.profile.destination ?? pending[0]?.destination}
            google={state.googleEnabled}
            busy={busy}
            submit={(body) => void action('setup', { ...body, sourceId: openEditor.source?.id ?? null })}
          />
          {editor && (
            <div className="mail-actions">
              <button disabled={busy} onClick={() => setEditor(undefined)}>收起设置</button>
            </div>
          )}
        </section>
      )}
      {pending.map((request) => (
        <section key={request.id} aria-labelledby={'pending-' + request.id}>
          <h2 id={'pending-' + request.id}>确认 {request.address}</h2>
          <p>请查看 {request.destination} 收到的确认邮件。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const code = new FormData(e.currentTarget).get('code');
              void action('confirm', { id: request.id, code });
            }}
          >
            <label>
              12 位确认码
              <input
                name="code"
                autoComplete="one-time-code"
                autoCapitalize="characters"
                required
                pattern="[0-9A-Fa-f]{12}"
                maxLength={12}
              />
            </label>
            <div className="mail-actions">
              <button className="primary" disabled={busy}>启用中转</button>
              <button type="button" disabled={busy} onClick={() => void action('cancel', { id: request.id })}>
                取消待确认设置
              </button>
            </div>
          </form>
        </section>
      ))}
      {sources.map((route) => (
        <section key={route.id} aria-labelledby={'source-' + route.id}>
          <h2 id={'source-' + route.id}>{route.profile.address}</h2>
          <p className="mail-path">转发至 <strong>{route.profile.destination}</strong></p>
          <p>
            {route.paused ? '已暂停' : route.listener ? listening[route.listener] : '等待监听任务启动'}
          </p>
          {route.checkedAt && <p>上次检查 {new Date(route.checkedAt).toLocaleString()}</p>}
          {route.sentAt && <p>上次成功代发 {new Date(route.sentAt).toLocaleString()}</p>}
          {route.issue && (
            <p role="alert">
              {issues[route.issue]}
              {route.inFlight && ' 邮件 UID ' + route.inFlight}
            </p>
          )}
          <div className="mail-actions">
            <button disabled={busy || route.paused} onClick={() => void action('check', { sourceId: route.id })}>
              立即检查新信
            </button>
            <button
              disabled={busy}
              onClick={() => void action('pause', { sourceId: route.id, paused: !route.paused })}
            >
              {route.paused ? '恢复中转' : '暂停中转'}
            </button>
            <button disabled={busy} onClick={() => setEditor({ source: route })}>
              修改中转设置
            </button>
          </div>
          {route.inFlight && !route.busy && (
            <div className="mail-actions">
              <button disabled={busy} onClick={() => resolve(route, 'skip')}>
                跳过此信并继续
              </button>
              {route.issue !== 'oversize' && (
                <button disabled={busy} onClick={() => resolve(route, 'retry')}>
                  重新尝试此信
                </button>
              )}
            </div>
          )}
          {route.issue === 'reset' && (
            <button disabled={busy} onClick={() => resolve(route, 'baseline')}>
              从现在恢复中转
            </button>
          )}
        </section>
      ))}
    </main>
  );
}
