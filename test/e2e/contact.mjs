// 問い合わせ: /contact/ のフォームと POST /api/contact。Worker は結果を wrangler.log に app.contact.outcome として残す。
// Origin の検査を通った要求は 60 秒に 3 件までで、項目の誤りの要求とブラウザーからの送信も数に入る。
// contact は 3 件を使い切るので、上限を超える操作(limit)は新しい実行のインスタンスで行う。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browser, http, lines, logged, outcomes, step, title } from './harness.mjs';

const JSON_TYPE = 'application/json';
const VALID = { name: '検証 太郎', email: 'verify@example.com', message: '検証の本文' };
const EMPTY = { name: '', email: '', message: '' };
const SUBMIT = 'form[action="/api/contact"] button';
// トークンが入る前に送信のボタンを押すと、ページは要求を送らずにサーバーの 403 と同じ通知を出す。
// 送信が失敗するとページはトークンを取り直すので、送る前に毎回トークンを待つ
const TOKEN = 'new FormData(document.querySelector("#name").form).get("cf-turnstile-response")';

/** @param {string} outcome */
const outcome = (outcome) => `"app.contact.outcome":"${outcome}"`;

/**
 * 通知の要素は hidden の属性で隠れていても一致するので、hidden が外れるのを待つ。
 * @param {string} result
 */
const shown = (result) => `!document.querySelector("[data-result=${result}]").hidden`;

/** @param {Record<string, string>} fields */
const fillForm = (fields) => [step.fill('#name', fields.name), step.fill('#email', fields.email), step.fill('#message', fields.message), step.until(TOKEN)];

/** @param {() => import('./harness.mjs').Instance} instance */
export const contact = (instance) => {
  test('contact-method: GET /api/contact は 405 と Allow: POST を返す', async () => {
    const inst = instance();
    const res = await http(inst, '/api/contact', { save: 'contact/method.html' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
    assert.equal(title(res.body), 'このページは直接開けません | mosida');
    await logged(inst, outcome('method_not_allowed'), 1);
  });

  test('contact-bad-origin: Origin の無い要求と別の Origin の要求に 403 を返す', async () => {
    const inst = instance();
    for (const [origin, save] of /** @type {const} */ ([[null, 'contact/no-origin.json'], ['https://evil.example', 'contact/evil-origin.json']])) {
      const res = await http(inst, '/api/contact', { save, origin, accept: JSON_TYPE, form: VALID });
      assert.equal(res.status, 403);
      assert.equal(res.body, '{"result":"rejected"}');
    }
    await logged(inst, outcome('bad_origin'), 2);
  });

  test('contact-result-redirect: 結果ページを直接開くと /contact/ へ 303 で移す', async () => {
    const inst = instance();
    for (const result of ['invalid', 'rejected', 'limited', 'failed', 'sent']) {
      const path = `/contact/${result}/`;
      const res = await http(inst, path, { save: `contact/result-${result}.html` });
      assert.equal(res.status, 303, path);
      assert.equal(new URL(/** @type {string} */ (res.headers.location), `${inst.base}${path}`).href, `${inst.base}/contact/`, path);
    }
    // 静的なページの表示で、送信の成功ではない
    const sent = await http(inst, '/contact/sent/?submitted=1', { save: 'contact/sent-submitted.html' });
    assert.equal(sent.status, 200);
    assert.equal(title(sent.body), '送信しました | mosida');
  });

  // 応答の形を確かめるだけで、JavaScript を使わないブラウザーの経路の合格に数えない
  test('contact-api-html: Accept の無い要求には結果ページの HTML を返す', async () => {
    const inst = instance();
    const res = await http(inst, '/api/contact', { save: 'contact/api-html.html', form: EMPTY });
    assert.equal(res.status, 400);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(title(res.body), '送信できませんでした | mosida');
    assert.ok(res.body.includes('次の項目が未入力か、形式または長さが正しくありません: 名前、メールアドレス、本文'));
    await logged(inst, `${outcome('invalid_fields')},"app.contact.response_format":"html"`, 1);
  });

  test('contact-rejected: 正しく入力して送ると、ローカルでは Worker が turnstile_failed で拒否する', async () => {
    const inst = instance();
    browser(
      inst,
      step.open('/contact/'),
      ...fillForm(VALID),
      step.shot('contact/rejected-before.png'),
      step.click(SUBMIT),
      step.until(shown('rejected')),
      step.text('[data-result=rejected]', 'contact/rejected.txt'),
      step.shot('contact/rejected.png'),
    );
    assert.deepEqual(lines(inst, 'contact/rejected.txt'), ['送信を確認できませんでした', '送信ボタンの上の確認をやり直してから、再度送信してください。']);
    // 通知だけでは、トークンが入る前に押したときと見分けられない。Worker のログで見分ける
    await logged(inst, `${outcome('turnstile_failed')},"app.contact.response_format":"json"`, 1);
  });

  // 項目が空だと、ブラウザーが required の検査で送信を止める。Worker は前後の空白を除いてから検査するので、空白 1 文字を入力する
  test('contact-invalid: 名前と本文が空白だけなら、誤った入力欄に aria-invalid を付け、入力を残し、トークンを取り直す', async () => {
    const inst = instance();
    const input = { ...VALID, name: ' ', message: ' ' };
    browser(
      inst,
      step.open('/contact/'),
      ...fillForm(input),
      step.click(SUBMIT),
      step.until(shown('invalid')),
      // テスト用のサイトキーのトークンは毎回同じ文字列なので、取り直しは値の違いでは見分けられない。
      // ページは通知を出す前にトークンを捨て、Turnstile は次のトークンを 1 秒以上あけて入れる。捨てたことを通知の直後に、入り直したことを最後に確かめる
      step.until(`!${TOKEN}`),
      step.until(
        'document.querySelector("#name").getAttribute("aria-invalid") === "true" && document.querySelector("#message").getAttribute("aria-invalid") === "true" && !document.querySelector("#email").hasAttribute("aria-invalid")',
      ),
      step.until(
        `document.querySelector("#name").value === ${JSON.stringify(input.name)} && document.querySelector("#email").value === ${JSON.stringify(input.email)} && document.querySelector("#message").value === ${JSON.stringify(input.message)}`,
      ),
      step.text('[data-result=invalid]', 'contact/invalid.txt'),
      step.shot('contact/invalid.png'),
      step.until(TOKEN),
    );
    assert.deepEqual(lines(inst, 'contact/invalid.txt'), [
      '送信できませんでした',
      '次の項目が未入力か、形式または長さが正しくありません: 名前、本文',
      '修正のうえ、再度送信してください。',
    ]);
    await logged(inst, '"app.contact.invalid_fields":["name","message"]', 1);
  });

  test('Worker が残した結果は、上の操作の分だけである', () => {
    assert.deepEqual(outcomes(instance()), { bad_origin: 2, invalid_fields: 2, method_not_allowed: 1, turnstile_failed: 1 });
  });

  test('正しく入力した送信が成功し、通知「送信しました」が出る', {
    skip: 'up が設定するテスト用のシークレットでは siteverify が hostname を example.com で返し、Worker は mosidas.dev を求めるので、この経路に届かない。test/worker.test.mjs が Worker の単体で確かめる',
  }, () => {});
  test('メールの送信が失敗すると 502 か 503 を返す', {
    skip: 'Worker はメールを送る前に turnstile_failed で拒否するので、この経路に届かない。test/worker.test.mjs が Worker の単体で確かめる',
  }, () => {});
  test('JavaScript を使わないフォームの送信で、結果ページへ移る', {
    skip: 'browser は JavaScript を止められないので、この経路に届かない。応答の形は contact-api-html と test/worker.test.mjs が確かめる',
  }, () => {});
};

/** @param {() => import('./harness.mjs').Instance} instance */
export const limit = (instance) => {
  // bad_origin と GET の要求、上限で拒否された要求は数に入らない
  test('contact-api-invalid・contact-limited: 60 秒の間の 4 件目の要求に 429 を返す', async () => {
    const inst = instance();
    const responses = [];
    for (const i of [1, 2, 3, 4]) responses.push(await http(inst, '/api/contact', { save: `contact/limit-${i}.json`, accept: JSON_TYPE, form: EMPTY }));
    assert.deepEqual(
      responses.map((res) => res.status),
      [400, 400, 400, 429],
    );
    assert.equal(responses[0].body, '{"result":"invalid","fields":["name","email","message"]}');
    assert.equal(responses[3].body, '{"result":"limited"}');
    await logged(inst, outcome('invalid_fields'), 3);
    await logged(inst, outcome('rate_limited'), 1);
    assert.deepEqual(outcomes(inst), { invalid_fields: 3, rate_limited: 1 });
  });
};
