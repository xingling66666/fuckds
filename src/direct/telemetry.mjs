import crypto from 'node:crypto';
import zlib from 'node:zlib';

/**
 * DeepSeek 网页端行为遥测（/api/v0/telemetry）直报模块。
 *
 * 网页端把用户输入行为（composeSummary）和指针轨迹（interaction_pointer_move）
 * 通过 tracker 批量上报：gzip → AES-128-CBC → RSA-OAEP(SHA-256) 包 key+iv，
 * 再 POST 到 /api/v0/telemetry，body 为
 *   {"events":[{event_name, event_params}, ...], "extra":{uid, ds_did}}
 *
 * 这里复刻同一套加密与报文结构，供直连引擎在发 completion 之前补上“真人输入”
 * 证据。事件字段、分布都按网页端逆向结果构造（见 docs/deepseek-web-reverse.md
 * 与线上 main.ff33742169.js 的 composeSummary / send_button_click /
 * input_text_paste / interaction_pointer_move 实现）。
 */

/** 生产环境 RSA 公钥（SPKI，base64；来自线上 main.ff33742169.js） */
export const PROD_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAo2wegFXo1m3LGL5mWHXe3s2+tuxutbxwRQRO3RJO6Xjengngpkqtq0CfkZVdQyMRIR+9nU5xr26swsEbnwG9keuW4ZF8iAPfTobFT5Dxo0Pkya2Q6i+3jBnnC+MdWlSWuW2pJIX0O+78kmB6ZtXxnf/KmUBa9s6ufFcisgnH1tdpbjwRvzcUz4+zDIneEL7fZlB+nzo258F/oYfqECPRRJRLgDzFYfDd5K22K3grhSTpIvdaYAUe4gyIz/DHLuo+fIeEeGeTcy2hp4pqaT6ctlh7iHDbcSXvy5wqmVwI4M8atyLcl0/osb7JErbu/nuTc8okGCKzt3D8RTwHa/Z2BQIDAQAB';

let cachedPublicKey = null;

function publicKey() {
  if (!cachedPublicKey) {
    cachedPublicKey = crypto.createPublicKey({
      key: Buffer.from(PROD_PUBLIC_KEY, 'base64'),
      format: 'der',
      type: 'spki',
    });
  }
  return cachedPublicKey;
}

/** gzip 后的明文 → { body, encryptionKey }（与网页端 ej() 完全一致） */
export function encryptTelemetryBody(plain) {
  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const wrapped = crypto.publicEncrypt(
    {
      key: publicKey(),
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    Buffer.concat([key, iv]),
  );
  return { body, encryptionKey: wrapped.toString('base64') };
}

/** 构造并加密一份遥测报文（不含网络请求，便于测试） */
export function buildTelemetryRequest({ events = [], uid = '', dsDid = '' }) {
  const json = JSON.stringify({ events, extra: { uid: uid || '', ds_did: dsDid || '' } });
  const gz = zlib.gzipSync(Buffer.from(json, 'utf8'));
  const { body, encryptionKey } = encryptTelemetryBody(gz);
  return { json, body, encryptionKey };
}

/**
 * POST /api/v0/telemetry。
 * @returns {Promise<{ok:boolean,status:number,code:number|null,msg:string,accepted:number|null}>}
 */
export async function postTelemetry({
  baseUrl = 'https://chat.deepseek.com',
  token = '',
  uid = '',
  dsDid = '',
  events = [],
  headers = {},
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  const { body, encryptionKey } = buildTelemetryRequest({ events, uid, dsDid });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/v0/telemetry`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-request-encryption-key': encryptionKey,
        'x-ds-compression': 'gzip',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body,
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON（WAF 拦截等） */
    }
    const code = json?.code ?? null;
    return {
      ok: Boolean(res.ok) && (code === null || code === 0),
      status: res.status,
      code,
      msg: json?.msg || '',
      accepted: json?.data?.biz_data?.accepted_events ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* 行为事件构造（字段对齐线上前端）                                            */
/* -------------------------------------------------------------------------- */

const HAN_RE = /\p{Script=Han}/u;

const rint = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

/** 按码点统计（前端 char_count 用 for...of，数的是码点不是 UTF-16 单元） */
export function charCountOf(text) {
  return [...String(text ?? '')].length;
}

export function cjkCountOf(text) {
  let n = 0;
  for (const ch of String(text ?? '')) if (HAN_RE.test(ch)) n += 1;
  return n;
}

/** tracker 在每条事件上自动附加的字段 */
export function trackerEnrich({
  userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  commitId = 'ca1d8f42',
  appVersion = '2.8.0',
  windowWidth = 1440,
  windowHeight = 900,
  screenWidth = 1920,
  screenHeight = 1080,
  timeZone = 'Asia/Shanghai',
} = {}) {
  return {
    __windowWidth: windowWidth,
    __windowHeight: windowHeight,
    __screenWidth: screenWidth,
    __screenHeight: screenHeight,
    __devicePixelRatio: 1,
    __timeZone: timeZone,
    __documentHidden: 'false',
    __appVersion: appVersion,
    __commitId: commitId,
    __runtimeSessionId: crypto.randomUUID(),
    __userAgent: userAgent,
    __referrer: 'https://chat.deepseek.com/',
  };
}

/**
 * composeSummary：发送时汇总输入框写作行为。
 * 长文本按“粘贴”处理（真人不会逐字敲几万字），短文本按逐字输入构造。
 */
export function buildComposeSummary(prompt, { pasted = null, enrich = {} } = {}) {
  const text = String(prompt ?? '');
  const charCount = charCountOf(text);
  const cjk = cjkCountOf(text);
  const isPasted = pasted ?? charCount > 300;

  let keydownCount;
  let pasteCharCount;
  let imeSegmentCount;
  let writingMs;

  if (isPasted) {
    // Ctrl+V（2 次 keydown）+ 可选 Enter（1 次）
    keydownCount = rint(1, 3);
    pasteCharCount = charCount;
    imeSegmentCount = 0;
    writingMs = rint(250, 900);
  } else {
    keydownCount = charCount + (Math.random() < 0.35 ? rint(1, 4) : 0);
    pasteCharCount = 0;
    imeSegmentCount = cjk > 0 ? Math.max(1, Math.round(cjk / rint(2, 5))) : 0;
    const cjkMs = cjk * rint(180, 420);
    const otherMs = (charCount - cjk) * rint(70, 180);
    writingMs = cjkMs + otherMs + rint(60, 400);
  }

  return {
    event_name: 'composeSummary',
    event_params: {
      char_count: charCount,
      cjk_count: cjk,
      keydown_count: keydownCount,
      paste_char_count: pasteCharCount,
      ime_segment_count: imeSegmentCount,
      writing_ms: writingMs,
      think_ms: rint(1200, 9000),
      confirm_ms: rint(350, 3500),
      event_level: 'info',
      event_message: '发送时汇总输入框写作行为',
      ...enrich,
    },
  };
}

/** input_text_paste：输入框文本粘贴 */
export function buildInputTextPaste(
  prompt,
  { sessionId = '', modelType = 'default', isEditMode = false, enrich = {} } = {},
) {
  const len = charCountOf(prompt);
  return {
    event_name: 'input_text_paste',
    event_params: {
      chat_session_id: sessionId || '',
      model_type: modelType,
      is_edit_mode: isEditMode,
      paste_text_length: len,
      prompt_length_before: 0,
      prompt_length_after: len,
      event_level: 'info',
      event_message: '输入框文本粘贴',
      ...enrich,
    },
  };
}

/** send_button_click：发送按钮点击 / 回车提交 */
export function buildSendButtonClick(
  prompt,
  {
    sessionId = '',
    modelType = 'default',
    trigger = 'click',
    thinking = false,
    search = false,
    enrich = {},
  } = {},
) {
  const len = charCountOf(prompt);
  const params = {
    chat_session_id: sessionId || '',
    model_type: modelType,
    trigger,
    elem_width: rint(30, 36),
    elem_height: rint(30, 36),
    is_send_button_new_chat: sessionId ? 0 : 1,
    prompt_length: len,
    is_think_enable: thinking ? 1 : 0,
    is_search_enable: search ? 1 : 0,
    is_edit_mode: 0,
    file_count: 0,
    file_extensions: [],
    file_sources: {},
    is_previous_wip: false,
    event_level: 'info',
    event_message: '发送按钮点击',
    ...enrich,
  };
  if (trigger === 'click') {
    params.offset_x = rint(-10, 10);
    params.offset_y = rint(-8, 8);
  }
  return { event_name: 'send_button_click', event_params: params };
}

/**
 * interaction_pointer_move：指针轨迹（40ms 采样、贝塞尔曲线、先快后慢）。
 * 线上是否采集由远端 feature `interaction_sample_rate` 控制（默认 0），
 * 所以默认不随每条请求上报，需显式开启。
 */
export function buildPointerMove({
  startMs = Math.round(performance.timeOrigin),
  durationMs = rint(600, 1400),
  sampleRate = 1,
  viewport = { width: 1440, height: 900 },
  screen = { width: 1920, height: 1080 },
  end = 'up',
  enrich = {},
} = {}) {
  const vw = viewport.width;
  const vh = viewport.height;
  const from = { x: rint(80, Math.max(120, vw - 400)), y: rint(80, Math.max(120, vh - 300)) };
  const to = { x: rint(Math.floor(vw * 0.55), vw - 120), y: rint(Math.floor(vh * 0.6), vh - 80) };
  const c1 = { x: from.x + rint(80, 320), y: from.y - rint(0, 180) };
  const c2 = { x: to.x - rint(80, 280), y: to.y + rint(0, 140) };
  const points = [];
  for (let t = 0; t <= durationMs && points.length < 512; t += rint(35, 55)) {
    const u = Math.min(1, t / durationMs);
    const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2; // easeInOutQuad
    const m = 1 - e;
    const x = m ** 3 * from.x + 3 * m ** 2 * e * c1.x + 3 * m * e ** 2 * c2.x + e ** 3 * to.x;
    const y = m ** 3 * from.y + 3 * m ** 2 * e * c1.y + 3 * m * e ** 2 * c2.y + e ** 3 * to.y;
    points.push({ t, x: Math.round(x + rint(-2, 2)), y: Math.round(y + rint(-2, 2)) });
  }
  return {
    event_name: 'interaction_pointer_move',
    event_params: {
      version: 2,
      start_ms: startMs,
      duration_ms: durationMs,
      sample_rate: sampleRate,
      viewport: { width: vw, height: vh },
      screen: { width: screen.width, height: screen.height },
      pointers: [
        { pointer_id: 1, pointer_type: 'mouse', points, end, truncated: false },
      ],
      event_level: 'info',
      event_message: '',
      ...enrich,
    },
  };
}

/**
 * 一次发送对应的行为事件集合。
 * @param {string} prompt 实际要发送的文本
 * @param {object} opts
 */
export function buildHumanEvents(
  prompt,
  {
    sessionId = '',
    modelType = 'default',
    thinking = false,
    search = false,
    trigger = Math.random() < 0.5 ? 'click' : 'enter',
    pasted = null,
    includePointer = false,
    enrich = {},
  } = {},
) {
  const isPasted = pasted ?? charCountOf(prompt) > 300;
  const events = [];
  if (isPasted) {
    events.push(buildInputTextPaste(prompt, { sessionId, modelType, enrich }));
  }
  events.push(buildSendButtonClick(prompt, { sessionId, modelType, trigger, thinking, search, enrich }));
  events.push(buildComposeSummary(prompt, { pasted: isPasted, enrich }));
  if (includePointer) {
    events.push(buildPointerMove({ enrich }));
  }
  return events;
}

/** 生成/读取每个账号持久化的 ds_did（对应 localStorage.__ds_remote_feature_did） */
export function loadOrCreateDsDid(fs, path, dataDir, token) {
  const key = crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 10);
  const file = path.join(dataDir, `telemetry-${key}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof saved?.dsDid === 'string' && saved.dsDid.length > 8) return saved.dsDid;
  } catch {
    /* 新建 */
  }
  const dsDid = crypto.randomUUID();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ dsDid }, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* 写不了就用内存值 */
  }
  return dsDid;
}
