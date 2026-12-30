import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  ApiError,
  AuthExpiredError,
  PromptTooLongError,
  RateLimitError,
  RiskError,
  TimeoutError,
  UpstreamError,
} from '../errors.mjs';
import { sleep } from '../util.mjs';
import { AccountPool } from './account-pool.mjs';
import {
  buildBrowserHeaders,
  buildUploadHeaders,
  DEVICE_PROFILES,
  padPowDuration,
  runColdStartSequence,
  typingDelay,
} from './fingerprint.mjs';
import { PowSolver } from './pow.mjs';
import { openTokenStore } from '../token-store.mjs';
import { buildHumanEvents, loadOrCreateDsDid, postTelemetry, trackerEnrich } from './telemetry.mjs';
const sha1 = (text) => crypto.createHash('sha1').update(String(text)).digest('hex');

/**
 * 消息前缀签名。
 *
 * 必须**忽略 system/developer 的正文**：agent 框架常在 system 里塞时间戳、随机 id、
 * 变化的工具列表，正文一变签名就变 → 永远判定「不是同一段对话」→ 每轮全量重放。
 * 用户/助手/工具三类消息的内容才代表"同一段对话进行到哪了"。
 */
const prefixSignature = (messages, count) =>
  sha1(
    JSON.stringify(
      (messages || []).slice(0, count).map((m) => {
        const role = String(m?.role || '');
        if (role === 'system' || role === 'developer') return { role };
        return { role, content: m?.content ?? null, tool_calls: m?.tool_calls ?? null };
      }),
    ),
  );

import { applyPatch, createSseParser, createStreamState, createTextTracker } from './stream.mjs';

const COMPLETION_PATH = '/api/v0/chat/completion';
const UPLOAD_PATH = '/api/v0/file/upload_file';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const FILE_CACHE_TTL_MS = 30 * 60_000;
const API_ERROR_MAX_RETRIES = 3;
const API_ERROR_RETRY_DELAY_MS = 500;

/**
 * 登录态失效的账号停用多久（毫秒）。
 *
 * token 失效不会自己恢复，换 token / 重启进程之前都不该再选它；
 * 这里用一个有限的大值（而不是 Infinity），保证 /healthz 的 cooldownMs 能正常序列化。
 */
export const AUTH_INVALID_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * DeepSeek 的登录态失效不走 HTTP 401，而是 HTTP 200 + 业务错误：
 *
 *   {"code":40003,"msg":"INVALID_TOKEN","data":null}
 *
 * 只按 res.status 判定的话，这类响应会落进通用的 UpstreamError，
 * 对外表现为「登录失效被说成限流」/「单 token 时完全不标记」两种错误语义。
 *
 * 这里只认 **msg 精确等于这几个值**（不做宽松正则）：
 * 「Authorization Failed (invalid token)」这类文案分不清是真失效还是风控临时拦截，
 * 用它触发 24h 停用会把好号误锁一天（authFailed 一旦置位就不会自愈，必须换 token 才恢复）。
 */
const AUTH_INVALID_MESSAGES = new Set([
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'TOKEN_INVALID',
  'USER_NOT_FOUND',
  'NOT_LOGGED_IN',
]);

/** 上游 msg / biz_msg 是否是明确的「登录态失效」 */
export function isAuthInvalidMessage(message) {
  if (!message) return false;
  return AUTH_INVALID_MESSAGES.has(String(message).trim().toUpperCase());
}

/**
 * 判断错误是否属于「这个账号此刻不能用」，可以在同一个请求里换号重试。
 *
 * 客户端断开（499）、超时、参数类错误都跟账号无关，直接抛给调用方；
 * 限流、登录态失效、上游报错则先停用当前号再试下一个。
 */
export function isAccountScopedFailure(err) {
  if (err instanceof RateLimitError || err instanceof AuthExpiredError) return true;
  if (err instanceof UpstreamError) {
    return !(err.status === 499 || err.code === 'client_closed');
  }
  return false;
}

/**
 * 把上游业务码映射成风控类型（供 RiskError 与账号处置使用）。
 * 返回 null 表示不是风控码。
 */
export function riskFromCode(code, message = '') {
  const c = Number(code);
  if (c === 40012) return { kind: 'banned', cooldownMs: 30 * 24 * 60 * 60_000 };
  if (c === 50006) return { kind: 'muted', cooldownMs: 30 * 60_000 };
  if (c === 40029) return { kind: 'ip_restricted', cooldownMs: 30 * 60_000 };
  if (c === 40303 || c === 40304) return { kind: 'challenge', cooldownMs: 15 * 60_000 };
  const text = String(message || '');
  if (/USER_IS_BANNED|封禁|停用|banned/i.test(text)) return { kind: 'banned', cooldownMs: 30 * 24 * 60 * 60_000 };
  if (/MUTED|禁言|muted/i.test(text)) return { kind: 'muted', cooldownMs: 30 * 60_000 };
  if (/IP_ACCESS_RESTRICTED|IP.*(限制|受限)/i.test(text)) return { kind: 'ip_restricted', cooldownMs: 30 * 60_000 };
  if (/人机|验证|captcha|challenge/i.test(text)) return { kind: 'challenge', cooldownMs: 15 * 60_000 };
  return null;
}

/**
 * PoW header 缓存的安全余量（毫秒）。
 *
 * create_pow_challenge 返回的 challenge 带 expire_at：过期后服务端会拒收
 * （INVALID_POW_RESPONSE / 40301）。预解好的 header 可能因为「解完很久才用到」
 * 而接近/超过有效期，所以取用时必须留出余量，不足就重新取 challenge + 重新解。
 * 5s 足够覆盖取 header 到真正发出补全请求之间的行为时序伪装延迟。
 */
export const POW_EXPIRY_SAFETY_MS = 5_000;

/**
 * 判断 challenge 的 expire_at 是否仍可用（未过期且还有 safetyMs 余量）。
 *
 * 服务端给的是 unix 秒；若数值明显像毫秒（> 1e12）也兼容。字段缺失（falsy）时
 * 保守地认为可用，保持与旧行为一致。
 */
export function powNotExpired(expireAt, now = Date.now(), safetyMs = POW_EXPIRY_SAFETY_MS) {
  if (!expireAt) return true;
  const expireMs = expireAt > 1e12 ? expireAt : expireAt * 1000;
  return expireMs - now > safetyMs;
}

/**
 * 直连引擎：不走浏览器，直接调 chat.deepseek.com 的内部接口。
 *
 *   POST /api/v0/chat_session/create       → 每次请求一个新会话
 *   POST /api/v0/chat/create_pow_challenge → 拿 PoW 挑战
 *   POST /api/v0/chat/completion           → SSE 流式补全
 *
 * 多账号：DeepSeek 按「窗口内消息条数」限流（不是按间隔），撞了就换池里的下一个账号。
 * PoW 用 Go 求解（bin/ds-pow），14.4 万次搜索约 20–30ms。
 */
export class DirectEngine {
  /**
   * @param {object} [opts.powSolver] 注入 PoW 求解器（测试用；默认起 bin/ds-pow 子进程）
   */
  constructor({ config, logger, powSolver = null }) {
    this.config = config;
    this.log = logger;
    this.baseUrl = config.deepseek.baseUrl.replace(/\/+$/, '');
    this.tokens = config.deepseek.tokens?.length
      ? config.deepseek.tokens
      : [config.deepseek.token].filter(Boolean);

    this.pool = new AccountPool({
      tokens: this.tokens,
      dataDir: config.dataDir,
      logger,
      metaByToken: this.#metaByToken(),
      // 判失效就写库打标 → 之后重建号池时自然跳过，不需要轮询探活
      onAuthFailure: (token, reason) => {
        try {
          const store = openTokenStore({ dataDir: this.config.dataDir });
          if (store.markRevoked(token, reason)) {
            this.log?.warn?.(`账号已标记吊销：${String(token).slice(0, 8)}…（${reason}）`);
          }
        } catch {
          /* 忽略 */
        }
      },
    });
    this.pow = powSolver || new PowSolver({ bin: config.direct.powBin, logger });
    this.fileCache = new Map();
    /**
     * 上传得到的 file id → 上传它的账号 index。
     * DeepSeek 的附件/图片是**账号私有**的：用 A 账号上传、再用 B 账号发请求，
     * ref_file_ids 会被静默忽略 —— 模型只看到「已作为附件上传」的说明却读不到内容，
     * 表现为莫名其妙地回一句「我遇到了问题」或者干脆不干活。
     * 所以发请求时要按 file id 把账号钉回上传方。
     */
    this.fileOwners = new Map();
    this.inflight = 0;
    /**
     * 粘性会话表：key = conversationKey（上游按「调用方 + 首条消息」算的哈希）。
     *
     * 每条记录：{ sessionId, parentMessageId, consumedCount, sig, accountIndex, lastUsed }
     * - consumedCount：这个上游会话里已经发过多少条消息（增量 prompt 从这之后切）
     * - sig：已发送消息前缀的 sha1，用来确认「这次请求确实延续了同一段对话」
     * - accountIndex：会话绑定的账号（会话是账号私有的，换号必须重建）
     */
    this.sessions = new Map();
    this.sessionTtlMs = config.deepseek.conversationTtlMs || 30 * 60_000;
    this.sessionMax = 500;
    this.closed = false;
    this.coldStarted = false;
    /** 行为统计（/healthz 与后台诊断展示） */
    this.usageShape = { requests: 0, bigRequests: 0, throttles: 0, maxPromptChars: 0, windowChars: 0 };
    this.windowChars = [];
    this._proxyAgents = new Map();
    this._proxyModule = undefined;
  }

  /** 从号池库 / auth.json 汇总每个 token 的设备与遥测元数据 */
  #metaByToken() {
    const map = {};
    try {
      const store = openTokenStore({ dataDir: this.config.dataDir });
      for (const row of store.list()) {
        map[row.token] = {
          deviceId: row.deviceId,
          shumeiDeviceId: row.shumeiDeviceId,
          dsDid: row.dsDid,
          cookies: row.cookies,
        };
      }
    } catch {
      /* 库不可用时退回 auth.json */
    }
    try {
      const auth = JSON.parse(fs.readFileSync(this.config.authFile, 'utf8'));
      const tokens = [auth.token, ...(auth.tokens || [])].filter(Boolean);
      for (const token of tokens) {
        if (map[token]?.deviceId && map[token]?.shumeiDeviceId) continue;
        map[token] = {
          ...map[token],
          deviceId: map[token]?.deviceId || auth.deviceId || null,
          shumeiDeviceId: map[token]?.shumeiDeviceId || auth.shumeiDeviceId || null,
          dsDid: map[token]?.dsDid || auth.dsDid || null,
          cookies: map[token]?.cookies || auth.cookies || null,
        };
      }
    } catch {
      /* auth.json 不存在 */
    }
    return map;
  }

  /* ------------------------------------------------------------------ */

  async ensureStarted() {
    if (!this.tokens.length) {
      throw new AuthExpiredError(
        '还没有登录 DeepSeek 账号：到后台「账号」页填账号密码登录',
      );
    }
  }

  /** 预热：第一个账号提前解好 PoW、建好会话，并跑一次冷启动序列 */
  async warmUp() {
    await this.ensureStarted();
    const account = this.pool.accounts[0];
    if (!account) return;
    this.#prefetchPow(account);
    this.#prewarmSession(account);
    await account.powNext?.catch((err) => this.log.warn('PoW 预热失败:', err.message));

    // 冷启动：让账号在服务端有一份「网页打开过」的痕迹，
    // 而不是凭空开始发 API 请求。失败不影响主流程。
    if (this.config.deepseek.coldStart !== false) {
      this.#coldStart(account).catch((err) => this.log.warn('冷启动序列失败（忽略）:', err.message));
    }
  }

  async #coldStart(account) {
    if (account.coldStarted || this.closed) return;
    account.coldStarted = true;
    const { did } = await runColdStartSequence({
      baseUrl: this.baseUrl,
      headers: this.#headers(account),
      deviceId: account.deviceId,
      declareDevice: this.config.deepseek.coldStartDeclareDevice === true,
      log: this.log,
      fetchImpl: await this.#fetchImplFor(account),
    });
    account.did = did;
    this.log.debug(`账号 #${account.index + 1} 冷启动完成`, { did });
  }

  /**
   * 热更新号池：后台加号 / 删号、或者自动登录刚拿到新 token 时调用，不用重启进程。
   *
   * 传 tokens 就按传入的来；不传就从 token-store 读当前号池。
   * 同一个 token 的冷却 / 失效 / 计数状态要**原样搬过去**：
   * 换号池不该把好号的冷却清零（会被重复打），也不该把已失效的号洗白
   * （否则每加一次号都要把坏号重新撞一遍，白付一次 session + PoW）。
   */
  /**
   * @param {string[]} tokens
   * @param {{allowEmpty?: boolean, pool?: string|null}} [options]
   *   allowEmpty: 允许把号池清空（solver 池专用，不能回退到主池）
   *   pool: 回退时只从该池读（不给就全量）
   */
  reloadTokens(tokens, { allowEmpty = false, pool = null } = {}) {
    let list = Array.isArray(tokens) ? tokens.filter(Boolean) : null;
    if (allowEmpty && Array.isArray(list)) {
      const unique0 = [...new Set(list)];
      this.pool = new AccountPool({
        tokens: unique0,
        dataDir: this.config.dataDir,
        logger: this.log,
        metaByToken: this.#metaByToken(),
      });
      this.tokens = unique0;
      this.config.deepseek.token = unique0[0] || '';
      this.config.deepseek.tokens = unique0;
      this.log?.info?.(`号池已热更新：${unique0.length} 个 token（独立池，不回退）`);
      return { tokens: unique0.length, changed: true };
    }
    if (!list || !list.length) {
      try {
        const store = openTokenStore({ dataDir: this.config.dataDir });
        list = store
          .list(pool)
          .map((row) => row.token)
          .filter(Boolean);
      } catch {
        list = null;
      }
    }
    if (!Array.isArray(list) || !list.length) {
      return { tokens: this.tokens.length, changed: false };
    }
    const unique = [...new Set(list)];
    const before = new Map(this.pool.accounts.map((account) => [account.token, account]));
    const next = new AccountPool({
      tokens: unique,
      dataDir: this.config.dataDir,
      logger: this.log,
      metaByToken: this.#metaByToken(),
      onAuthFailure: (token, reason) => {
        try {
          const store = openTokenStore({ dataDir: this.config.dataDir });
          if (store.markRevoked(token, reason)) {
            this.log?.warn?.(`账号已标记吊销：${String(token).slice(0, 8)}…（${reason}）`);
          }
        } catch {
          /* 忽略 */
        }
      },
    });
    for (const account of next.accounts) {
      const prev = before.get(account.token);
      if (!prev) continue;
      if (prev.deviceId) account.deviceId = prev.deviceId;
      if (prev.shumeiDeviceId) account.shumeiDeviceId = prev.shumeiDeviceId;
      if (prev.dsDid) account.dsDid = prev.dsDid;
      if (prev.cookies?.length) account.cookies = prev.cookies;
      if (prev.uid) account.uid = prev.uid;
      if (prev.coldStarted) account.coldStarted = prev.coldStarted;
      account.cooldownUntil = prev.cooldownUntil;
      account.limitedCount = prev.limitedCount;
      account.errorCount = prev.errorCount;
      account.lastError = prev.lastError;
      account.authFailed = prev.authFailed;
      account.lastFailureKind = prev.lastFailureKind;
      account.lastUsedAt = prev.lastUsedAt;
      account.requests = prev.requests;
      account.powNext = prev.powNext;
      account.sessionPool = prev.sessionPool;
    }
    this.pool = next;
    this.tokens = unique;
    this.config.deepseek.token = unique[0];
    this.config.deepseek.tokens = unique;
    this.log?.info?.(`号池已热更新：${unique.length} 个 token（无需重启）`);
    return { tokens: unique.length, changed: true };
  }

  /**
   * 只读探活：GET /api/v0/users/current。
   *
   * 这个接口没有任何业务副作用（不建会话、不触发 PoW、不写消息），
   * 是判断「这枚 token 还能不能用」最便宜的方式；体检、后台状态都走它。
   * 注意 DeepSeek 的失效信号是 HTTP 200 + code=40003，不能看状态码。
   */
  async checkLogin({ token } = {}) {
    const target =
      (token && this.pool.accounts.find((account) => account.token === token)) ||
      this.pool.accounts.find((account) => account.cooldownUntil <= Date.now()) ||
      this.pool.accounts[0];
    if (!target) {
      return { ok: false, code: 40002, msg: '还没有配置 token', url: undefined };
    }
    try {
      const res = await this.#fetch(target, `${this.baseUrl}/api/v0/users/current`, {
        method: 'GET',
        headers: this.#headers(target),
      });
      const body = await readJsonSafely(res);
      const code = Number(body?.code ?? (res.ok ? 0 : res.status));
      const msg = body?.msg || body?.data?.biz_msg || (res.ok ? '' : `HTTP ${res.status}`);
      const user = body?.data?.biz_data?.user ?? null;
      return {
        ok: code === 0,
        code,
        msg,
        url: `${this.baseUrl}/api/v0/users/current`,
        user: user ? { email: user.email ? String(user.email).replace(/^(..).*@/, '$1***@') : '' } : null,
      };
    } catch (err) {
      return { ok: false, code: null, msg: err.message || '探活请求失败', url: `${this.baseUrl}/api/v0/users/current` };
    }
  }

  /** admin 的「体检」用同一套语义：alive + code + msg */
  async probe() {
    const r = await this.checkLogin();
    return { alive: Boolean(r.ok), code: r.code, msg: r.msg };
  }

  status() {
    return {
      engine: 'direct',
      browser: false,
      pages: 0,
      busy: this.inflight,
      queued: 0,
      token: this.tokens.length > 0,
      accounts: this.pool.status(),
      exits: (this.config.deepseek.proxies || []).length
        ? this.config.deepseek.proxies.map(String)
        : ['本机 IP（同 IP 多号是高危形态）'],
      pacing: {
        minRequestIntervalMs: this.config.runtime.minRequestIntervalMs,
        requestJitterMs: this.config.runtime.requestJitterMs,
        burstMax: this.config.runtime.burstMax,
        burstWindowMs: this.config.runtime.burstWindowMs,
        dailyMax: this.config.runtime.dailyMax,
        activeHours: this.config.runtime.activeHours,
        maxAccountSwitches: this.config.runtime.maxAccountSwitches,
      },
      usageShape: this.usageShape,
    };
  }

  async close() {
    this.closed = true;
    this.pool.close();
    this.pow.close();
  }

  /* ------------------------------------------------------------------ *
   * 请求
   * ------------------------------------------------------------------ */

  async chat({
    prompt,
    thinking = false,
    search = false,
    refFileIds = [],
    signal,
    onDelta,
    onThinking,
    meta = {},
    conversationKey = null,
    buildDelta = null,
    messages = [],
  }) {
    // 续聊：命中粘性会话就只发增量（服务端已有上下文），并把 parent_message_id 接上
    let reuse = null;
    if (
      conversationKey &&
      this.config.runtime.stickyChat !== false &&
      (this.config.deepseek.sessionReuse ?? 8) > 0
    ) {
      const entry = this.sessions.get(conversationKey);
      if (entry && Date.now() - entry.lastUsed < this.sessionTtlMs) {
        const prefixSig = prefixSignature(messages, entry.consumedCount);
        const sameConversation = prefixSig === entry.sig;
        const bound = entry.accountIndex != null ? this.pool.accounts[entry.accountIndex] : null;
        const accountUsable = Boolean(bound && bound.cooldownUntil <= Date.now());
        if (sameConversation && accountUsable) reuse = entry;
        else if (!sameConversation) {
          // 前缀对不上：不同调用方/不同对话，绝不能复用（防止上下文串号）
          this.sessions.delete(conversationKey);
        }
      }
    }
    const fullPrompt = prompt;
    if (reuse) this.log.info?.(`续聊命中：${String(conversationKey).slice(0, 8)}…（会话 ${String(reuse.sessionId).slice(0, 8)}… / 已发 ${reuse.consumedCount} 条 / parent ${String(reuse.parentMessageId).slice(0, 8)}…）`);
    else if (conversationKey) this.log.info?.(`新建会话：${String(conversationKey).slice(0, 8)}…`);
    if (reuse && typeof buildDelta === 'function') {
      try {
        const delta = buildDelta(reuse.consumedCount);
        this.log.info?.(`续聊 delta 长度=${typeof delta === 'string' ? delta.length : '非字符串'}`);
        if (typeof delta === 'string' && delta.trim()) prompt = delta;
        else {
          this.log.warn?.('续聊 delta 为空，改回全量 prompt');
          reuse = null;
        }
      } catch {
        reuse = null;
      }
    }
    if (prompt.length > this.config.runtime.maxPromptChars) {
      throw new PromptTooLongError(
        `拼接后的 prompt 有 ${prompt.length} 字符，超过上限 ${this.config.runtime.maxPromptChars}`,
      );
    }
    await this.ensureStarted();

    // 附件是账号私有的：只要有 ref_file_ids，就锁定上传它们的那个账号
    const fileOwnerIndex = (() => {
      if (!refFileIds?.length) return null;
      const owners = refFileIds
        .map((fileId) => this.fileOwners.get(fileId))
        .filter((index) => index !== undefined);
      if (!owners.length) return null;
      // 混了多个账号的文件就没法钉死，交给轮询
      return owners.every((index) => index === owners[0]) ? owners[0] : null;
    })();

    this.inflight += 1;
    const startedAt = Date.now();
    const { accountCooldownMs, rateLimitBackoffMs, maxCooldownWaitMs } = this.config.runtime;

    try {
      const maxAccountSwitches = Math.max(0, Number(this.config.runtime.maxAccountSwitches ?? 1));
      const maxAttempts = Math.max(1, 1 + maxAccountSwitches);
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) throw new UpstreamError('客户端已断开', { status: 499, code: 'client_closed' });

        const now = Date.now();
        // 带 ref_file_ids 时必须回到上传它们的那个账号：附件是账号私有的，
        // 换号会让附件静默丢失（模型读不到内容）。
        const pinned =
          fileOwnerIndex !== null && fileOwnerIndex !== undefined
            ? this.pool.accounts[fileOwnerIndex] ?? null
            : null;
        // 粘性会话绑定账号：同一段对话必须落在同一个账号上（会话是账号私有的）
        const sticky = reuse && reuse.accountIndex != null ? this.pool.accounts[reuse.accountIndex] : null;
        const stickyOk = sticky && sticky.cooldownUntil <= now ? sticky : null;
        if (reuse && !stickyOk) {
          // 走到这里说明账号在计算 delta 之后失效了：放弃续聊，用全量 prompt 重来
          reuse = null;
          prompt = fullPrompt;
          this.log.warn?.('续聊账号失效，改回全量 prompt');
        }
        const account =
          pinned && pinned.cooldownUntil <= now ? pinned : stickyOk || this.pool.pick(now);
        if (!account) {
          const wait = this.pool.nextAvailableAt() - now;
          if (wait > maxCooldownWaitMs) {
            // 所有号都是登录态失效停用的：报登录态错误，别让调用方误以为是限流。
            //
            // 以前只查 allAuthFailed()，但 INVALID_TOKEN 走的是普通 markUnavailable、
            // 不会置 authFailed，于是「所有 token 都废了」被误报成 429 限流，
            // 客户端会按 Retry-After 一直白等。改成看 lastFailureKind 才能识别。
            if (this.pool.allAuthUnavailable()) throw new AuthExpiredError();
            throw new RateLimitError(
              `所有账号都在限流冷却中，约 ${Math.ceil(wait / 1000)}s 后恢复（可往号池加 token）`,
              { retryAfterMs: wait },
            );
          }
          await sleep(Math.max(0, wait), signal).catch(() => {});
          continue;
        }

        // 冷启动按账号懒执行（只跑一次），让服务端有“网页打开过”的痕迹
        if (this.config.deepseek.coldStart !== false) {
          this.#coldStart(account).catch((err) => this.log.warn('冷启动序列失败（忽略）:', err.message));
        }
        // 拟人节奏闸：最小间隔 + 抖动 + 突发窗口 + 每日上限 + 活跃时段
        await this.#waitGate(account, prompt, signal);
        this.#trackUsage(prompt);

        try {
          await this.#reportHumanTelemetry({
            account,
            prompt,
            sessionId: reuse?.sessionId || '',
            thinking,
            search,
          });
          const result = await this.#run({
            reuseSessionId: reuse?.sessionId || null,
            reuseParentId: reuse?.parentMessageId || null,
            reuseAccountIndex: reuse?.accountIndex ?? null,
            account, prompt, thinking, search, refFileIds, signal, onDelta, onThinking, startedAt, meta,
          });
          this.pool.markHealthy(account);
          // 记录/更新粘性会话：下一轮只发增量
          if (conversationKey && result?.sessionMessageId) {
            const consumed = (messages || []).length;
            this.sessions.set(conversationKey, {
              sessionId: result.sessionId || reuse?.sessionId || null,
              parentMessageId: result.sessionMessageId || null,
              consumedCount: consumed,
              sig: prefixSignature(messages, consumed),
              accountIndex: account.index,
              lastUsed: Date.now(),
            });
            this.log.info?.(`记录会话：session=${String(result.sessionId).slice(0, 8)}… msg=${String(result.sessionMessageId).slice(0, 8)}… 已发 ${consumed} 条`);
            if (this.sessions.size > this.sessionMax) {
              const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
              if (oldest) this.sessions.delete(oldest[0]);
            }
          }
          return result;
        } catch (err) {
          if (signal?.aborted) throw err;
          // 客户端断开 / 超时 / 参数问题：跟账号无关，直接抛
          if (!isAccountScopedFailure(err)) throw err;

          // 账号级失败：先停用当前号，再在同一个请求里换号重试。
          // 不能把失败抛回客户端等它重发——那样下一次轮询又会先撞回这个坏号。
          // 但如果这一轮已经把部分正文/思考流给客户端了，就不能换号重放（会重复），只能抛。
          const partialOutput = Boolean(err.partialOutput);
          let retryAfterMs;
          const riskKind = err?.signal?.kind || err?.kind || null;
          if (riskKind === 'ip_restricted') {
            // 出口 IP 被限：同出口所有账号一起停用，换号只会让风控看到连续换号
            const cooldown = err?.signal?.cooldownMs || 30 * 60_000;
            for (const other of this.pool.accounts) {
              this.pool.markUnavailable(other, cooldown, err.message || '出口 IP 受限', {
                kind: 'ip_restricted',
              });
            }
            throw err;
          }
          if (riskKind === 'banned') {
            retryAfterMs = err?.signal?.cooldownMs || 30 * 24 * 60 * 60_000;
            this.pool.markUnavailable(account, retryAfterMs, err.message || '账号被封禁', {
              authFailed: true,
              kind: 'banned',
            });
            if (this.pool.size <= 1 || attempt >= maxAttempts) throw err;
            continue;
          }
          if (riskKind === 'challenge' || riskKind === 'muted') {
            retryAfterMs = err?.signal?.cooldownMs || 15 * 60_000;
            this.pool.markUnavailable(account, retryAfterMs, err.message || '风控拦截', {
              kind: riskKind,
            });
            if (this.pool.size <= 1 || attempt >= maxAttempts) throw err;
            continue;
          }
          if (err instanceof RateLimitError) {
            retryAfterMs = Math.max(rateLimitBackoffMs, accountCooldownMs);
            this.pool.markLimited(account, retryAfterMs);
          } else if (err instanceof AuthExpiredError) {
            retryAfterMs = AUTH_INVALID_COOLDOWN_MS;
            this.pool.markUnavailable(account, retryAfterMs, '登录态失效', {
              authFailed: true,
              kind: 'auth',
            });
          } else {
            // 上游报错 / 人机验证 / 登录态问题：先标记这个号，免得下次请求又从它开始重撞一遍。
            //
            // 以前这里分叉：pool.size > 1 才标记，单 token 直接 throw 什么都不记 ——
            // 实测单 token 时 cooldownMs=0、errorCount=0、lastError=null、连一条 WARN 都没有，
            // 每次请求都真打一次上游，白付一次 session + PoW。
            //
            // 标记但不「锁死」：用一个很短的冷却（最多 1s），这样唯一的号不会被困住，
            // 又能把 lastError / errorCount 留下来，让调用方在 /healthz 和日志里看得见。
            retryAfterMs = Math.min(1000, Math.max(0, accountCooldownMs));
            this.pool.markUnavailable(account, retryAfterMs, err.message || '账号不可用');
            if (this.pool.size === 1) throw err;
          }

          if (partialOutput) throw err;
          if (attempt >= maxAttempts) throw err;
          // 池里还有别的号：立刻换，不等待
          if (this.pool.hasAvailable()) continue;

          // 其它号都在冷却：短时间内能恢复就等一下，否则直接抛
          const wait = this.pool.nextAvailableAt() - Date.now();
          if (this.pool.size > 1 && wait <= maxCooldownWaitMs) {
            await sleep(Math.max(0, wait), signal).catch(() => {});
            continue;
          }
          if (this.pool.size > 1) {
            if (this.pool.allAuthFailed()) throw new AuthExpiredError();
            if (err instanceof RateLimitError) {
              throw new RateLimitError('号池里的账号都被限流了，稍后重试或再加 token', {
                retryAfterMs: Math.max(1000, wait),
              });
            }
            throw err;
          }
          if (err instanceof RateLimitError) {
            throw new RateLimitError(err.message, { retryAfterMs: Math.max(1000, retryAfterMs) });
          }
          throw err;
        }
      }
      throw new RateLimitError('暂时没有可用账号');
    } finally {
      this.inflight -= 1;
    }
  }

  /* ------------------------------------------------------------------ *
   * 行为遥测（/api/v0/telemetry）：补上网页端在发送前产生的“真人输入”事件
   * ------------------------------------------------------------------ */

  /** 取账号 uid（telemetry extra.uid）；失败返回空串，不阻塞主流程 */
  async #resolveUid(account) {
    if (account.uid) return account.uid;
    try {
      const res = await this.#fetch(account, `${this.baseUrl}/api/v0/users/current`, {
        headers: this.#headers(account),
      });
      const body = await readJsonSafely(res);
      const id = body?.data?.biz_data?.user?.id;
      if (id !== undefined && id !== null) account.uid = String(id);
    } catch {
      /* 取不到就发空 uid */
    }
    return account.uid || '';
  }

  /** 取账号 ds_did（对应 localStorage.__ds_remote_feature_did），按 token 持久化 */
  #resolveDsDid(account) {
    if (this.config.deepseek.telemetryDsDid) return this.config.deepseek.telemetryDsDid;
    if (!account.dsDid) {
      account.dsDid = loadOrCreateDsDid(fs, path, this.config.dataDir, account.token);
    }
    return account.dsDid;
  }

  /**
   * 在发 completion 之前上报一次“真人输入”事件：
   *   composeSummary + send_button_click（粘贴时加 input_text_paste，可选 pointer 轨迹）
   * 失败只记 debug 日志，不影响对话本身。
   */
  async #reportHumanTelemetry({ account, prompt, sessionId, thinking, search }) {
    if (this.config.deepseek.telemetry === false) return;
    try {
      const uid = await this.#resolveUid(account);
      const dsDid = this.#resolveDsDid(account);
      const profileName = this.config.deepseek.deviceProfile || 'chrome-win';
      const profile = DEVICE_PROFILES[profileName] || DEVICE_PROFILES['chrome-win'];
      const enrich = trackerEnrich({
        userAgent: profile.ua,
        appVersion: this.config.deepseek.clientVersion || '2.8.0',
      });
      const events = buildHumanEvents(prompt, {
        sessionId: sessionId || '',
        modelType: 'default',
        thinking,
        search,
        includePointer: this.config.deepseek.telemetryPointer === true,
        enrich,
      });
      const res = await postTelemetry({
        baseUrl: this.baseUrl,
        token: account.token,
        uid,
        dsDid,
        events,
        headers: this.#headers(account),
        fetchImpl: await this.#fetchImplFor(account),
        timeoutMs: 4000,
      });
      if (res.ok) {
        this.log.debug?.(`行为遥测已上报 ${events.length} 条（accepted=${res.accepted ?? '?'}）`);
      } else {
        this.log.warn?.(`行为遥测被拒：HTTP ${res.status} code=${res.code ?? '?'} ${res.msg || ''}`);
      }
    } catch (err) {
      this.log.debug?.('行为遥测上报失败（忽略）:', err?.message || err);
    }
  }

  /* ------------------------------------------------------------------ *
   * 拟人节奏闸 / 用量统计
   * ------------------------------------------------------------------ */

  #parseActiveHours(range) {
    const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(range || '').trim());
    if (!m) return null;
    return {
      start: Number(m[1]) * 60 + Number(m[2]),
      end: Number(m[3]) * 60 + Number(m[4]),
    };
  }

  async #waitGate(account, prompt, signal) {
    const r = this.config.runtime;
    const now = new Date();

    // 活跃时段
    const hours = this.#parseActiveHours(r.activeHours);
    if (hours) {
      const mins = now.getHours() * 60 + now.getMinutes();
      const inside =
        hours.start <= hours.end
          ? mins >= hours.start && mins < hours.end
          : mins >= hours.start || mins < hours.end;
      if (!inside) {
        const diff = (hours.start - mins + 1440) % 1440;
        const wait = Math.max(1000, diff * 60_000 - now.getSeconds() * 1000);
        if (wait > 60_000) {
          throw new RateLimitError(`不在活跃时段（${r.activeHours}），约 ${Math.ceil(wait / 60000)} 分钟后恢复`, {
            retryAfterMs: wait,
          });
        }
        await sleep(wait, signal);
      }
    }

    // 每日上限
    const dayKey = now.toISOString().slice(0, 10);
    if (account.dayKey !== dayKey) {
      account.dayKey = dayKey;
      account.dailyCount = 0;
    }
    if (r.dailyMax > 0 && (account.dailyCount || 0) >= r.dailyMax) {
      throw new RateLimitError(`账号 #${account.index + 1} 已达每日上限 ${r.dailyMax}`, {
        retryAfterMs: 60 * 60_000,
      });
    }

    // 突发窗口（任意 burstWindowMs 内最多 burstMax 次）
    const windowMs = r.burstWindowMs || 60_000;
    account.recent = (account.recent || []).filter((t) => Date.now() - t < windowMs);
    if (r.burstMax > 0 && account.recent.length >= r.burstMax) {
      const wait = account.recent[0] + windowMs - Date.now() + 50;
      if (wait > 0) {
        this.log.info?.(
          `账号 #${account.index + 1} 触发突发窗口（${r.burstMax} 次/${Math.round(windowMs / 1000)}s），等待 ${Math.round(wait / 1000)}s`,
        );
        await sleep(wait, signal);
      }
    }

    // 最小间隔 + 抖动
    const jitter = r.requestJitterMs ? Math.random() * r.requestJitterMs : 0;
    const minGap = Math.max(0, Number(r.minRequestIntervalMs || 0)) + jitter;
    const wait = (account.lastSentAt || 0) + minGap - Date.now();
    if (wait > 0) await sleep(wait, signal);

    account.lastSentAt = Date.now();
    account.recent = [...(account.recent || []), account.lastSentAt];
    account.dailyCount = (account.dailyCount || 0) + 1;
  }

  #trackUsage(prompt) {
    const r = this.config.runtime;
    const len = String(prompt || '').length;
    this.usageShape.requests += 1;
    this.usageShape.maxPromptChars = Math.max(this.usageShape.maxPromptChars, len);
    if (r.bigPromptChars > 0 && len > r.bigPromptChars) this.usageShape.bigRequests += 1;

    const now = Date.now();
    this.windowChars = (this.windowChars || []).filter((x) => now - x.t < 60 * 60_000);
    this.windowChars.push({ t: now, len });
    const total = this.windowChars.reduce((s, x) => s + x.len, 0);
    this.usageShape.windowChars = total;
    if (r.windowCharsLimit > 0 && total > r.windowCharsLimit) {
      this.usageShape.throttles += 1;
      throw new RateLimitError(
        `1 小时内累计 prompt 字符数超过上限（${total} > ${r.windowCharsLimit}），请稍后再试`,
        { retryAfterMs: 10 * 60_000 },
      );
    }
  }

  async #run({ account, prompt, thinking, search, refFileIds = [], signal, onDelta, onThinking, startedAt, reuseSessionId = null, reuseParentId = null }) {
    const powStart = Date.now();
    // powHeader 必须是 let：40301 重试时要把它置空，逼下一轮重新 fetch+solve，
    // 否则会一直拿同一个失效 header 重试（历史 bug：日志里连续 3 次 INVALID_POW_RESPONSE）。
    let powHeader;
    const [sessionId, initialPowHeader] = await Promise.all([
      reuseSessionId ? Promise.resolve(reuseSessionId) : this.#takeSession(account, signal),
      this.#powHeader(account),
    ]);
    powHeader = initialPowHeader;
    this.log.info?.(`#run session=${String(sessionId).slice(0, 8)}… reuse=${String(reuseSessionId).slice(0, 8)}… parent=${String(reuseParentId).slice(0, 8)}…`);
    const powMs = Date.now() - powStart;
    this.#prefetchPow(account);

    // 行为时序伪装：真浏览器不会「PoW 一解完就立刻发」。
    // 1) PoW 在 JS 里本就比 Go 慢，补足到合理区间；
    // 2) 发送前再加一点「输入停顿」。
    if (this.config.deepseek.humanTiming !== false) {
      const powPad = padPowDuration(powStart);
      if (powPad > 0) await sleep(powPad, signal);
      await sleep(typingDelay(), signal);
    }

    let powRetried = false;
    let apiRetries = 0;
    /** 空流重试次数：限流时接口经常只回一个空的 event: ready，先短等重试几次再判定为限流 */
    let emptyRetries = 0;
    for (;;) {

      const controller = new AbortController();
      const onAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      // 总超时兜底：上游流迟迟不结束时（比如模型编造 RESULT 后无限续写），
      // 没有这个看门狗 for await 会一直挂着。客户端主动断开的语义不在这里处理。
      const timeoutMs = this.config.runtime.requestTimeoutMs;
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new TimeoutError(`等待 DeepSeek 响应超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      timeoutTimer.unref?.();

      try {
        let header = powHeader;
        if (!header) {
          // 走到这里说明是 40301 重试：现场取一个新的 PoW。
          header = await this.#powHeader(account);
          // 重试消耗掉了之前预解的那个，顺手再预解一个给后续请求。
          this.#prefetchPow(account);
        }
        const res = await this.#fetch(account, `${this.baseUrl}${COMPLETION_PATH}`, {
          method: 'POST',
          signal: controller.signal,
          headers: { ...this.#headers(account), 'x-ds-pow-response': header },
          body: JSON.stringify({
            chat_session_id: sessionId,
            parent_message_id: reuseParentId,
            model_type: 'default',
            prompt,
            ref_file_ids: refFileIds,
            thinking_enabled: Boolean(thinking),
            search_enabled: Boolean(search),
            action: null,
            preempt: false,
            shumei_device_id: account.shumeiDeviceId || this.config.deepseek.shumeiDeviceId || '',
          }),
        });

        const contentType = String(res.headers.get('content-type') || '');
        if (!contentType.includes('event-stream')) {
          const body = await readJsonSafely(res);
          const code = body?.code ?? body?.data?.biz_code;
          const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;

          if ((code === 40301 || code === 40300 || /POW/i.test(message)) && !powRetried) {
            // PoW 一次性 / 有过期时间：失败后必须换一个新的，不能复用旧 header。
            powRetried = true;
            powHeader = null;
            this.log.debug(`账号 #${account.index + 1} PoW 被拒（${message}），重新获取后重试一次`);
            continue;
          }
          const risk = riskFromCode(code, message);
          if (risk) {
            throw new RiskError({ kind: risk.kind, reason: message, cooldownMs: risk.cooldownMs });
          }
          if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
            throw new AuthExpiredError(message);
          }
          if (res.status === 429 || /频繁|rate/i.test(message)) throw new RateLimitError(message);

          // 网页接口返回错误：重试最多 3 次再抛错
          apiRetries += 1;
          if (apiRetries <= API_ERROR_MAX_RETRIES) {
            this.log.warn(
              `网页接口返回错误（第 ${apiRetries}/${API_ERROR_MAX_RETRIES} 次重试）：${message}`,
              { status: res.status, code },
            );
            if (API_ERROR_RETRY_DELAY_MS > 0) {
              await sleep(API_ERROR_RETRY_DELAY_MS, signal).catch(() => {});
            }
            continue;
          }
          throw new UpstreamError(`网页接口返回错误：${message}`, { code: 'api_error' });
        }

        const state = createStreamState();
        let emittedContent = '';
        let emittedReasoning = '';
        let firstTokenAt = 0;
        // 增量追踪器：正常追加时只 join 新增量，不拼全文（见 stream.mjs）。
        // 追踪器返回 null（片段被改写/回退）时回退到全文 join + 前缀校验。
        const contentTracker = createTextTracker();
        const reasoningTracker = createTextTracker();

        const emitOne = (tracker, type, emitted, onEmit) => {
          const delta = tracker(state.fragments, type);
          if (delta) {
            if (!firstTokenAt) firstTokenAt = Date.now();
            onEmit?.(delta);
            return emitted + delta;
          }
          if (delta === null) {
            const full = state.fragments
              .filter((f) => f?.type === type)
              .map((f) => f.content || '')
              .join('');
            if (full.length > emitted.length && full.startsWith(emitted)) {
              if (!firstTokenAt) firstTokenAt = Date.now();
              onEmit?.(full.slice(emitted.length));
              return full;
            }
          }
          return emitted;
        };

        const emit = () => {
          emittedContent = emitOne(contentTracker, 'RESPONSE', emittedContent, onDelta);
          emittedReasoning = emitOne(reasoningTracker, 'THINK', emittedReasoning, onThinking);
        };

        const parser = createSseParser((payload, event) => {
          // 限流 / 风控提示走 event: hint
          if (event === 'hint' && payload && payload.type === 'error') {
            const message = String(payload.content || '网页接口提示错误');
            if (payload.finish_reason === 'rate_limit_reached' || /频繁|休息/.test(message)) {
              throw new RateLimitError(message);
            }
            const risk = riskFromCode(null, message);
            if (risk) throw new RiskError({ kind: risk.kind, reason: message, cooldownMs: risk.cooldownMs });
            throw new UpstreamError(message, { code: 'upstream_hint' });
          }
          applyPatch(state, payload);
          emit();
        });

        const decoder = new TextDecoder();
        try {
          for await (const chunk of res.body) {
            if (signal?.aborted) {
              controller.abort();
              throw new UpstreamError('客户端已断开，已停止生成', { status: 499, code: 'client_closed' });
            }
            parser.push(decoder.decode(chunk, { stream: true }));
          }
        } catch (err) {
          if (signal?.aborted) {
            throw new UpstreamError('客户端已断开，已停止生成', { status: 499, code: 'client_closed' });
          }
          if (timedOut || err instanceof TimeoutError) {
            throw new TimeoutError(`等待 DeepSeek 响应超时（${Math.round(timeoutMs / 1000)}s）`);
          }
          // 已经流出一部分正文/思考：换号重放会让客户端看到重复内容，外层据此不再重试
          if (err && typeof err === 'object' && (emittedContent || emittedReasoning)) {
            err.partialOutput = true;
          }
          throw err;
        }
        parser.flush();
        emit();

        if (!emittedContent && !emittedReasoning) {
          // 被限流时接口常常只回一个空的 event: ready。先短等重试几次：
          // 不少空流只是瞬时抖动，直接抛 429 会让 agent 的工具调用轮次「丢流」失败。
          if (emptyRetries < 2) {
            emptyRetries += 1;
            powHeader = null; // PoW 是一次性的，重试前必须换新的
            const waitMs = 700 * emptyRetries;
            this.log.warn(
              `账号 #${account.index + 1} 收到空流，${waitMs}ms 后重试（${emptyRetries}/2）`,
            );
            await sleep(waitMs, signal).catch(() => {});
            continue;
          }
          throw new RateLimitError('网页接口没有返回内容（多半是消息发得太频繁，被限流）');
        }

        return {
          sessionId,
          sessionMessageId: state.messageId || null,
          text: emittedContent,
          reasoning: emittedReasoning,
          streamed: emittedContent,
          streamedReasoning: emittedReasoning,
          elapsedMs: Date.now() - startedAt,
          timings: {
            account: account.index + 1,
            sessionAndPowMs: powMs,
            firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
            totalMs: Date.now() - startedAt,
          },
          usage: state.usage,
        };
      } finally {
        clearTimeout(timeoutTimer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  /**
   * 把图片传成 DeepSeek 的附件，返回 file id 列表（塞进 ref_file_ids）。
   * 按内容 hash 缓存 30 分钟，同一张图重复问不会重复上传。
   */
  async uploadImages(images = []) {
    if (!images.length) return [];
    await this.ensureStarted();

    const ids = [];
    for (const image of images) {
      const buffer = image?.buffer;
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new ApiError(400, '图片内容为空', { code: 'invalid_image' });
      }
      if (buffer.length > MAX_IMAGE_BYTES) {
        throw new ApiError(400, `图片过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 10MB`, {
          code: 'image_too_large',
        });
      }
      const account = this.#uploadAccount(this.#contentHash(buffer));
      ids.push(
        await this.#uploadFile(account, {
          buffer,
          mime: image.mime || 'image/png',
          name: image.name || `image-${Date.now()}.png`,
        }),
      );
    }
    return ids;
  }

  /**
   * 通用附件上传：超长上下文拆出来的 .txt 走这里。
   * 和图片共用一套 hash 缓存，同样内容 30 分钟内不重复上传。
   */
  async uploadAttachments(files = []) {
    if (!files.length) return [];
    await this.ensureStarted();

    const ids = [];
    for (const file of files) {
      const buffer = file?.buffer;
      if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new ApiError(400, '附件内容为空', { code: 'invalid_attachment' });
      }
      if (buffer.length > MAX_ATTACHMENT_BYTES) {
        throw new ApiError(400, `附件过大（${(buffer.length / 1024 / 1024).toFixed(1)}MB），上限 20MB`, {
          code: 'attachment_too_large',
        });
      }
      const account = this.#uploadAccount(this.#contentHash(buffer));
      ids.push(
        await this.#uploadFile(account, {
          buffer,
          mime: file.mime || 'text/plain',
          name: file.name || `context-${Date.now()}.txt`,
        }),
      );
    }
    return ids;
  }

  /**
   * 选一个账号来上传。
   *
   * 用内容 hash 决定账号（而不是每次轮询），这样：
   *  - 同一份内容永远落在同一个账号上，`文件 → 账号` 的归属稳定，缓存才能真正命中；
   *  - 轮询会让同一内容每次换号上传，既浪费请求，也会让缓存永远 miss。
   *
   * 优先在「已经存过这份内容」的账号上复用，否则按 hash 落到某个可用账号。
   */
  #uploadAccount(hash) {
    if (this.pool.size === 1) return this.pool.accounts[0];

    // 已经缓存过这份内容：必须回到那个账号，否则文件 id 不通
    if (hash) {
      for (const [key, entry] of this.fileCache) {
        if (entry.expiresAt > Date.now() && key.endsWith(`:${hash}`)) {
          const index = Number.parseInt(key.slice(0, key.indexOf(':')), 10);
          const owner = this.pool.accounts[index];
          if (owner && owner.cooldownUntil <= Date.now()) return owner;
        }
      }
      // 按 hash 稳定映射到一个账号；避开冷却中的
      const now = Date.now();
      const usable = this.pool.accounts.filter((account) => account.cooldownUntil <= now);
      const list = usable.length ? usable : this.pool.accounts;
      let sum = 0;
      for (let i = 0; i < hash.length; i += 1) sum = (sum * 31 + hash.charCodeAt(i)) % 1000003;
      return list[sum % list.length];
    }

    const account = this.pool.pick() || this.pool.accounts[0];
    if (!account) throw new AuthExpiredError();
    return account;
  }

  /** 内容 hash（和 #uploadFile 里的缓存 key 用同一套算法） */
  #contentHash(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  async #uploadFile(account, file) {
    const { buffer, mime, name } = file;
    const hash = this.#contentHash(buffer);
    // 同一个文件在不同账号下是两个互不相通的 file id，缓存必须按账号隔离
    const cacheKey = `${account.index}:${hash}`;
    const cached = this.fileCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.id;
    // 原来只在命中时检查过期：长期运行的进程里过期条目永远不删，
    // Map 会随上传次数无限增长。这里在写入前顺手清掉过期项并设上限。
    if (cached) this.fileCache.delete(cacheKey);
    if (this.fileCache.size >= 512) {
      const now = Date.now();
      for (const [key, entry] of this.fileCache) {
        if (entry.expiresAt <= now) this.fileCache.delete(key);
      }
      if (this.fileCache.size >= 512) this.fileCache.delete(this.fileCache.keys().next().value);
    }

    const powHeader = await this.#powHeaderFor(account, UPLOAD_PATH);
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), name);

    // 注意：multipart 不能手动带 content-type，否则 boundary 丢失
    const uploadHeaders = buildUploadHeaders({
      baseUrl: this.baseUrl,
      token: account.token,
      deviceId: account.deviceId,
      profileName: this.config.deepseek.deviceProfile || 'chrome-win',
      locale: 'zh_CN',
      timezoneOffsetSec: -new Date().getTimezoneOffset() * 60,
      clientVersion: this.config.deepseek.clientVersion || '2.8.0',
      deviceModel: '',
      cookie: (account.cookies || []).map((c) => `${c.name}=${c.value}`).join('; '),
    });
    const res = await this.#fetch(account, `${this.baseUrl}${UPLOAD_PATH}`, {
      method: 'POST',
      headers: { ...uploadHeaders, 'x-ds-pow-response': powHeader },
      body: form,
    });
    const body = await readJsonSafely(res);
    const id = body?.data?.biz_data?.id;
    if (!id) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError(message);
      }
      if (res.status === 429 || /频繁/.test(message)) throw new RateLimitError(message);
      this.log.warn('上传附件失败', { name, message, status: res.status });
      throw new UpstreamError(`上传附件失败：${message}`, { code: 'attachment_upload_failed' });
    }

    this.fileCache.set(cacheKey, { id, expiresAt: Date.now() + FILE_CACHE_TTL_MS });
    this.fileOwners.set(id, account.index);
    this.log.debug('附件已上传', { name, bytes: buffer.length, account: account.index + 1 });
    return id;
  }

  /* ------------------------------------------------------------------ *
   * 每账号的 PoW / 会话缓存
   * ------------------------------------------------------------------ */

  #headers(account) {
    const cookie = (account.cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
    return buildBrowserHeaders({
      baseUrl: this.baseUrl,
      token: account.token,
      deviceId: account.deviceId,
      profileName: this.config.deepseek.deviceProfile || 'chrome-win',
      locale: 'zh_CN',
      timezoneOffsetSec: -new Date().getTimezoneOffset() * 60,
      clientVersion: this.config.deepseek.clientVersion || '2.8.0',
      deviceModel: '',
      cookie,
    });
  }

  /** 按账号下标粘性取代理 dispatcher（未配置代理 / 未安装 undici 时返回 undefined） */
  async #proxyDispatcher(account) {
    const list = this.config.deepseek.proxies || [];
    if (!list.length) return undefined;
    const raw = list[account.index % list.length];
    if (!raw) return undefined;
    if (this._proxyModule === undefined) {
      try {
        this._proxyModule = await import('undici');
      } catch {
        this._proxyModule = null;
        this.log.warn?.('已配置 DEEPSEEK_PROXIES，但未安装 undici，直连请求暂不走代理（npm install undici）');
      }
    }
    if (!this._proxyModule) return undefined;
    let agent = this._proxyAgents.get(raw);
    if (!agent) {
      try {
        agent = new this._proxyModule.ProxyAgent(raw);
        this._proxyAgents.set(raw, agent);
      } catch (err) {
        this.log.warn?.(`代理无效：${raw}（${err.message}）`);
        return undefined;
      }
    }
    return agent;
  }

  /** 账号作用域的 fetch：自动带上该账号的代理 dispatcher */
  async #fetch(account, url, init = {}) {
    const dispatcher = await this.#proxyDispatcher(account);
    return fetch(url, dispatcher ? { ...init, dispatcher } : init);
  }

  async #fetchImplFor(account) {
    const dispatcher = await this.#proxyDispatcher(account);
    if (!dispatcher) return fetch;
    return (url, init = {}) => fetch(url, { ...init, dispatcher });
  }

  async #takeSession(account, signal) {
    const pooled = account.sessionPool.pop();
    const id = pooled || (await this.#createSession(account, signal));
    this.#prewarmSession(account); // 本轮生成期间就把下一轮会话建好
    return id;
  }

  #prewarmSession(account) {
    if (this.closed || account.sessionPool.length) return;
    setTimeout(() => {
      if (this.closed || account.sessionPool.length) return;
      this.#createSession(account)
        .then((id) => account.sessionPool.push(id))
        .catch(() => {});
    }, 0).unref?.();
  }

  async #createSession(account, signal) {
    const res = await this.#fetch(account, `${this.baseUrl}/api/v0/chat_session/create`, {
      method: 'POST',
      headers: this.#headers(account),
      body: '{}',
      signal,
    });
    const body = await readJsonSafely(res);
    const session = body?.data?.biz_data?.chat_session;
    if (!session?.id) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError(message);
      }
      if (res.status === 429 || /频繁/.test(message)) throw new RateLimitError(message);
      throw new UpstreamError(`创建会话失败：${message}`, { code: 'session_failed' });
    }
    return session.id;
  }

  async #fetchChallenge(account, targetPath = COMPLETION_PATH) {
    const res = await this.#fetch(account, `${this.baseUrl}/api/v0/chat/create_pow_challenge`, {
      method: 'POST',
      headers: this.#headers(account),
      body: JSON.stringify({ target_path: targetPath }),
    });
    const body = await readJsonSafely(res);
    const challenge = body?.data?.biz_data?.challenge;
    if (!challenge) {
      const message = body?.msg || body?.data?.biz_msg || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403 || isAuthInvalidMessage(message)) {
        throw new AuthExpiredError(message);
      }
      throw new UpstreamError(`获取 PoW 挑战失败：${message}`, { code: 'pow_challenge_failed' });
    }
    return challenge;
  }

  /**
   * PoW 是一次性的：取走就得重新解，所以在后台一直预解下一个。
   *
   * 预解结果带 expireAt：如果取用时剩余有效期不足 POW_EXPIRY_SAFETY_MS，
   * 说明 challenge 已过期/即将过期，服务端会拒收，直接丢弃并重新 fetch+solve。
   */
  async #powHeader(account) {
    const solved = await this.#takePow(account);
    if (powNotExpired(solved.expireAt)) return solved.header;
    this.log.debug(
      `账号 #${account.index + 1} 预解的 PoW 已过期（expire_at=${solved.expireAt}），重新获取`,
    );
    return (await this.#solveNew(account)).header;
  }

  /** 取走预解的 PoW；没有预解就现场解一个（两者都返回 { header, expireAt }）。 */
  #takePow(account) {
    if (account.powNext) {
      const pending = account.powNext;
      account.powNext = null;
      return pending;
    }
    return this.#solveNew(account);
  }

  #prefetchPow(account) {
    if (this.closed || account.powNext) return;
    account.powNext = this.#solveNew(account);
    account.powNext.catch(() => {
      account.powNext = null;
    });
  }

  async #powHeaderFor(account, targetPath) {
    const challenge = await this.#fetchChallenge(account, targetPath);
    const solved = await this.pow.solve({
      challenge: challenge.challenge,
      salt: challenge.salt,
      expireAt: challenge.expire_at,
      difficulty: challenge.difficulty,
    });
    return Buffer.from(
      JSON.stringify({
        algorithm: challenge.algorithm,
        challenge: challenge.challenge,
        salt: challenge.salt,
        answer: solved.answer,
        signature: challenge.signature,
        target_path: challenge.target_path || targetPath,
      }),
    ).toString('base64');
  }

  async #solveNew(account) {
    const challenge = await this.#fetchChallenge(account);
    const solved = await this.pow.solve({
      challenge: challenge.challenge,
      salt: challenge.salt,
      expireAt: challenge.expire_at,
      difficulty: challenge.difficulty,
    });

    const header = Buffer.from(
      JSON.stringify({
        algorithm: challenge.algorithm,
        challenge: challenge.challenge,
        salt: challenge.salt,
        answer: solved.answer,
        signature: challenge.signature,
        target_path: challenge.target_path || COMPLETION_PATH,
      }),
    ).toString('base64');

    this.log.debug(`账号 #${account.index + 1} PoW 已解`, { answer: solved.answer, ms: solved.ms });
    // expire_at 用于取用时判断是否已过期（见 #powHeader）；服务端字段缺失时为 undefined。
    return { header, expireAt: challenge.expire_at };
  }
}

async function readJsonSafely(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}
