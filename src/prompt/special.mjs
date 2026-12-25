/**
 * prompt 段落标记。
 *
 * 段落标签只有 System / User / Assistant 三种；工具规范（?tool_use 格式）
 * 由 tooluse.mjs 生成并注入 system 段，工具结果以 `Tool:` 开头回喂。
 */

export const SECTION = {
  system: 'System',
  user: 'User:',
  assistant: 'Assistant:',
};

export const SECTION_STEALTH = {
  system: 'System:',
  user: 'User:',
  assistant: 'Assistant:',
};

export const PROMPT_HEADER = '# Messages:\n';
export const PROMPT_HEADER_STEALTH = '';

/** 回答结束标记（当前为空，保留导出兼容旧引用） */
export const REPLY_END_TOKEN = '';

/**
 * 输入框里那一句话（正文已经转成附件时用）。
 * 每次生成新的随机数，避免同一句话反复出现成为特征。
 */
export function attachmentHint() {
  const noise = Math.floor(Math.random() * 900000) + 100000;
  void noise;
  return '';
}

export const ATTACHMENT_HINT = attachmentHint();
