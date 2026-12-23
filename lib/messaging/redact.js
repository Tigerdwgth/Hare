// lib/messaging/redact.js
// 读输出 / 自动回复离开本机之前的脱敏。规则只有这一份，在**目标机 daemon** 上做，原文不出机器。
//
// 只认「有识别前缀 / 有固定形态」的凭据，替换成 `[REDACTED:<类型>]`。没有前缀的随机串识别不了 ——
// 这一点写进了工具描述（脱敏是尽力而为）。规则按顺序执行：先整块（私钥）、再长前缀、最后是宽泛的赋值形式，
// 这样 `OPENAI_API_KEY=sk-...` 记成 api_key 而不是 env_secret（两者都会被替换，类型名只影响排障）。

const SECRET_NAME = String.raw`\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|_KEY|APIKEY|API_KEY)["']?\s*[:=]\s*`;

const RULES = [
  // 私钥整块（PEM），含 OPENSSH / RSA / EC 等各种标签
  { type: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  // 本项目自己的机器 token / 邀请码（packages/server/machine-tokens.js）
  { type: 'hare_machine_token', re: /\bvamt_[A-Za-z0-9]{16,}/g },
  { type: 'hare_invite', re: /\bvai_[A-Za-z0-9]{8,}/g },
  // hare pair 的配对 Key 与文件接收码（lib/pair.mts）：固定 22 位，更长的是普通标识符
  { type: 'hare_pair_key', re: /\bhare(?:file)?_[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g },
  // Anthropic / OpenAI 风格的 key（sk-ant-…、sk-proj-…、sk-…）
  { type: 'api_key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g },
  // GitHub
  { type: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g },
  { type: 'github_token', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  // AWS access key id
  { type: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // Slack
  { type: 'slack_token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  // JWT：三段 base64url，头部以 eyJ 开头
  { type: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // Authorization: Bearer xxx / Basic xxx（含 JSON / Python 里带引号的 "Authorization": "Basic xxx"）
  { type: 'auth_header', re: /(\bAuthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)([^\s'"]+)/gi, keep: 1 },
  { type: 'bearer', re: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/g, keep: 1 },
  // URL 里的 user:password@
  { type: 'url_password', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi, keep: 1, tail: 3 },
  // *_TOKEN= / *_SECRET= / *_KEY= / PASSWORD= 形式的赋值（含 export、JSON/YAML 的 "x": "y" 与 x: y）。
  // 带引号的值整个换掉（里面可以有空格、逗号）；不跨行，免得一个没配对的引号吞掉后面的输出
  { type: 'env_secret', re: new RegExp(`(${SECRET_NAME}")((?:[^"\\\\\\n]|\\\\.){4,})(")`, 'gi'), keep: 1, tail: 3 },
  { type: 'env_secret', re: new RegExp(`(${SECRET_NAME}')((?:[^'\\\\\\n]|\\\\.){4,})(')`, 'gi'), keep: 1, tail: 3 },
  {
    type: 'env_secret',
    re: new RegExp(`(${SECRET_NAME}["']?)([^\\s"'\`,;]{4,})`, 'gi'),
    keep: 1,
  },
];

/**
 * @param {string} text
 * @returns {{ text: string, redactions: number }}
 */
function redact(text) {
  let out = String(text ?? '');
  let redactions = 0;
  for (const rule of RULES) {
    out = out.replace(rule.re, (...m) => {
      // 带 keep 的规则统一写成 (前缀)(值)(后缀?) 三个捕获组；值已经被前面的规则替换过就不再计数
      const value = rule.keep ? m[rule.keep + 1] : m[0];
      if (value.startsWith('[REDACTED:')) return m[0];
      redactions += 1;
      const mark = `[REDACTED:${rule.type}]`;
      if (!rule.keep) return mark;
      return `${m[rule.keep]}${mark}${rule.tail ? m[rule.tail] : ''}`;
    });
  }
  return { text: out, redactions };
}

module.exports = { redact, RULES };
