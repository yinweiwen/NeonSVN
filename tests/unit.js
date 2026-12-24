'use strict';
/*
 * 单元/集成测试：在临时目录里用 svnadmin 建一个沙箱仓库，全部走真实的 svn 命令行。
 * 运行：node tests/unit.js
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const svn = require('../src/shared/svn.js');
const diffparse = require('../src/shared/diffparse.js');
const ignore = require('../src/shared/ignore.js');
const game = require('../src/shared/game.js');
const { Store } = require('../src/store.js');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'neonsvn-unit-'));
const REPO = path.join(BASE, 'repo');
const WC = path.join(BASE, 'wc');
const WC2 = path.join(BASE, 'wc2');
const URL = 'file://' + REPO;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const has = (entries, p) => entries.find((e) => e.path === p);
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
};
const read = (file) => fs.readFileSync(file, 'utf8');

function setup() {
  execFileSync('svnadmin', ['create', REPO]);
  execFileSync('svn', ['mkdir', '-m', 'init', URL + '/trunk', '--non-interactive']);
  execFileSync('svn', ['checkout', URL + '/trunk', WC, '--non-interactive']);
  execFileSync('svn', ['checkout', URL + '/trunk', WC2, '--non-interactive']);
  write(path.join(WC, 'a.txt'), 'one\ntwo\nthree\n');
  write(path.join(WC, 'b.txt'), 'bee\n');
  write(path.join(WC, 'src/c.js'), 'console.log(1)\n');
}

/* ------------------------------ svn 服务层 ------------------------------ */

test('svn 可用且版本可读', async () => {
  const v = await svn.version();
  assert.match(v, /^1\.\d+\.\d+/);
});

test('info 返回工作副本信息', async () => {
  const i = await svn.info(WC);
  assert.strictEqual(i.isWorkingCopy, true);
  assert.ok(i.url.endsWith('/trunk'), i.url);
  assert.strictEqual(fs.realpathSync(i.wcRoot), fs.realpathSync(WC));
  assert.ok(Number.isInteger(i.revision));
  assert.ok(i.repositoryRoot.startsWith('file://'));
});

test('info 和 log 支持直接读取仓库 URL', async () => {
  const target = URL + '/trunk';
  const info = await svn.info(target);
  assert.strictEqual(info.url, target);
  assert.strictEqual(info.isWorkingCopy, false);
  const log = await svn.log(target, { limit: 1 });
  assert.strictEqual(log.entries.length, 1);
  assert.strictEqual(log.offline, false);
});

test('add --parents + commit 成功并返回版本号', async () => {
  const a = await svn.add(WC, ['a.txt', 'b.txt', 'src']);
  assert.match(a.output, /A\s+a\.txt/);
  const st = await svn.status(WC);
  assert.strictEqual(has(st.entries, 'a.txt').item, 'added');
  assert.strictEqual(has(st.entries, 'src').item, 'added');
  // 目录本身也要进提交列表：svn 不允许提交「父目录不在提交里」的子文件
  const c = await svn.commit(WC, ['a.txt', 'b.txt', 'src', 'src/c.js'], 'init files');
  assert.ok(c.revision >= 2, 'revision=' + c.revision);
  const st2 = await svn.status(WC);
  assert.strictEqual(st2.entries.length, 0, JSON.stringify(st2.entries));
});

test('status 能区分各类状态', async () => {
  write(path.join(WC, 'a.txt'), 'one\nTWO\nthree\n');
  write(path.join(WC, 'new/deep.txt'), 'deep\n');
  write(path.join(WC, 'junk/x.log'), 'log\n');
  write(path.join(WC, 'root.log'), 'log\n');
  fs.unlinkSync(path.join(WC, 'b.txt'));
  await svn.propset(WC, 'svn:ignore', '*.log\n', '.');
  const st = await svn.status(WC);
  assert.strictEqual(has(st.entries, 'a.txt').item, 'modified');
  assert.strictEqual(has(st.entries, 'b.txt').item, 'missing');
  assert.strictEqual(has(st.entries, 'new').item, 'unversioned');
  assert.strictEqual(has(st.entries, 'new').isDir, true);
  assert.strictEqual(has(st.entries, 'junk').item, 'unversioned');
  const rootEntry = has(st.entries, '.');
  assert.ok(rootEntry, '根目录属性修改应出现');
  assert.strictEqual(rootEntry.props, 'modified');
  assert.strictEqual(rootEntry.item, 'normal');
  const ign = await svn.status(WC, { showIgnored: true });
  assert.ok(has(ign.entries, 'root.log'), '--no-ignore 应列出被忽略文件');
  assert.strictEqual(has(ign.entries, 'root.log').item, 'ignored');
  assert.ok(!has(ign.entries, 'src/x.log'), 'svn:ignore 只作用于所在目录的直接子项');
  assert.ok(!has(ign.entries, 'junk/x.log'), 'svn 不会进入未版本化目录');
  const quiet = await svn.status(WC, { quiet: true });
  assert.ok(!has(quiet.entries, 'new'), '-q 不应列出未版本化文件');
  // 还原
  await svn.revert(WC, ['a.txt', 'b.txt', '.']);
  fs.rmSync(path.join(WC, 'new'), { recursive: true, force: true });
  fs.rmSync(path.join(WC, 'junk'), { recursive: true, force: true });
  fs.rmSync(path.join(WC, 'root.log'), { force: true });
  const st2 = await svn.status(WC);
  assert.strictEqual(st2.entries.length, 0);
});

test('未版本化目标直接提交会报错并给出提示（所以主进程要先 add）', async () => {
  write(path.join(WC, 'orphan.txt'), 'orphan\n');
  await assert.rejects(() => svn.commit(WC, ['orphan.txt'], 'should fail'), (e) => {
    assert.strictEqual(e.code, 'ESVN');
    assert.match(e.message, /not under version control/);
    assert.ok(e.hint.includes('添加'));
    return true;
  });
  await svn.add(WC, ['orphan.txt']);
  const c = await svn.commit(WC, ['orphan.txt'], 'add orphan');
  assert.ok(c.revision > 0);
});

test('log 默认取到仓库 HEAD（包含其它工作副本刚提交的版本）', async () => {
  const before = await svn.log(WC, { limit: 50 });
  const newest = before.entries[0].revision;
  write(path.join(WC2, 'remote.txt'), 'remote\n');
  await svn.add(WC2, ['remote.txt']);
  const c = await svn.commit(WC2, ['remote.txt'], 'from another working copy');
  const after = await svn.log(WC, { limit: 50 });
  assert.strictEqual(after.entries[0].revision, c.revision, '应包含远端最新版本');
  assert.ok(after.entries[0].revision > newest);
  assert.strictEqual(after.entries[0].msg, 'from another working copy');
  assert.strictEqual(after.entries[0].paths[0].path, '/trunk/remote.txt');
  assert.strictEqual(after.entries[0].paths[0].action, 'A');
  assert.strictEqual(after.offline, false);
});

test('log 支持搜索、路径过滤与分段加载', async () => {
  const s = await svn.log(WC, { limit: 50, search: 'another working' });
  assert.strictEqual(s.entries.length, 1);
  assert.strictEqual(s.entries[0].msg, 'from another working copy');
  const p = await svn.log(WC, { limit: 50, path: 'a.txt' });
  assert.ok(p.entries.every((e) => e.paths.some((x) => x.path.includes('a.txt'))));
  const head = await svn.log(WC, { limit: 1 });
  const older = await svn.log(WC, { limit: 50, revFrom: head.entries[0].revision - 1, revTo: 1 });
  assert.ok(older.entries.every((e) => e.revision < head.entries[0].revision));
});

test('diff 四种模式', async () => {
  write(path.join(WC, 'a.txt'), 'one\nTWO\nthree\nfour\n');
  const w = diffparse.parse((await svn.diff(WC, { path: 'a.txt' })).text);
  assert.strictEqual(w.files.length, 1);
  assert.strictEqual(w.files[0].path, 'a.txt');
  assert.strictEqual(w.files[0].add, 2);
  assert.strictEqual(w.files[0].del, 1);
  assert.strictEqual(w.files[0].oldPath, 'a.txt');
  assert.match(w.files[0].newLabel, /working copy/);
  const hunk = w.files[0].hunks[0];
  assert.deepStrictEqual(hunk.lines.map((l) => l.type), ['ctx', 'del', 'add', 'ctx', 'add']);
  assert.deepStrictEqual(hunk.lines.map((l) => l.oldNo), [1, 2, null, 3, null]);
  assert.deepStrictEqual(hunk.lines.map((l) => l.newNo), [1, null, 2, 3, 4]);

  const head = (await svn.log(WC, { limit: 1 })).entries[0].revision;
  const base = (await svn.info('a.txt', { cwd: WC })).lastChangedRev;
  assert.ok(base >= 2, 'base=' + base);
  const rw = diffparse.parse((await svn.diff(WC, { mode: 'rev-working', rev: base, path: 'a.txt' })).text);
  assert.strictEqual(rw.files[0].add, 2);
  assert.strictEqual(rw.files[0].del, 1);

  const r = diffparse.parse((await svn.diff(WC, { mode: 'rev', rev: base })).text);
  assert.ok(r.files.some((f) => f.path === 'a.txt'));
  assert.ok(r.files.find((f) => f.path === 'a.txt').add >= 3, '新增文件整篇为 +');

  // 区间对比：旧版本里还没有这个文件时，必须带 peg 版本才不会报 E195012
  const rng = diffparse.parse((await svn.diff(WC, { mode: 'range', rev: 1, rev2: head, path: 'a.txt', peg: head })).text);
  assert.strictEqual(rng.files.length, 1);
  assert.match(rng.files[0].oldLabel, /nonexistent/);
  // 新的一侧不存在该文件时才会报 E195012（此时无法比较）
  await assert.rejects(() => svn.diff(WC, { mode: 'range', rev: 1, rev2: 1, path: 'a.txt' }), (e) => e.code === 'ESVN' && /not found in the repository/.test(e.message));

  // 上下文行数：新建 41 行文件并提交（BASE=41 行），只改第 21 行
  const lines41 = Array.from({ length: 41 }, (_, i) => 'line' + (i + 1));
  write(path.join(WC, 'ctx.txt'), lines41.join('\n') + '\n');
  await svn.add(WC, ['ctx.txt']);
  await svn.commit(WC, ['ctx.txt'], 'add ctx.txt');
  lines41[20] = 'CHANGED';
  write(path.join(WC, 'ctx.txt'), lines41.join('\n') + '\n');
  const d3 = diffparse.parse((await svn.diff(WC, { path: 'ctx.txt' })).text);
  const d10 = diffparse.parse((await svn.diff(WC, { path: 'ctx.txt', context: 10 })).text);
  // 3 行上下文：3 + 删 1 + 增 1 + 3 = 8；10 行上下文：10 + 1 + 1 + 10 = 22
  assert.strictEqual(d3.files[0].hunks.length, 1);
  assert.strictEqual(d3.files[0].hunks[0].lines.length, 8, JSON.stringify(d3.files[0].hunks[0].lines.map((l) => l.type)));
  assert.strictEqual(d3.files[0].hunks[0].oldStart, 18);
  assert.strictEqual(d10.files[0].hunks[0].lines.length, 22);
  assert.strictEqual(d10.files[0].hunks[0].oldStart, 11);
  await svn.revert(WC, ['ctx.txt']);
});

test('blame 返回行号、版本、作者与行文本', async () => {
  write(path.join(WC, 'a.txt'), 'one\ntwo\nthree\nLOCAL\n');
  const b = await svn.blame('a.txt', { cwd: WC });
  assert.strictEqual(b.path, 'a.txt');
  assert.strictEqual(b.lines.length, 4);
  assert.deepStrictEqual(b.lines.map((l) => l.text), ['one', 'two', 'three', 'LOCAL']);
  assert.strictEqual(b.lines[0].no, 1);
  assert.ok(b.lines[0].revision >= 2);
  assert.ok(b.lines[0].author.length > 0);
  assert.strictEqual(b.lines[3].revision, null, '未提交的行没有版本');
  await svn.revert(WC, ['a.txt']);
});

test('属性读写', async () => {
  assert.deepStrictEqual(await svn.proplist('.', { cwd: WC }), [], '此时根目录没有属性');
  await svn.propset('.', 'svn:ignore', '*.tmp\nbuild\n', { cwd: WC });
  const list = await svn.proplist('.', { cwd: WC });
  assert.strictEqual(list[0].path, '.');
  assert.strictEqual(list[0].props['svn:ignore'], '*.tmp\nbuild\n');
  assert.strictEqual(await svn.propget('.', 'svn:ignore', { cwd: WC }), '*.tmp\nbuild\n');
  await svn.propdel('.', 'svn:ignore', { cwd: WC });
  assert.strictEqual(await svn.propget('.', 'svn:ignore', { cwd: WC }), null);
});

test('update 拉取远端改动；冲突可被检测并解决', async () => {
  // 先让 wc2 领先一个版本
  write(path.join(WC2, 'from-wc2.txt'), 'hello\n');
  await svn.add(WC2, ['from-wc2.txt']);
  await svn.commit(WC2, ['from-wc2.txt'], 'wc2 adds file');
  const up = await svn.update(WC);
  assert.ok(up.revision >= 1);
  assert.ok(up.changed.some((c) => c.path === 'from-wc2.txt'), JSON.stringify(up.changed));
  assert.strictEqual(up.conflicts.length, 0);
  assert.ok(read(path.join(WC, 'from-wc2.txt')).includes('hello'));

  // 制造文本冲突（wc2 先同步到最新，否则 a.txt 在那边还不存在）
  await svn.update(WC2);
  write(path.join(WC2, 'a.txt'), 'one\ntwo\nthree\nwc2-line\n');
  await svn.commit(WC2, ['a.txt'], 'wc2 edits a');
  write(path.join(WC, 'a.txt'), 'one\ntwo\nthree\nwc-line\n');
  const up2 = await svn.update(WC);
  assert.deepStrictEqual(up2.conflicts, ['a.txt']);
  const st = await svn.status(WC);
  assert.strictEqual(has(st.entries, 'a.txt').item, 'conflicted');
  const conflictDiff = diffparse.parse((await svn.diff(WC, { path: 'a.txt' })).text);
  assert.ok(conflictDiff.files.length === 1);
  await svn.resolve(WC, ['a.txt'], 'theirs-full');
  assert.ok(read(path.join(WC, 'a.txt')).includes('wc2-line'));
  const st2 = await svn.status(WC);
  assert.ok(!has(st2.entries, 'a.txt'), '解决后不应再冲突');
});

test('revert / cleanup / cat / ls / 路径穿越保护之外的杂项', async () => {
  write(path.join(WC, 'a.txt'), 'dirty\n');
  const rv = await svn.revert(WC, ['a.txt']);
  assert.match(rv.output, /Reverted/);
  assert.ok(read(path.join(WC, 'a.txt')).startsWith('one'));
  const cl = await svn.cleanup(WC);
  assert.strictEqual(typeof cl.output, 'string');
  const info = await svn.info(WC);
  const cat = await svn.cat('a.txt', { cwd: WC, rev: info.lastChangedRev });
  assert.ok(cat.text.startsWith('one'));
  const ls = await svn.ls('.', { cwd: WC });
  assert.ok(ls.entries.some((e) => e.name === 'a.txt' && e.kind === 'file'));
  assert.ok(ls.entries.some((e) => e.name === 'src' && e.kind === 'dir'));
});

test('错误形态：不存在的目录 / 空提交说明 / 取消', async () => {
  await assert.rejects(() => svn.status(path.join(BASE, 'nope')), (e) => e.code === 'ENOWC');
  await assert.rejects(() => svn.commit(WC, ['a.txt'], '   '), (e) => e.code === 'EARG');
  await assert.rejects(() => svn.commit(WC, [], 'msg'), (e) => e.code === 'EARG');
  assert.strictEqual(svn.cancel('no-such-op'), false);
  // 非工作副本目录
  const plain = path.join(BASE, 'plain');
  fs.mkdirSync(plain);
  await assert.rejects(() => svn.status(plain), (e) => e.code === 'ENOWC');
  await assert.rejects(() => svn.info(plain), (e) => e.code === 'ESVN' && /not a working copy/.test(e.message));
});

test('大量目标走 --targets 文件', async () => {
  const dir = path.join(WC, 'many');
  fs.mkdirSync(dir, { recursive: true });
  const names = [];
  for (let i = 0; i < 150; i++) {
    const n = 'many/f' + String(i).padStart(3, '0') + '.txt';
    write(path.join(WC, n), 'x' + i + '\n');
    names.push(n);
  }
  await svn.add(WC, names);
  assert.strictEqual(has((await svn.status(WC)).entries, 'many').item, 'added', '--parents 应补上父目录');
  const c = await svn.commit(WC, ['many', ...names], 'add many files');
  assert.ok(c.revision > 0);
  const st = await svn.status(WC);
  assert.strictEqual(st.entries.length, 0, JSON.stringify(st.entries.map((e) => [e.path, e.item, e.props])));
});

/* ------------------------------ diff 解析 ------------------------------ */

test('diffparse：属性块 / 二进制 / 无换行标记 / 并排 / 行内差异', () => {
  const text = [
    'Index: a.txt',
    '===================================================================',
    '--- a.txt\t(revision 3)',
    '+++ a.txt\t(working copy)',
    '@@ -1,3 +1,3 @@ function head',
    ' one',
    '-two',
    '+TWO',
    ' three',
    '\\ No newline at end of file',
    'Index: img.png',
    '===================================================================',
    'Binary files img.png (revision 3) and img.png (working copy) differ',
    'Property changes on: dir',
    '___________________________________________________________________',
    'Added: svn:ignore',
    '## -0,0 +1,2 ##',
    '+*.log',
    '+build',
    'Modified: svn:externals',
    '## -1 +1 ##',
    '-^/lib lib',
    '+^/lib2 lib'
  ].join('\n');
  const d = diffparse.parse(text);
  assert.strictEqual(d.files.length, 3);
  const a = d.files[0];
  assert.strictEqual(a.path, 'a.txt');
  assert.strictEqual(a.hunks[0].heading, 'function head');
  assert.strictEqual(a.hunks[0].lines[4].type, 'meta');
  assert.strictEqual(a.add, 1);
  assert.strictEqual(a.del, 1);
  assert.strictEqual(d.files[1].binary, true);
  const prop = d.files[2];
  assert.strictEqual(prop.propOnly, true);
  assert.deepStrictEqual(prop.propChanges.map((p) => p.kind + ':' + p.name), ['Added:svn:ignore', 'Modified:svn:externals']);
  assert.strictEqual(prop.add, 3);
  assert.strictEqual(prop.del, 1);
  assert.strictEqual(d.totalAdd, 4);
  assert.strictEqual(d.totalDel, 2);

  const rows = diffparse.toSideBySide(a.hunks[0]);
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows[1].left.text, 'two');
  assert.strictEqual(rows[1].right.text, 'TWO');
  const inl = diffparse.inlineDiff('const two = 1;', 'const TWO = 1;');
  assert.deepStrictEqual(inl.left, [{ text: 'const ', changed: false }, { text: 'two', changed: true }, { text: ' = 1;', changed: false }]);
  assert.deepStrictEqual(inl.right, [{ text: 'const ', changed: false }, { text: 'TWO', changed: true }, { text: ' = 1;', changed: false }]);
  // hunk 内以 --- 开头的删除行不应被当成文件头
  const tricky = diffparse.parse(['Index: x', '===', '--- x\t(revision 1)', '+++ x\t(working copy)', '@@ -1,2 +1,2 @@', ' a', '--- b', '+++ c'].join('\n'));
  assert.strictEqual(tricky.files.length, 1);
  assert.strictEqual(tricky.files[0].del, 1);
  assert.strictEqual(tricky.files[0].add, 1);
});

/* ------------------------------ 忽略匹配 ------------------------------ */

test('ignore：规则语义', () => {
  const m = ignore.compile(['# 注释', '', '*.log', 'build/', '/config/local.yml', '/out/cache', 'docs/**/draft.md', '!keep.log', 'tmp']);
  const cases = [
    ['a/b/c.log', false, true],
    ['c.log', false, true],
    ['keep.log', false, false],
    ['src/build/x.js', false, true],
    ['build', true, true],
    ['build', false, false],
    ['config/local.yml', false, true],
    ['cfg/config/local.yml', false, false],
    ['out/cache/a.bin', false, true],
    ['sub/out/cache/a.bin', false, false],
    ['docs/a/b/draft.md', false, true],
    ['docs/draft.md', false, true],
    ['docs/a/draft.md.bak', false, false],
    ['x/tmp/y.txt', false, true],
    ['a.txt', false, false]
  ];
  for (const [p, isDir, want] of cases) assert.strictEqual(m.test(p, isDir), want, p + ' isDir=' + isDir);
  const entries = [{ path: 'a.log', isDir: false }, { path: 'src/main.js', isDir: false }];
  const set = ignore.applyToEntries(entries, ['*.log']);
  assert.ok(set.has('a.log'));
  assert.strictEqual(entries[0].commitIgnored, true);
  assert.strictEqual(entries[0].ignoreRule, '*.log');
  assert.strictEqual(entries[1].commitIgnored, false);
  assert.ok(ignore.HELP.length >= 4);
});

/* ------------------------------ 游戏化 ------------------------------ */

test('game：提交连击、升级、成就、每日任务与宝箱', () => {
  const t0 = new Date('2026-12-22T10:00:00').getTime();
  let s = game.createState();
  let r = game.applyAction(s, 'commit', { files: 2, added: 10, removed: 4 }, t0).result;
  assert.strictEqual(r.combo, 1);
  assert.strictEqual(r.mult, 1);
  assert.ok(r.unlocked.some((a) => a.id === 'first_commit'));
  const xp1 = r.xp;
  r = game.applyAction(s, 'commit', { files: 2, added: 10, removed: 4 }, t0 + 60000).result;
  assert.strictEqual(r.combo, 2);
  assert.ok(Math.abs(r.mult - 1.1) < 1e-9);
  assert.ok(r.xp > xp1);
  r = game.applyAction(s, 'commit', { files: 1 }, t0 + 120000).result;
  assert.strictEqual(r.combo, 3);
  assert.ok(r.unlocked.some((a) => a.id === 'combo_3'));
  // 超过连击窗口
  r = game.applyAction(s, 'commit', { files: 1 }, t0 + 120000 + game.COMBO_WINDOW + 1).result;
  assert.strictEqual(r.combo, 1);
  assert.strictEqual(game.comboInfo(s, t0 + 120000 + game.COMBO_WINDOW + 1).alive, true);

  // 升级
  let st = game.createState();
  let levelUp = null;
  for (let i = 0; i < 5; i++) {
    const res = game.applyAction(st, 'commit', { files: 25, added: 800, removed: 200 }, t0 + i * 1000).result;
    if (res.levelUp && !levelUp) levelUp = res.levelUp;
  }
  assert.ok(levelUp && levelUp.to === 2, JSON.stringify(levelUp));
  assert.ok(game.levelInfo(st.xp).level >= 2);
  assert.ok(st.unlocked.big_commit && st.unlocked.big_lines && st.unlocked.combo_3 && st.unlocked.first_commit);

  // 每日任务
  let qs = game.createState();
  game.touchDay(qs, t0);
  assert.strictEqual(qs.quests.items.length, 3);
  const qCommit = qs.quests.items.find((q) => q.id === 'q_commit');
  let done = [];
  if (qCommit) {
    for (let i = 0; i < qCommit.target; i++) done = game.applyAction(qs, 'commit', { files: 1 }, t0 + i).result.questsDone;
    assert.ok(done.some((q) => q.id === 'q_commit'));
    assert.strictEqual(qs.quests.items.find((q) => q.id === 'q_commit').done, true);
  }
  for (const q of qs.quests.items) {
    for (let i = q.progress; i < q.target; i++) game.applyAction(qs, q.counter === 'commits' ? 'commit' : q.counter === 'filesCommitted' ? 'commit' : q.counter === 'updates' ? 'update' : q.counter === 'logsViewed' ? 'logView' : q.counter === 'diffsViewed' ? 'diffView' : q.counter === 'switches' ? 'switchProject' : q.counter === 'resolves' ? 'resolve' : q.counter === 'ignoreRules' ? 'ignoreRule' : q.counter === 'cleanups' ? 'cleanup' : 'blameView', { files: 1, count: 1 }, t0 + 2000 + i);
  }
  assert.ok(qs.quests.items.every((q) => q.done), JSON.stringify(qs.quests.items));
  assert.strictEqual(qs.quests.bonus, true);
  const claim = game.claimBonus(qs, t0 + 5000).result;
  assert.strictEqual(claim.claimed, true);
  assert.strictEqual(claim.xp, game.BONUS_XP);
  assert.ok(claim.unlocked.some((a) => a.id === 'quests_all'));
  assert.strictEqual(game.claimBonus(qs, t0 + 6000).result.claimed, false);

  // 每日额度
  let cs = game.createState();
  game.touchDay(cs, t0);
  for (let i = 0; i < game.DAILY_CAPS.logView; i++) game.applyAction(cs, 'logView', {}, t0);
  const capped = game.applyAction(cs, 'logView', {}, t0).result;
  assert.strictEqual(capped.xp, 0);
  assert.strictEqual(capped.capped, true);

  // 跨天与连胜
  let ds = game.createState();
  game.applyAction(ds, 'update', {}, t0);
  assert.strictEqual(ds.streak, 1);
  const t1 = t0 + 86400000;
  game.applyAction(ds, 'update', {}, t1);
  assert.strictEqual(ds.streak, 2);
  const t3 = t1 + 3 * 86400000;
  game.applyAction(ds, 'update', {}, t3);
  assert.strictEqual(ds.streak, 1);
  const sum = game.summary(ds, t3);
  assert.strictEqual(sum.achievements.length, game.ACHIEVEMENTS.length);
  assert.strictEqual(sum.quests.length, 3);
  assert.ok(sum.level >= 1 && sum.need > 0);
});

/* ------------------------------ 配置持久化 ------------------------------ */

test('store：默认值、读写与容错', () => {
  const file = path.join(BASE, 'cfg', 'store.json');
  const s = new Store(file);
  assert.strictEqual(s.projects.length, 0);
  assert.strictEqual(s.settings.music, true);
  assert.ok(s.settings.globalIgnore.includes('.DS_Store'));
  s.projects.push({ id: 'p1', path: WC, name: 'wc', ignore: ['*.tmp'] });
  s.settings.music = false;
  s.flush();
  const s2 = new Store(file);
  assert.strictEqual(s2.projects.length, 1);
  assert.strictEqual(s2.projects[0].ignore[0], '*.tmp');
  assert.strictEqual(s2.settings.music, false);
  fs.writeFileSync(file, '{ not json', 'utf8');
  const s3 = new Store(file);
  assert.strictEqual(s3.projects.length, 0);
  fs.writeFileSync(file, JSON.stringify({ projects: [{ path: '/x' }, { id: 'ok', path: '/y' }], settings: { globalIgnore: 'bad' }, game: { counters: { commits: 7 } } }), 'utf8');
  const s4 = new Store(file);
  assert.strictEqual(s4.projects.length, 1);
  assert.strictEqual(s4.projects[0].id, 'ok');
  assert.ok(Array.isArray(s4.settings.globalIgnore));
  assert.strictEqual(s4.game.counters.commits, 7);
  assert.strictEqual(s4.game.counters.projects, 0);
});

/* ------------------------------ 运行 ------------------------------ */

(async () => {
  let failed = 0;
  let passed = 0;
  setup();
  for (const t of tests) {
    const t0 = Date.now();
    try {
      await t.fn();
      passed++;
      console.log('  ✓ ' + t.name + '  (' + (Date.now() - t0) + 'ms)');
    } catch (e) {
      failed++;
      console.log('  ✗ ' + t.name);
      console.log('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n    ') : e));
    }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  try { fs.rmSync(BASE, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  process.exit(failed ? 1 : 0);
})();
