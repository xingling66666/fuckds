import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { ApiError } from '../errors.mjs';
import { escapeHtml, readJsonBody, requireApiKey, sendHtml, sendJson } from '../http.mjs';
import {
  addTokens,
  loadTokenRecords,
  loadTokens,
  maskToken,
  saveTokens,
} from '../auth.mjs';
import { applyConfigValues } from '../config.mjs';
import { getTokenMeta } from '../token-meta.mjs';
import { openConfigStore } from '../config-store.mjs';
import { openTokenStore } from '../token-store.mjs';
import { loadPlaywright } from '../browser/playwright.mjs';
import { describeProxy } from '../proxy.mjs';

/** 编译进二进制的后台静态资源（scripts/embed-web.mjs 生成；源码模式下可以为空） */
let embeddedWeb = { getWebAsset: () => null, count: 0 };
try {
  const mod = await import('./web-assets.generated.mjs');
  embeddedWeb = { getWebAsset: mod.getWebAsset, count: mod.WEB_ASSET_COUNT ?? 0 };
} catch {
  /* 没生成过就用磁盘上的 web/dist */
}
import { loginWithBrowser, persistLogin } from '../browser/login.mjs';

/** 自动登录会话（单例） */
let autoLogin = null;
import { modelsResponse } from '../openai/response.mjs';

/**
 * 后台管理接口 + 静态页面托管。
 *
 * 设计目标：把所有「要开终端敲命令」的日常操作搬到网页上——
 * 看状态、换 token（号池）、校验登录态、试调用、看日志、改配置、重启。
 *
 * 安全边界：
 * - 静态页面本身不敏感，可以公开；
 * - /admin/api/* 在配置了 API_KEY 时要求同样的 key，否则只依赖 HOST 是回环地址
 *   （和服务本体的鉴权策略一致，默认 127.0.0.1 只监听本机）。
 */

/**
 * 允许在后台里修改的配置项。
 *
 * 保存后会写入 SQLite（data/config.db）并**原地热更**运行中的 config，
 * 只有 restartKeys 里的项需要重启进程（监听地址 / 端口 / 引擎实例 / 浏览器信号量 / 启动预热）。
 */
const ENV_SCHEMA = [
  { key: 'DEEPSEEK_SEARCH', label: '智能搜索', type: 'boolean', help: '让网页版默认打开「智能搜索」（即时生效）' },
  { key: 'DEFAULT_MODEL', label: '默认模型名', type: 'text', help: '请求没写 model 时使用的名字（即时生效）' },
  { key: 'LOG_LEVEL', label: '日志级别', type: 'select', options: ['error', 'warn', 'info', 'debug', 'trace'], help: '即时生效' },
  { key: 'CONCURRENCY', label: '并发数', type: 'number', min: 1, max: 64, help: '浏览器信号量在启动时创建，修改后需重启' },
  { key: 'QUEUE_LIMIT', label: '排队上限', type: 'number', min: 1, max: 4096, help: '浏览器信号量在启动时创建，修改后需重启' },
  { key: 'REQUEST_TIMEOUT_MS', label: '单次超时（毫秒）', type: 'number', min: 1000, help: '即时生效' },
  { key: 'FIRST_TOKEN_TIMEOUT_MS', label: '首字超时（毫秒）', type: 'number', min: 1000, help: '即时生效' },
  { key: 'MAX_PROMPT_CHARS', label: '输入框上限（字符）', type: 'number', min: 1000, help: '即时生效' },
  { key: 'MAX_ATTACHMENT_CHARS', label: '附件上限（字符）', type: 'number', min: 1000, help: '即时生效' },
  { key: 'OVERFLOW_TO_ATTACHMENT', label: '超长转附件', type: 'boolean', help: '关掉后超长上下文直接返回 413（即时生效）' },
  { key: 'WARMUP', label: '启动时预热', type: 'boolean', help: '只在进程启动时执行，修改后需重启' },
  { key: 'SAVE_ARTIFACTS', label: '保存调试产物', type: 'boolean', help: '即时生效' },
  { key: 'ACCOUNT_COOLDOWN_MS', label: '限流冷却（毫秒）', type: 'number', min: 1000, help: '即时生效' },
  { key: 'CORS_ORIGIN', label: '跨域来源', type: 'text', help: 'Access-Control-Allow-Origin，* 表示允许所有（即时生效）' },
  { key: 'HOST', label: '监听地址', type: 'text', help: '改完重启才生效，建议保持 127.0.0.1' },
  { key: 'PORT', label: '监听端口', type: 'number', min: 1, max: 65535, help: '改完重启才生效' },
  { key: 'API_KEY', label: 'API Key', type: 'password', help: '设置后 API 和后台接口都会要求鉴权，留空表示不鉴权（即时生效）' },

  // ---- 反封 / 行为遥测 / 节奏 ----
  { key: 'DEEPSEEK_THINKING', label: '深度思考', type: 'select', options: ['always', 'never', 'auto'], help: '原生深度思考开关（即时生效）', group: '反封与遥测' },
  { key: 'DEEPSEEK_DEVICE_PROFILE', label: '设备画像', type: 'select', options: ['chrome-win', 'chrome-android'], help: '同一账号固定一种，别来回切', group: '反封与遥测' },
  { key: 'DEEPSEEK_CLIENT_VERSION', label: '客户端版本', type: 'text', help: 'x-client-version，跟随网页端版本', group: '反封与遥测' },
  { key: 'DEEPSEEK_SHUMEI_ID', label: '数美设备号', type: 'text', help: '可选兜底；登录时会自动抓取并入库', group: '反封与遥测' },
  { key: 'DEEPSEEK_TELEMETRY', label: '行为遥测直报', type: 'boolean', help: '发 completion 前向 /api/v0/telemetry 上报真人输入事件', group: '反封与遥测' },
  { key: 'DEEPSEEK_TELEMETRY_POINTER', label: '上报指针轨迹', type: 'boolean', help: '线上由远端采样控制（默认 0），谨慎开启', group: '反封与遥测' },
  { key: 'DEEPSEEK_TELEMETRY_DS_DID', label: '覆盖 ds_did', type: 'text', help: '留空则按账号自动生成/使用登录抓到的值', group: '反封与遥测' },
  { key: 'DEEPSEEK_COLD_START', label: '冷启动序列', type: 'boolean', help: '拉配置 / 配置回执，让账号有“网页打开过”的痕迹', group: '反封与遥测' },
  { key: 'DEEPSEEK_COLDSTART_DECLARE_DEVICE', label: '冷启动声明设备', type: 'boolean', help: '危险：设备与 token 不匹配可能直接吊销 token，默认关闭', group: '反封与遥测' },
  { key: 'DEEPSEEK_COOKIES_WARMUP', label: '冷启动收 cookie', type: 'boolean', help: '先 GET 首页收 cookie', group: '反封与遥测' },
  { key: 'DEEPSEEK_HUMAN_TIMING', label: '拟人时序', type: 'boolean', help: 'PoW 补时 + 发送前输入停顿', group: '反封与遥测' },
  { key: 'DEEPSEEK_SESSION_REUSE', label: '会话续聊轮数', type: 'number', min: 0, max: 100, help: '同一会话最多连续发 N 轮；0 = 每轮新会话（不推荐）', group: '反封与遥测' },
  { key: 'DEEPSEEK_STICKY_CHAT', label: '粘性会话', type: 'boolean', help: '同一段对话续聊只发增量，避免 1:1 新建会话指纹', group: '反封与遥测' },
  { key: 'DEEPSEEK_CONVERSATION_TTL_MS', label: '会话空闲有效期（毫秒）', type: 'number', min: 1000, help: '超过就重开新会话', group: '反封与遥测' },
  { key: 'DEEPSEEK_PROXIES', label: '出口代理列表', type: 'text', help: '逗号/分号分隔；按账号下标粘性绑定，一号一出口', group: '反封与遥测' },
  { key: 'DEEPSEEK_MIN_INTERVAL_MS', label: '最小发送间隔（毫秒）', type: 'number', min: 0, help: '两次请求之间的最小间隔', group: '节奏控制' },
  { key: 'DEEPSEEK_JITTER_MS', label: '间隔抖动（毫秒）', type: 'number', min: 0, help: '在最小间隔上再加 0~N 毫秒随机', group: '节奏控制' },
  { key: 'DEEPSEEK_BURST_MAX', label: '突发上限', type: 'number', min: 0, help: '任意窗口内最多发送次数（0 = 不限）', group: '节奏控制' },
  { key: 'DEEPSEEK_BURST_WINDOW_MS', label: '突发窗口（毫秒）', type: 'number', min: 1000, help: '默认 60 秒', group: '节奏控制' },
  { key: 'DEEPSEEK_DAILY_MAX', label: '每日上限', type: 'number', min: 0, help: '单账号每日最多请求数（0 = 不限）', group: '节奏控制' },
  { key: 'DEEPSEEK_ACTIVE_HOURS', label: '活跃时段', type: 'text', help: '如 09:00-23:30；留空 = 全天', group: '节奏控制' },
  { key: 'MAX_ACCOUNT_SWITCHES', label: '单请求最大换号数', type: 'number', min: 0, help: '避免一次请求把全池账号撞一遍', group: '节奏控制' },
  { key: 'BIG_PROMPT_CHARS', label: '大 prompt 告警阈值', type: 'number', min: 0, help: '超过就计入 bigRequests', group: '节奏控制' },
  { key: 'WINDOW_CHARS_LIMIT', label: '1 小时累计字符上限', type: 'number', min: 0, help: '超过就强制长休（0 = 不限）', group: '节奏控制' },
  { key: 'BROWSER_USER_DATA_DIR', label: '浏览器 profile 目录', type: 'text', help: '可选；填了会保留 localStorage/数美指纹/cookie，注意一号一目录', group: '反封与遥测' },
  { key: 'TOOL_MARKER_STYLE', label: '工具调用标记风格', type: 'select', options: ['invisible', 'legacy'], help: 'invisible=零宽 Unicode 分隔符（默认，空气调用）；legacy=?tool_use{...}', group: '反封与遥测' },
];

/** 真正必须重启才能生效的键：监听 socket / 引擎实例 / 浏览器信号量 / 启动预热都是构造时决定的 */
const RESTART_KEYS = ['HOST', 'PORT', 'CONCURRENCY', 'QUEUE_LIMIT', 'WARMUP'];

/** GET 时 API_KEY 不回显真实值，PUT 时收到这个占位符表示「没改」 */
const MASKED_API_KEY = '••••••••';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function createAdminHandler({ config, logger, web }) {
  const log = logger.child('admin');
  const rootDir = config.rootDir;
  const distDir = path.join(rootDir, 'web', 'dist');
  const authFile = config.authFile;
  const serverLog = path.join(config.dataDir, 'server.log');
  const ctlScript = path.join(rootDir, 'scripts', 'server-ctl.mjs');

  /** 配置存储是 SQLite；loadConfig 默认挂到 config.store 上，这里兼容手工构造的 config */
  function configStore() {
    if (!config.store) {
      config.store = openConfigStore({ dataDir: config.dataDir, rootDir });
      config.dbFile = config.store.dbFile;
    }
    return config.store;
  }

  function configDbFile() {
    return config.dbFile ?? config.store?.dbFile ?? path.join(config.dataDir, 'config.db');
  }

  /** 同一时间只跑一批 token 校验，避免把账号打爆 */
  let verifying = false;

  /** @returns {Promise<boolean>} 是否已经处理（false 交给上层 404） */
  return async function handleAdmin(req, res, url) {
    if (url.pathname !== '/admin' && !url.pathname.startsWith('/admin/')) return false;

    if (url.pathname === '/admin') {
      res.writeHead(301, { Location: '/admin/' });
      res.end();
      return true;
    }

    if (url.pathname.startsWith('/admin/api/')) {
      requireApiKey(req, config, { message: '需要 API Key' });
      try {
        await handleApi(req, res, url);
      } catch (err) {
        const apiError = err instanceof ApiError ? err : new ApiError(500, err.message);
        if (!(err instanceof ApiError)) log.error('后台接口失败:', err);
        sendJson(res, apiError.status, { error: { message: apiError.message, status: apiError.status } });
      }
      return true;
    }

    serveStatic(req, res, url);
    return true;
  };

  /* ------------------------------------------------------------------ *
   * API
   * ------------------------------------------------------------------ */

  async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /admin/api/overview') {
      return sendJson(res, 200, buildOverview());
    }

    if (route === 'POST /admin/api/login') {
      if (autoLogin?.state === 'running') return sendJson(res, 409, { ok: false, error: '已有登录任务在进行' });
      const body = await readJsonBody(req, 64 * 1024);
      const email = String(body.email || config.login?.email || '').trim();
      const password = String(body.password || config.login?.password || '');
      if (!email || !password) return sendJson(res, 400, { ok: false, error: '缺少邮箱或密码（DS_EMAIL / DS_PASSWORD）' });

      autoLogin = { state: 'running', startedAt: Date.now(), error: '', result: null, page: null };
      (async () => {
        let page;
        try {
          page = await web.newPage();
          autoLogin.page = page;
          const out = await loginWithBrowser(page, {
            email,
            password,
            log: (m) => logger.info(`[login] ${m}`),
            mail: {
              user: config.mail?.user || '',
              pass: config.mail?.pass || '',
              imap: { host: config.mail?.imapHost, port: config.mail?.imapPort, secure: true, mailbox: 'INBOX' },
              smtp: { host: config.mail?.smtpHost, port: config.mail?.smtpPort, secure: true },
              from: config.mail?.from || config.mail?.user || '',
              codeTimeoutMs: config.mail?.codeTimeoutMs || 120000,
              codeRegex: '(?<!\\d)(\\d{6})(?!\\d)',
            },
          });
          persistLogin({ config, ...out });
          // 同步写入 SQLite 号池（含设备 id / 数美设备号 / ds_did / cookies）
          try {
            addTokens(config, [out.token], {
              source: 'login',
              deviceId: out.deviceId || null,
              shumeiDeviceId: out.shumeiDeviceId || null,
              dsDid: out.dsDid || null,
              cookies: out.cookies || null,
            });
          } catch (err) {
            logger.warn(`[login] 写入号池失败: ${err.message}`);
          }
          // 自动登录只产出一个新 token：要**追加**进号池（addTokens），
          // 不能 reloadTokens —— 那是"整池替换"，会把池里其它还活着的号一起丢掉。
          if (typeof web.addTokens === 'function') web.addTokens([out.token]);
          else if (typeof web.reloadTokens === 'function') web.reloadTokens([out.token]);
          autoLogin.state = 'ok';
          autoLogin.result = {
            token: `${out.token.slice(0, 8)}…`,
            deviceId: out.deviceId || null,
            shumeiDeviceId: out.shumeiDeviceId || null,
            dsDid: out.dsDid || null,
            cookieCount: out.cookies?.length || 0,
          };
        } catch (err) {
          autoLogin.state = 'error';
          autoLogin.error = err.message;
          logger.warn(`[login] 失败: ${err.message}`);
        } finally {
          await page?.close().catch(() => {});
          autoLogin.page = null;
        }
      })();
      return sendJson(res, 202, { ok: true, state: 'running' });
    }

    if (route === 'GET /admin/api/login/status') {
      if (!autoLogin) return sendJson(res, 200, { ok: true, state: 'idle' });
      return sendJson(res, 200, {
        ok: autoLogin.state !== 'error',
        state: autoLogin.state,
        startedAt: autoLogin.startedAt,
        error: autoLogin.error || null,
        result: autoLogin.result,
      });
    }

    if (route === 'GET /admin/api/login/screenshot') {
      if (!autoLogin?.page) return sendJson(res, 404, { ok: false, error: '没有进行中的登录' });
      const buf = await autoLogin.page.screenshot().catch(() => null);
      if (!buf) return sendJson(res, 404, { ok: false, error: '截图失败' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buf.length });
      return res.end(buf);
    }

    if (route === 'POST /admin/api/login/cancel') {
      if (autoLogin?.page) await autoLogin.page.close().catch(() => {});
      if (autoLogin) autoLogin.state = 'cancelled';
      return sendJson(res, 200, { ok: true, state: autoLogin?.state || 'idle' });
    }

    if (route === 'GET /admin/api/accounts') {
      return sendJson(res, 200, buildAccounts());
    }

    if (route === 'POST /admin/api/accounts/revoke') {
      const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
      const store = tokenStoreSafe();
      if (!store) throw new ApiError(500, '号池数据库不可用');
      const token = resolveTokenByIndex(store, body);
      const reason = String(body?.reason || '手动标记');
      store.markRevoked(token, reason);
      reloadMainPool();
      return sendJson(res, 200, { ok: true, token: maskToken(token), poolCounts: store.counts() });
    }

    if (route === 'POST /admin/api/accounts/restore') {
      const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
      const store = tokenStoreSafe();
      if (!store) throw new ApiError(500, '号池数据库不可用');
      const token = resolveTokenByIndex(store, body);
      store.markOk(token);
      reloadMainPool();
      return sendJson(res, 200, { ok: true, token: maskToken(token), poolCounts: store.counts() });
    }

    if (route === 'POST /admin/api/accounts/remove') {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      return sendJson(res, 200, removeAccount(body));
    }

    if (route === 'POST /admin/api/proxy/test') {
      const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
      return sendJson(res, 200, await testProxy(body?.proxy));
    }

    if (route === 'GET /admin/api/diagnostics') {
      sendJson(res, 200, await buildDiagnostics());
      return;
    }
    if (route === 'POST /admin/api/doctor') {
      sendJson(res, 200, await runDoctor());
      return;
    }
    if (route === 'GET /admin/api/config') {
      return sendJson(res, 200, buildConfig());
    }

    if (route === 'PUT /admin/api/config') {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      return sendJson(res, 200, saveConfig(body));
    }

    if (route === 'GET /admin/api/logs') {
      const lines = clampInt(url.searchParams.get('lines'), 50, 5000, 300);
      return sendJson(res, 200, readLogTail(lines));
    }

    if (route === 'POST /admin/api/restart') {
      return sendJson(res, 200, await restartServer());
    }

    throw new ApiError(404, `未知接口: ${route}`, { code: 'not_found' });
  }

  /**
   * 诊断面板：把「为什么可能被封」这件事摊开给你看。
   * 数据全部来自运行中的引擎，不额外发请求（除了 doctor 按钮）。
   */
  async function buildDiagnostics() {
    const status = web.status();
    const records = loadTokenRecords(config);
    return {
      ok: true,
      now: new Date().toISOString(),
      engine: status.engine,
      exits: (config.deepseek.proxies || []).length ? config.deepseek.proxies.map(String) : ['本机 IP（同 IP 多号是高危形态）'],
      usageShape: status.usageShape ?? null,
      pacing: status.pacing ?? null,
      accounts: (status.accounts ?? []).map((a, i) => ({
        ...a,
        deviceSource: a.deviceSource ?? records[i]?.source ?? 'unknown',
        revokedCount: getTokenMeta(config.dataDir, records[i]?.token || '').revokedCount || 0,
      })),
      config: {
        sessionReuse: config.deepseek.sessionReuse,
        stickyChat: config.runtime.stickyChat,
        sessionTtlMs: config.deepseek.conversationTtlMs,
        maxPromptChars: config.runtime.maxPromptChars,
        bigPromptChars: config.runtime.bigPromptChars,
        windowCharsLimit: config.runtime.windowCharsLimit,
        coldStartDeclareDevice: config.deepseek.coldStartDeclareDevice,
        telemetry: config.deepseek.telemetry,
        telemetryPointer: config.deepseek.telemetryPointer,
        proxies: config.deepseek.proxies?.length || 0,
        minRequestIntervalMs: config.runtime.minRequestIntervalMs,
        requestJitterMs: config.runtime.requestJitterMs,
        burstMax: config.runtime.burstMax,
        burstWindowMs: config.runtime.burstWindowMs,
        dailyMax: config.runtime.dailyMax,
        activeHours: config.runtime.activeHours,
        maxAccountSwitches: config.runtime.maxAccountSwitches,
      },
    };
  }

  /** 手动体检：逐个 token 探活（只读接口，不会触发风控动作） */
  async function runDoctor() {
    if (verifying) throw new ApiError(409, '已有校验任务在进行，请稍后再试');
    verifying = true;
    try {
      const records = loadTokenRecords(config);
      const results = [];
      for (const row of records) {
        // 浏览器探活：用当前登录态打开首页，看是否被踢回 /sign_in
        const health = await web.probe().catch((err) => ({ alive: false, code: null, msg: err.message }));
        const meta = getTokenMeta(config.dataDir, row.token);
        results.push({
          token: maskToken(row.token),
          deviceId: row.deviceId || null,
          source: row.source || meta.source || null,
          revokedCount: meta.revokedCount || 0,
          alive: health.alive,
          code: health.code ?? null,
          msg: health.msg || '',
        });
      }
      return { ok: results.every((r) => r.alive), results };
    } finally {
      verifying = false;
    }
  }

  function buildOverview() {
    const status = web.status();
    const saved = loadTokens(config);
    const models = modelsResponse().data.map((m) => m.id);
    return {
      ok: true,
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      now: new Date().toISOString(),
      ...status,
      models,
      savedTokens: saved.map(maskToken),
      savedCount: saved.length,
      config: {
        host: config.server.host,
        port: config.server.port,
        engine: 'direct',
        browserTransport: config.runtime.browserTransport,
        thinking: config.deepseek.thinking,
        search: config.deepseek.search,
        concurrency: config.runtime.concurrency,
        queueLimit: config.runtime.queueLimit,
        requestTimeoutMs: config.runtime.requestTimeoutMs,
        maxPromptChars: config.runtime.maxPromptChars,
        overflowToAttachment: config.runtime.overflowToAttachment,
        warmup: config.runtime.warmup,
        logLevel: config.logLevel,
        apiKeySet: Boolean(config.server.apiKey),
        deviceProfile: config.deepseek.deviceProfile,
        // 反封相关（后台要能看到，不然改了配置也不知道生效没）
        clientVersion: config.deepseek.clientVersion,
        locale: config.deepseek.locale,
        sessionReuse: config.deepseek.sessionReuse,
        conversationTtlMs: config.deepseek.conversationTtlMs,
        coldStart: config.deepseek.coldStart,
        coldStartDeclareDevice: config.deepseek.coldStartDeclareDevice,
        maxPromptCharsEffective: config.runtime.maxPromptChars,
        bigPromptChars: config.runtime.bigPromptChars,
        windowCharsLimit: config.runtime.windowCharsLimit,
        maxAccountSwitches: config.runtime.maxAccountSwitches,
        telemetry: config.deepseek.telemetry,
        telemetryPointer: config.deepseek.telemetryPointer,
        proxies: config.deepseek.proxies?.length || 0,
        stickyChat: config.runtime.stickyChat,
        minRequestIntervalMs: config.runtime.minRequestIntervalMs,
        requestJitterMs: config.runtime.requestJitterMs,
        burstMax: config.runtime.burstMax,
        burstWindowMs: config.runtime.burstWindowMs,
        dailyMax: config.runtime.dailyMax,
        activeHours: config.runtime.activeHours,
        promptStyle: config.runtime.promptStyle,
        toolMarkerStyle: config.runtime.toolMarkerStyle,
      },
      files: {
        authFile,
        logFile: serverLog,
        // 配置持久化已从 .env 改为 SQLite；envFile 保留为兼容别名（指向同一个 db 文件）
        configDb: configDbFile(),
        envFile: configDbFile(),
        dataDir: config.dataDir,
        distDir,
        distBuilt: fs.existsSync(path.join(distDir, 'index.html')),
      },
      node: process.version,
    };
  }

  function tokenStoreSafe() {
    try {
      return openTokenStore({ dataDir: config.dataDir });
    } catch {
      return null;
    }
  }

  /** 把主池重新灌进运行中的引擎（改池/加号后调用） */
  function reloadMainPool() {
    const store = tokenStoreSafe();
    if (!store) return null;
    const main = store
      .list('main')
      .filter((r) => (r.status || 'ok') !== 'revoked')
      .map((r) => r.token)
      .filter(Boolean);
    if (typeof web?.reloadTokens === 'function') return web.reloadTokens(main, { allowEmpty: true });
    return null;
  }

  /**
   * 测代理：真起一个无头 Chromium 走这个代理访问 ipinfo，
   * 这样 http / socks5 都能测（Node 原生 fetch 不支持代理，undici 又不支持 socks5）。
   */
  async function testProxy(raw) {
    const info = describeProxy(raw);
    if (!info.proxy) return { ok: false, error: '代理为空' };
    const t0 = Date.now();
    const { chromium } = await loadPlaywright();
    let browser = null;
    try {
      browser = await chromium.launch({
        headless: true,
        proxy: { server: info.proxy },
        args: ['--no-sandbox'],
      });
      const page = await browser.newPage();
      await page.goto('https://ipinfo.io/json', { timeout: 25_000, waitUntil: 'domcontentloaded' });
      const body = await page.evaluate(() => document.body.innerText).catch(() => '');
      const data = JSON.parse(body);
      return {
        ok: true,
        ms: Date.now() - t0,
        proxy: info.proxy,
        scheme: info.scheme,
        warning: info.warning,
        ip: data.ip,
        country: data.country,
        city: data.city,
        org: data.org,
      };
    } catch (err) {
      return {
        ok: false,
        ms: Date.now() - t0,
        proxy: info.proxy,
        scheme: info.scheme,
        warning: info.warning,
        error: `连不上：${err.message.split('\n')[0]}`,
      };
    } finally {
      await browser?.close().catch(() => {});
    }
  }

  /** 按「完整 token」或「列表序号」定位一枚 token */
  function resolveTokenByIndex(store, body) {
    let token = String(body?.token || '').trim();
    if (token && store.get(token)) return token;
    const index = Number.parseInt(body?.index, 10);
    const shown = loadTokenRecords(config);
    const list = shown.length ? shown : store.list();
    if (!Number.isFinite(index) || index < 1 || index > list.length) {
      throw new ApiError(400, `序号不合法：${body?.index}（当前列表 ${list.length} 个）`);
    }
    return list[index - 1].token;
  }

  function buildAccounts() {
    const status = web.status();
    const saved = loadTokens(config);
    const store = tokenStoreSafe();
    const poolMap = new Map();
    let counts = { main: 0, solver: 0 };
    try {
      for (const row of store?.list() || []) poolMap.set(row.token, row.pool || 'main');
      // 上面 poolMap 只存池名；状态直接从记录里读
      counts = store?.counts?.() || counts;
    } catch {}
    let savedAt = null;
    try {
      savedAt = JSON.parse(fs.readFileSync(authFile, 'utf8')).savedAt ?? null;
    } catch {
      savedAt = null;
    }
    // 保留完整字段（status/revoked* 也要，否则界面上的「已吊销」永远是 ok）
    const records = loadTokenRecords(config);
    return {
      runtime: status.accounts ?? [],
      poolSize: status.accounts?.length ?? 0,
      saved: records.length
        ? records.map((row, index) => ({
            index: index + 1,
            token: maskToken(row.token),
            deviceId: row.deviceId,
            shumeiDeviceId: row.shumeiDeviceId || null,
            dsDid: row.dsDid || null,
            cookieCount: (() => {
              try {
                const list = JSON.parse(row.cookies || '[]');
                return Array.isArray(list) ? list.length : 0;
              } catch {
                return 0;
              }
            })(),
            source: row.source,
            pool: poolMap.get(row.token) || 'main',
            status: row.status || 'ok',
            revokedAt: row.revokedAt || null,
            revokedReason: row.revokedReason || null,
            revoked: (getTokenMeta(config.dataDir, row.token).revokedCount || 0) || 0,
          }))
        : saved.map((token, index) => ({ index: index + 1, token: maskToken(token) })),
      savedAt,
      poolCounts: counts,
      authFile,
      dbFile: configDbFile(),
      store: 'sqlite',
      engine: status.engine,
      token: status.token,
      exits: status.exits ?? [],
      pacing: status.pacing ?? null,
      usageShape: status.usageShape ?? null,
      restartRequiredForTokens: false,
    };
  }

  function removeAccount(body) {
    const index = Number.parseInt(body?.index, 10);
    const tokens = loadTokens(config);
    if (!Number.isFinite(index) || index < 1 || index > tokens.length) {
      throw new ApiError(400, `要删除的序号不合法：${body?.index}`);
    }
    const removed = tokens.splice(index - 1, 1);
    if (!tokens.length) {
      throw new ApiError(400, '这是最后一个 token，删掉后号池就空了。请先在账号页用账号密码登录添加新号。');
    }
    saveTokens(config, tokens);
    const applied = typeof web.reloadTokens === 'function' ? web.reloadTokens(tokens) : null;
    log.info(`已删除号池第 ${index} 个 token（热更新）`, applied || {});
    return {
      ok: true,
      removed: removed.map(maskToken),
      savedCount: tokens.length,
      restartRequired: false,
      applied,
      message: '已从数据库删除并热更新引擎，无需重启。',
    };
  }

  function buildConfig() {
    const dbFile = configDbFile();
    const values = {};
    for (const item of ENV_SCHEMA) {
      const current = currentEffective(item.key);
      values[item.key] = current === undefined || current === null ? '' : String(current);
    }
    return {
      // 兼容旧前端字段：envFile 现在指向 SQLite 文件
      envFile: dbFile,
      configDb: dbFile,
      dbFile,
      storage: 'sqlite',
      exists: fs.existsSync(dbFile),
      schema: ENV_SCHEMA,
      values,
      restartKeys: RESTART_KEYS,
      note: '修改会写入 data/config.db 并即时生效，无需重启；HOST / PORT / CONCURRENCY / QUEUE_LIMIT / WARMUP 需要重启后生效。',
    };
  }

  function saveConfig(body) {
    const incoming = body?.values;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      throw new ApiError(400, 'values 必须是对象');
    }
    const updates = {};
    for (const item of ENV_SCHEMA) {
      if (!(item.key in incoming)) continue;
      const value = validateEnvValue(item, incoming[item.key]);
      // API_KEY 没改时 GET 会回显掩码占位符，别把占位符当成新 key 存进去
      if (item.key === 'API_KEY' && value === MASKED_API_KEY) continue;
      updates[item.key] = value;
    }
    const saved = Object.keys(updates);
    if (!saved.length) throw new ApiError(400, '没有需要保存的配置');

    // 1) 落盘 SQLite（重启后仍然生效）  2) 原地热更运行中的 config
    configStore().setMany(updates);
    const applied = applyConfigValues(config, updates);
    // LOG_LEVEL 是 logger 构造时捕获的阈值：热更后让所有 child logger 一起生效
    logger.setLevel?.(config.logLevel);

    const restartRequired = saved.some((key) => RESTART_KEYS.includes(key));
    const dbFile = configDbFile();
    log.info('配置已保存到 SQLite', { keys: saved, applied, restartRequired });
    return {
      ok: true,
      storage: 'sqlite',
      dbFile,
      envFile: dbFile,
      saved,
      applied: true,
      restartRequired,
      message: restartRequired
        ? '已保存；HOST / PORT / CONCURRENCY / QUEUE_LIMIT / WARMUP 需要重启后生效，其余已即时生效。'
        : '已保存并即时生效',
    };
  }

  function validateEnvValue(item, raw) {
    const value = raw === undefined || raw === null ? '' : String(raw).trim();
    if (item.type === 'boolean') {
      if (!['true', 'false', ''].includes(value)) {
        throw new ApiError(400, `${item.key} 只能是 true / false`);
      }
      return value === '' ? 'false' : value;
    }
    if (item.type === 'number') {
      if (value === '') return '';
      const n = Number(value);
      if (!Number.isFinite(n)) throw new ApiError(400, `${item.key} 必须是数字`);
      if (item.min !== undefined && n < item.min) throw new ApiError(400, `${item.key} 不能小于 ${item.min}`);
      if (item.max !== undefined && n > item.max) throw new ApiError(400, `${item.key} 不能大于 ${item.max}`);
      return String(Math.trunc(n));
    }
    if (item.type === 'select') {
      if (!item.options.includes(value)) {
        throw new ApiError(400, `${item.key} 只能是 ${item.options.join(' / ')}`);
      }
      return value;
    }
    if (/[\r\n]/.test(value)) throw new ApiError(400, `${item.key} 不能包含换行`);
    return value;
  }

  /** 当前进程里生效的值（SQLite / 环境变量 / 默认值合并后的结果） */
  function currentEffective(key) {
    const mapping = {

      DEEPSEEK_SEARCH: String(config.deepseek.search),
      DEFAULT_MODEL: config.deepseek.defaultModel,
      LOG_LEVEL: config.logLevel,
      CONCURRENCY: String(config.runtime.concurrency),
      QUEUE_LIMIT: String(config.runtime.queueLimit),
      REQUEST_TIMEOUT_MS: String(config.runtime.requestTimeoutMs),
      FIRST_TOKEN_TIMEOUT_MS: String(config.runtime.firstTokenTimeoutMs),
      MAX_PROMPT_CHARS: String(config.runtime.maxPromptChars),
      MAX_ATTACHMENT_CHARS: String(config.runtime.maxAttachmentChars),
      OVERFLOW_TO_ATTACHMENT: String(config.runtime.overflowToAttachment),
      WARMUP: String(config.runtime.warmup),
      SAVE_ARTIFACTS: String(config.runtime.saveArtifacts),
      ACCOUNT_COOLDOWN_MS: String(config.runtime.accountCooldownMs),
      CORS_ORIGIN: config.server.cors,
      HOST: config.server.host,
      PORT: String(config.server.port),
      API_KEY: config.server.apiKey ? MASKED_API_KEY : '',
      DEEPSEEK_THINKING: config.deepseek.thinking,
      DEEPSEEK_DEVICE_PROFILE: config.deepseek.deviceProfile,
      DEEPSEEK_CLIENT_VERSION: config.deepseek.clientVersion,
      DEEPSEEK_SHUMEI_ID: config.deepseek.shumeiDeviceId || '',
      DEEPSEEK_TELEMETRY: String(config.deepseek.telemetry),
      DEEPSEEK_TELEMETRY_POINTER: String(config.deepseek.telemetryPointer),
      DEEPSEEK_TELEMETRY_DS_DID: config.deepseek.telemetryDsDid || '',
      DEEPSEEK_COLD_START: String(config.deepseek.coldStart),
      DEEPSEEK_COLDSTART_DECLARE_DEVICE: String(config.deepseek.coldStartDeclareDevice),
      DEEPSEEK_COOKIES_WARMUP: String(config.deepseek.cookiesWarmup),
      DEEPSEEK_HUMAN_TIMING: String(config.deepseek.humanTiming),
      DEEPSEEK_SESSION_REUSE: String(config.deepseek.sessionReuse),
      DEEPSEEK_STICKY_CHAT: String(config.runtime.stickyChat),
      DEEPSEEK_CONVERSATION_TTL_MS: String(config.deepseek.conversationTtlMs),
      DEEPSEEK_PROXIES: (config.deepseek.proxies || []).join(','),
      DEEPSEEK_MIN_INTERVAL_MS: String(config.runtime.minRequestIntervalMs),
      DEEPSEEK_JITTER_MS: String(config.runtime.requestJitterMs),
      DEEPSEEK_BURST_MAX: String(config.runtime.burstMax),
      DEEPSEEK_BURST_WINDOW_MS: String(config.runtime.burstWindowMs),
      DEEPSEEK_DAILY_MAX: String(config.runtime.dailyMax),
      DEEPSEEK_ACTIVE_HOURS: config.runtime.activeHours || '',
      MAX_ACCOUNT_SWITCHES: String(config.runtime.maxAccountSwitches),
      BIG_PROMPT_CHARS: String(config.runtime.bigPromptChars),
      WINDOW_CHARS_LIMIT: String(config.runtime.windowCharsLimit),
      BROWSER_USER_DATA_DIR: config.browser.userDataDir || '',
      TOOL_MARKER_STYLE: config.runtime.toolMarkerStyle || 'invisible',
    };
    return mapping[key];
  }

  function readLogTail(lines) {
    let text = '';
    try {
      const stat = fs.statSync(serverLog);
      const length = Math.min(stat.size, 512 * 1024);
      const fd = fs.openSync(serverLog, 'r');
      try {
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
        text = buffer.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { file: serverLog, exists: false, lines: [], size: 0 };
    }
    const all = text.split(/\r?\n/);
    const tail = all.slice(Math.max(0, all.length - lines - 1), -1);
    return { file: serverLog, exists: true, lines: tail, size: text.length };
  }

  async function restartServer() {
    if (!fs.existsSync(ctlScript)) {
      throw new ApiError(500, `找不到重启脚本：${ctlScript}`);
    }
    const child = spawn(process.execPath, [ctlScript, 'restart'], {
      cwd: rootDir,
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
    log.info('收到后台重启请求，已交给 server-ctl restart', { pid: child.pid });
    return {
      ok: true,
      message: '正在重启服务，页面会自动重连…',
      pid: child.pid,
    };
  }

  /* ------------------------------------------------------------------ *
   * 静态页面
   * ------------------------------------------------------------------ */

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const relative = decodeURIComponent(url.pathname.slice('/admin/'.length)) || 'index.html';

    // 单文件二进制：资源在内存里，直接发（不碰磁盘）
    if (embeddedWeb.count) {
      const hit = embeddedWeb.getWebAsset(relative) || embeddedWeb.getWebAsset('index.html');
      if (hit) {
        res.writeHead(200, {
          'Content-Type': hit.type,
          'Content-Length': hit.buffer.length,
          'Cache-Control': relative.endsWith('.html') ? 'no-cache' : 'public, max-age=3600',
        });
        if (req.method === 'HEAD') return res.end();
        return res.end(hit.buffer);
      }
    }

    const resolved = path.resolve(distDir, relative);
    const inside = resolved === distDir || resolved.startsWith(distDir + path.sep);
    const fallback = path.join(distDir, 'index.html');

    let stat = null;
    try {
      stat = inside ? fs.statSync(resolved) : null;
    } catch {
      stat = null;
    }
    let file = stat?.isFile() ? resolved : fallback;
    try {
      stat = fs.statSync(file);
    } catch {
      return sendHtml(res, 503, buildMissingPage());
    }
    if (!stat.isFile()) return sendHtml(res, 503, buildMissingPage());
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    // 流式发送：原来每次请求都把整个文件（主 JS 约 588KB）读进内存，
    // 并发访问后台时内存峰值随并发线性增长；流式只占一个小缓冲区。
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(file).on('error', () => {
      if (!res.headersSent) sendHtml(res, 503, buildMissingPage());
      else res.end();
    }).pipe(res);
  }
}

/* -------------------------------------------------------------------- *
 * 工具函数
 * -------------------------------------------------------------------- */



function clampInt(raw, min, max, fallback) {
  const n = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}



function buildMissingPage() {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>fuckds 控制台尚未构建</title>
<style>body{font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;max-width:760px;margin:48px auto;padding:0 20px;color:#1f2328}
pre{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:8px;padding:14px;overflow:auto;font-size:13px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}</style>
<h1>控制台还没构建</h1>
<p>后台前端在 <code>web/</code>（React + Vite + mdui），需要先构建一次：</p>
<pre>cd ${escapeHtml(process.cwd())}
npm --prefix web install
npm --prefix web run build</pre>
<p>构建产物输出到 <code>web/dist</code>，本页面会自动出现。开发时可另开一个终端跑 <code>npm --prefix web run dev</code>。</p>
</html>`;
}
