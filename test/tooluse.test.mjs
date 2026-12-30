import test from 'node:test';
import assert from 'node:assert/strict';

import { createServer } from '../src/server.mjs';
import { createLogger } from '../src/logger.mjs';
import { buildPrompt } from '../src/prompt/build.mjs';
import {
  buildToolSpec,
  formatToolCall,
  normalizeAnthropicTools,
  normalizeOpenAiTools,
  parseToolCalls,
  ToolUseStreamFilter,
  INVISIBLE_START,
  INVISIBLE_END,
} from '../src/prompt/tooluse.mjs';
import { makeConfig } from './helpers/config.mjs';

const logger = createLogger('error');

const BASH = {
  name: 'Bash',
  description: 'Run a shell command',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run' },
      timeout: { type: 'number', description: 'Timeout in seconds' },
    },
    required: ['command'],
  },
};
const READ = {
  name: 'Read',
  description: 'Read a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path' } },
    required: ['path'],
  },
};

/* ---------------- 规范注入 ---------------- */

test('buildToolSpec：Tools 后跟规范 JSON 数组，含完整 schema', () => {
  const spec = buildToolSpec([BASH, READ]);
  assert.match(spec, /工具调用规范：使用\?tool_use\{<name>;<schema>\}/);
  const jsonText = spec.slice(spec.indexOf('Tools: ') + 'Tools: '.length, spec.indexOf('\n需要调用工具时'));
  const declarations = JSON.parse(jsonText);
  assert.equal(declarations.length, 2);
  assert.equal(declarations[0].name, 'Bash');
  assert.equal(declarations[0].description, 'Run a shell command');
  assert.equal(declarations[0].parameters.type, 'object');
  assert.equal(declarations[0].parameters.properties.command.type, 'string');
  assert.equal(declarations[0].parameters.properties.command.description, 'The command to run');
  assert.deepEqual(declarations[0].parameters.required, ['command']);
  assert.match(spec, /\?tool_use\{<name>;\{<JSON参数>\}\}/);
  assert.match(spec, /`Tool:` 开头回喂/);
});

test('buildToolSpec：缺字段补齐 type/properties/required；none 返回空', () => {
  const spec = buildToolSpec([{ name: 'Ping', description: '', parameters: { properties: { host: {} } } }]);
  const declarations = JSON.parse(spec.slice(spec.indexOf('Tools: ') + 7, spec.indexOf('\n需要调用工具时')));
  assert.equal(declarations[0].parameters.type, 'object');
  assert.equal(declarations[0].parameters.properties.host.type, 'string');
  assert.deepEqual(declarations[0].parameters.required, []);
  assert.equal(buildToolSpec([BASH], 'none'), '');
  assert.match(buildToolSpec([BASH], 'required'), /必须调用至少一个工具/);
  assert.match(buildToolSpec([BASH], 'Bash'), /必须调用工具 Bash/);
});

test('normalize tools：OpenAI function 形与 Anthropic input_schema 形', () => {
  assert.deepEqual(
    normalizeOpenAiTools([{ type: 'function', function: BASH }, { type: 'function', function: { name: 'bad name!' } }]),
    [BASH],
  );
  assert.deepEqual(
    normalizeAnthropicTools([{ name: 'Bash', description: BASH.description, input_schema: BASH.parameters }]),
    [BASH],
  );
});

/* ---------------- 解析 ---------------- */

test('parseToolCalls：单调用', () => {
  const { content, toolCalls } = parseToolCalls('?tool_use{Bash;{"command": "ls -la"}}', ['Bash']);
  assert.equal(content, '');
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'Bash');
  assert.deepEqual(toolCalls[0].args, { command: 'ls -la' });
});

test('parseToolCalls：多调用 + 与正文混排', () => {
  const text = '先看目录\n?tool_use{Bash;{"command":"ls"}}\n再读文件\n?tool_use{Read;{"path":"/tmp/a.txt"}}\n就这样';
  const { content, toolCalls } = parseToolCalls(text, ['Bash', 'Read']);
  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[1].name, 'Read');
  assert.equal(content, '先看目录\n\n再读文件\n\n就这样');
});

test('parseToolCalls：JSON 嵌套大括号与字符串内大括号/转义', () => {
  const text = '?tool_use{Bash;{"command":"echo \\"{a}\\" && ls {x,y}","env":{"A":"}","B":{"c":1}}}}';
  const { content, toolCalls } = parseToolCalls(text, ['Bash']);
  assert.equal(content, '');
  assert.equal(toolCalls[0].args.command, 'echo "{a}" && ls {x,y}');
  assert.deepEqual(toolCalls[0].args.env, { A: '}', B: { c: 1 } });
});

test('parseToolCalls：未声明工具/非法 JSON/没带 tools 时当正文', () => {
  assert.equal(parseToolCalls('?tool_use{Nope;{}}', ['Bash']).toolCalls.length, 0);
  assert.match(parseToolCalls('?tool_use{Nope;{}}', ['Bash']).content, /\?tool_use/);
  assert.equal(parseToolCalls('?tool_use{Bash;{not json}}', ['Bash']).toolCalls.length, 0);
  const noTools = parseToolCalls('?tool_use{Bash;{"command":"ls"}}', []);
  assert.equal(noTools.toolCalls.length, 0);
  assert.equal(noTools.content, '?tool_use{Bash;{"command":"ls"}}');
});

/* ---------------- 流式过滤 ---------------- */

test('ToolUseStreamFilter：逐字喂入不泄漏标记，调用完整后吐出', () => {
  const filter = new ToolUseStreamFilter(['Bash']);
  const source = '好的\n?tool_use{Bash;{"command":"ls {a,b}"}}\n';
  let content = '';
  const calls = [];
  for (const ch of source) {
    const out = filter.push(ch);
    content += out.content;
    calls.push(...out.toolCalls);
    assert.ok(!content.includes('?tool_use'), `泄漏: ${JSON.stringify(content)}`);
  }
  const tail = filter.flush();
  content += tail.content;
  calls.push(...tail.toolCalls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.command, 'ls {a,b}');
  assert.equal(content.trim(), '好的');
});

test('ToolUseStreamFilter：疑似标记确认非法后放行正文', () => {
  const filter = new ToolUseStreamFilter(['Bash']);
  let content = '';
  for (const chunk of ['?tool', '_use 不是调用，', '?tool_use{Nope;{}} 也不是']) {
    content += filter.push(chunk).content;
  }
  content += filter.flush().content;
  assert.equal(content, '?tool_use 不是调用，?tool_use{Nope;{}} 也不是');
});

/* ---------------- 历史回写 ---------------- */

test('buildPrompt：tools 注入 system，历史 tool_calls/Tool: 回写', () => {
  const { prompt } = buildPrompt({
    tools: [BASH],
    messages: [
      { role: 'user', content: '看看目录' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'a.txt\nb.txt' },
      { role: 'user', content: '继续' },
    ],
  });
  assert.match(prompt, /Tools: \[/);
  assert.ok(prompt.includes('?tool_use{Bash;{"command":"ls"}}'));
  assert.ok(prompt.includes('Tool: a.txt\nb.txt'));
});

test('formatToolCall：字符串参数规范化', () => {
  assert.equal(formatToolCall('Bash', '{ "command" : "ls" }'), '?tool_use{Bash;{"command":"ls"}}');
  assert.equal(formatToolCall('Bash', { command: 'ls' }), '?tool_use{Bash;{"command":"ls"}}');
});

/* ---------------- 端到端（假上游） ---------------- */

function fakeWeb(answer) {
  const web = {
    lastPrompt: '',
    status: () => ({ browser: true, token: true }),
    async uploadAttachments(files = []) {
      web.attachmentText = files.map((f) => f.buffer?.toString('utf8') ?? '').join('\n');
      return files.map((_, i) => `file_${i}`);
    },
    async uploadImages(images = []) {
      return images.map((_, i) => `img_${i}`);
    },
    async chat({ prompt, onDelta, onThinking }) {
      web.lastPrompt = prompt;
      for (const ch of '想') onThinking?.(ch);
      for (let i = 0; i < answer.length; i += 3) onDelta?.(answer.slice(i, i + 3));
      return { text: answer, reasoning: '想', elapsedMs: 5 };
    },
  };
  return web;
}

async function withServer(web, fn) {
  const config = makeConfig({});
  const server = createServer({ config, logger, web });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

const post = (base, path, body) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('OpenAI 非流式：tools 注入 + tool_calls + finish_reason=tool_calls', async () => {
  const web = fakeWeb('我来看看\n?tool_use{Bash;{"command":"ls -la"}}');
  await withServer(web, async (base) => {
    const res = await post(base, '/v1/chat/completions', {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: '看看目录' }],
      tools: [{ type: 'function', function: BASH }],
    });
    const json = await res.json();
    assert.equal(json.choices[0].finish_reason, 'tool_calls');
    assert.equal(json.choices[0].message.content, '我来看看');
    assert.equal(json.choices[0].message.tool_calls.length, 1);
    assert.equal(json.choices[0].message.tool_calls[0].function.name, 'Bash');
    assert.deepEqual(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments), { command: 'ls -la' });
    assert.ok(web.lastPrompt.includes('Capabilities: ['));
    assert.ok(!web.lastPrompt.includes('?tool_use'));
  });
});

test('OpenAI 流式：不泄漏 ?tool_use，吐 tool_calls 增量', async () => {
  const web = fakeWeb('好的\n?tool_use{Bash;{"command":"ls"}}\n?tool_use{Read;{"path":"/tmp/a"}}');
  await withServer(web, async (base) => {
    const res = await post(base, '/v1/chat/completions', {
      model: 'deepseek-flash',
      stream: true,
      messages: [{ role: 'user', content: '干活' }],
      tools: [
        { type: 'function', function: BASH },
        { type: 'function', function: READ },
      ],
    });
    const text = await res.text();
    const chunks = text
      .split('\n\n')
      .map((b) => b.replace(/^data: /, '').trim())
      .filter((b) => b && b !== '[DONE]')
      .map((b) => JSON.parse(b));
    const content = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    assert.ok(!content.includes('?tool_use'), `流式泄漏: ${content}`);
    const calls = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls ?? []);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((c) => c.index), [0, 1]);
    assert.equal(calls[0].function.name, 'Bash');
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  });
});

test('OpenAI 没带 tools：?tool_use 当普通正文', async () => {
  const web = fakeWeb('?tool_use{Bash;{"command":"ls"}}');
  await withServer(web, async (base) => {
    const res = await post(base, '/v1/chat/completions', {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'hi' }],
    });
    const json = await res.json();
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.equal(json.choices[0].message.content, '?tool_use{Bash;{"command":"ls"}}');
    assert.equal(json.choices[0].message.tool_calls, undefined);
  });
});

test('Anthropic 非流式：tool_use 块 + stop_reason=tool_use，历史回写', async () => {
  const web = fakeWeb('?tool_use{Bash;{"command":"pwd"}}');
  await withServer(web, async (base) => {
    const res = await post(base, '/v1/messages', {
      model: 'deepseek-flash',
      max_tokens: 1024,
      tools: [{ name: 'Bash', description: BASH.description, input_schema: BASH.parameters }],
      messages: [
        { role: 'user', content: '看看' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }] },
      ],
    });
    const json = await res.json();
    assert.equal(json.stop_reason, 'tool_use');
    const block = json.content.find((b) => b.type === 'tool_use');
    assert.equal(block.name, 'Bash');
    assert.deepEqual(block.input, { command: 'pwd' });
    assert.ok(web.lastPrompt.includes(`${INVISIBLE_START}Bash;{"command":"ls"}${INVISIBLE_END}`));
    assert.ok(web.lastPrompt.includes('Result: a.txt'));
  });
});

test('Anthropic 流式：tool_use 块 + input_json_delta，不泄漏标记', async () => {
  const web = fakeWeb('好\n?tool_use{Bash;{"command":"ls"}}');
  await withServer(web, async (base) => {
    const res = await post(base, '/v1/messages', {
      model: 'deepseek-flash',
      max_tokens: 1024,
      stream: true,
      tools: [{ name: 'Bash', description: BASH.description, input_schema: BASH.parameters }],
      messages: [{ role: 'user', content: '干活' }],
    });
    const text = await res.text();
    assert.ok(!text.includes('?tool_use{Bash;{\\"command\\"'), '流式泄漏原始标记');
    assert.match(text, /"type":"tool_use"/);
    assert.match(text, /input_json_delta/);
    assert.match(text, /"stop_reason":"tool_use"/);
  });
});

test('parseToolCalls：invisible 标记（空气调用）', () => {
  const text = `好的${INVISIBLE_START}Bash;{"command":"ls"}${INVISIBLE_END}`;
  const { content, toolCalls } = parseToolCalls(text, ['Bash']);
  assert.equal(content, '好的');
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].name, 'Bash');
  assert.deepEqual(toolCalls[0].args, { command: 'ls' });
});

test('ToolUseStreamFilter：invisible 标记逐字喂入不泄漏', () => {
  const filter = new ToolUseStreamFilter(['Bash']);
  const source = `先看${INVISIBLE_START}Bash;{"command":"pwd"}${INVISIBLE_END}完成`;
  let content = '';
  const calls = [];
  for (const ch of source) {
    const out = filter.push(ch);
    content += out.content;
    calls.push(...out.toolCalls);
  }
  const tail = filter.flush();
  content += tail.content;
  calls.push(...tail.toolCalls);
  assert.ok(!content.includes(INVISIBLE_START));
  assert.ok(!content.includes(INVISIBLE_END));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Bash');
  assert.deepEqual(calls[0].args, { command: 'pwd' });
  assert.equal(content, '先看完成');
});
