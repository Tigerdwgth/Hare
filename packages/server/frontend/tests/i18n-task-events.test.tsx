// 任务事件流的说明文字（docs/i18n.md 第 5 节）：relay 新产生的事件带 code + params，前端按当前语言渲染，
// 存量数据没有 code、或 code 不认识时显示原文 text。
import { describe, test, expect, afterEach } from 'vitest';
import { chooseLocale } from '../src/i18n';
import { taskEventText, eventSummary } from '../src/tasks';

const CJK = /[\u4e00-\u9fff]/;

const SAMPLES: Array<{ code: string; params: Record<string, string | number>; zh: string }> = [
  { code: 'task_dispatched', params: { kind: 'assign', messageId: 'm1', target: 'laptop-a/sess' }, zh: 'assign 消息 m1 → laptop-a/sess' },
  { code: 'task_dispatch_no_receipt', params: {}, zh: '派活消息已粘贴但没收到回执，按已送达处理（对方可能没收到）' },
  { code: 'task_dispatch_delivered', params: {}, zh: '派活消息已送达' },
  { code: 'task_dispatch_failed', params: { kind: 'assign', target: 'laptop-a/sess', reason: 'offline' }, zh: 'assign 消息没送到 laptop-a/sess：offline' },
  { code: 'task_auto_assign_waiting', params: {}, zh: '交给自动指派（等空闲的接活会话）' },
  { code: 'task_auto_released', params: { target: 'laptop-a/sess', minutes: 30 }, zh: 'laptop-a/sess 消失超过 30 分钟' },
  { code: 'task_followed_conversation', params: { conversationId: 'c1', target: 'laptop-a/sess', from: 'gpubox1/old' }, zh: '对话 c1 出现在 laptop-a/sess，任务跟过去（原 gpubox1/old）' },
  { code: 'task_moved_conversation', params: { conversationId: 'c1', target: 'laptop-a/sess', from: 'gpubox1/old' }, zh: '对话 c1 迁移到 laptop-a/sess，任务跟过去（原 gpubox1/old）' },
  { code: 'task_session_stopped', params: { target: 'laptop-a/sess' }, zh: '会话 laptop-a/sess 被停止或删除' },
  { code: 'task_reviewer', params: { reviewer: 'laptop-a/sess' }, zh: 'reviewer laptop-a/sess' },
  { code: 'task_reviewer_human', params: {}, zh: 'reviewer：人' },
];

afterEach(() => chooseLocale('zh-CN'));

describe('任务事件说明文字的 code → 词条', () => {
  test('每个 code 中文按原文、英文是地道英文且没有汉字', () => {
    for (const s of SAMPLES) {
      const ev = { code: s.code, params: s.params, text: '（被词条顶掉的原文）' };
      chooseLocale('zh-CN');
      expect(taskEventText(ev), s.code).toBe(s.zh);
      chooseLocale('en');
      const en = taskEventText(ev);
      expect(en, s.code).not.toBe('（被词条顶掉的原文）');
      expect(CJK.test(en), `en(${s.code}) = ${en}`).toBe(false);
    }
  });

  test('不认识的 code、没有 code：显示原文 text', () => {
    chooseLocale('en');
    expect(taskEventText({ code: 'brand_new_code', text: '新的事件说明' })).toBe('新的事件说明');
    expect(taskEventText({ text: '用户自己写的备注' })).toBe('用户自己写的备注');
    expect(taskEventText({ kind: 'note' })).toBe('');
  });

  test('eventSummary 用词条渲染整行', () => {
    chooseLocale('en');
    expect(eventSummary({ at: 0, actor: 'alice', kind: 'claimed', code: 'task_dispatch_delivered', text: '派活消息已送达' }))
      .toBe('alice claimed: Dispatch delivered');
  });
});
