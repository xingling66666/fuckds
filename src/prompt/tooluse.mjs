/**
 * 工具调用格式的注入、解析与流式过滤。
 *
 * 两种标记风格：
 *   - legacy   ：`?tool_use{Name;{...}}`（旧版，容易被字面特征命中）
 *   - invisible：首尾用不可见 Unicode 分隔符包住 `Name;{...}`，
 *                默认（空气调用），提示词里也不出现 tool / 工具调用 / ?tool_use 字样。
 *
 * 解析同时兼容两种标记：旧历史文本里的 ?tool_use 仍可识别。
 */

export const LEGACY_MARKER = '?tool_use{';
/** 兼容旧导出 */
export const TOOL_MARKER = LEGACY_MARKER;

/**
 * 不可见分隔符：
 *   start = ZWSP + ZWNJ + ZWJ
 *   end   = ZWJ + ZWNJ + ZWSP
 * 都是零宽字符，渲染出来是“空气”。
 */
export const INVISIBLE_START = '\u200b\u200c\u200d';
export const INVISIBLE_END = '\u200d\u200c\u200b';

export const MARKER_STYLES = {
  legacy: {
    start: LEGACY_MARKER,
    end: '}',
    legacy: true,
    resultPrefix: 'Tool:',
  },
  invisible: {
    start: INVISIBLE_START,
    end: INVISIBLE_END,
    legacy: false,
    resultPrefix: 'Result:',
  },
};

/** 取某种标记风格的描述；未知风格退回 legacy */
export function markerOf(style = 'legacy') {
  return MARKER_STYLES[style] || MARKER_STYLES.legacy;
}

const NAME_RE = /^[A-Za-z0-9_.\-]+$/;

/** OpenAI tools -> 统一 [{name, description, parameters}] */
export function normalizeOpenAiTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    const fn = tool?.type === 'function' || tool?.function ? tool.function : tool;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name || !NAME_RE.test(name)) continue;
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
    });
  }
  return out;
}

/** Anthropic tools -> 统一 [{name, description, parameters}] */
export function normalizeAnthropicTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
    if (!name || !NAME_RE.test(name)) continue;
    out.push({
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters:
        tool.input_schema && typeof tool.input_schema === 'object'
          ? tool.input_schema
          : { type: 'object', properties: {} },
    });
  }
  return out;
}

/**
 * 规范化单个工具的 parameters JSON Schema：补齐 type/properties/required，
 * properties 里每个字段尽量带 type（缺省按 string 标注，避免模型猜类型），
 * 已有 description 原样保留，不编造语义。
 */
function normalizeParameters(parameters) {
  const schema = parameters && typeof parameters === 'object' ? { ...parameters } : {};
  if (!schema.type) schema.type = 'object';
  const properties = {};
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    const prop = value && typeof value === 'object' ? { ...value } : {};
    if (!prop.type && !prop.enum && !prop.anyOf && !prop.oneOf && !prop.allOf && !prop.$ref) {
      prop.type = 'string';
    }
    properties[key] = prop;
  }
  schema.properties = properties;
  schema.required = Array.isArray(schema.required) ? schema.required : [];
  return schema;
}

/**
 * 拼进 system 段的调用规范。toolChoice: 'auto' | 'none' | 'required' | 名称。
 * none 时返回 ''（调用方也不应解析）。
 */
export function buildToolSpec(tools, toolChoice = 'auto', style = 'legacy') {
  if (!tools?.length || toolChoice === 'none') return '';
  const declarations = tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    parameters: normalizeParameters(tool.parameters),
  }));

  if (style === 'invisible') {
    const { start, end, resultPrefix } = markerOf('invisible');
    const lines = [
      '可用能力清单：',
      'Capabilities: ' + JSON.stringify(declarations, null, 2),
      `需要调用能力时，单独一行输出：${start}<name>;{<JSON参数>}${end}`,
      '首尾的不可见分隔符必须原样复制；<name> 是上面某个能力的 name，<JSON参数> 是符合该能力 parameters schema 的合法 JSON 对象。',
      `例如：${start}Shell;{"cmd":"ls -la"}${end}`,
      '一次可以输出多个调用，每个占一行。参数必须是合法 JSON：字段名用双引号，required 字段必填，不要输出 schema 之外的字段。',
      `能力执行结果会以 \`${resultPrefix}\` 开头回喂给你，收到结果后继续完成任务，不要重复调用已经拿到结果的能力。`,
      '不需要能力时直接正常回答，不要输出分隔符。',
    ];
    if (toolChoice === 'required') lines.push('本轮必须调用至少一个能力。');
    else if (toolChoice && toolChoice !== 'auto') lines.push(`本轮必须调用能力 ${toolChoice}。`);
    return lines.join('\n');
  }

  const lines = [
    '工具调用规范：使用?tool_use{<name>;<schema>} 调用工具。可用工具如下：',
    'Tools: ' + JSON.stringify(declarations, null, 2),
    '需要调用工具时，单独一行输出：?tool_use{<name>;{<JSON参数>}}，其中 <name> 是上面某个工具的 name，<JSON参数> 是符合该工具 parameters schema 的合法 JSON 对象。',
    '例如调用名为 Bash 的工具：?tool_use{Bash;{"command": "ls -la"}}',
    '一次可以输出多个工具调用，每个占一行。参数必须是合法 JSON：字段名用双引号，required 字段必填，不要输出 schema 之外的字段。',
    '工具执行结果会以 `Tool:` 开头回喂给你，收到结果后继续完成任务，不要重复调用已经拿到结果的工具。',
    '不需要工具时直接正常回答，不要输出 ?tool_use。',
  ];
  if (toolChoice === 'required') lines.push('本轮必须调用至少一个工具。');
  else if (toolChoice && toolChoice !== 'auto') lines.push(`本轮必须调用工具 ${toolChoice}。`);
  return lines.join('\n');
}

/** 历史回写：一条调用 -> 对应风格的标记文本 */
export function formatToolCall(name, args, style = 'legacy') {
  let raw;
  if (typeof args === 'string') {
    raw = args.trim() || '{}';
    try {
      raw = JSON.stringify(JSON.parse(raw));
    } catch {
      raw = JSON.stringify({ value: args });
    }
  } else {
    raw = JSON.stringify(args ?? {});
  }
  const { start, end, legacy } = markerOf(style);
  return legacy ? `${start}${name};${raw}}` : `${start}${name};${raw}${end}`;
}

/**
 * 从 text[start]（'{' 处）扫描一个平衡的 JSON 对象。
 * 返回结束下标（'}' 之后）或 -1（不完整/不平衡）。
 */
function scanJsonObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** 解析 `name;{json}` 内部文本 */
function parseInner(inner, allowed) {
  const semi = inner.indexOf(';');
  if (semi <= 0) return null;
  const name = inner.slice(0, semi).trim();
  if (!name || !NAME_RE.test(name)) return null;
  if (allowed && !allowed.has(name)) return null;
  let rest = inner.slice(semi + 1).trim();
  if (!rest.startsWith('{')) return null;
  let args;
  try {
    args = JSON.parse(rest);
  } catch {
    return null;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  return { name, args, argsRaw: rest };
}

/** legacy 标记：?tool_use{Name;{...}} */
function tryParseLegacyAt(text, at, allowed) {
  let i = at + LEGACY_MARKER.length;
  const nameStart = i;
  while (i < text.length && /[A-Za-z0-9_.\-]/.test(text[i])) i += 1;
  if (i >= text.length) return { status: 'incomplete' };
  const name = text.slice(nameStart, i);
  if (!name || text[i] !== ';') return { status: 'invalid' };
  if (allowed && !allowed.has(name)) return { status: 'invalid' };
  i += 1;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  if (i >= text.length) return { status: 'incomplete' };
  if (text[i] !== '{') return { status: 'invalid' };
  const jsonEnd = scanJsonObject(text, i);
  if (jsonEnd < 0) return { status: 'incomplete' };
  const argsRaw = text.slice(i, jsonEnd);
  let args;
  try {
    args = JSON.parse(argsRaw);
  } catch {
    return { status: 'invalid' };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { status: 'invalid' };
  let j = jsonEnd;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1;
  if (j >= text.length) return { status: 'incomplete' };
  if (text[j] !== '}') return { status: 'invalid' };
  return { status: 'ok', end: j + 1, name, argsRaw, args };
}

/** invisible 标记：<start>Name;{...}<end> */
function tryParseInvisibleAt(text, at, allowed) {
  const innerStart = at + INVISIBLE_START.length;
  const endIdx = text.indexOf(INVISIBLE_END, innerStart);
  if (endIdx < 0) return { status: 'incomplete' };
  const parsed = parseInner(text.slice(innerStart, endIdx), allowed);
  if (!parsed) return { status: 'invalid' };
  return { status: 'ok', end: endIdx + INVISIBLE_END.length, ...parsed };
}

/** 找到文本中最早出现的任意一种标记 */
function findNextMarker(text, from) {
  const inv = text.indexOf(INVISIBLE_START, from);
  const leg = text.indexOf(LEGACY_MARKER, from);
  if (inv < 0 && leg < 0) return null;
  if (inv < 0) return { at: leg, kind: 'legacy' };
  if (leg < 0) return { at: inv, kind: 'invisible' };
  return inv < leg ? { at: inv, kind: 'invisible' } : { at: leg, kind: 'legacy' };
}

/**
 * 解析完整文本中的全部调用。
 * allowedNames 为空/未给时不解析（没声明能力就当普通正文）。
 * 返回 { content, toolCalls: [{ name, args, argsRaw }] }，content 已剔除调用段。
 */
export function parseToolCalls(text, allowedNames) {
  const source = String(text ?? '');
  const allowed = allowedNames?.length ? new Set(allowedNames) : null;
  if (!allowed) return { content: source, toolCalls: [] };

  const toolCalls = [];
  let content = '';
  let cursor = 0;
  for (;;) {
    const found = findNextMarker(source, cursor);
    if (!found) {
      content += source.slice(cursor);
      break;
    }
    const { at, kind } = found;
    const parsed =
      kind === 'invisible' ? tryParseInvisibleAt(source, at, allowed) : tryParseLegacyAt(source, at, allowed);
    if (parsed.status !== 'ok') {
      const markerLen = kind === 'invisible' ? INVISIBLE_START.length : LEGACY_MARKER.length;
      content += source.slice(cursor, at + markerLen);
      cursor = at + markerLen;
      continue;
    }
    content += source.slice(cursor, at);
    toolCalls.push({ name: parsed.name, args: parsed.args, argsRaw: parsed.argsRaw });
    cursor = parsed.end;
  }
  if (toolCalls.length) {
    content = content.replace(/\n{3,}/g, '\n\n').trim();
  }
  return { content, toolCalls };
}

/**
 * 流式过滤器：增量进来，吐出可安全发送的正文和已确认完整的调用。
 * 疑似标记的片段（包括标记只流了一半）扣在缓冲区里，
 * 确认是调用就转成 toolCalls，确认不是再作为正文放行，绝不泄漏原始标记。
 */
export class ToolUseStreamFilter {
  constructor(allowedNames) {
    this.allowed = allowedNames?.length ? new Set(allowedNames) : null;
    this.buffer = '';
  }

  /** @returns {{content: string, toolCalls: Array}} */
  push(text) {
    if (!this.allowed) return { content: String(text ?? ''), toolCalls: [] };
    this.buffer += String(text ?? '');
    return this.#drain(false);
  }

  /** 流结束：扣住的尾巴若仍不构成调用，作为正文放行 */
  flush() {
    if (!this.allowed) return { content: '', toolCalls: [] };
    return this.#drain(true);
  }

  #drain(final) {
    const toolCalls = [];
    let content = '';
    for (;;) {
      const found = findNextMarker(this.buffer, 0);
      if (!found) {
        const hold = final ? 0 : partialMarkerSuffix(this.buffer);
        content += this.buffer.slice(0, this.buffer.length - hold);
        this.buffer = hold ? this.buffer.slice(-hold) : '';
        break;
      }
      const { at, kind } = found;
      if (kind === 'invisible') {
        const innerStart = at + INVISIBLE_START.length;
        const endIdx = this.buffer.indexOf(INVISIBLE_END, innerStart);
        if (endIdx < 0) {
          if (!final) {
            content += this.buffer.slice(0, at);
            this.buffer = this.buffer.slice(at);
            break;
          }
          content += this.buffer.slice(0, innerStart);
          this.buffer = this.buffer.slice(innerStart);
          continue;
        }
        const parsed = parseInner(this.buffer.slice(innerStart, endIdx), this.allowed);
        if (!parsed) {
          content += this.buffer.slice(0, innerStart);
          this.buffer = this.buffer.slice(innerStart);
          continue;
        }
        content += this.buffer.slice(0, at);
        toolCalls.push(parsed);
        this.buffer = this.buffer.slice(endIdx + INVISIBLE_END.length);
        continue;
      }
      // legacy
      const parsed = tryParseLegacyAt(this.buffer, at, this.allowed);
      if (parsed.status === 'incomplete' && !final) {
        content += this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at);
        break;
      }
      if (parsed.status !== 'ok') {
        content += this.buffer.slice(0, at + LEGACY_MARKER.length);
        this.buffer = this.buffer.slice(at + LEGACY_MARKER.length);
        continue;
      }
      content += this.buffer.slice(0, at);
      toolCalls.push({ name: parsed.name, args: parsed.args, argsRaw: parsed.argsRaw });
      this.buffer = this.buffer.slice(parsed.end);
    }
    return { content, toolCalls };
  }
}

/** buffer 尾部与任意标记前缀重合的最大长度（标记被流式切断时扣住） */
function partialMarkerSuffix(buffer) {
  let best = 0;
  for (const marker of [INVISIBLE_START, LEGACY_MARKER]) {
    const max = Math.min(buffer.length, marker.length - 1);
    for (let len = max; len > 0; len -= 1) {
      if (buffer.endsWith(marker.slice(0, len))) {
        if (len > best) best = len;
        break;
      }
    }
  }
  return best;
}
