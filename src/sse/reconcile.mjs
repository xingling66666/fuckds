/**
 * 流式收尾对齐：把「已经流给客户端的文本」和「权威最终文本」对齐，算出还缺的尾巴。
 *
 * 为什么需要它：SSE 一旦写出去就没法撤回，只能追加。而浏览器引擎的流式展示来自
 * DOM 的 markdown 反向序列化，权威文本来自页面自己请求的原始补全流，两者经常**不是
 * 严格前缀关系**（标题/列表/代码块的换行数量、行尾空格、列表符号 `*` vs `-`、加粗
 * 收尾符……）。旧实现只在「严格前缀」时补发尾巴，一旦分叉就整段跳过，客户端于是停在
 * 截断处（丢流），而最终 result.text 却是完整的。
 *
 * 对齐策略（从保守到激进）：
 *   1. 严格前缀：直接取剩余部分 —— 正常路径；
 *   2. 已流出的内容覆盖了目标：不补（客户端可能多了 markdown 收尾符，多了不能撤回）；
 *   3. 忽略空白逐字符对齐：sent 走完时把 target 剩下的全部补上 —— 空行/行尾空格/缩进
 *      这类 DOM 序列化差异走这条，能完整补出尾部；
 *   4. 尾部锚点：在忽略空白的归一化文本里找 sent 结尾片段在 target 的最后一次出现，
 *      从锚点之后补 —— 列表符号/加粗符这类 markdown 归一化差异走这条；
 *   5. 完全对不上：宁可少发也不重复（complete=false，交给调用方决定是否报错）。
 *
 * @param {string} sent 已经发给客户端的文本
 * @param {string} target 权威最终文本（应覆盖 sent 的语义内容）
 * @returns {{ text: string, delta: string, complete: boolean }}
 *   text  = 客户端最终应看到的文本（保证以 sent 为前缀）
 *   delta = 还需要补发的增量
 *   complete = 是否已经覆盖权威文本的尾巴（false 表示可能截断）
 */
export function reconcileStreamedText(sent, target) {
  const streamed = typeof sent === 'string' ? sent : '';
  const final = typeof target === 'string' ? target : '';
  if (!final) return { text: streamed, delta: '', complete: true };
  if (final === streamed) return { text: final, delta: '', complete: true };
  if (final.startsWith(streamed)) {
    return { text: final, delta: final.slice(streamed.length), complete: true };
  }
  if (streamed.startsWith(final)) {
    // 客户端已经拿到全部权威正文（多出来的只能是渲染收尾符），不需要补
    return { text: streamed, delta: '', complete: true };
  }

  // 忽略空白对齐：逐字符比较，跳过任意一侧的空白
  let i = 0;
  let j = 0;
  while (i < streamed.length && j < final.length) {
    if (streamed[i] === final[j]) {
      i += 1;
      j += 1;
    } else if (/\s/.test(streamed[i])) {
      i += 1;
    } else if (/\s/.test(final[j])) {
      j += 1;
    } else {
      break;
    }
  }
  if (i >= streamed.length) {
    const delta = final.slice(j);
    return { text: streamed + delta, delta, complete: true };
  }
  // sent 剩下的只有空白 → 已经覆盖
  let rest = i;
  while (rest < streamed.length && /\s/.test(streamed[rest])) rest += 1;
  if (rest >= streamed.length) return { text: streamed, delta: '', complete: true };

  // 尾部锚点：忽略空白后在 target 里找 sent 结尾片段，从锚点之后补齐
  const anchored = anchorTail(streamed, final);
  if (anchored !== null) return { text: streamed + anchored, delta: anchored, complete: true };

  return { text: streamed, delta: '', complete: false };
}

/** 在忽略空白的归一化文本里找 sent 尾部锚点，返回 target 锚点之后的原文（找不到返回 null） */
function anchorTail(streamed, final) {
  const sentNorm = normalizeForAnchor(streamed);
  const finalNorm = normalizeForAnchor(final);
  if (!sentNorm.text || !finalNorm.text) return null;
  const longest = Math.min(96, sentNorm.text.length);
  for (let len = longest; len >= 4; len -= 1) {
    const needle = sentNorm.text.slice(-len);
    const at = finalNorm.text.lastIndexOf(needle);
    if (at < 0) continue;
    const endNorm = at + len;
    const endOrig = endNorm < finalNorm.map.length ? finalNorm.map[endNorm] : final.length;
    return final.slice(endOrig);
  }
  return null;
}

/**
 * 去掉空白并记住每个字符在原文里的下标（用于把归一化位置映射回原文）。
 * 行首的列表符号 `-` / `*` / `+` 统一成 `•`：模型原始文本常写 `* 项`，
 * DOM 反向序列化却总是输出 `- 项`，这类差异不该妨碍尾部锚定。
 */
function normalizeForAnchor(text) {
  let out = '';
  const map = [];
  let atLineStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      if (ch === '\n') atLineStart = true;
      continue;
    }
    out += atLineStart && (ch === '-' || ch === '*' || ch === '+') ? '•' : ch;
    map.push(i);
    atLineStart = false;
  }
  return { text: out, map };
}
