/**
 * 工具调用格式（?tool_use{...}）的注入、解析与流式过滤。
 *
 * 格式来自 DeepSeek 网页版实测分享对话：
 *   工具规范：使用?tool_use{<name>;<schema>} Tools: { <工具 JSON schema> }
 *   模型调用：一行 ?tool_use{工具名;{JSON参数}}
 *   工具结果：以 `Tool:` 开头回喂结果文本。
 *
 * 解析要健壮：多个调用、与正文混排、JSON 嵌套大括号、字符串里的大括号/转义。
 */

export const TOOL_MARKER = '?tool_use{';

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
 * 拼进 system 段的工具规范。toolChoice: 'auto' | 'none' | 'required' | 工具名。
 * none 时返回 ''（调用方也不应解析）。
 *
 * 声明部分做规范写法：Tools: 后跟 JSON 数组，每个工具含完整的
 * name / description / parameters（JSON Schema，含 type/properties/required，
 * properties 每个字段带 type 和 description）。
 */
export function buildToolSpec(tools, toolChoice = 'auto') {
  if (!tools?.length || toolChoice === 'none') return '';
  const declarations = tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    parameters: normalizeParameters(tool.parameters),
  }));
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

/** 历史回写：一条工具调用 -> ?tool_use{Name;{...}} */
export function formatToolCall(name, args) {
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
  return `${TOOL_MARKER}${name};${raw}}`;
}

/**
 * 从 text[start]（'{' 处）扫描一个平衡的 JSON 对象。
 * 返回结束下标（'}' 之后）或 -1（不完整/不平衡）。
 * 字符串内的大括号与转义不计入深度。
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

/**
 * 尝试解析 text 中 at 处的 ?tool_use{...}。
 * 返回：
 *   { status: 'ok', end, name, argsRaw, args }  解析成功，end 为整段之后
 *   { status: 'incomplete' }                    可能还没流完，先扣住
 *   { status: 'invalid' }                       确定不是合法调用，当正文
 */
function tryParseAt(text, at, allowed) {
  let i = at + TOOL_MARKER.length;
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

/**
 * 解析完整文本中的全部工具调用。
 * allowedNames 为空/未给时不解析（没声明工具就当普通正文，见 README）。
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
    const at = source.indexOf(TOOL_MARKER, cursor);
    if (at < 0) {
      content += source.slice(cursor);
      break;
    }
    const parsed = tryParseAt(source, at, allowed);
    if (parsed.status !== 'ok') {
      // 不完整（文本已结束）或非法：标记本身当正文，继续往后找
      content += source.slice(cursor, at + TOOL_MARKER.length);
      cursor = at + TOOL_MARKER.length;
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
 * 流式过滤器：增量进来，吐出可安全发送的正文和已确认完整的工具调用。
 * 疑似 ?tool_use 的片段（包括标记只流了一半的情况）扣在缓冲区里，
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
      const at = this.buffer.indexOf(TOOL_MARKER);
      if (at < 0) {
        // 尾部可能是标记的前缀（?tool_us 流了一半），扣住等下一片
        const hold = final ? 0 : partialMarkerSuffix(this.buffer);
        content += this.buffer.slice(0, this.buffer.length - hold);
        this.buffer = hold ? this.buffer.slice(-hold) : '';
        break;
      }
      const parsed = tryParseAt(this.buffer, at, this.allowed);
      if (parsed.status === 'incomplete' && !final) {
        content += this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at);
        break;
      }
      if (parsed.status !== 'ok') {
        // 非法（或 final 时仍不完整）：标记当正文放行，继续扫描后面
        content += this.buffer.slice(0, at + TOOL_MARKER.length);
        this.buffer = this.buffer.slice(at + TOOL_MARKER.length);
        continue;
      }
      content += this.buffer.slice(0, at);
      toolCalls.push({ name: parsed.name, args: parsed.args, argsRaw: parsed.argsRaw });
      this.buffer = this.buffer.slice(parsed.end);
    }
    return { content, toolCalls };
  }
}

/** buffer 尾部与 TOOL_MARKER 前缀重合的最大长度（标记被流式切断时扣住） */
function partialMarkerSuffix(buffer) {
  const max = Math.min(buffer.length, TOOL_MARKER.length - 1);
  for (let len = max; len > 0; len -= 1) {
    if (buffer.endsWith(TOOL_MARKER.slice(0, len))) return len;
  }
  return 0;
}
