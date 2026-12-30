import { useCallback, useEffect, useState } from 'react';

import { adminApi } from '../api.js';
import {
  Banner,
  Btn,
  Card,
  Chip,
  Empty,
  ErrorBanner,
  IconBtn,
  TextField,
  askConfirm,
  formatMs,
  notify,
  toast,
} from '../ui.jsx';

export default function Accounts() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [pendingRestart, setPendingRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  // 自动登录（真浏览器 → 密码 → 数美点选 → 邮箱验证码）
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginStatus, setLoginStatus] = useState(null);
  const [loginStarting, setLoginStarting] = useState(false);
  const [doctor, setDoctor] = useState(null);
  const [doctorLoading, setDoctorLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await adminApi('/accounts'));
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 自动登录状态轮询
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const st = await adminApi('/login/status');
        if (!stop) setLoginStatus(st);
        if (st?.state === 'ok') load();
      } catch {
        /* ignore */
      }
    };
    tick();
    const timer = setInterval(tick, 3000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [load]);

  const startLogin = async () => {
    if (!loginEmail.trim() || !loginPassword) {
      toast('填邮箱和密码（或先在 .env 配 DS_EMAIL / DS_PASSWORD）');
      return;
    }
    setLoginStarting(true);
    try {
      await adminApi('/login', { method: 'POST', body: { email: loginEmail.trim(), password: loginPassword } });
      notify('已开始登录，页面会自动填表/过验证码/收邮件');
      setLoginStatus({ state: 'running' });
    } catch (err) {
      toast(err.message);
    } finally {
      setLoginStarting(false);
    }
  };

  const cancelLogin = async () => {
    await adminApi('/login/cancel', { method: 'POST', body: {} }).catch(() => {});
    setLoginStatus((s) => ({ ...(s || {}), state: 'cancelled' }));
  };

  const runDoctor = async () => {
    setDoctorLoading(true);
    setDoctor(null);
    try {
      const result = await adminApi('/doctor', { method: 'POST', body: {} });
      setDoctor(result);
      toast(result.ok ? '体检通过' : '有账号未通过体检');
    } catch (err) {
      toast(`体检失败：${err.message}`);
    } finally {
      setDoctorLoading(false);
    }
  };

  const remove = async (index) => {
    const ok = await askConfirm(`确定从号池里删除第 ${index} 个 token 吗？`, '删除 token', '删除');
    if (!ok) return;
    try {
      await adminApi('/accounts/remove', { method: 'POST', body: { index } });
      await load();
      setPendingRestart(true);
      toast('已删除，重启后生效');
    } catch (err) {
      await notify(err.message, '删除失败');
    }
  };

  const restart = async () => {
    setRestarting(true);
    try {
      await adminApi('/restart', { method: 'POST' });
      toast('正在重启，等待服务恢复…');
      let recovered = false;
      for (let i = 0; i < 45; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        try {
          const res = await fetch(`/healthz?ts=${Date.now()}`, { cache: 'no-store' });
          if (res.ok) {
            recovered = true;
            break;
          }
        } catch {
          /* 继续等 */
        }
      }
      if (recovered) {
        setPendingRestart(false);
        await load();
        toast('服务已恢复，号池已加载');
      } else {
        await notify('重启后 45 秒内没有恢复，请到日志页查看原因。', '重启超时');
      }
    } catch (err) {
      await notify(err.message, '重启失败');
    } finally {
      setRestarting(false);
    }
  };

  const runtime = data?.runtime ?? [];
  const saved = data?.saved ?? [];

  const revoke = async (item) => {
    const ok = await askConfirm(`把第 ${item.index} 个号标记为「已吊销」？打标后它不会再被选中，也不会再发请求去试探。`, '标记吊销', '标记');
    if (!ok) return;
    try {
      await adminApi('/accounts/revoke', { method: 'POST', body: { index: item.index } });
      toast('已标记吊销');
      await load();
    } catch (err) {
      toast(`操作失败：${err.message}`);
    }
  };

  const restore = async (item) => {
    try {
      await adminApi('/accounts/restore', { method: 'POST', body: { index: item.index } });
      toast('已解除吊销');
      await load();
    } catch (err) {
      toast(`操作失败：${err.message}`);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>账号</h1>
          <p className="muted">
            填 DeepSeek 账号密码登录即可，不需要手动填 Token。登录成功后会话会自动保存进号池，可添加多个号轮询。
          </p>
        </div>
        <div className="page-actions">
          <Btn variant="tonal" icon="health_and_safety" loading={doctorLoading} onClick={runDoctor}>
            体检
          </Btn>
          <Btn variant="tonal" icon="refresh" onClick={load}>
            刷新
          </Btn>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      {pendingRestart ? (
        <Banner
          tone="warn"
          icon="restart_alt"
          actions={
            <Btn variant="filled" size="small" loading={restarting} onClick={restart}>
              立即重启
            </Btn>
          }
        >
          账号已变更，重启服务后生效。
        </Banner>
      ) : null}

      {doctor ? (
        <Banner tone={doctor.ok ? 'ok' : 'warn'} icon={doctor.ok ? 'check_circle' : 'warning_amber'}>
          <div>
            体检结果：{doctor.ok ? '全部正常' : '存在异常'}
            {doctor.results?.length
              ? `（${doctor.results.filter((r) => r.alive).length}/${doctor.results.length} 正常）`
              : ''}
            {doctor.results?.some((r) => !r.alive) ? (
              <div style={{ marginTop: 6 }}>
                {doctor.results
                  .filter((r) => !r.alive)
                  .map((r, i) => (
                    <div key={i} className="mono">
                      {r.token} · {r.code ?? '?'} · {r.msg || '失效'}
                    </div>
                  ))}
              </div>
            ) : null}
          </div>
        </Banner>
      ) : null}

      <Card
        title="自动登录（真浏览器）"
        subtitle="自动填表 → 点「登录」→ 数美点选由 CV 识别点击 → 邮箱验证码自动收取 → token 落盘"
        actions={
          <div className="row">
            <Btn variant="outlined" onClick={cancelLogin} disabled={!loginStatus || loginStatus.state !== 'running'}>
              取消
            </Btn>
            <Btn variant="filled" loading={loginStarting} onClick={startLogin}>
              自动登录
            </Btn>
          </div>
        }
      >
        <div className="stack">
          <TextField
            label="邮箱"
            placeholder="you@gmail.com"
            value={loginEmail}
            onChange={setLoginEmail}
            helper="留空则用 .env 里的 DS_EMAIL"
          />
          <TextField
            label="密码"
            type="password"
            togglePassword
            placeholder="账号密码"
            value={loginPassword}
            onChange={setLoginPassword}
            helper="留空则用 .env 里的 DS_PASSWORD（不会写进日志）"
          />
          {loginStatus && loginStatus.state !== 'idle' ? (
            <Banner
              tone={
                loginStatus.state === 'ok'
                  ? 'ok'
                  : loginStatus.state === 'error'
                    ? 'error'
                    : 'info'
              }
            >
              <div>
                状态：<b>{loginStatus.state}</b>
                {loginStatus.result?.deviceId ? `　设备：${loginStatus.result.deviceId}` : ''}
                {loginStatus.result?.shumeiDeviceId ? `　数美：${loginStatus.result.shumeiDeviceId}` : ''}
                {loginStatus.result?.dsDid ? `　ds_did：${loginStatus.result.dsDid}` : ''}
                {loginStatus.result?.cookieCount ? `　cookie：${loginStatus.result.cookieCount} 条` : ''}
              </div>
              {loginStatus.error ? <div style={{ marginTop: 6 }}>错误：{loginStatus.error}</div> : null}
              {loginStatus.state === 'ok' && loginStatus.result?.token ? (
                <div style={{ marginTop: 6 }}>✅ token 已写入号池：{loginStatus.result.token}</div>
              ) : null}
            </Banner>
          ) : null}
          {loginStatus && loginStatus.state === 'running' ? (
            <img
              alt="登录过程画面"
              src={`/admin/api/login/screenshot?t=${Date.now()}`}
              style={{ maxWidth: '100%', border: '1px solid #e5e7eb', borderRadius: 8 }}
            />
          ) : null}
        </div>
      </Card>

      <Card
        title={`已保存的账号（${data?.savedCount ?? saved.length} 个）`}
        subtitle={`可用 ${data?.poolCounts?.usable ?? '—'} 个（主池 ${data?.poolCounts?.main ?? '—'} · 解题池 ${data?.poolCounts?.solver ?? '—'}）· 已吊销 ${data?.poolCounts?.revoked ?? 0} 个`}
      >
        {saved.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Token</th>
                  <th>设备 / 遥测</th>
                  <th>池</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {saved.map((item) => (
                  <tr key={item.index}>
                    <td className="numeric">{item.index}</td>
                    <td className="mono">{item.token}</td>
                    <td>
                      <div className="stack" style={{ gap: 4 }}>
                        <span className="mono" title={item.deviceId || ''}>
                          {item.deviceId ? `${item.deviceId.slice(0, 8)}…` : '无设备 id'}
                        </span>
                        <div className="row" style={{ gap: 4 }}>
                          {item.shumeiDeviceId ? <Chip tone="ok">数美</Chip> : <Chip tone="warn">缺数美</Chip>}
                          {item.dsDid ? <Chip tone="ok">ds_did</Chip> : <Chip tone="warn">缺 ds_did</Chip>}
                          <Chip tone={item.cookieCount ? 'ok' : 'warn'}>cookie {item.cookieCount ?? 0}</Chip>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Chip tone={item.pool === 'solver' ? 'warn' : 'ok'}>
                        {item.pool === 'solver' ? '解题池' : '主池'}
                      </Chip>
                    </td>
                    <td>
                      {item.status === 'revoked' ? (
                        <Chip tone="error" title={item.revokedReason || ''}>已吊销</Chip>
                      ) : (
                        <Chip tone="ok">可用</Chip>
                      )}
                    </td>
                    <td>
                      {item.status === 'revoked' ? (
                        <IconBtn
                          icon="restart_alt"
                          title="解除吊销（确认这个号又能用了再点）"
                          onClick={() => restore(item)}
                        />
                      ) : (
                        <IconBtn
                          icon="block"
                          title="标记吊销（打标后不再参与选号，不需要轮询）"
                          onClick={() => revoke(item)}
                        />
                      )}
                      <IconBtn
                        icon="delete_outline"
                        title="从号池删除"
                        onClick={() => remove(item.index)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>号池是空的，先在上面填账号密码登录</Empty>
        )}
      </Card>

      <Card
        title={`运行中的号池（${runtime.length} 个）`}
        subtitle={data?.savedAt ? `上次保存：${new Date(data.savedAt).toLocaleString('zh-CN', { hour12: false })}` : null}
      >
        {runtime.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Token</th>
                  <th>设备 / 遥测</th>
                  <th>状态</th>
                  <th>请求数</th>
                  <th>限流次数</th>
                  <th>错误数</th>
                  <th>冷却</th>
                  <th>最近错误</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {runtime.map((account) => (
                  <tr key={account.index}>
                    <td className="numeric">{account.index}</td>
                    <td className="mono">{account.token}</td>
                    <td>
                      <div className="stack" style={{ gap: 4 }}>
                        <span className="mono" title={account.deviceId || ''}>
                          {account.deviceId ? `${account.deviceId.slice(0, 8)}…` : '无设备 id'}
                        </span>
                        <div className="row" style={{ gap: 4 }}>
                          {account.shumeiDeviceId ? <Chip tone="ok">数美</Chip> : <Chip tone="warn">缺数美</Chip>}
                          {account.dsDid ? <Chip tone="ok">ds_did</Chip> : <Chip tone="warn">缺 ds_did</Chip>}
                          <Chip tone={account.cookieCount ? 'ok' : 'warn'}>cookie {account.cookieCount ?? 0}</Chip>
                        </div>
                      </div>
                    </td>
                    <td>
                      {account.authFailed ? (
                        <Chip tone="error">登录态失效</Chip>
                      ) : account.available ? (
                        <Chip tone="ok">可用</Chip>
                      ) : (
                        <Chip tone="warn">冷却 {formatMs(account.cooldownMs)}</Chip>
                      )}
                    </td>
                    <td className="numeric">{account.requests}</td>
                    <td className="numeric">{account.limited}</td>
                    <td className="numeric">{account.errors}</td>
                    <td className="numeric">{account.cooldownMs ? formatMs(account.cooldownMs) : '—'}</td>
                    <td className="muted">{account.lastError || '—'}</td>
                    <td>
                      <IconBtn
                        icon="delete_outline"
                        title="从号池删除"
                        onClick={() => remove(account.index)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>运行中的进程没有账号：先在上面填账号密码登录</Empty>
        )}
      </Card>
    </div>
  );
}
