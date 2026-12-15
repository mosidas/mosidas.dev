import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { ContactRateLimiter } from '../src/worker.ts';

const env = { ASSETS: { fetch: async () => new Response('asset') } };

test('http の要求を https://mosidas.dev へ 301 で転送する', async () => {
  const res = await worker.fetch(new Request('http://mosidas.dev/a?b=1'), env);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://mosidas.dev/a?b=1');
});

test('workers.dev の要求を https://mosidas.dev へ 301 で転送する', async () => {
  const res = await worker.fetch(new Request('https://mosidas-dev.example.workers.dev/a?b=1'), env);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://mosidas.dev/a?b=1');
});

test('https://mosidas.dev の要求はアセットの応答をそのまま返す', async () => {
  const res = await worker.fetch(new Request('https://mosidas.dev/'), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'asset');
});

test('パスが // で始まっても転送先は mosidas.dev から外れない', async () => {
  const res = await worker.fetch(new Request('https://mosidas-dev.example.workers.dev//evil.example/x'), env);
  assert.equal(res.status, 301);
  assert.equal(new URL(res.headers.get('location')).hostname, 'mosidas.dev');
});

test('Host ヘッダーを偽っても転送先は mosidas.dev から外れない', async () => {
  const req = new Request('https://mosidas-dev.example.workers.dev//evil.example/x', {
    headers: { host: 'evil.example' },
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 301);
  assert.equal(new URL(res.headers.get('location')).hostname, 'mosidas.dev');
});

const ORIGIN = 'https://mosidas.dev';
const IP = '203.0.113.7';
const FORM = {
  name: '山田太郎',
  email: 'taro@example.com',
  message: '問い合わせの本文です',
  'cf-turnstile-response': 'turnstile-token-123',
};
const SECRETS = [FORM.name, FORM.email, FORM.message, FORM['cf-turnstile-response'], IP, 'owner@example.com', 'test-secret'];
const CSP = "default-src 'self'";

function contactEnv({ limiter = async () => new Response(null, { status: 204 }), send, ...rest } = {}) {
  const sent = [];
  const limits = [];
  return {
    sent,
    limits,
    TURNSTILE_SECRET_KEY: 'test-secret',
    CONTACT_TO: 'owner@example.com',
    EMAIL: {
      send: async (m) => {
        sent.push(m);
        if (send) await send(m);
      },
    },
    CONTACT_LIMITER: {
      idFromName: (n) => {
        limits.push(n);
        return n;
      },
      get: () => ({ fetch: async () => limiter() }),
    },
    ASSETS: {
      fetch: async (req) =>
        new Response(`${new URL(req.url).pathname} [%MISSING%]`, {
          headers: { 'content-security-policy': CSP, 'content-type': 'text/html; charset=utf-8', 'cf-cache-status': 'HIT' },
        }),
    },
    ...rest,
  };
}

function contactRequest(form = FORM, { method = 'POST', headers = {}, body } = {}) {
  return new Request(ORIGIN + '/api/contact', {
    method,
    headers: {
      origin: ORIGIN,
      'cf-connecting-ip': IP,
      'cf-ray': 'ray-test-1',
      'content-type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: method === 'POST' ? (body ?? new URLSearchParams(form).toString()) : undefined,
  });
}

// siteverify とログを捕まえて 1 要求を処理し、ログが 1 行で秘密を含まないことを確かめる
async function run(t, env, req, verify = async () => Response.json({ success: true, hostname: 'mosidas.dev' })) {
  const verifyCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    verifyCalls.push({ url: String(url), body: new URLSearchParams(init.body) });
    return verify();
  });
  const out = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  const res = await worker.fetch(req, env);
  const lines = [...out.mock.calls, ...err.mock.calls].map((c) => c.arguments[0]);
  assert.equal(lines.length, 1);
  for (const s of SECRETS) assert.ok(!lines[0].includes(s), `ログに ${s} が含まれる`);
  return { res, log: JSON.parse(lines[0]), stream: out.mock.callCount() ? 'log' : 'error', verifyCalls };
}

test('正常な送信は 303 で送信完了ページへ移り、メールを 1 通送る', async (t) => {
  const env = contactEnv();
  const { res, log, stream, verifyCalls } = await run(t, env, contactRequest());
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), 'https://mosidas.dev/contact/sent/?submitted=1');
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].to, 'owner@example.com');
  assert.equal(env.sent[0].from, 'contact@mosidas.dev');
  assert.equal(env.sent[0].replyTo, FORM.email);
  assert.ok(env.sent[0].text.includes(FORM.message));
  assert.ok(env.sent[0].text.includes(FORM.name));
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(verifyCalls[0].body.get('secret'), 'test-secret');
  assert.equal(verifyCalls[0].body.get('response'), FORM['cf-turnstile-response']);
  assert.equal(verifyCalls[0].body.get('remoteip'), IP);
  assert.equal(stream, 'log');
  assert.equal(log.level, 'info');
  assert.equal(log['app.contact.outcome'], 'sent');
  assert.equal(log['app.request.id'], 'ray-test-1');
  assert.equal(log['http.response.status_code'], 303);
  assert.equal(log['app.contact.response_format'], 'html');
  assert.equal(typeof log.duration_ms, 'number');
});

const JSON_ACCEPT = { accept: 'application/json' };

test('Accept が JSON の正常な送信は 200 で結果を JSON で返し、メールを 1 通送る', async (t) => {
  const env = contactEnv();
  const { res, log, stream } = await run(t, env, contactRequest(FORM, { headers: JSON_ACCEPT }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await res.json(), { result: 'sent' });
  assert.equal(env.sent.length, 1);
  assert.equal(stream, 'log');
  assert.equal(log.level, 'info');
  assert.equal(log['app.contact.outcome'], 'sent');
  assert.equal(log['http.response.status_code'], 200);
  assert.equal(log['app.contact.response_format'], 'json');
  assert.equal(log['app.request.id'], 'ray-test-1');
  assert.equal(typeof log.duration_ms, 'number');
});

for (const [label, form, headers, envOpts, status, body, outcome] of [
  ['名前と本文が空白', { ...FORM, name: ' ', message: '\n\t' }, {}, {}, 400, { result: 'invalid', fields: ['name', 'message'] }, 'invalid_fields'],
  ['トークンなし', { ...FORM, 'cf-turnstile-response': '' }, {}, {}, 403, { result: 'rejected' }, 'turnstile_missing'],
  ['Origin が別', FORM, { origin: 'https://evil.example' }, {}, 403, { result: 'rejected' }, 'bad_origin'],
  ['DO が 429', FORM, {}, { limiter: async () => new Response(null, { status: 429 }) }, 429, { result: 'limited' }, 'rate_limited'],
  ['send が例外', FORM, {}, { send: async () => { throw new Error('送れない'); } }, 502, { result: 'failed' }, 'email_send_failed'],
]) {
  test(`Accept が JSON で${label}なら ${status} で結果を JSON で返す`, async (t) => {
    const env = contactEnv(envOpts);
    const { res, log } = await run(t, env, contactRequest(form, { headers: { ...JSON_ACCEPT, ...headers } }));
    assert.equal(res.status, status);
    const text = await res.text();
    for (const s of SECRETS) assert.ok(!text.includes(s), `本文に ${s} が含まれる`);
    assert.deepEqual(JSON.parse(text), body);
    assert.equal(env.sent.length, outcome === 'email_send_failed' ? 1 : 0);
    assert.equal(log['app.contact.outcome'], outcome);
    assert.equal(log['app.contact.response_format'], 'json');
  });
}

test('ブラウザーの Accept で不適合な送信は HTML の結果ページを返す', async (t) => {
  const accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  const { res, log } = await run(t, contactEnv(), contactRequest({ ...FORM, name: ' ', message: '\n\t' }, { headers: { accept } }));
  assert.equal(res.status, 400);
  assert.equal(await res.text(), '/contact/invalid/ [名前、本文]');
  assert.equal(log['app.contact.response_format'], 'html');
});

for (const path of [
  '/contact/sent/',
  '/contact/invalid/',
  '/contact/rejected/',
  '/contact/limited/',
  '/contact/failed/',
  '/contact/invalid/index.html',
  '/contact/failed/?submitted=1',
]) {
  test(`結果ページ ${path} を直接開くと /contact/ へ 303 で移す`, async () => {
    const res = await worker.fetch(new Request(ORIGIN + path), env);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), 'https://mosidas.dev/contact/');
  });
}

for (const path of ['/contact/sent/?submitted=1', '/contact/']) {
  test(`${path} はアセットをそのまま返す`, async () => {
    const res = await worker.fetch(new Request(ORIGIN + path), env);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'asset');
  });
}

test('send が例外を投げると 502 で失敗ページを返し、error ログに code を残す', async (t) => {
  const env = contactEnv({
    send: async () => {
      throw Object.assign(new Error(`宛先 owner@example.com に送れない`), { code: 'E_TEST' });
    },
  });
  const { res, log } = await run(t, env, contactRequest());
  assert.equal(res.status, 502);
  assert.equal(await res.text(), '/contact/failed/ []');
  assert.equal(res.headers.get('content-security-policy'), CSP);
  assert.equal(res.headers.get('cf-cache-status'), null);
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(log.level, 'error');
  assert.equal(log['app.contact.outcome'], 'email_send_failed');
  assert.equal(log['error.type'], 'E_TEST');
  assert.equal(log['app.error.origin'], 'system');
  assert.equal(log['app.request.id'], 'ray-test-1');
});

test('トークンが無ければ 403 で siteverify も send も呼ばない', async (t) => {
  const env = contactEnv();
  const { res, log, verifyCalls } = await run(t, env, contactRequest({ ...FORM, 'cf-turnstile-response': '' }));
  assert.equal(res.status, 403);
  assert.equal(await res.text(), '/contact/rejected/ []');
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.sent.length, 0);
  assert.equal(log['app.contact.outcome'], 'turnstile_missing');
  assert.equal(log.level, 'warn');
});

test('トークンが 2048 文字を超えると 403 で siteverify も send も呼ばない', async (t) => {
  const env = contactEnv();
  const { res, log, verifyCalls } = await run(t, env, contactRequest({ ...FORM, 'cf-turnstile-response': 'x'.repeat(2049) }));
  assert.equal(res.status, 403);
  assert.equal(await res.text(), '/contact/rejected/ []');
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.sent.length, 0);
  assert.equal(log['app.contact.outcome'], 'turnstile_missing');
});

for (const [label, verdict] of [
  ['success: false', { success: false, hostname: 'mosidas.dev' }],
  ['別の hostname', { success: true, hostname: 'evil.example' }],
]) {
  test(`siteverify が ${label} なら 403 で send を呼ばない`, async (t) => {
    const env = contactEnv();
    const { res, log } = await run(t, env, contactRequest(), async () => Response.json(verdict));
    assert.equal(res.status, 403);
    assert.equal(env.sent.length, 0);
    assert.equal(log['app.contact.outcome'], 'turnstile_failed');
  });
}

for (const [label, verify] of [
  ['例外を投げる', async () => { throw new TypeError('network'); }],
  ['5xx を返す', async () => new Response('x', { status: 500 })],
  ['JSON でない本文を返す', async () => new Response('not json')],
]) {
  test(`siteverify が${label}と 503 で send を呼ばない`, async (t) => {
    const env = contactEnv();
    const { res, log } = await run(t, env, contactRequest(), verify);
    assert.equal(res.status, 503);
    assert.equal(await res.text(), '/contact/failed/ []');
    assert.equal(env.sent.length, 0);
    assert.equal(log.level, 'error');
    assert.equal(log['app.contact.outcome'], 'turnstile_unavailable');
    assert.equal(log['app.error.transient'], true);
  });
}

test('名前と本文が空白だけなら 400 で不適合の項目名を示す', async (t) => {
  const env = contactEnv();
  const { res, log, verifyCalls } = await run(t, env, contactRequest({ ...FORM, name: ' ', message: '\n\t' }));
  assert.equal(res.status, 400);
  assert.equal(await res.text(), '/contact/invalid/ [名前、本文]');
  assert.equal(env.sent.length, 0);
  assert.equal(verifyCalls.length, 0);
  assert.deepEqual(log['app.contact.invalid_fields'], ['name', 'message']);
  assert.equal(log['app.error.origin'], 'client');
});

test('名前に CRLF を含むと 400 を返す', async (t) => {
  const env = contactEnv();
  const { res } = await run(t, env, contactRequest({ ...FORM, name: '山田\r\nBcc: x@example.com' }));
  assert.equal(res.status, 400);
  assert.equal(env.sent.length, 0);
});

for (const email of ['taro', 'taro@example', 'ta ro@example.com', 'taro@example.com\r\nBcc: x@example.com', '<a>@example.com']) {
  test(`メールアドレス ${JSON.stringify(email)} は 400 を返す`, async (t) => {
    const env = contactEnv();
    const { res } = await run(t, env, contactRequest({ ...FORM, email }));
    assert.equal(res.status, 400);
    assert.equal(await res.text(), '/contact/invalid/ [メールアドレス]');
    assert.equal(env.sent.length, 0);
  });
}

test('DO が 429 を返すと 429 で siteverify も send も呼ばない', async (t) => {
  const env = contactEnv({ limiter: async () => new Response(null, { status: 429 }) });
  const { res, log, verifyCalls } = await run(t, env, contactRequest());
  assert.equal(res.status, 429);
  assert.equal(await res.text(), '/contact/limited/ []');
  assert.deepEqual(env.limits, [IP]);
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.sent.length, 0);
  assert.equal(log['app.contact.outcome'], 'rate_limited');
  assert.equal(log.level, 'warn');
});

test('DO の fetch が例外を投げると 503 で siteverify も send も呼ばない', async (t) => {
  const env = contactEnv({
    limiter: async () => {
      throw new TypeError(`${IP} に届かない`);
    },
  });
  const { res, log, verifyCalls } = await run(t, env, contactRequest());
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '/contact/failed/ []');
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.sent.length, 0);
  assert.equal(log.level, 'error');
  assert.equal(log['app.contact.outcome'], 'rate_limiter_unavailable');
  assert.equal(log['app.error.origin'], 'system');
  assert.equal(log['app.error.transient'], true);
  assert.equal(log['error.type'], 'TypeError');
});

test('DO が想定外の状態 500 を返すと 503 で send を呼ばない', async (t) => {
  const env = contactEnv({ limiter: async () => new Response(null, { status: 500 }) });
  const { res, log, verifyCalls } = await run(t, env, contactRequest());
  assert.equal(res.status, 503);
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.sent.length, 0);
  assert.equal(log['app.contact.outcome'], 'rate_limiter_unavailable');
});

function limiterState() {
  const data = new Map();
  const alarms = [];
  return {
    data,
    alarms,
    storage: {
      get: async (k) => data.get(k),
      put: async (k, v) => void data.set(k, v),
      setAlarm: async (at) => void alarms.push(at),
      deleteAll: async () => data.clear(),
    },
  };
}

test('ContactRateLimiter は 60 秒に 3 回まで受け付け、拒否した試行は数えない', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const state = limiterState();
  const limiter = new ContactRateLimiter(state, {});
  const status = async () => (await limiter.fetch()).status;
  assert.equal(await status(), 204);
  t.mock.timers.tick(1000);
  assert.equal(await status(), 204);
  t.mock.timers.tick(1000);
  assert.equal(await status(), 204);
  assert.deepEqual(state.alarms, [60_000, 61_000, 62_000]);
  assert.equal(await status(), 429);
  assert.equal(await status(), 429);
  assert.deepEqual(state.data.get('hits'), [0, 1000, 2000]);
  // 最初の受付から 59 999 ミリ秒後はまだ窓の中、60 000 ミリ秒後に窓から外れる
  t.mock.timers.tick(57_999);
  assert.equal(await status(), 429);
  t.mock.timers.tick(1);
  assert.equal(await status(), 204);
  assert.deepEqual(state.data.get('hits'), [1000, 2000, 60_000]);
  assert.equal(state.alarms.at(-1), 120_000);
  t.mock.timers.tick(60_000);
  assert.equal(await status(), 204);
  t.mock.timers.tick(60_000);
  await limiter.alarm();
  assert.equal(state.data.size, 0);
});

test('ContactRateLimiter の alarm は窓の内側の受付時刻を残し、次の alarm を最古の時刻 + 60 秒に設定する', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const state = limiterState();
  const limiter = new ContactRateLimiter(state, {});
  await limiter.fetch();
  t.mock.timers.tick(30_000);
  await limiter.fetch();
  // 最初の受付の alarm が 2 回目の受付より後に走っても、2 回目の受付時刻は消えない
  t.mock.timers.tick(30_000);
  await limiter.alarm();
  assert.deepEqual(state.data.get('hits'), [30_000]);
  assert.equal(state.alarms.at(-1), 90_000);
});

test('別の Origin からの要求は 403 を返す', async (t) => {
  const env = contactEnv();
  const { res, log } = await run(t, env, contactRequest(FORM, { headers: { origin: 'https://evil.example' } }));
  assert.equal(res.status, 403);
  assert.equal(env.sent.length, 0);
  assert.equal(env.limits.length, 0);
  assert.equal(log['app.contact.outcome'], 'bad_origin');
});

test('GET は 405 と Allow: POST を返す', async (t) => {
  const { res, log } = await run(t, contactEnv(), contactRequest(FORM, { method: 'GET' }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.equal(await res.text(), '/405/ []');
  assert.equal(res.headers.get('content-security-policy'), CSP);
  assert.equal(log.level, 'warn');
  assert.equal(log['app.contact.outcome'], 'method_not_allowed');
});

test('Accept が JSON の GET にも 405 のページを HTML で返し、ログの response_format は json になる', async (t) => {
  const { res, log } = await run(t, contactEnv(), contactRequest(FORM, { method: 'GET', headers: JSON_ACCEPT }));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.match(res.headers.get('content-type'), /^text\/html/);
  assert.equal(await res.text(), '/405/ []');
  assert.equal(log['app.contact.outcome'], 'method_not_allowed');
  assert.equal(log['app.contact.response_format'], 'json');
});

test('Worker で例外が起きると 500 でエラーページを返し、例外の内容を出さずに error ログを残す', async (t) => {
  const env = {
    ASSETS: {
      fetch: async (req) => {
        if (new URL(req.url).pathname === '/500') return new Response('500 page', { headers: { 'content-security-policy': CSP } });
        throw new TypeError(`${IP} の内部情報`);
      },
    },
  };
  const req = new Request(ORIGIN + '/works/', { headers: { 'cf-ray': 'ray-test-1' } });
  const { res, log, stream } = await run(t, env, req);
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.equal(text, '500 page');
  assert.equal(res.headers.get('content-security-policy'), CSP);
  assert.equal(stream, 'error');
  assert.equal(log.level, 'error');
  assert.equal(log.msg, '要求の処理中に例外が発生した');
  assert.equal(log['error.type'], 'TypeError');
  assert.equal(log['app.error.origin'], 'system');
  assert.equal(log['app.request.id'], 'ray-test-1');
  assert.equal(log['url.path'], '/works/');
  assert.equal(log['http.request.method'], 'GET');
  assert.equal(log['http.response.status_code'], 500);
  for (const s of ['内部情報', IP]) {
    assert.ok(!text.includes(s), `本文に ${s} が含まれる`);
    assert.ok(!JSON.stringify(log).includes(s), `ログに ${s} が含まれる`);
  }
});

test('500 のページも取れないときはプレーンテキストの 500 を返す', async (t) => {
  const env = {
    ASSETS: {
      fetch: async () => {
        throw new TypeError(`${IP} の内部情報`);
      },
    },
  };
  const { res, log } = await run(t, env, new Request(ORIGIN + '/works/'));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await res.text(), 'エラーが発生しました。時間をおいて、再度お試しください。');
  assert.equal(log['app.error.page_fallback'], true);
});

test('GET /api/contact で 405 のページを取れないときは 500 を返し、ログは境界の 1 行だけ', async (t) => {
  const env = contactEnv({
    ASSETS: {
      fetch: async (req) => {
        if (new URL(req.url).pathname === '/500') return new Response('500 page');
        throw new TypeError('アセットを取れない');
      },
    },
  });
  const { res, log } = await run(t, env, contactRequest(FORM, { method: 'GET' }));
  assert.equal(res.status, 500);
  assert.equal(await res.text(), '500 page');
  assert.equal(log.msg, '要求の処理中に例外が発生した');
  assert.equal(log['url.path'], '/api/contact');
});

test('form 以外の content-type は 400 を返す', async (t) => {
  const env = contactEnv();
  const { res, log } = await run(t, env, contactRequest(FORM, { headers: { 'content-type': 'application/json' } }));
  assert.equal(res.status, 400);
  assert.equal(await res.text(), '/contact/rejected/ []');
  assert.equal(log['app.contact.outcome'], 'bad_body');
});

test('全項目が上限ちょうどの日本語でも送信できる', async (t) => {
  const env = contactEnv();
  const form = {
    name: 'あ'.repeat(100),
    email: 'あ'.repeat(249) + '@あ.jp',
    message: 'あ'.repeat(5000),
    'cf-turnstile-response': 'あ'.repeat(2048),
  };
  const body = new URLSearchParams(form).toString();
  assert.ok(body.length > 66000);
  const { res, log } = await run(t, env, contactRequest(form, { body }));
  assert.equal(res.status, 303);
  assert.equal(env.sent.length, 1);
  assert.ok(env.sent[0].text.includes(form.message));
  assert.equal(log.level, 'info');
  assert.equal(log['app.contact.outcome'], 'sent');
  assert.equal(log['http.response.status_code'], 303);
  assert.ok(!JSON.stringify(log).includes('あ'), 'ログに入力が含まれる');
});

test('要求の本文が 66662 文字を超えると 413 を返し、ちょうどなら検証まで進む', async (t) => {
  const at = await run(t, contactEnv(), contactRequest(FORM, { body: 'x'.repeat(66662) }));
  assert.equal(at.res.status, 400);
  assert.equal(await at.res.text(), '/contact/invalid/ [名前、メールアドレス、本文]');
  assert.equal(at.log['app.contact.outcome'], 'invalid_fields');

  t.mock.restoreAll();
  const env = contactEnv();
  const { res, log, verifyCalls } = await run(t, env, contactRequest(FORM, { body: 'x'.repeat(66663) }));
  assert.equal(res.status, 413);
  assert.equal(await res.text(), '/contact/rejected/ []');
  assert.equal(env.sent.length, 0);
  assert.equal(verifyCalls.length, 0);
  assert.equal(log.level, 'warn');
  assert.equal(log['app.contact.outcome'], 'bad_body');
  assert.equal(log['error.type'], 'bad_body');
  assert.equal(log['app.error.origin'], 'client');
  assert.equal(log['app.error.transient'], false);
  assert.equal(log['http.response.status_code'], 413);
});

test('シークレットが未設定なら 503 を返す', async (t) => {
  const env = contactEnv({ TURNSTILE_SECRET_KEY: '' });
  const { res, log, verifyCalls } = await run(t, env, contactRequest());
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '/contact/failed/ []');
  assert.equal(verifyCalls.length, 0);
  assert.equal(env.limits.length, 0);
  assert.equal(log.level, 'error');
  assert.equal(log['app.contact.outcome'], 'missing_config');
});

test('cf-ray が無ければ相関 ID を生成してログに載せ、結果ページには載せない', async (t) => {
  const req = contactRequest({ ...FORM, name: '' });
  req.headers.delete('cf-ray');
  const { res, log } = await run(t, contactEnv(), req);
  const id = log['app.request.id'];
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(await res.text(), '/contact/invalid/ [名前]');
});

test('wrangler.jsonc は vars を持たず、microCMS・GitHub の値を Worker に渡さない', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /vars|microcms|github/i);
});

test('wrangler.jsonc は not_found_handling を 404-page にし、html_handling を設定しない', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(text, /"not_found_handling":\s*"404-page"/);
  assert.ok(!text.includes('html_handling'));
});

const HOOK = 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/hook-secret-123';

// Deploy Hook の fetch とログを捕まえて scheduled を 1 回走らせ、ログが 1 行で URL を含まないことを確かめる
// 再試行の待ちは setTimeout と Date をモックして進め、実時間では待たない
async function runScheduled(t, env, respond = async () => Response.json({ success: true, result: { build_uuid: 'build-1' } })) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(calls.length);
  });
  const out = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let settled = false;
  const pending = worker.scheduled({ cron: '0 21 * * *' }, env).then(() => undefined, (e) => e).finally(() => { settled = true; });
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10_000);
  }
  const error = await pending;
  t.mock.timers.reset();
  const lines = [...out.mock.calls, ...err.mock.calls].map((c) => c.arguments[0]);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('hook-secret-123'), 'ログに URL が含まれる');
  if (error) assert.ok(!String(error.message).includes('hook-secret-123'), 'エラーに URL が含まれる');
  return { calls, error, log: JSON.parse(lines[0]), stream: out.mock.callCount() ? 'log' : 'error' };
}

test('scheduled は Deploy Hook を POST で呼び、build_uuid を info ログに残す', async (t) => {
  const { calls, error, log, stream } = await runScheduled(t, { DEPLOY_HOOK_URL: HOOK });
  assert.equal(error, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, HOOK);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(stream, 'log');
  assert.equal(log.level, 'info');
  assert.equal(log['app.build.id'], 'build-1');
  assert.equal(log['http.response.status_code'], 200);
  assert.equal(log['app.build.attempts'], 1);
  assert.equal(typeof log.duration_ms, 'number');
});

for (const [label, url] of [
  ['未設定', undefined],
  ['別ホスト', 'https://evil.example/client/v4/workers/builds/deploy_hooks/hook-secret-123'],
  ['http', 'http://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/hook-secret-123'],
]) {
  test(`scheduled は DEPLOY_HOOK_URL が${label}なら fetch せずに reject する`, async (t) => {
    const { calls, error, log } = await runScheduled(t, { DEPLOY_HOOK_URL: url });
    assert.ok(error instanceof Error);
    assert.equal(calls.length, 0);
    assert.equal(log.level, 'error');
    assert.equal(log['error.type'], 'missing_config');
    assert.equal(log['app.error.transient'], false);
    assert.equal(log['app.build.attempts'], 1);
  });
}

for (const [label, respond, type, transient, attempts, status] of [
  ['500 を返し続ける', async () => new Response('x', { status: 500 }), 'deploy_hook_status', true, 3, 500],
  ['429 を返し続ける', async () => new Response('x', { status: 429 }), 'deploy_hook_status', true, 3, 429],
  ['301 で転送する', async () => new Response(null, { status: 301, headers: { location: 'https://example.com/' } }), 'deploy_hook_status', false, 1, 301],
  ['build_uuid の無い本文を返す', async () => Response.json({ success: true, result: {} }), 'bad_response', false, 1, 200],
  ['例外を投げ続ける', async () => { throw new TypeError(`${HOOK} に届かない`); }, 'TypeError', true, 3, undefined],
]) {
  test(`scheduled は Deploy Hook が${label}と ${attempts} 回試して reject し、URL を含まない error ログを残す`, async (t) => {
    const { calls, error, log } = await runScheduled(t, { DEPLOY_HOOK_URL: HOOK }, respond);
    assert.ok(error instanceof Error);
    assert.equal(calls.length, attempts);
    assert.equal(log.level, 'error');
    assert.equal(log['error.type'], type);
    assert.equal(log['app.error.origin'], 'system');
    assert.equal(log['app.error.transient'], transient);
    assert.equal(log['http.response.status_code'], status);
    assert.equal(log['app.build.attempts'], attempts);
    // 試行の間を 10 秒ずつ空ける
    assert.equal(log.duration_ms, (attempts - 1) * 10_000);
  });
}

test('scheduled は 1 回目が 500 でも 2 回目が成功すれば info ログを残して終える', async (t) => {
  const { calls, error, log, stream } = await runScheduled(t, { DEPLOY_HOOK_URL: HOOK }, async (n) =>
    n === 1 ? new Response('x', { status: 500 }) : Response.json({ success: true, result: { build_uuid: 'build-2' } }),
  );
  assert.equal(error, undefined);
  assert.equal(calls.length, 2);
  assert.equal(stream, 'log');
  assert.equal(log.level, 'info');
  assert.equal(log['app.build.id'], 'build-2');
  assert.equal(log['app.build.attempts'], 2);
  assert.equal(log.duration_ms, 10_000);
});
