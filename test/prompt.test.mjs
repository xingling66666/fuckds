import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPrompt } from '../src/prompt/build.mjs';
import { SECTION } from '../src/prompt/special.mjs';

test('单轮：system + user，按段落标签拼接', () => {
  const { prompt } = buildPrompt({
    messages: [
      { role: 'system', content: '你是一个简洁的助手' },
      { role: 'user', content: '你好' },
    ],
  });

  assert.ok(prompt.startsWith(`# Messages:\n\n${SECTION.system}\n`));
  assert.ok(prompt.includes('你是一个简洁的助手'));
  assert.ok(prompt.includes(`${SECTION.user}\n你好`));
  assert.ok(!prompt.includes(SECTION.assistant));
  // 不该出现空白 section
  assert.ok(!/\n{3,}/.test(prompt));
});

test('多轮：assistant 段落用 assistant 标签，不再补 END 标记', () => {
  const { prompt } = buildPrompt({
    messages: [
      { role: 'user', content: '第一步' },
      { role: 'assistant', content: '第一步的回答' },
      { role: 'user', content: '第二步' },
    ],
  });

  const order = [
    `${SECTION.user}\n第一步`,
    `${SECTION.assistant}\n第一步的回答`,
    `${SECTION.user}\n第二步`,
  ].map((needle) => prompt.indexOf(needle));

  assert.ok(order.every((i) => i >= 0), `段落缺失: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, '段落顺序不对');
  assert.ok(prompt.trimEnd().endsWith(`${SECTION.user}\n第二步`));
  assert.ok(!prompt.includes('< | | END | | >'));
});

test('systemExtra 追加在 SYSTEM 段末尾（协议提示词之前）', () => {
  const { prompt } = buildPrompt({
    messages: [{ role: 'user', content: '你好' }],
    systemExtra: '额外约束：不要输出 RESULT。',
  });
  assert.ok(prompt.indexOf('额外约束') < prompt.indexOf(`${SECTION.user}\n`));
});

test('内容 parts 数组会被拼起来', () => {
  const { prompt } = buildPrompt({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '第一段' },
          { type: 'text', text: '第二段' },
        ],
      },
    ],
  });
  assert.ok(prompt.includes('第一段\n第二段'));
});

test('图片部分不进入 prompt 正文（由附件上传单独处理）', () => {
  const { prompt } = buildPrompt({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ],
  });
  assert.match(prompt, /看图/);
  assert.ok(!prompt.includes('base64'), '图片数据不能拼进 prompt');
});

test('空 messages 报错', () => {
  assert.throws(() => buildPrompt({ messages: [] }), /messages 不能为空/);
});

