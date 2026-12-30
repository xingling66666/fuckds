import { PromptTooLongError } from './errors.mjs';
import { loadImage } from './openai/images.mjs';
import { reconcileStreamedText } from './sse/reconcile.mjs';
import { extractThinkBlocks, ThinkTagStreamFilter } from './openai/think-tags.mjs';
import crypto from 'node:crypto';

import { buildPrompt } from './prompt/build.mjs';
import { attachmentHint } from './prompt/special.mjs';
import { planOverflow } from './prompt/overflow.mjs';
import { parseToolCalls, ToolUseStreamFilter } from './prompt/tooluse.mjs';

/**
 * 引擎调用的公共部分：拼 prompt → 图片/超长附件上传 → 调 web.chat → 解析 ?tool_use 工具调用。
 *
 * OpenAI 和 Anthropic 两个协议层只负责请求归一化和响应格式，执行逻辑都在这里，
 * 保证两条链路在「防自造结果」「超长转附件」上的行为完全一致。
 */
export function createChatRunner({ config, log, web }) {
  /**
   * @param {object} request 归一化后的内部请求（messages 为 OpenAI 语义）
   * @param {object} [hooks]
   * @param {AbortSignal} [hooks.signal]
   * @param {object} [hooks.meta] 透传给 web.chat 的元信息（请求 id 等）
   * @param {(prompt: string, info: object) => void} [hooks.onPrompt] prompt 拼好后、真正发送前回调
   * @param {(text: string) => void} [hooks.onContent] 流式正文增量（已过滤协议行）
   * @param {(text: string) => void} [hooks.onReasoning] 流式思考增量
   */
  return async function runChat(request, { signal, meta = {}, onPrompt, onContent, onReasoning, onToolCalls } = {}) {
    /**
     * 会话身份 + 增量 prompt 构造器。
     *
     * 为什么需要：旧实现**每条消息都 chat_session/create 一个新会话** ——
     * 真人 1 个会话发 N 条，这里是 N 个会话各 1 条，创建会话的速率是极强的机器人指纹。
     *
     * 现在改成「真会话续聊」：
     *   - key 由「system + 工具名 + 第一条 user 消息」决定 → 同一段对话始终是同一个 key；
     *   - 引擎自己记着这个会话里已经发到第几条消息（consumedCount）；
     *   - 续聊时只把**新增的那几条**拼成 prompt 发出去（服务端会话里已经有前面的历史），
     *     这正是网页端的行为：prompt 只放新输入，parent_message_id 指向上一条回复。
     */
    const conversationKey = (() => {
      const hint = meta?.conversationHint || request?.conversation_id || request?.metadata?.conversation_id || null;
      const firstUser = (request.messages || []).find((m) => m?.role === 'user');
      // 注意：**不要把 system 文本也算进 key**。
      // agent 的 system 经常带时间戳/工具列表等易变内容，一变更 key 就换会话 → 每轮全量。
      // 第一条 user 消息 + 来源提示（IP / X-Conversation-Id）足以定位「这是不是同一段对话」。
      // 关键：material 里必须带**调用方标识**（hint 已经是 caller:<keyhash>:ip:<ip>）。
      // 否则两个用户都以「你好」开头时 key 相同 → 复用同一个上游会话 → 上下文串号。
      const material = `${hint ? String(hint) : 'anon'}\u0000${JSON.stringify(firstUser || null)}`;
      // 有显式会话提示（头 X-Conversation-Id / 字段 conversation_id / 来源 IP）就以它为主：
      // 多人共用同一个服务时，这是唯一能保证「不会把 A 的对话续成 B 的」的办法。
      return crypto.createHash('sha1').update(material).digest('hex');
    })();

    /** 拼「只含第 from 条之后的消息」的增量 prompt（工具与协议声明仍带上，体积很小） */
    const buildDelta = (from, systemExtra = '') => {
      /** 增量只发「还没进过会话的对话」：
       *  服务端会话里已经有 assistant 的回复了，再发一遍会被当成重复输入，
       *  实测会导致第二次续聊返回空。所以跳过开头的 assistant，从第一条 user 起。
       */
      const tail = (request.messages || []).slice(from);
      const firstUserIdx = tail.findIndex((m) => m?.role === 'user');
      const sliced = firstUserIdx > 0 ? tail.slice(firstUserIdx) : tail;
      const built = buildPrompt({
        messages: sliced.length ? sliced : request.messages,
        tools: request.tools,
        toolChoice: request.toolChoice,
        systemExtra,
        sectionsOnly: true,
        promptStyle,
        toolMarkerStyle,
      });
      // buildPrompt 现在返回 { prompt, stats, ... }，续聊只需要字符串
      return typeof built === 'string' ? built : built?.prompt || '';
    };

    const {
      maxPromptChars,
      maxAttachmentChars,
      overflowToAttachment,
      promptStyle = 'stealth',
      toolMarkerStyle = 'invisible',
    } = config.runtime;

    /**
     * 拼 prompt；超过输入框上限时把较早的段落拆成附件。
     *
     * auto 模式下：完整工具声明放得下就用完整；一旦需要拆分，就改用压缩索引重建。
     * 否则上百个工具的完整声明（可能上百 KB）会把正文挤干，模型等于看不到对话。
     */
    /**
     * 本次请求实际使用的 systemExtra。
     * prepare() 是局部作用域，但续聊的 buildDelta 回调要在它外面用同一个值 ——
     * 之前闭包直接引用 prepare 的参数，导致 `systemExtra is not defined`。
     */
    let activeSystemExtra = '';

    /** 正文全部走附件（输入框只放引导），见 config.runtime.promptAsAttachment */
    const promptAsAttachment = config.runtime.promptAsAttachment === true; // 缺省关闭：直接发

    const prepare = (systemExtra = '') => {
      activeSystemExtra = systemExtra;
      const built = buildPrompt({
        messages: request.messages,
        tools: request.tools,
        toolChoice: request.toolChoice,
        systemExtra,
        promptStyle,
        toolMarkerStyle,
      });
      if (promptAsAttachment) return { built, prompt: built.prompt, attachment: null };
      if (!overflowToAttachment) return { built, prompt: built.prompt, attachment: null };
      if (built.prompt.length <= maxPromptChars) return { built, prompt: built.prompt, attachment: null };
      const plan = planOverflow(built.prompt, { maxChars: maxPromptChars, maxAttachmentChars });
      return { built, prompt: plan.prompt, attachment: plan.attachment };
    };

    const initial = prepare();
    const { stats } = initial.built;
    const prompt = initial.prompt;

    // 图片：下载/解码 → 传成 DeepSeek 附件 → ref_file_ids
    const imageIds = [];
    if (request.images?.length) {
      const loaded = await Promise.all(request.images.map((image) => loadImage(image.url)));
      imageIds.push(...(await web.uploadImages(loaded)));
      log?.info?.('已上传图片', { count: imageIds.length });
    }

    const uploadAttachment = async (plan) => {
      if (!plan.attachment) return [];
      if (typeof web.uploadAttachments !== 'function') {
        throw new PromptTooLongError('当前引擎不支持附件上传，无法承载超长上下文');
      }
      const ids = await web.uploadAttachments([plan.attachment]);
      log?.info?.('上下文超长，较早内容已转为附件', {
        name: plan.attachment.name,
        chars: plan.attachment.chars,
        sections: plan.attachment.sections,
        // 工具声明被挪进附件时模型会丢格式约定，必须能从日志看出来
        moved: plan.attachment.moved,
      });
      return ids;
    };

    /**
     * 正文整包进附件，输入框只放一句引导。
     *
     * 上传失败（例如回退到 browser 引擎，它不支持附件）就退回"把 prompt 直接填进输入框"，
     * 不能让请求挂掉 —— 附件只是降特征的通道，不是唯一通道。
     */
    let sendPrompt = prompt;
    let contextFile = initial.attachment;
    let contextIds = [];
    if (promptAsAttachment) {
      /**
       * 正文整包作为 .txt 附件上传，输入框只放一句引导。
       *
       * 附件里几千上万字符很正常；输入框一下塞满字符才容易触发风控。
       * （试过把正文渲染成图片走视觉通道 —— 模型要识图，整体明显更慢，已回退。）
       */
      try {
        const buffer = Buffer.from(prompt, 'utf8');
        const name = `context-${crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8)}.txt`;
        const file = { name, mime: 'text/plain', buffer, chars: prompt.length, sections: stats.sections };
        const ids = await web.uploadAttachments([file]);
        if (ids?.length) {
          contextIds = ids;
          contextFile = file;
          sendPrompt = attachmentHint();
          log?.info?.('上下文已整体转为附件，输入框只放引导', {
            name,
            chars: file.chars,
            sections: file.sections,
          });
        }
      } catch (err) {
        log?.warn?.('正文转附件失败，退回直接把内容填进输入框:', err.message);
      }
    }

    const fileIds = [...imageIds, ...contextIds, ...(await uploadAttachment(initial))];
    onPrompt?.(sendPrompt, { stats, attachment: contextFile });

    /**
     * 解析 ?tool_use{...} 工具调用。没声明工具（或 tool_choice=none）时
     * 不解析，模型自发输出的 ?tool_use 当普通正文原样返回（见 README）。
     */
    const toolNames =
      request.tools?.length && request.toolChoice !== 'none' ? request.tools.map((t) => t.name) : [];
    const evaluate = (text) => parseToolCalls(String(text ?? ''), toolNames);
    const cleanReasoning = (reasoning) => reasoning || '';

    /** 原生 reasoning 与 <ds_think> 里抽出的推理拼接（都为空时返回空串） */
    /**
     * 拼接思考内容（原生 reasoning + 从正文里抽出的 <ds_think>）。
     *
     * 必须去重：网页版有时会同时给出原生 THINK 片段**和**正文里的 <ds_think> 块，
     * 两处内容一模一样，直接 join 就会把整段思考吐两遍
     * （实测："根据系统提示，我是 xxx 模型。直接如实回答即可…" 连着出现两次）。
     *
     * 规则：完全相同的跳过；一段被另一段完整包含时保留长的那个。
     */
    /**
     * 折叠"整段重复"：a + a（中间可能夹 0~3 个空白）→ a。
     *
     * 传输层重发、DOM 补尾、断线重连都可能把同一段文本拼成两份，
     * 而且两份常常**连在一起**（"…Chinese.The user asks…"），所以不能靠按行去重。
     */
    const collapseRepeatedHalves = (text) => {
      const whole = String(text ?? '').trim();
      if (whole.length < 24) return whole;
      for (let sep = 0; sep <= 3; sep += 1) {
        const total = whole.length - sep;
        if (total <= 0 || total % 2 !== 0) continue;
        const half = total / 2;
        const head = whole.slice(0, half);
        const middle = whole.slice(half, half + sep);
        const tail = whole.slice(half + sep);
        if (head === tail && /^\s*$/.test(middle)) return head;
      }
      return whole;
    };

    const joinReasoning = (...parts) => {
      const kept = [];
      for (const raw of parts) {
        const part = collapseRepeatedHalves(raw);
        if (!part) continue;
        const duplicated = kept.some(
          (seen) => seen === part || seen.includes(part) || part.includes(seen),
        );
        if (duplicated) {
          // 新的一段更长（把旧的那段整个包进去了）→ 换成长的那份
          const index = kept.findIndex((seen) => part.includes(seen) && part !== seen);
          if (index >= 0) kept[index] = part;
          continue;
        }
        kept.push(part);
      }
      return kept.join('\n');
    };

    // 发送前不做任何停顿：随机抖动和按字数算的延迟都已去掉，直接发。
    const run = async (promptText = sendPrompt, ids = fileIds, hooks = {}) => {
      return web.chat({
        prompt: promptText,
        // 原生「深度思考」：由 resolveThinking 决定（默认开），推理走 reasoning_content
        thinking: request.thinking,
        search: request.search,
        refFileIds: ids,
        signal,
        meta,
        messages: request.messages,
        conversationKey,
        buildDelta: (from) => buildDelta(from, activeSystemExtra),
        onDelta: hooks.onDelta,
        onThinking: hooks.onThinking,
      });
    };

    if (!request.stream) {
      // 不检测、不中断、不截断：模型写多少就收多少，出口只做协议清洗（RESULT 行从正文里剔掉）
      let result = await run(sendPrompt, fileIds);
      const think = extractThinkBlocks(result.text);
      const reply = evaluate(think.content);


      return {
        prompt,
        stats,
        attachment: initial.attachment,
        text: result.text,
        reasoning: joinReasoning(cleanReasoning(result.reasoning), cleanReasoning(think.reasoning)),
        elapsedMs: result.elapsedMs,
      upstreamPromptChars: result.upstreamPromptChars,
      fullPromptChars: result.fullPromptChars,
      continuous: result.continuous,
        // 透传引擎的指标（实发/全量/是否续聊），否则上层日志永远是 undefined
        upstreamPromptChars: result.upstreamPromptChars,
        fullPromptChars: result.fullPromptChars,
        continuous: result.continuous,
        ...reply,
      };
    }

    // 流式：先按 <ds_think> 拆思考/正文，再用 ToolUseStreamFilter 扣住
    // 疑似 ?tool_use 的增量（确认后转 tool_calls），收尾统一核对/补发
    const thinkFilter = new ThinkTagStreamFilter();
    let sentContent = '';
    let sentReasoning = '';
    const emitContent = (text) => {
      if (!text) return;
      sentContent += text;
      onContent?.(text);
    };
    const emitReasoning = (text) => {
      if (!text) return;
      sentReasoning += text;
      onReasoning?.(text);
    };
    const toolFilter = new ToolUseStreamFilter(toolNames);
    const streamedToolCalls = [];
    const emitToolCalls = (calls) => {
      if (!calls?.length) return;
      streamedToolCalls.push(...calls);
      onToolCalls?.(calls);
    };
    const feedContent = (content) => {
      if (!content) return;
      const { content: safe, toolCalls } = toolFilter.push(content);
      if (safe) emitContent(safe);
      emitToolCalls(toolCalls);
    };
    const feedDelta = (text) => {
      if (!text) return;
      const { content, reasoning } = thinkFilter.push(text);
      if (reasoning) emitReasoning(reasoning);
      feedContent(content);
    };

    const result = await web.chat({
      prompt: sendPrompt,
      // 原生「深度思考」：由 resolveThinking 决定（默认开），推理走 reasoning_content
      thinking: request.thinking,
      search: request.search,
      refFileIds: fileIds,
      signal,
      meta,
      messages: request.messages,
      conversationKey,
      buildDelta: (from) => buildDelta(from, activeSystemExtra),
      onDelta: feedDelta,
      onThinking: (text) => emitReasoning(text),
    });
    // 收尾把 <ds_think> / 协议过滤里最后扣住的尾巴发出去
    const thinkTail = thinkFilter.flush();
    if (thinkTail.reasoning) emitReasoning(thinkTail.reasoning);
    if (thinkTail.content) feedContent(thinkTail.content);

    const authoritativeText = result.text;
    const finalThink = extractThinkBlocks(authoritativeText);

    const reply = evaluate(finalThink.content);

    // 权威文本里有、流式增量没吐出来（被截断/扣住）的工具调用，收尾补发；
    // 流式已发出的不撤回（SSE 不能撤），以已发为准并入结果。
    const callKey = (c) => `${c.name}\u0000${c.argsRaw ?? JSON.stringify(c.args ?? {})}`;
    const emittedKeys = streamedToolCalls.map(callKey);
    const missingCalls = [];
    for (const call of reply.toolCalls) {
      const idx = emittedKeys.indexOf(callKey(call));
      if (idx >= 0) emittedKeys.splice(idx, 1);
      else missingCalls.push(call);
    }
    emitToolCalls(missingCalls);
    if (streamedToolCalls.length) reply.toolCalls = streamedToolCalls;

    // 收尾核对：SSE 一旦发出去就不能撤回，只能补发尾巴。
    // 浏览器 DOM 的 markdown 序列化与模型原始文本经常不是前缀关系（空行/列表符/收尾符），
    // driver 的流式增量可能停在半路；这里用权威 result.text 清洗后的内容兜底补一次。
    const contentGap = reconcileStreamedText(sentContent, reply.content);
    if (contentGap.delta) {
      log?.debug?.('流式正文比权威文本短，补发尾部', {
        sentChars: sentContent.length,
        finalChars: reply.content.length,
        tailChars: contentGap.delta.length,
      });
      emitContent(contentGap.delta);
    }
    if (!contentGap.complete) {
      log?.warn?.('流式正文与权威文本分叉且无法安全补齐，客户端可能缺一段内容', {
        sentChars: sentContent.length,
        finalChars: reply.content.length,
      });
    }

    // 思考内容同理补尾（原生 reasoning + <ds_think> 抽出的推理，按同样的顺序核对）
    const finalReasoning = joinReasoning(cleanReasoning(result.reasoning), cleanReasoning(finalThink.reasoning));
    const reasoningGap = reconcileStreamedText(sentReasoning, finalReasoning);
    if (reasoningGap.delta) emitReasoning(reasoningGap.delta);
    if (!reasoningGap.complete) {
      log?.warn?.('流式思考与权威思考分叉且无法安全补齐', {
        sentChars: sentReasoning.length,
        finalChars: finalReasoning.length,
      });
    }

    return {
      prompt,
      stats,
      attachment: initial.attachment,
      text: authoritativeText,
      reasoning: finalReasoning,
      streamedContent: sentContent,
      elapsedMs: result.elapsedMs,
      ...reply,
    };
  };
}
