// 开发机 daemon 发来的报错（docs/i18n.md 第 5 节）：带 code 的按当前语言渲染，英文界面显示英文、
// 中文界面显示中文（与原 error 一致），不认识的 code / 没有 code 显示原文。
// code 清单从 lib/daemon-errors.mts 导出的 DAEMON_ERROR_CODES 直接读，加一个 code 这里就多查一条。
import { describe, test, expect, afterEach } from 'vitest';
import { chooseLocale } from '../src/i18n';
import { describeServerMessage } from '../src/i18n/server-errors';
import { requireLib } from './support/server-source.js';

const DAEMON_ERROR_CODES: readonly string[] = requireLib('daemon-errors.mts').DAEMON_ERROR_CODES;
const CJK = /[\u4e00-\u9fff]/;

// 每个带参数的 code 的示例参数；不带参数的 code 传 undefined
const SAMPLE_PARAMS: Record<string, Record<string, string | number>> = {
  invalid_message_field: { field: 'sessionId' },
  rename_session_not_found: { sessionId: 'work' },
  rename_name_taken: { name: 'work' },
  rename_failed: { detail: 'no server running' },
  file_too_large: { size: 200, limit: 50 },
  unsupported_asset_type: { ext: '.zip' },
  project_docs_git_error: { detail: 'not a git repository' },
};

afterEach(() => chooseLocale('zh-CN'));

describe('daemon 报错的 code → 词条', () => {
  test('每个 daemon code 两种语言都有说法：英文界面英文、中文界面中文，英文里没有汉字', () => {
    expect(DAEMON_ERROR_CODES.length).toBeGreaterThan(0);
    for (const code of DAEMON_ERROR_CODES) {
      const msg = { code, error: 'daemon 原文', ...(SAMPLE_PARAMS[code] ? { params: SAMPLE_PARAMS[code] } : {}) };

      chooseLocale('en');
      const en = describeServerMessage(msg);
      expect(en, code).not.toBe('daemon 原文');
      expect(CJK.test(en), `en(${code}) = ${en}`).toBe(false);

      chooseLocale('zh-CN');
      const zh = describeServerMessage(msg);
      expect(zh, code).not.toBe('daemon 原文');
    }
  });

  test('带参数的 code 把参数插进去', () => {
    chooseLocale('zh-CN');
    expect(describeServerMessage({ code: 'file_too_large', error: '原文', params: { size: 200, limit: 50 } })).toBe('文件太大（200KB，上限 50KB）');
    chooseLocale('en');
    expect(describeServerMessage({ code: 'rename_name_taken', error: '原文', params: { name: 'work' } })).toBe('A session with that name already exists: work');
  });

  test('不认识的 code、没有 code：显示服务端原文', () => {
    chooseLocale('en');
    expect(describeServerMessage({ code: 'brand_new_daemon_code', error: '新错误原文' })).toBe('新错误原文');
    expect(describeServerMessage({ error: 'Access denied' })).toBe('Access denied');
  });
});
