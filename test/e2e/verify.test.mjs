// 実アプリの E2E テスト。npm run test:e2e で実行する。
// 端末とページの閲覧と移動は、問い合わせの API への要求が 0 件であることを確かめるので、問い合わせより先に実行する。
import { after, before, describe } from 'node:test';
import { contact, limit } from './contact.mjs';
import { down, unsupported, up } from './harness.mjs';
import { pages } from './pages.mjs';
import { shell } from './shell.mjs';

// /contact/ は Turnstile のウィジェットを challenges.cloudflare.com から読み込み、Worker は同じホストの siteverify に問い合わせる
const offline = await fetch('https://challenges.cloudflare.com/turnstile/v0/api.js', { method: 'HEAD', signal: AbortSignal.timeout(5000) }).then(
  () => false,
  () => 'challenges.cloudflare.com につながらない',
);

// CI では、実行できない環境を「飛ばして通った」ことにしない
if (process.env.CI && (unsupported || offline)) throw new Error(`CI で E2E テストを実行できない: ${unsupported || offline}`);

/**
 * @param {string} label
 * @param {(instance: () => import('./harness.mjs').Instance) => void} suites
 */
const withInstance = (label, suites) => {
  /** @type {import('./harness.mjs').Instance | undefined} */
  let inst;
  before(() => {
    inst = up(label);
  });
  after(() => {
    if (inst) down(inst);
  });
  suites(() => /** @type {import('./harness.mjs').Instance} */ (inst));
};

describe('1 つ目の実行', { skip: unsupported }, () => {
  withInstance('main', (instance) => {
    describe('端末', () => shell(instance));
    describe('ページの閲覧と移動', () => pages(instance));
    describe('問い合わせ', { skip: offline }, () => contact(instance));
  });
});

// 上限の件数は実行のデータ(data/)に残る。新しい実行は 0 から数え直す
describe('2 つ目の実行', { skip: unsupported }, () => {
  withInstance('limit', (instance) => {
    describe('問い合わせの上限', () => limit(instance));
  });
});
