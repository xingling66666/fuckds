import { useCallback, useEffect, useState } from 'react';

import { adminApi } from '../api.js';
import {
  Banner,
  Btn,
  Card,
  Chip,
  ErrorBanner,
  Stat,
  TextField,
  formatMs,
  notify,
  toast,
} from '../ui.jsx';

/**
 * 诊断页：把「为什么可能被封」摊开看。
 * 数据来自 /admin/api/diagnostics（运行中引擎，不额外发请求），
 * 体检（/doctor）和代理测试（/proxy/test）是显式触发的动作。
 */
export default function Diagnostics() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [doctor, setDoctor] = useState(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [proxy, setProxy] = useState('');
  const [proxyResult, setProxyResult] = useState(null);
  const [proxyLoading, setProxyLoading] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await adminApi('/diagnostics'));
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [load]);

  const runDoctor = async () => {
    setDoctorLoading(true);
    setDoctor(null);
    try {
      const result = await adminApi('/doctor', { method: 'POST', body: {} });
      setDoctor(result);
      toast(result.ok ? '体检通过' : '有账号未通过体检');
    } catch (err) {
      await notify(err.message, '体检失败');
    } finally {
      setDoctorLoading(false);
    }
  };

  const testProxy = async () => {
    if (!proxy.trim()) {
      toast('先填代理地址');
      return;
    }
    setProxyLoading(true);
    setProxyResult(null);
    try {
      setProxyResult(await adminApi('/proxy/test', { method: 'POST', body: { proxy: proxy.trim() } }));
    } catch (err) {
      setProxyResult({ ok: false, error: err.message });
    } finally {
      setProxyLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="page">
        <div className="loading-bar" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="page">
        <ErrorBanner message={error || '加载失败'} onRetry={load} />
      </div>
    );
  }

  const cfg = data.config || {};
  const pacing = data.pacing || {};
  const usage = data.usageShape || {};
  const accounts = data.accounts || [];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>诊断</h1>
          <p className="muted">
            风控画像、节奏闸、行为遥测与出口状态。数据来自运行中的直连引擎，不会额外发请求。
          </p>
        </div>
        <div className="page-actions">
          <Btn variant="tonal" icon="refresh" onClick={load}>
            刷新
          </Btn>
          <Btn variant="filled" icon="health_and_safety" loading={doctorLoading} onClick={runDoctor}>
            一键体检
          </Btn>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}

      <div className="stat-grid">
        <Stat
          label="行为遥测"
          icon="sensors"
          tone={cfg.telemetry ? 'ok' : 'warn'}
          value={cfg.telemetry ? '已开启' : '已关闭'}
          hint={cfg.telemetry ? '发送前上报 composeSummary / send_button_click' : '直连请求没有任何输入行为证据'}
        />
        <Stat
          label="指针轨迹"
          icon="mouse"
          tone={cfg.telemetryPointer ? 'warn' : 'neutral'}
          value={cfg.telemetryPointer ? '上报' : '关闭'}
          hint="线上由远端 interaction_sample_rate 控制"
        />
        <Stat
          label="出口"
          icon="public"
          tone={(data.exits || []).length > 1 ? 'ok' : 'warn'}
          value={`${(data.exits || []).length} 个`}
          hint={data.exits?.[0] || '本机 IP'}
        />
        <Stat
          label="会话续聊"
          icon="chat"
          tone={cfg.stickyChat ? 'ok' : 'warn'}
          value={cfg.stickyChat ? `每会话 ${cfg.sessionReuse} 轮` : '关闭'}
          hint={`空闲有效期 ${formatMs(cfg.sessionTtlMs)}`}
        />
      </div>

      <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))' }}>
        <Card title="节奏闸" subtitle="直连请求发送前的限速与用量上限">
          <dl className="kv">
            <dt>最小间隔</dt>
            <dd>{formatMs(pacing.minRequestIntervalMs)} + 抖动 {formatMs(pacing.requestJitterMs)}</dd>
            <dt>突发窗口</dt>
            <dd>
              {pacing.burstMax} 次 / {formatMs(pacing.burstWindowMs)}
            </dd>
            <dt>每日上限</dt>
            <dd>{pacing.dailyMax > 0 ? `${pacing.dailyMax} 次` : '不限'}</dd>
            <dt>活跃时段</dt>
            <dd>{pacing.activeHours || '全天'}</dd>
            <dt>单请求最大换号</dt>
            <dd>{pacing.maxAccountSwitches ?? 1}</dd>
            <dt>大 prompt 阈值</dt>
            <dd>{cfg.bigPromptChars ? `${cfg.bigPromptChars} 字符` : '—'}</dd>
            <dt>1 小时字符上限</dt>
            <dd>{cfg.windowCharsLimit ? `${cfg.windowCharsLimit} 字符` : '不限'}</dd>
          </dl>
        </Card>

        <Card title="用量形态" subtitle="长期 bigRequests 不为 0 说明还在高危形态">
          <dl className="kv">
            <dt>总请求</dt>
            <dd className="numeric">{usage.requests ?? 0}</dd>
            <dt>大 prompt 请求</dt>
            <dd className="numeric">{usage.bigRequests ?? 0}</dd>
            <dt>触发限流/长休</dt>
            <dd className="numeric">{usage.throttles ?? 0}</dd>
            <dt>最大 prompt</dt>
            <dd className="numeric">{usage.maxPromptChars ?? 0} 字符</dd>
            <dt>最近 1 小时字符</dt>
            <dd className="numeric">{usage.windowChars ?? 0}</dd>
            <dt>当前并发</dt>
            <dd className="numeric">{data.busy ?? 0}</dd>
          </dl>
        </Card>
      </div>

      <Card title="出口列表" subtitle="一号一出口；多号共用同一 IP 是高危形态">
        <div className="row">
          {(data.exits || []).map((exit, index) => (
            <Chip key={index} tone={index === 0 && (data.exits || []).length === 1 ? 'warn' : 'neutral'}>
              #{index + 1} {exit}
            </Chip>
          ))}
        </div>
      </Card>

      <Card title={`账号风控画像（${accounts.length} 个）`} subtitle="设备 / 数美 / ds_did / cookies / 最近失败类型">
        {accounts.length ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Token</th>
                  <th>设备 ID</th>
                  <th>数美设备号</th>
                  <th>ds_did</th>
                  <th>Cookies</th>
                  <th>状态</th>
                  <th>最近失败</th>
                  <th>吊销次数</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account) => (
                  <tr key={account.index}>
                    <td className="numeric">{account.index}</td>
                    <td className="mono">{account.token}</td>
                    <td className="mono">{account.deviceId || '—'}</td>
                    <td className="mono">{account.shumeiDeviceId || '—'}</td>
                    <td className="mono">{account.dsDid || '—'}</td>
                    <td className="numeric">{account.cookieCount ?? 0}</td>
                    <td>
                      {account.authFailed ? (
                        <Chip tone="error">不可用</Chip>
                      ) : account.available ? (
                        <Chip tone="ok">可用</Chip>
                      ) : (
                        <Chip tone="warn">冷却 {formatMs(account.cooldownMs)}</Chip>
                      )}
                    </td>
                    <td>
                      {account.lastFailureKind ? (
                        <Chip tone="warn">{account.lastFailureKind}</Chip>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="numeric">{account.revokedCount ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty muted">当前没有运行中的账号</div>
        )}
      </Card>

      <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))' }}>
        <Card title="登录态体检" subtitle="逐个 token 调只读接口探活，不会触发风控动作">
          {doctor ? (
            doctor.results?.length ? (
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th>Token</th>
                      <th>状态</th>
                      <th>code</th>
                      <th>消息</th>
                    </tr>
                  </thead>
                  <tbody>
                    {doctor.results.map((row, index) => (
                      <tr key={index}>
                        <td className="mono">{row.token}</td>
                        <td>
                          {row.alive ? <Chip tone="ok">正常</Chip> : <Chip tone="error">失效</Chip>}
                        </td>
                        <td className="numeric">{row.code ?? '—'}</td>
                        <td className="muted">{row.msg || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Banner tone="info" icon="info">
                体检完成：{doctor.ok ? '全部正常' : '存在异常'}
              </Banner>
            )
          ) : (
            <div className="empty muted">点右上角「一键体检」开始</div>
          )}
        </Card>

        <Card title="代理测试" subtitle="起一个无头浏览器走该代理访问 ipinfo，http / socks5 都能测">
          <div className="stack">
            <TextField
              label="代理地址"
              placeholder="http://user:pass@host:port 或 socks5://host:port"
              value={proxy}
              onChange={setProxy}
            />
            <div className="row">
              <Btn variant="filled" icon="network_check" loading={proxyLoading} onClick={testProxy}>
                测试代理
              </Btn>
            </div>
            {proxyResult ? (
              proxyResult.ok ? (
                <Banner tone="ok" icon="check_circle">
                  {proxyResult.ip} · {proxyResult.country} {proxyResult.city} · {proxyResult.org} · {formatMs(proxyResult.ms)}
                  {proxyResult.warning ? `（${proxyResult.warning}）` : ''}
                </Banner>
              ) : (
                <Banner tone="error" icon="error_outline">
                  {proxyResult.error || '测试失败'}
                </Banner>
              )
            ) : null}
          </div>
        </Card>
      </div>
    </div>
  );
}
