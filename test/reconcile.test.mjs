import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcileStreamedText } from '../src/sse/reconcile.mjs';

/* ------------------------------------------------------------------ *
 * 流式收尾对齐：客户端已收到的内容 + 权威文本 → 还缺的尾巴
 * ------------------------------------------------------------------ */

test('reconcileStreamedText: 严格前缀时补出剩余尾巴', () => {
  const r = reconcileStreamedText('已发一半', '已发一半，后面还有尾巴。');
  assert.equal(r.delta, '，后面还有尾巴。');
  assert.equal(r.text, '已发一半，后面还有尾巴。');
  assert.equal(r.complete, true);
});

test('reconcileStreamedText: 已发内容覆盖权威文本时不重复发', () => {
  const r = reconcileStreamedText('完整回答**', '完整回答');
  assert.equal(r.delta, '');
  assert.equal(r.complete, true);
});

test('reconcileStreamedText: 忽略空白的序列化分叉也能补全尾部（丢流核心场景）', () => {
  // DOM 的 markdown 反向序列化会压缩空行/行尾空格，与模型原始文本不是前缀关系
  const sent = '## 小标题\n\n- 第一项';
  const target = '## 小标题\n\n\n- 第一项  \n- 第二项\n\n最后一段总结。';
  const r = reconcileStreamedText(sent, target);
  assert.ok(r.text.startsWith(sent), '必须保持已发内容为前缀');
  assert.match(r.delta, /第二项/);
  assert.match(r.delta, /最后一段总结/);
  assert.equal(r.complete, true);
  // 不能重复已经发过的「第一项」
  assert.equal((r.text.match(/第一项/g) || []).length, 1);
});

test('reconcileStreamedText: 列表符号归一化（* vs -）也能补全尾部', () => {
  const r = reconcileStreamedText('- 第一项\n- 第二项', '* 第一项\n* 第二项\n\n尾部');
  assert.match(r.delta, /尾部/);
  assert.equal(r.complete, true);
  assert.equal((r.text.match(/第一项/g) || []).length, 1);
});

test('reconcileStreamedText: 完全分叉时宁可少发也不重复（complete=false）', () => {
  const r = reconcileStreamedText('完全不同的内容', '另一段完全不相干的东西');
  assert.equal(r.delta, '');
  assert.equal(r.complete, false);
  assert.equal(r.text, '完全不同的内容');
});

test('reconcileStreamedText: 权威文本为空时不动', () => {
  assert.deepEqual(reconcileStreamedText('已发内容', ''), { text: '已发内容', delta: '', complete: true });
  assert.deepEqual(reconcileStreamedText('', ''), { text: '', delta: '', complete: true });
  assert.deepEqual(reconcileStreamedText('', '全部内容'), { text: '全部内容', delta: '全部内容', complete: true });
});

