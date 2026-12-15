// ページの閲覧と移動: ナビ・制作物の一覧の行・詳細の前後のリンク・フッターのリンク・URL の直接入力でページを移る。
// 外部へのリンク(詳細の open・記事の行・フッターのアイコン)は新しいタブで開き、browser からは観測できないので押さない。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browser, data, http, lines, noApiRequests, step } from './harness.mjs';

const NAV = 'nav[aria-label="サイト内"]';
// /works/ の一覧では、ナビの works のリンクにだけ aria-current が付く。このセレクターは一覧の行だけに一致する。
// 詳細のページでは前後のリンクにも一致するので、詳細では前後のリンクの aria-label を使う
const ROWS = 'a[href*=works]:not([aria-current])';
const PREV = 'a[aria-label^=前の制作物]';
const NEXT = 'a[aria-label^=次の制作物]';
const ON_DETAIL = 'location.pathname !== "/works/" && document.querySelector("h1").innerText === location.pathname.split("/")[2]';

/** @param {string} path */
const current = (path) => `location.pathname === "${path}" && document.querySelector("[aria-current=page]").getAttribute("href") === "${path}"`;

/** @param {import('./harness.mjs').Instance} inst @param {string} file */
const names = (inst, file) =>
  lines(inst, file)
    .filter((line) => /^\[.+\]$/.test(line))
    .map((line) => line.slice(1, -1));

/** @param {() => import('./harness.mjs').Instance} instance */
export const pages = (instance) => {
  // /contact/ は Turnstile のウィジェットを challenges.cloudflare.com から読み込む
  test('pages-nav: ナビのリンクで移り、移った先を指すリンクに aria-current が付く', () => {
    browser(
      instance(),
      step.open('/'),
      ...[
        ['/works/', 'pages/nav-works.png'],
        ['/articles/', 'pages/nav-articles.png'],
        ['/contact/', 'pages/nav-contact.png'],
        ['/', 'pages/nav-top.png'],
      ].flatMap(([path, file]) => [step.click(`${NAV} a[href="${path}"]`), step.until(current(path)), step.shot(file)]),
    );
  });

  test('pages-works: 一覧の先頭の行を押すと、その制作物の詳細へ移る', () => {
    const inst = instance();
    browser(
      inst,
      step.open('/works/'),
      step.until(`document.querySelectorAll("${ROWS}").length > 0`),
      step.text('main', 'pages/works.txt'),
      step.click(ROWS),
      step.until(ON_DETAIL),
      step.text('h1', 'pages/work-first.txt'),
      step.shot('pages/work-first.png'),
    );
    assert.deepEqual(lines(inst, 'pages/work-first.txt'), [names(inst, 'pages/works.txt')[0]]);
  });

  // 前後のリンクを押した後は、h1 とパスの一致だけでは移った後のページか見分けられない(移る前のページも満たす)。
  // 移った先の逆向きのリンクが、移る前のページ(document.referrer)を指すことを待つ
  test('pages-pager: 前後のリンクは循環し、先頭の前は一覧の最後の行、その次は先頭の行である', () => {
    const inst = instance();
    browser(
      inst,
      step.open('/works/'),
      step.click(ROWS),
      step.until(ON_DETAIL),
      step.click(PREV),
      step.until(`new URL(document.referrer).pathname === document.querySelector("${NEXT}").getAttribute("href")`),
      step.text('h1', 'pages/pager-prev.txt'),
      step.click(NEXT),
      step.until(`new URL(document.referrer).pathname === document.querySelector("${PREV}").getAttribute("href")`),
      step.text('h1', 'pages/pager-next.txt'),
    );
    const listed = names(inst, 'pages/works.txt');
    assert.deepEqual(lines(inst, 'pages/pager-prev.txt'), [listed[listed.length - 1]]);
    assert.deepEqual(lines(inst, 'pages/pager-next.txt'), [listed[0]]);
  });

  const articles = data('zenn.json').length;
  test('pages-articles: 記事が 0 件のときに「記事はまだない。」を出す', { skip: articles > 0 && `src/data/zenn.json に ${articles} 件ある` }, () => {
    const inst = instance();
    browser(inst, step.open('/articles/'), step.until('document.querySelector("main").innerText.includes("記事はまだない。")'), step.text('main', 'pages/articles.txt'), step.shot('pages/articles.png'));
    const out = lines(inst, 'pages/articles.txt');
    for (const line of ['記事', '❯ tail articles.log', '記事はまだない。']) assert.ok(out.includes(line), `${line} の行が無い`);
    assert.ok(!out.some((line) => line.includes('[zenn]')));
  });
  // 0 件のときの文を、一覧の行を出す経路の合格に数えない
  test('pages-articles: 記事の一覧の行を出す', { skip: articles === 0 && 'src/data/zenn.json が 0 件で、一覧の行を出す経路に届かない' }, () => {
    const inst = instance();
    browser(inst, step.open('/articles/'), step.until('document.querySelector("main").innerText.includes("[zenn]")'), step.text('main', 'pages/articles.txt'), step.shot('pages/articles.png'));
    assert.ok(!lines(inst, 'pages/articles.txt').includes('記事はまだない。'));
  });

  test('pages-privacy: フッターのリンクで /privacy/ へ移り、ナビのどのリンクにも aria-current が付かない', () => {
    const inst = instance();
    browser(
      inst,
      step.open('/'),
      step.click('a[href="/privacy/"]'),
      step.until('location.pathname === "/privacy/"'),
      step.until('!document.querySelector("[aria-current]")'),
      step.text('h1', 'pages/privacy.txt'),
      step.shot('pages/privacy.png'),
    );
    assert.deepEqual(lines(inst, 'pages/privacy.txt'), ['プライバシーポリシー']);
  });

  test('pages-404: 無いパスは 404 で「ページが見つかりませんでした」のページを返す', async () => {
    const inst = instance();
    const res = await http(inst, '/no-such-page/', { save: 'pages/404.html' });
    assert.equal(res.status, 404);
    browser(
      inst,
      step.open('/no-such-page/'),
      step.until('document.querySelector("h1").innerText === "ページが見つかりませんでした"'),
      step.until('document.querySelector("main").innerText.includes("cat: page.html: No such file or directory")'),
      step.text('h1', 'pages/404.txt'),
      step.shot('pages/404.png'),
    );
    assert.deepEqual(lines(inst, 'pages/404.txt'), ['ページが見つかりませんでした']);
  });

  test('ページの閲覧と移動は問い合わせの API へ要求を送らない', async () => {
    await noApiRequests(instance(), 'GET /no-such-page/ 404', 2);
  });

  test('http と workers.dev の要求を https://mosidas.dev へ 301 で転送する', {
    skip: 'up は wrangler に --local-upstream mosidas.dev --local-protocol https を渡すので、Worker が受け取る URL は常に https://mosidas.dev になり、この経路に届かない。test/worker.test.mjs が Worker の単体で確かめる',
  }, () => {});
};
