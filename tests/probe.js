'use strict';
/* 一次性探测：确认 svn 1.14 CLI 的真实输出形态，避免在错误假设上搭建。 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const svn = require('../src/shared/svn.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'neonsvn-probe-'));
const repo = path.join(base, 'repo');
const wc = path.join(base, 'wc');
const wc2 = path.join(base, 'wc2');
const url = 'file://' + repo;
const show = (title, s) => console.log('\n===== ' + title + ' =====\n' + String(s).slice(0, 1800));

(async () => {
  execFileSync('svnadmin', ['create', repo]);
  execFileSync('svn', ['mkdir', '-m', 'init', url + '/trunk', '--non-interactive']);
  execFileSync('svn', ['checkout', url + '/trunk', wc, '--non-interactive']);
  fs.writeFileSync(path.join(wc, 'a.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(wc, 'b.txt'), 'bee\n');
  fs.mkdirSync(path.join(wc, 'src'));
  fs.writeFileSync(path.join(wc, 'src/c.js'), 'console.log(1)\n');
  await svn.add(wc, ['a.txt', 'b.txt', 'src']);
  const c1 = await svn.commit(wc, ['a.txt', 'b.txt', 'src'], 'init files');
  show('commit #1', JSON.stringify(c1));

  // 第二个工作副本：模拟他人提交
  execFileSync('svn', ['checkout', url + '/trunk', wc2, '--non-interactive']);
  fs.writeFileSync(path.join(wc2, 'a.txt'), 'one\ntwo\nthree\nfour\n');
  fs.writeFileSync(path.join(wc2, 'd.txt'), 'dee\n');
  await svn.add(wc2, ['d.txt']);
  const c2 = await svn.commit(wc2, ['a.txt', 'd.txt'], 'second commit from wc2');
  show('commit #2', JSON.stringify(c2));

  // 本地改动
  fs.writeFileSync(path.join(wc, 'a.txt'), 'one\nTWO\nthree\n');
  fs.mkdirSync(path.join(wc, 'junk'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'junk/x.log'), 'log\n');
  fs.writeFileSync(path.join(wc, 'junk/y.txt'), 'y\n');
  fs.mkdirSync(path.join(wc, 'newdir/sub'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'newdir/sub/deep.txt'), 'deep\n');
  fs.writeFileSync(path.join(wc, 'orphan.txt'), 'orphan\n');

  show('status --xml (raw)', (await svn.run(['status', '--xml'], { cwd: wc })).stdout);
  show('status --xml -u (raw)', (await svn.run(['status', '--xml', '-u'], { cwd: wc })).stdout);
  show('status --xml on unversioned dir', (await svn.run(['status', '--xml', '--depth', 'infinity', 'junk'], { cwd: wc })).stdout);
  show('status --xml on newdir/sub', (await svn.run(['status', '--xml', 'newdir'], { cwd: wc })).stdout);

  await svn.propset(wc, 'svn:ignore', '*.log\n', '.');
  show('proplist --xml -v .', (await svn.run(['proplist', '--xml', '-v', '.'], { cwd: wc })).stdout);
  show('status --xml --no-ignore', (await svn.run(['status', '--xml', '--no-ignore'], { cwd: wc })).stdout);

  show('diff working a.txt', (await svn.diff(wc, { path: 'a.txt' })).text);
  show('diff -r 1 a.txt (rev-working?)', (await svn.diff(wc, { mode: 'rev-working', rev: 2, path: 'a.txt' })).text);
  show('diff -c 2 (raw)', (await svn.diff(wc, { mode: 'rev', rev: 2 })).text);
  show('blame --xml a.txt', (await svn.run(['blame', '--xml', 'a.txt'], { cwd: wc })).stdout);
  show('blame parsed', JSON.stringify(await svn.blame('a.txt', { cwd: wc })));
  show('log --xml -v -l 5', (await svn.run(['log', '--xml', '-v', '-l', '5'], { cwd: wc })).stdout);
  show('log --search', JSON.stringify((await svn.log(wc, { search: 'second', limit: 5 })).entries.map((e) => [e.revision, e.author, e.msg])));

  // add --parents + commit --depth empty
  await svn.add(wc, ['newdir/sub/deep.txt']);
  show('status after add --parents deep.txt', (await svn.run(['status', '--xml'], { cwd: wc })).stdout);
  await svn.add(wc, ['orphan.txt']);
  const c3 = await svn.commit(wc, ['newdir', 'newdir/sub', 'newdir/sub/deep.txt', 'orphan.txt'], 'add deep + orphan');
  show('commit #3 (depth empty)', JSON.stringify(c3));
  show('status parsed after commit', JSON.stringify(await svn.status(wc)));
  show('log parsed', JSON.stringify(await svn.log(wc, { limit: 5 })));
  show('info parsed', JSON.stringify(await svn.info(wc)));

  const up = await svn.update(wc, {});
  show('update', JSON.stringify({ revision: up.revision, conflicts: up.conflicts, changed: up.changed, head: up.lines.slice(0, 12) }));

  // 冲突
  fs.writeFileSync(path.join(wc2, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE-wc2\n');
  await svn.commit(wc2, ['a.txt'], 'third from wc2');
  fs.writeFileSync(path.join(wc, 'a.txt'), 'one\ntwo\nthree\nfour\nFIVE-wc\n');
  const up2 = await svn.update(wc, {});
  show('update with conflict', JSON.stringify({ revision: up2.revision, conflicts: up2.conflicts, lines: up2.lines.slice(0, 20) }));
  show('status conflicted', (await svn.run(['status', '--xml'], { cwd: wc })).stdout);
  show('ls --xml', (await svn.run(['list', '--xml', '.'], { cwd: wc })).stdout);
  show('cat', (await svn.cat('a.txt', { cwd: wc, rev: 2 })).text);
  show('info --xml', (await svn.run(['info', '--xml', '.'], { cwd: wc })).stdout);
  show('cleanup', (await svn.cleanup(wc)).output);
  show('revert', (await svn.revert(wc, ['a.txt'])).output);
  show('resolve', (await svn.resolve(wc, ['a.txt'], 'theirs-full')).output);
  show('status after resolve', (await svn.run(['status', '--xml'], { cwd: wc })).stdout);

  // 错误信息
  try { await svn.status(path.join(base, 'nope')); } catch (e) { show('error shape', JSON.stringify({ name: e.name, code: e.code, message: e.message, hint: e.hint })); }
  try { await svn.commit(wc, ['a.txt'], ''); } catch (e) { show('empty msg error', JSON.stringify({ code: e.code, message: e.message })); }

  console.log('\nBASE=' + base);
})().catch((e) => { console.error('PROBE FAILED', e); process.exit(1); });
