// 端末: ページの下端の入力欄にコマンドを入力して Enter を押すと、入力欄の上の履歴([role=log])に行が加わる。
// ページには操作の前から `❯ whoami`・`mosida` などの行が表示されているので、判定は履歴の中だけで行う。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browser, data, http, lines, noApiRequests, step } from './harness.mjs';

const INPUT = '#shell-input';
const LOG = '[role=log]';
const HAS_INPUT = 'document.querySelector("#shell-input")';
const LOG_TEXT = 'document.querySelector("[role=log]").innerText';
const LOG_EMPTY = 'document.querySelector("[role=log]").childElementCount === 0';
const LOADED = 'document.readyState === "complete"';
const ROWS = 'a[href*=works]:not([aria-current])';

/**
 * 入力欄は JavaScript が template から挿入するので、入力の前に入力欄を待つ。
 * @param {string} command
 */
const run = (command) => [step.until(HAS_INPUT), step.fill(INPUT, command), step.enter()];

/** @param {string[]} out */
const last = (out) => out[out.length - 1];

/** @param {() => import('./harness.mjs').Instance} instance */
export const shell = (instance) => {
  test('shell-run: 入力の行と出力の行が履歴に加わる', () => {
    const inst = instance();
    browser(inst, step.open('/'), step.until(`${HAS_INPUT} && ${LOG_EMPTY}`), step.shot('shell/before.png'));
    browser(inst, step.open('/'), ...run('whoami'), step.until(`${LOG_TEXT}.includes("mosida")`), step.text(LOG, 'shell/history.txt'), step.shot('shell/after.png'));
    assert.deepEqual(lines(inst, 'shell/history.txt'), ['❯ whoami', 'mosida']);
  });

  test('shell-help: help は 13 のコマンドと説明の一覧を出す', () => {
    const inst = instance();
    browser(inst, step.open('/'), ...run('help'), step.until(`${LOG_TEXT}.split("\\n").filter(Boolean).length === 14`), step.text(LOG, 'shell/help.txt'));
    const out = lines(inst, 'shell/help.txt');
    assert.equal(out.length, 14);
    assert.equal(out[0], '❯ help');
    assert.match(out[1], /^help\b/);
    assert.match(out[13], /^pwd\b/);
  });

  // sudo・rm・exit は help の一覧に無いが command not found を出さないので、未知のコマンドの例に使わない
  test('shell-unknown: 一覧に無いコマンドに command not found を出す', () => {
    const inst = instance();
    browser(inst, step.open('/'), ...run('nowhere'), step.until(`${LOG_TEXT}.includes("nowhere: command not found")`), step.text(LOG, 'shell/unknown.txt'));
    assert.equal(last(lines(inst, 'shell/unknown.txt')), 'nowhere: command not found');
  });

  for (const [path, place, file] of [
    ['/', '/home/mosida', 'shell/pwd-home.txt'],
    ['/works/', '/home/mosida/works', 'shell/pwd-works.txt'],
    ['/articles/', '/home/mosida/articles', 'shell/pwd-articles.txt'],
  ]) {
    test(`shell-pwd: ${path} の pwd は ${place} を出す`, () => {
      const inst = instance();
      browser(inst, step.open(path), ...run('pwd'), step.until(`${LOG_TEXT}.trim().endsWith("\\n${place}")`), step.text(LOG, file));
      assert.equal(last(lines(inst, file)), place);
    });
  }

  // cd で移動するとブラウザーがページを読み込み直すので、履歴は空に戻る
  for (const [from, command, to] of [
    ['/', 'cd works', '/works/'],
    ['/', 'cd articles', '/articles/'],
    ['/works/', 'cd ~', '/'],
    ['/works/', 'cd', '/'],
  ]) {
    test(`shell-cd: ${from} の ${command} は ${to} へ移動する`, () => {
      browser(
        instance(),
        step.open(from),
        ...run(command),
        step.until(`location.pathname === "${to}" && ${HAS_INPUT} && ${LOG_EMPTY}`),
        step.shot(`shell/${command.replaceAll(/\W+/g, '-')}.png`),
      );
    });
  }

  test('shell-cd: cd contact は入力欄の無い /contact/ へ移動する', () => {
    browser(instance(), step.open('/'), ...run('cd contact'), step.until(`location.pathname === "/contact/" && ${LOADED} && !${HAS_INPUT}`));
  });

  for (const [command, message, file] of [
    ['cd nowhere', 'cd: no such file or directory: nowhere', 'shell/cd-nowhere.txt'],
    ['cd works articles', 'cd: too many arguments', 'shell/cd-too-many.txt'],
  ]) {
    test(`shell-cd: ${command} は移動せずに ${message} を出す`, () => {
      const inst = instance();
      browser(inst, step.open('/'), ...run(command), step.until(`location.pathname === "/" && ${LOG_TEXT}.includes("${message}")`), step.text(LOG, file));
      assert.equal(last(lines(inst, file)), message);
    });
  }

  test('shell-clear: clear は履歴を空にする', () => {
    browser(
      instance(),
      step.open('/'),
      ...run('whoami'),
      step.until(`${LOG_TEXT}.includes("mosida")`),
      ...run('clear'),
      step.until(LOG_EMPTY),
      step.shot('shell/clear.png'),
    );
  });

  // 制作物の件数と名前は src/data/projects.ts から作られるので、決まった値で書かずに一覧の行と比べる
  test('shell-log: tail works.log は制作物の一覧と同じ名前を同じ順に出す', () => {
    const inst = instance();
    browser(
      inst,
      step.open('/works/'),
      step.until(HAS_INPUT),
      step.text('main', 'shell/works.txt'),
      ...run('tail works.log'),
      step.until(`${LOG_TEXT}.split("\\n").filter(Boolean).length - 1 === document.querySelectorAll("${ROWS}").length`),
      step.text(LOG, 'shell/works-log.txt'),
    );
    const listed = lines(inst, 'shell/works.txt').filter((line) => /^\[.+\]$/.test(line));
    const [input, ...rows] = lines(inst, 'shell/works-log.txt');
    assert.equal(input, '❯ tail works.log');
    assert.ok(listed.length > 0, '制作物の一覧に行が無い');
    assert.deepEqual(
      rows.map((row) => row.match(/^\S+ (\[.+?\]) ./)?.[1]),
      listed,
    );
  });

  for (const [path, log, json, empty, row] of [
    ['/articles/', 'articles.log', 'zenn.json', '記事はまだない。', /^\S+ \[zenn\] ./],
    ['/', 'news.log', 'news.json', 'お知らせはまだない。', /^\S+ ./],
  ]) {
    const count = data(json).length;
    const file = `shell/${log.replace('.log', '-log.txt')}`;
    test(`shell-log: tail ${log} は 0 件のときに「${empty}」を出す`, { skip: count > 0 && `src/data/${json} に ${count} 件ある` }, () => {
      const inst = instance();
      browser(inst, step.open(path), ...run(`tail ${log}`), step.until(`${LOG_TEXT}.includes("${empty}")`), step.text(LOG, file));
      assert.equal(last(lines(inst, file)), empty);
    });
    // 0 件のときの文を、一覧の行を出す経路の合格に数えない
    test(`shell-log: tail ${log} は一覧の行を出す`, { skip: count === 0 && `src/data/${json} が 0 件で、一覧の行を出す経路に届かない` }, () => {
      const inst = instance();
      browser(inst, step.open(path), ...run(`tail ${log}`), step.until(`${LOG_TEXT}.split("\\n").filter(Boolean).length > 1`), step.text(LOG, file));
      const [, ...rows] = lines(inst, file);
      assert.ok(rows.length > 0 && rows.every((line) => row.test(line)), rows.join('\n'));
    });
  }

  test('入力欄は 200 文字までしか受け付けない', () => {
    browser(instance(), step.open('/'), step.until(HAS_INPUT), step.fill(INPUT, 'a'.repeat(201)), step.until('document.querySelector("#shell-input").value.length === 200'));
  });

  test('履歴は 100 件まで残り、101 件目が加わると最も古い 1 件が消える', () => {
    const commands = Array.from({ length: 101 }, (_, i) => `echo n${String(i + 1).padStart(3, '0')}`);
    browser(
      instance(),
      step.open('/'),
      step.until(HAS_INPUT),
      ...commands.flatMap((command) => [step.fill(INPUT, command), step.enter()]),
      step.until(`document.querySelector("[role=log]").childElementCount === 100 && !${LOG_TEXT}.includes("n001") && ${LOG_TEXT}.includes("n002") && ${LOG_TEXT}.includes("n101")`),
    );
  });

  test('/privacy/・制作物の詳細・エラーページに入力欄は無い', () => {
    const inst = instance();
    browser(inst, step.open('/privacy/'), step.until(`${LOADED} && !${HAS_INPUT}`));
    browser(inst, step.open('/no-such-page-for-shell/'), step.until(`${LOADED} && !${HAS_INPUT}`));
    browser(inst, step.open('/works/'), step.click(ROWS), step.until(`location.pathname !== "/works/" && ${LOADED} && !${HAS_INPUT}`));
  });

  test('端末は問い合わせの API へ要求を送らない', async () => {
    const inst = instance();
    const marker = await http(inst, '/shell-marker/', { save: 'shell/marker.html' });
    assert.equal(marker.status, 404);
    await noApiRequests(inst, 'GET /shell-marker/ 404', 1);
  });
};
