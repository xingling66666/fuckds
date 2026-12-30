import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 账号池。
 *
 * DeepSeek 网页是按「窗口内消息条数」限流的，不是按发送间隔，
 * 所以多准备几个 userToken，撞限流就换下一个，比干等冷却快得多。
 *
 * 每个账号有独立的：门禁（冷却）、PoW 预解、会话预建、设备 ID。
 */
export class AccountPool {
  constructor({ tokens, dataDir, logger, onAuthFailure = null, metaByToken = {} }) {
    this.log = logger;
    /** 账号被判「登录态失效」时回调（上层用来写库打标，避免下次再试） */
    this.onAuthFailure = onAuthFailure;
    this.dataDir = dataDir;
    this.accounts = tokens.map((token, index) => {
      const meta = metaByToken[token] || {};
      return {
        index,
        token,
        deviceId: loadDeviceId(dataDir, token, meta.deviceId),
        /** 数美设备号（登录体 device_id / completion 体 shumei_device_id） */
        shumeiDeviceId: meta.shumeiDeviceId || null,
        /** 行为遥测 extra.ds_did（localStorage.__ds_remote_feature_did） */
        dsDid: meta.dsDid || null,
        /** 浏览器登录时拿到的 cookie，直连请求也带上 */
        cookies: parseCookies(meta.cookies),
        powNext: null,
        sessionPool: [],
        cooldownUntil: 0,
        limitedCount: 0,
        errorCount: 0,
        lastError: null,
        /** 登录态失效：换 token / 重启进程之前这个号不会再被选中 */
        authFailed: false,
      /**
       * 最近一次失败的类型：'auth' | 'rate_limit' | 'upstream' | null。
       *
       * 用来在「所有号都在冷却」时给出正确的对外语义 ——
       * 以前只看 authFailed 标志位，但 INVALID_TOKEN 走的是普通 markUnavailable，
       * 不会置 authFailed，于是把登录失效误报成「所有账号都在限流冷却中」，
       * 客户端会按 Retry-After 徒劳等待。
       */
      lastFailureKind: null,
        lastUsedAt: 0,
        requests: 0,
      };
    });
    this.cursor = 0;
    if (this.accounts.length > 1) this.log.info(`账号池已加载 ${this.accounts.length} 个 token`);
  }

  get size() {
    return this.accounts.length;
  }

  /** 轮询取一个不在冷却的账号；全都在冷却就返回 null */
  pick(now = Date.now()) {
    for (let i = 0; i < this.accounts.length; i += 1) {
      const account = this.accounts[(this.cursor + i) % this.accounts.length];
      if (account.cooldownUntil <= now) {
        this.cursor = (account.index + 1) % this.accounts.length;
        account.lastUsedAt = now;
        account.requests += 1;
        return account;
      }
    }
    return null;
  }

  /** 最近的可用时间 */
  nextAvailableAt() {
    if (!this.accounts.length) return 0;
    return Math.min(...this.accounts.map((a) => a.cooldownUntil));
  }

  /** 池里还有没有立刻能用的账号（只看状态，不消耗轮询游标） */
  hasAvailable(now = Date.now()) {
    return this.accounts.some((a) => a.cooldownUntil <= now);
  }

  /** 是否所有账号都因为登录态失效被停用 */
  allAuthFailed() {
    return this.accounts.length > 0 && this.accounts.every((a) => a.authFailed);
  }

  /**
   * 所有账号是不是都因为「登录态失效」在冷却（不只是 authFailed 标志位）。
   *
   * 用来区分「真限流」和「所有 token 都废了」：后者应当报 503 + 提示重新 auth，
   * 而不是 429 让客户端按 Retry-After 白等。
   */
  allAuthUnavailable() {
    if (!this.accounts.length) return false;
    return this.accounts.every((a) => a.authFailed || a.lastFailureKind === 'auth');
  }

  markLimited(account, ms) {
    account.cooldownUntil = Math.max(account.cooldownUntil, Date.now() + ms);
    account.limitedCount += 1;
    account.lastError = '触发限流';
    account.lastFailureKind = 'rate_limit';
    const seconds = Math.round(ms / 100) / 10;
    this.log.warn(
      `账号 #${account.index + 1} 触发限流，冷却 ${seconds}s（池内还有 ${
        this.accounts.filter((a) => a !== account && a.cooldownUntil <= Date.now()).length
      } 个可用）`,
    );
  }

  /**
   * 账号级失败（登录态失效 / 上游报错）导致的停用。
   * 冷却期内这个号不会被选中，避免每次请求先撞一次坏号、要靠客户端重发才能换号。
   */
  markUnavailable(account, ms, reason, { authFailed = false, kind = 'upstream' } = {}) {
    account.cooldownUntil = Math.max(account.cooldownUntil, Date.now() + ms);
    account.errorCount += 1;
    account.lastError = reason;
    account.lastFailureKind = kind;
    if (authFailed) {
      account.authFailed = true;
      // 持久化吊销标记：下次启动/重建号池时直接跳过，不用再撞一次
      try {
        this.onAuthFailure?.(account.token, reason);
      } catch {
        /* 打标失败不影响本次处理 */
      }
    }
    const seconds = Math.round(ms / 100) / 10;
    this.log.warn(
      `账号 #${account.index + 1} 不可用（${reason}），停用 ${seconds}s（池内还有 ${
        this.accounts.filter((a) => a !== account && a.cooldownUntil <= Date.now()).length
      } 个可用）`,
    );
  }

  markHealthy(account) {
    account.cooldownUntil = 0;
    account.authFailed = false;
    account.lastError = null;
    account.lastFailureKind = null;
  }

  status() {
    const now = Date.now();
    return this.accounts.map((a) => ({
      index: a.index + 1,
      token: maskToken(a.token),
      available: a.cooldownUntil <= now,
      cooldownMs: Math.max(0, a.cooldownUntil - now),
      requests: a.requests,
      limited: a.limitedCount,
      errors: a.errorCount,
      lastError: a.lastError,
      authFailed: a.authFailed,
      lastFailureKind: a.lastFailureKind,
      powReady: Boolean(a.powNext),
      sessionsReady: a.sessionPool.length,
      deviceId: a.deviceId,
      shumeiDeviceId: a.shumeiDeviceId ? maskSecret(a.shumeiDeviceId) : null,
      dsDid: a.dsDid || null,
      cookieCount: (a.cookies || []).length,
      dailyCount: a.dailyCount || 0,
      lastUsedAt: a.lastUsedAt || 0,
    }));
  }

  close() {
    for (const account of this.accounts) {
      account.powNext = null;
      account.sessionPool = [];
    }
  }
}

export function maskToken(token) {
  if (!token) return '(空)';
  if (token.length <= 12) return `${token.slice(0, 3)}***`;
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

function maskSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= 10) return `${text.slice(0, 2)}***`;
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

function parseCookies(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((c) => c && c.name);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((c) => c && c.name);
  } catch {
    /* 不是 JSON */
  }
  return [];
}

function loadDeviceId(dataDir, token, preferred = null) {
  const id = crypto.createHash('sha256').update(token).digest('hex').slice(0, 10);
  const file = path.join(dataDir, `device-${id}.json`);
  if (typeof preferred === 'string' && preferred.length > 8) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ deviceId: preferred }, null, 2)}\n`, { mode: 0o600 });
    } catch {
      /* 写不了也先用着 */
    }
    return preferred;
  }
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved.deviceId === 'string' && saved.deviceId.length > 8) return saved.deviceId;
  } catch {
    /* 新建 */
  }
  const deviceId = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ deviceId }, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* 写不了就算了 */
  }
  return deviceId;
}
