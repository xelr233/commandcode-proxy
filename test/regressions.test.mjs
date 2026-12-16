// 回归护栏：为已修复的 issue 各留一条断言，防止再次退化。
// 每条都注明来源 issue —— 删掉某条前请先读对应的 issue。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

// 从 SSE 文本中取指定事件类型的 data JSON（Anthropic 与 Responses 都用 type 字段）。
function sseData(text, type) {
  for (const block of text.split('\n\n')) {
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (!data) continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed.type === type) return parsed;
    } catch {}
  }
  return null;
}

async function wire(s, path, body, headers = AUTH) {
  const r = await s.proxy.post(path, body, headers);
  await r.text();
  const g = s.mock.lastGenerate();
  return { status: r.status, params: g ? g.body.params : null };
}

// issue #17：无 system prompt 时发空格占位，阻止 CC 上游注入 ~7.5K token 默认提示词
// 形态是 CLI 的 toWireSystem 块数组（见 wire.test.mjs 的说明），占位因此是单个空格文本块。
test('#17 chat：无 system prompt 时 params.system 为占位块而非空/缺省', async () => {
  const s = await setup();
  try {
    const { params } = await wire(s, '/v1/chat/completions',
      { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(params.system, [{ type: 'text', text: ' ' }],
      '缺省会触发上游注入默认提示词（#17），占位必须是单个空格文本块');
  } finally { await s.close(); }
});

// issue #7：超限必须走 413 + 排空，而不是直接 reset（客户端会看到 Connection error）
test('#7 超限请求返回 413 且连接可继续使用（不 reset）', async () => {
  const s = await setup({ env: { CC_MAX_BODY_MB: '1' } });
  try {
    const big = JSON.stringify({ model: 'm', stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }] });
    const r = await s.proxy.post('/v1/chat/completions', big, AUTH);
    assert.equal(r.status, 413, '必须是 HTTP 413 响应，而不是连接被 reset');
    const j = await r.json();
    assert.ok(j.error, '应为结构化错误体，便于客户端识别');
  } finally { await s.close(); }
});

// issue #25：Anthropic input_tokens 只计非缓存部分（与 cache_read 相加 = 总输入）
test('#25 messages：Anthropic usage 的 input_tokens 不含缓存部分', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    // inputTokens 是总数（含缓存），cacheRead 是其子集
    '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":1000,"outputTokens":10,"cachedInputTokens":800,"inputTokenDetails":{"noCacheTokens":200,"cacheReadTokens":800,"cacheWriteTokens":0}}}',
  ] });
  try {
    const r = await s.proxy.post('/v1/messages',
      { model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { 'x-api-key': 'user_test' });
    const text = await r.text();
    // SSE 事件格式：event: <name>\ndata: <json>\n\n —— 按行取，不能用非贪婪 \{.*?\}（会在首个 } 截断）
    const deltas = text.split('\n\n')
      .map(block => {
        const ev = /^event: (\S+)/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (ev !== 'message_delta' || !data) return null;
        try { return JSON.parse(data); } catch { return null; }
      })
      .filter(Boolean);
    const usage = deltas.find(d => d.usage)?.usage;
    assert.ok(usage, 'message_delta 应携带 usage');
    assert.equal(usage.input_tokens, 200,
      'input_tokens 只能是非缓存部分（200），不能是总数（1000）—— 否则下游相加会约两倍');
    assert.equal(usage.cache_read_input_tokens, 800);
  } finally { await s.close(); }
});

// 1.96.2 起 CC 可用独立的 cache-write-tokens 事件补充缓存写入量；CLI 在 finish 的
// cacheWriteTokens 为 0 时用它兜底。代理此前直接忽略该事件，导致下游 usage 少报
// cache_creation / input_tokens_details.cache_write_tokens。
test('cache-write-tokens 事件在 finish 未给出缓存写入量时兜底（Anthropic/Responses 流式+非流式）', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"cache-write-tokens","cacheWriteTokens":42}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    // 没有 inputTokenDetails.cacheWriteTokens：模拟新版上游只在独立事件里给出写入量
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":1050,"outputTokens":10,"cachedInputTokens":800}}',
  ] });
  try {
    const msg = { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };
    const anth = { 'x-api-key': 'user_test' };

    let r = await s.proxy.post('/v1/messages', { ...msg, stream: true }, anth);
    let u = sseData(await r.text(), 'message_delta')?.usage;
    assert.equal(u?.cache_creation_input_tokens, 42, 'Anthropic 流式 cache_creation 应回填事件值');
    assert.equal(u?.input_tokens, 208, 'input_tokens 的减法也要扣掉兜底写入量（1050-800-42）');

    r = await s.proxy.post('/v1/messages', msg, anth);
    u = (await r.json()).usage;
    assert.equal(u.cache_creation_input_tokens, 42, 'Anthropic 非流式 cache_creation 应回填事件值');
    assert.equal(u.input_tokens, 208);

    r = await s.proxy.post('/v1/responses', { model: 'm', stream: true, input: 'hi' }, AUTH);
    u = sseData(await r.text(), 'response.completed')?.response?.usage;
    assert.equal(u?.input_tokens_details?.cache_write_tokens, 42, 'Responses 流式 cache_write_tokens 应回填事件值');

    r = await s.proxy.post('/v1/responses', { model: 'm', input: 'hi' }, AUTH);
    u = (await r.json()).usage;
    assert.equal(u.input_tokens_details.cache_write_tokens, 42, 'Responses 非流式 cache_write_tokens 应回填事件值');
  } finally { await s.close(); }
});

test('finish 已给出缓存写入量时不会被 cache-write-tokens 事件覆盖', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"cache-write-tokens","cacheWriteTokens":42}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":1000,"outputTokens":10,"cachedInputTokens":800,"inputTokenDetails":{"noCacheTokens":193,"cacheReadTokens":800,"cacheWriteTokens":7}}}',
  ] });
  try {
    const msg = { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };
    let r = await s.proxy.post('/v1/messages', { ...msg, stream: true }, { 'x-api-key': 'user_test' });
    const au = sseData(await r.text(), 'message_delta')?.usage;
    assert.equal(au?.cache_creation_input_tokens, 7, 'finish 的非 0 值应优先于事件兜底');

    r = await s.proxy.post('/v1/responses', { model: 'm', input: 'hi' }, AUTH);
    const ru = (await r.json()).usage;
    assert.equal(ru.input_tokens_details.cache_write_tokens, 7, 'finish 的非 0 值应优先于事件兜底');
  } finally { await s.close(); }
});
