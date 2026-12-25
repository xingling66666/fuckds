import crypto from 'node:crypto';

import { estimateTokens } from '../util.mjs';

export const MODELS = [
  { id: 'deepseek-flash', object: 'model', created: 0, owned_by: 'deepseek-web' },
];

export const newCompletionId = () => `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;

export function modelsResponse() {
  return { object: 'list', data: MODELS };
}

/** 非流式响应 */
export const newToolCallId = () => `call_${crypto.randomBytes(12).toString('hex')}`;

/** 内部 toolCalls [{name,args,argsRaw}] -> OpenAI tool_calls */
export function toOpenAiToolCalls(toolCalls = []) {
  return toolCalls.map((call) => ({
    id: call.id ?? newToolCallId(),
    type: 'function',
    function: { name: call.name, arguments: call.argsRaw ?? JSON.stringify(call.args ?? {}) },
  }));
}

export function buildChatCompletion({ id, model, content, reasoning, finishReason, usage, toolCalls = [] }) {
  const message = { role: 'assistant', content: toolCalls.length && !content ? null : content };
  if (toolCalls.length) message.tool_calls = toOpenAiToolCalls(toolCalls);
  if (reasoning) message.reasoning_content = reasoning;
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
    usage,
  };
}

/** 流式 chunk */
export function buildChatChunk({ id, model, delta, finishReason = null }) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

/**
 * 粗略 usage：网页版不返回真实 token 数，这里按字符估算并标注。
 *
 * `completion_tokens` 必须包含思考（reasoning）token：OpenAI / pi-ai 的约定就是
 * completion_tokens 含 reasoning_tokens。少算会让客户端显示的 tok/s 明显偏低
 * （工具调用轮次思考多、正文少时尤其明显，看起来就像「一调用工具就掉速」）。
 */
export function estimateUsage(promptText, completionText, reasoningText = '') {
  const prompt = estimateTokens(promptText);
  const reasoning = estimateTokens(reasoningText);
  const completion = estimateTokens(completionText) + reasoning;
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    estimated: true,
  };
  if (reasoning > 0) usage.completion_tokens_details = { reasoning_tokens: reasoning };
  return usage;
}
