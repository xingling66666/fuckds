import { ApiError } from '../errors.mjs';
import { contentToText } from '../util.mjs';
import { PROMPT_HEADER, PROMPT_HEADER_STEALTH, SECTION, SECTION_STEALTH } from './special.mjs';
import { escapeUnsafeMarkup } from './sanitize.mjs';
import { redactSecrets } from './redact.mjs';
import { buildToolSpec, formatToolCall, markerOf } from './tooluse.mjs';

const VALID_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);

/**
 * 把 OpenAI / Anthropic 的 messages 拼成网页输入框里的一条 prompt。
 *
 * 工具调用走 ?tool_use{工具名;{JSON参数}} 格式（见 tooluse.mjs）：
 *   - 请求带 tools 时，工具规范注入 system 段；
 *   - 历史 assistant.tool_calls 回写成 ?tool_use{...} 行；
 *   - 历史 tool/function 结果回写成 `Tool:` 开头的段落。
 * 没带 tools 时不注入规范，行为与纯对话一致。
 */
export function buildPrompt({
  messages,
  tools = [],
  toolChoice = 'auto',
  systemExtra = '',
  sectionsOnly = false,
  promptStyle = 'legacy',
  toolMarkerStyle = 'legacy',
}) {
  const stealth = promptStyle !== 'legacy';
  const SECTION_LABELS = stealth ? SECTION_STEALTH : SECTION;
  const HEADER = stealth ? PROMPT_HEADER_STEALTH : PROMPT_HEADER;
  const { resultPrefix } = markerOf(toolMarkerStyle);

  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError(400, 'messages 不能为空', { code: 'invalid_messages' });
  }

  const systemTexts = [];
  const sections = [];

  for (const [index, message] of messages.entries()) {
    const role = message?.role;
    if (!VALID_ROLES.has(role)) {
      throw new ApiError(400, `messages[${index}].role 不合法: ${JSON.stringify(role)}`, {
        code: 'invalid_role',
        param: `messages[${index}].role`,
      });
    }

    if (role === 'system' || role === 'developer') {
      const text = escapeUnsafeMarkup(contentToText(message.content, role)).trim();
      if (text) systemTexts.push(text);
      continue;
    }

    if (role === 'assistant') {
      const lines = [];
      const text = escapeUnsafeMarkup(contentToText(message.content, 'assistant')).trim();
      if (text) lines.push(text);
      for (const call of message.tool_calls ?? []) {
        const name = call?.function?.name ?? call?.name;
        if (!name) continue;
        lines.push(formatToolCall(name, call?.function?.arguments ?? call?.input ?? call?.arguments ?? {}, toolMarkerStyle));
      }
      if (lines.length) sections.push({ role: 'assistant', lines });
      continue;
    }

    if (role === 'tool' || role === 'function') {
      // 工具结果：`Tool:` 开头回喂（多个结果各自一段，不合并）
      const text = escapeUnsafeMarkup(contentToText(message.content, 'user')).trim();
      sections.push({ role: 'user', lines: [`${resultPrefix} ${text}`] });
      continue;
    }

    const text = escapeUnsafeMarkup(contentToText(message.content, 'user'));
    const lastUser = sections.at(-1);
    if (lastUser?.role === 'user' && !lastUser.lines[0]?.startsWith(resultPrefix)) {
      lastUser.lines.push('', text);
    } else {
      sections.push({ role: 'user', lines: [text] });
    }
  }

  const extra = escapeUnsafeMarkup(typeof systemExtra === 'string' ? systemExtra.trim() : '');
  const toolSpec = buildToolSpec(tools, toolChoice, toolMarkerStyle);
  const parts = sectionsOnly ? [] : HEADER ? [HEADER, SECTION_LABELS.system] : [SECTION_LABELS.system];
  const systemBody = redactSecrets([...systemTexts, toolSpec, extra].filter(Boolean).join('\n\n')).text;
  if (!sectionsOnly && systemBody) parts.push(systemBody);

  for (const section of sections) {
    const body = redactSecrets(section.lines.join('\n').trim()).text;
    if (!body) continue;
    parts.push('', SECTION_LABELS[section.role], body);
  }

  const prompt = parts.join('\n').trimEnd();
  return {
    prompt,
    systemTexts,
    stats: {
      chars: prompt.length,
      sections: sections.length,
      systemMessages: systemTexts.length,
      tools: tools?.length ?? 0,
    },
  };
}
