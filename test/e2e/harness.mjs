// 実アプリ(ローカルの Worker と headless Chrome)を操作する E2E テストの道具。
// 起動・操作・後始末は docs/verify/scripts/drive.mjs が行う。ここは、その呼び出しと観測の読み取りだけを持つ。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DRIVE = join(ROOT, 'docs/verify/scripts/drive.mjs');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/** Worker が Origin の検査で受け付ける値。wrangler は `Origin: $BASE` の要求だけをこの値に書き換える */
export const ORIGIN = 'https://mosidas.dev';

/** @typedef {{ id: string, base: string, evidence: string }} Instance */
/** @typedef {{ status: number, headers: import('node:http').IncomingHttpHeaders, body: string }} Response */

/** drive.mjs は macOS の Chrome・lsof・ps に依る。満たさない環境では、理由を付けてテストを飛ばす */
export const unsupported =
  process.platform !== 'darwin' ? `macOS だけで動く(今は ${process.platform})` : !existsSync(CHROME) ? `${CHROME} が無い` : false;

/**
 * @param {string} name
 * @param {string} id
 * @param {string[]} args
 */
const drive = (name, id, args = []) => {
  const r = spawnSync(process.execPath, [DRIVE, name, id, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
};

/**
 * 新しい実行の ID で起動し、健康診断の 6 項目が ok であることを確かめる。
 * 実行の ID を使い回すと wrangler.log に前の回の行が混ざるので、呼ぶたびに新しい ID を作る。
 * @param {string} label
 * @returns {Instance}
 */
export const up = (label) => {
  const id = `e2e-${new Date().toISOString().replaceAll(/[-:]|\..*/g, '')}-${label}`;
  const started = drive('up', id);
  assert.equal(started.status, 0, `up が失敗した\n${started.output}`);
  const doctor = drive('doctor', id);
  assert.equal(doctor.status, 0, `健康診断に ng がある\n${doctor.output}`);
  assert.equal(doctor.output.match(/^ok /gm)?.length, 6, doctor.output);
  /** @param {string} key */
  const value = (key) => /** @type {RegExpMatchArray} */ (doctor.output.match(new RegExp(`^${key}=(.*)$`, 'm')))[1];
  return { id, base: value('BASE'), evidence: value('EVIDENCE_DIR') };
};

/** @param {Instance} inst */
export const down = (inst) => {
  const stopped = drive('down', inst.id);
  assert.equal(stopped.status, 0, `down が失敗した\n${stopped.output}`);
};

/**
 * セレクターは id・role・aria の属性・data 属性・リンク先と送信先のパス・要素の名前で書く。
 * class の名前と DOM の位置は見た目を変えるときに変わるので、使うと例外にする。
 * @param {string} selector
 */
export const sel = (selector) => {
  const bare = selector.replaceAll(/\[[^\]]*\]/g, '');
  const banned = bare.match(/\.[\w-]+|:(?:nth|first|last|only)-[\w-]+|[>+~]/);
  if (banned) throw new Error(`セレクター ${selector} が class か DOM の位置(${banned[0]})に依る`);
  return selector;
};

/** browser の操作。引数の数と、セレクターの書き方をここで決める */
export const step = {
  /** @param {string} path */
  open: (path) => ['open', path],
  /** @param {string} selector @param {string} text */
  fill: (selector, text) => ['fill', sel(selector), text],
  enter: () => ['enter'],
  /** @param {string} selector */
  click: (selector) => ['click', sel(selector)],
  /** @param {string} expression 真になるまで待つ JavaScript の式。式の中の文字列は二重引用符で書く */
  until: (expression) => {
    for (const [, selector] of expression.matchAll(/querySelector(?:All)?\("((?:[^"\\]|\\.)*)"\)/g)) sel(selector);
    return ['until', expression];
  },
  /** @param {string} selector @param {string} file 証拠のディレクトリからの相対パス */
  text: (selector, file) => ['text', sel(selector), file],
  /** @param {string} file 証拠のディレクトリからの相対パス */
  shot: (file) => ['shot', file],
};

/**
 * 操作を書いた順に headless Chrome で実行する。呼び出しごとに新しい Chrome を起動するので、open から始める。
 * @param {Instance} inst
 * @param {string[][]} steps
 */
export const browser = (inst, ...steps) => {
  const r = drive('browser', inst.id, steps.flat());
  assert.equal(r.status, 0, `browser の操作が ng で終わった\n${r.output}`);
};

/**
 * @param {Instance} inst
 * @param {string} file
 * @returns {string[]} text で保存した innerText の、空行を除いた行
 */
export const lines = (inst, file) =>
  readFileSync(join(inst.evidence, file), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/**
 * 証明書が自己署名なので検証を外して送り、応答の本文を証拠に保存する。
 * @param {Instance} inst
 * @param {string} path
 * @param {{ save: string, origin?: string | null, accept?: string, form?: Record<string, string> }} options origin に null を渡すと Origin を付けない
 * @returns {Promise<Response>}
 */
export const http = (inst, path, { save, origin = ORIGIN, accept, form }) =>
  new Promise((ok, ng) => {
    const body = form && new URLSearchParams(form).toString();
    const headers = {
      ...(origin === null ? {} : { Origin: origin }),
      ...(accept ? { Accept: accept } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }),
    };
    const req = request(`${inst.base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, rejectUnauthorized: false, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        const file = join(inst.evidence, save);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
        ok({ status: /** @type {number} */ (res.statusCode), headers: res.headers, body: text });
      });
    });
    req.on('error', ng);
    req.end(body);
  });

/** @param {string} html */
export const title = (html) => html.match(/<title>([^<]*)/)?.[1];

/**
 * @param {Instance} inst
 * @param {string | RegExp} pattern
 * @returns {string[]} wrangler.log の、pattern に一致する行
 */
const logLines = (inst, pattern) =>
  readFileSync(join(inst.evidence, 'wrangler.log'), 'utf8')
    .split('\n')
    .filter((line) => (typeof pattern === 'string' ? line.includes(pattern) : pattern.test(line)));

/**
 * 要求の行と Worker のログの行は、応答の後に遅れて書かれることがある。期待の件数になるまで最大 10 秒待つ。
 * @param {Instance} inst
 * @param {string | RegExp} pattern
 * @param {number} expected
 */
export const logged = async (inst, pattern, expected) => {
  for (const deadline = Date.now() + 10_000; logLines(inst, pattern).length < expected && Date.now() < deadline; ) await sleep(200);
  assert.equal(logLines(inst, pattern).length, expected, `wrangler.log の ${pattern} の行の数`);
};

/**
 * 問い合わせの API への要求が 1 件も無いことを確かめる。
 * まだ書かれていない行を 0 件と数えないよう、最後に送った要求の行(marker)が出てから数える。
 * `/api/` だけで数えると wrangler の起動時の行(/cdn-cgi/local/explorer/api/)も入るので、要求の行の形で数える。
 * @param {Instance} inst
 * @param {string} marker
 * @param {number} markerCount
 */
export const noApiRequests = async (inst, marker, markerCount) => {
  await logged(inst, marker, markerCount);
  assert.equal(logLines(inst, /\] [A-Z]+ \/api\//).length, 0, 'wrangler.log に /api/ への要求の行がある');
  assert.ok(logLines(inst, 'GET / 200').length > 0, 'wrangler.log がページの要求を記録していない');
};

/**
 * @param {Instance} inst
 * @returns {Record<string, number>} Worker が残した問い合わせの結果(app.contact.outcome)ごとの件数
 */
export const outcomes = (inst) => {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const line of logLines(inst, '"app.contact.outcome"')) {
    const outcome = /** @type {RegExpMatchArray} */ (line.match(/"app\.contact\.outcome":"([a-z_]+)"/))[1];
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
};

/** @param {string} file src/data/ の JSON の名前 */
export const data = (file) => /** @type {unknown[]} */ (JSON.parse(readFileSync(join(ROOT, 'src/data', file), 'utf8')));
