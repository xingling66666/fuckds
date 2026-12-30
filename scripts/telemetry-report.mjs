#!/usr/bin/env node
/**
 * 手动向 DeepSeek 行为遥测接口补报一次“真人输入”事件。
 *
 * 用法：
 *   node scripts/telemetry-report.mjs "你好，帮我写个排序"
 *   DS_TOKEN=xxx node scripts/telemetry-report.mjs "prompt 文本"
 *
 * token 缺省从 data/auth.json 读取；uid 从 /api/v0/users/current 取；
 * ds_did 按 token 持久化在 data/telemetry-<hash>.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { buildBrowserHeaders } from '../src/direct/fingerprint.mjs';
import {
  buildHumanEvents,
  loadOrCreateDsDid,
  postTelemetry,
  trackerEnrich,
} from '../src/direct/telemetry.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE_URL = (process.env.DEEPSEEK_BASE_URL || 'https://chat.deepseek.com').replace(/\/+$/, '');
const dataDir = path.resolve(ROOT, process.env.DATA_DIR || 'data');

function loadToken() {
  if (process.env.DS_TOKEN) return process.env.DS_TOKEN.trim();
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    if (auth?.token) return String(auth.token);
  } catch {
    /* ignore */
  }
  return '';
}

function loadDeviceId(token) {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth.json'), 'utf8'));
    if (auth?.deviceId) return String(auth.deviceId);
  } catch {
    /* ignore */
  }
  const hash = cryptoHash(token);
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, `device-${hash}.json`), 'utf8'));
    if (saved?.deviceId) return String(saved.deviceId);
  } catch {
    /* ignore */
  }
  return '00000000-0000-4000-8000-000000000000';
}

function cryptoHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 10);
}

const prompt = process.argv.slice(2).join(' ') || '你好';
const token = loadToken();
if (!token) {
  console.error('缺少 token：设置 DS_TOKEN 或在 data/auth.json 中提供 token');
  process.exit(1);
}

const deviceId = loadDeviceId(token);
const headers = buildBrowserHeaders({
  baseUrl: BASE_URL,
  token,
  deviceId,
  locale: process.env.DEEPSEEK_LOCALE || 'zh_CN',
  timezoneOffsetSec: -new Date().getTimezoneOffset() * 60,
});

let uid = process.env.DS_UID || '';
if (!uid) {
  try {
    const res = await fetch(`${BASE_URL}/api/v0/users/current`, { headers });
    const body = await res.json();
    uid = String(body?.data?.biz_data?.user?.id ?? '');
  } catch {
    /* uid 可为空 */
  }
}

const dsDid = loadOrCreateDsDid(fs, path, dataDir, token);
const events = buildHumanEvents(prompt, {
  sessionId: process.env.DS_SESSION_ID || '',
  modelType: 'default',
  thinking: /^(1|true|yes|on)$/i.test(process.env.DS_THINKING || ''),
  search: /^(1|true|yes|on)$/i.test(process.env.DS_SEARCH || ''),
  includePointer: /^(1|true|yes|on)$/i.test(process.env.DS_POINTER || ''),
  enrich: trackerEnrich({ appVersion: process.env.DEEPSEEK_CLIENT_VERSION || '2.8.0' }),
});

const result = await postTelemetry({
  baseUrl: BASE_URL,
  token,
  uid,
  dsDid,
  events,
  headers,
});
console.log(JSON.stringify({ promptLength: [...prompt].length, events: events.map((e) => e.event_name), uid, dsDid, result }, null, 2));
