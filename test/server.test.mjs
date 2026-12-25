import test from 'node:test';
import assert from 'node:assert/strict';

import { createServer } from '../src/server.mjs';
import { ATTACHMENT_HINT } from '../src/prompt/special.mjs';
import { createLogger } from '../src/logger.mjs';
import { makeConfig } from './helpers/config.mjs';

const logger = createLogger('error');

/** 假的网页驱动：可控地吐出思考和回答，避免测试依赖真实 DeepSeek */
function fakeWeb({
  answer = '你好，我是假 DeepSeek。',
  thinking = '先想一想',
  toolText = null,
  texts = null,
  failWith = null,
  failOnCall = null,
  // 模拟浏览器 driver 的流式增量被截断：只吐 streamText，权威 text 仍是完整的
  streamText = null,
} = {}) {
  let call = 0;
  const web = {
    calls: 0,
    uploads: [],
    lastPrompt: '',
    lastFileIds: [],
    attachmentText: '',
    status: () => ({ browser: true, token: true }),
    async uploadImages(images = []) {
      web.uploadedImages = (web.uploadedImages ?? 0) + images.length;
      return images.map((_, i) => `img_${web.uploadedImages - images.length + i}`);
    },
    async uploadAttachments(files = []) {
      const base = web.uploads.length;
      web.uploads.push(...files.map((f) => f.name));
      // 记下附件正文：现在整条 prompt 都在附件里，断言要看这个
      web.attachmentText = files.map((f) => (f.buffer ? f.buffer.toString('utf8') : '')).join('\n');
      return files.map((_, i) => `file_${base + i}`);
    },
    async chat({ prompt, thinking: thinkingFlag, refFileIds = [], onDelta, onThinking }) {
      web.calls += 1;
      web.lastPrompt = prompt;
      web.lastFileIds = refFileIds;
      web.lastThinking = thinkingFlag;
      if (failWith) throw failWith;
      if (failOnCall !== null && web.calls === failOnCall) throw new Error('fake upstream failure');
      const reason = thinking;
      const text = texts ? texts[Math.min(call++, texts.length - 1)] : (toolText ?? answer);
      const emitted = streamText ?? text;
      for (const ch of reason) onThinking?.(ch);
      for (let i = 0; i < emitted.length; i += 4) {
        if (onDelta?.(emitted.slice(i, i + 4)) === false) break;
      }
      return { text, reasoning: reason, streamed: emitted, streamedReasoning: reason, elapsedMs: 10 };
    },
  };
  return web;
}

async function withServer(opts, fn) {
  const config = makeConfig({ API_KEY: opts.apiKey ?? '', ...(opts.env ?? {}) });
  const server = createServer({ config, logger, web: opts.web ?? fakeWeb() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

const chatBody = (extra = {}) => ({
  model: 'deepseek-flash',
  messages: [{ role: 'user', content: '你好' }],
  ...extra,
});

test('GET /v1/models', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/models`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'list');
    assert.ok(json.data.some((m) => m.id === 'deepseek-flash'));
  });
});

test('POST 非流式：返回标准 chat.completion', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.equal(json.choices[0].message.role, 'assistant');
    assert.equal(json.choices[0].message.content, '你好，我是假 DeepSeek。');
    assert.equal(json.choices[0].message.reasoning_content, '先想一想');
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.ok(json.usage.total_tokens > 0);
  });
});

test('POST 流式：SSE 分块 + [DONE] + usage', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody({ stream: true, stream_options: { include_usage: true } })),
    });
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const text = await res.text();
    assert.ok(text.trimEnd().endsWith('data: [DONE]'));

    const chunks = text
      .split('\n\n')
      .map((block) => block.replace(/^data: /, '').trim())
      .filter(Boolean)
      .filter((line) => line !== '[DONE]')
      .map((line) => JSON.parse(line));

    const roles = chunks.filter((c) => c.choices[0]?.delta?.role === 'assistant');
    assert.equal(roles.length, 1, '应该只有一个 role 起始块');

    const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    assert.equal(content, '你好，我是假 DeepSeek。');

    const reasoning = chunks.map((c) => c.choices[0]?.delta?.reasoning_content ?? '').join('');
    assert.equal(reasoning, '先想一想');

    const finish = chunks.find((c) => c.choices[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, 'stop');

    const usageChunk = chunks.find((c) => c.usage);
    assert.ok(usageChunk && usageChunk.choices.length === 0);
  });
});

test('<think> 映射到 reasoning_content，且不进入 content', async () => {
  const web = fakeWeb({ answer: '<think>先拆解一下问题，再回答。</think>你好！', thinking: '' });
  await withServer({ web }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    const message = json.choices[0].message;
    assert.equal(message.content, '你好！');
    assert.equal(message.reasoning_content, '先拆解一下问题，再回答。');
    assert.equal(web.lastThinking, true, '原生深度思考默认开启（DEEPSEEK_THINKING=always）');
  });
});

test('流式：<think> 走 reasoning_content，content 里不出现标签', async () => {
  const web = fakeWeb({ answer: '前文<think>推理过程</think>后文', thinking: '' });
  await withServer({ web }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody({ stream: true })),
    });
    const text = await res.text();
    const chunks = text
      .split('\n\n')
      .map((block) => block.replace(/^data: /, '').trim())
      .filter(Boolean)
      .filter((line) => line !== '[DONE]')
      .map((line) => JSON.parse(line));

    const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    const reasoning = chunks.map((c) => c.choices[0]?.delta?.reasoning_content ?? '').join('');
    assert.equal(content, '前文后文');
    assert.equal(reasoning, '推理过程');
    assert.ok(!content.includes('<think') && !content.includes('</think'));
    assert.equal(web.lastThinking, true, '原生深度思考默认开启（DEEPSEEK_THINKING=always）');
  });
});

test('参数校验：空 messages / 坏角色 / 坏 JSON', async () => {
  await withServer({}, async (base) => {
    const cases = [
      [{ model: 'x' }, /messages/],
      [{ messages: [{ role: 'robot', content: 'hi' }] }, /role/],
      [{ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: 'x' }] }] }, /不支持/],
    ];
    for (const [body, pattern] of cases) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.match(json.error.message, pattern);
    }

    const badJson = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{oops',
    });
    assert.equal(badJson.status, 400);
  });
});

test('API_KEY 生效', async () => {
  await withServer({ apiKey: 'secret-key' }, async (base) => {
    const noAuth = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(noAuth.status, 401);

    const ok = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-key' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(ok.status, 200);
  });
});

test('上游失败时返回 OpenAI 风格错误', async () => {
  const { AuthExpiredError } = await import('../src/errors.mjs');
  await withServer({ web: fakeWeb({ failWith: new AuthExpiredError() }) }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.error.code, 'deepseek_auth_required');
  });
});

test('未知路径 404', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/nope`);
    assert.equal(res.status, 404);
  });
});

test('/healthz 反映浏览器状态', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/healthz`);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.browser, true);
  });
});

test('<think> 映射到 reasoning_content，且不进入 content', async () => {
  const web = fakeWeb({ answer: '<think>先拆解一下问题，再回答。</think>你好！', thinking: '' });
  await withServer({ web }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    const message = json.choices[0].message;
    assert.equal(message.content, '你好！');
    assert.equal(message.reasoning_content, '先拆解一下问题，再回答。');
    assert.equal(web.lastThinking, true, '原生深度思考默认开启（DEEPSEEK_THINKING=always）');
  });
});

test('流式：<think> 走 reasoning_content，content 里不出现标签', async () => {
  const web = fakeWeb({ answer: '前文<think>推理过程</think>后文', thinking: '' });
  await withServer({ web }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody({ stream: true })),
    });
    const text = await res.text();
    const chunks = text
      .split('\n\n')
      .map((block) => block.replace(/^data: /, '').trim())
      .filter(Boolean)
      .filter((line) => line !== '[DONE]')
      .map((line) => JSON.parse(line));

    const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    const reasoning = chunks.map((c) => c.choices[0]?.delta?.reasoning_content ?? '').join('');
    assert.equal(content, '前文后文');
    assert.equal(reasoning, '推理过程');
    assert.ok(!content.includes('<think') && !content.includes('</think'));
    assert.equal(web.lastThinking, true, '原生深度思考默认开启（DEEPSEEK_THINKING=always）');
  });
});

test('参数校验：空 messages / 坏角色 / 坏 JSON', async () => {
  await withServer({}, async (base) => {
    const cases = [
      [{ model: 'x' }, /messages/],
      [{ messages: [{ role: 'robot', content: 'hi' }] }, /role/],
      [{ messages: [{ role: 'user', content: [{ type: 'video_url', video_url: 'x' }] }] }, /不支持/],
    ];
    for (const [body, pattern] of cases) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.match(json.error.message, pattern);
    }

    const badJson = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{oops',
    });
    assert.equal(badJson.status, 400);
  });
});

test('API_KEY 生效', async () => {
  await withServer({ apiKey: 'secret-key' }, async (base) => {
    const noAuth = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(noAuth.status, 401);

    const ok = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-key' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(ok.status, 200);
  });
});

test('上游失败时返回 OpenAI 风格错误', async () => {
  const { AuthExpiredError } = await import('../src/errors.mjs');
  await withServer({ web: fakeWeb({ failWith: new AuthExpiredError() }) }, async (base) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.equal(json.error.code, 'deepseek_auth_required');
  });
});

test('未知路径 404', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/v1/nope`);
    assert.equal(res.status, 404);
  });
});

test('/healthz 反映浏览器状态', async () => {
  await withServer({}, async (base) => {
    const res = await fetch(`${base}/healthz`);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.browser, true);
  });
});

function readSse(sseText) {
  const chunks = sseText
    .split('\n\n')
    .map((b) => b.trim())
    .filter((b) => b.startsWith('data:'))
    .map((b) => b.replace(/^data:\s?/, '').trim())
    .filter((d) => d && d !== '[DONE]')
    .map((d) => JSON.parse(d));
  return {
    content: chunks.map((c) => c.choices[0]?.delta?.content ?? '').join(''),
    reasoning: chunks.map((c) => c.choices[0]?.delta?.reasoning_content ?? '').join(''),
  };
}

test('流式一致性：driver 的流式增量被截断时，收尾用权威文本补齐尾部', async () => {
  const fullText = '第一段\n\n第二段是流式里没发出去的尾巴。';
  // streamText 模拟浏览器 DOM 提前结束：只流出一部分，但 web.chat 返回的 text 是完整的
  const web = fakeWeb({ toolText: fullText, streamText: '第一段' });
  await withServer({ web }, async (base) => {
    const finalRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody()),
    });
    const finalJson = await finalRes.json();
    const finalContent = finalJson.choices[0].message.content;

    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chatBody({ stream: true })),
    });
    const streamed = readSse(await streamRes.text());

    assert.equal(streamed.content, finalContent, '流式 content 必须补齐到与非流式一致');
    assert.match(streamed.content, /第二段是流式里没发出去的尾巴/);
    assert.equal((streamed.content.match(/第一段/g) || []).length, 1, '不能重复');
  });
});

function longHistory(turns = 30, size = 3000) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'user', content: `第${i}步：${'a'.repeat(size)}` });
    messages.push({ role: 'assistant', content: `收到${i}：${'b'.repeat(size)}` });
  }
  messages.push({ role: 'user', content: '最后的请求：用一句话总结' });
  return messages;
}

test('关掉正文转附件 + 关掉超长拆分：内容回到输入框', async () => {
  const web = fakeWeb();
  await withServer(
    { web, env: { PROMPT_AS_ATTACHMENT: 'false', OVERFLOW_TO_ATTACHMENT: 'false' } },
    async (base) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: longHistory() }),
      });
      assert.equal(res.status, 200);
      assert.equal(web.uploads.length, 0);
      assert.ok(web.lastPrompt.length > 100_000);
      assert.match(web.lastPrompt, /第0步：/);
    },
  );
});

// ---------------------------------------------------------------- 原生工具 token 兜底

const NATIVE_TOOL_TEXT =
  '我来看看\n<|tool▁calls▁begin|><|tool▁call▁begin|>function<|tool▁sep|>{"name":"exec_shell","arguments":{"command":"uname -a"}}<|tool▁call▁end|><|tool▁calls▁end|>';

