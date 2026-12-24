'use strict';
/*
 * 端到端冒烟测试：用 svnadmin 沙箱仓库驱动真实应用（主进程 + 渲染层），
 * 覆盖 添加项目 → 状态 → 忽略清单 → 提交计划 → 提交 → 历史 → 对比/追溯 → 忽略中心 → 任务中心 → 项目切换。
 * 全程不触碰任何真实工作副本；配置写在临时目录里。
 */
process.env.NEONSVN_SMOKE = '1';
const { app } = require('electron');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neonsvn-e2e-'));
process.env.NEONSVN_STORE = path.join(tmp, 'store.json');
const main = require('../src/main.js');

const SHOTS = path.join(__dirname, '..', 'docs', 'screenshots');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const errors = [];

function svn(args, cwd) {
  return execFileSync('svn', args.concat(['--non-interactive', '--trust-server-cert']), {
    cwd,
    encoding: 'utf8',
    env: Object.assign({}, process.env, { LC_ALL: 'en_US.UTF-8' })
  });
}

function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined && detail !== '' ? ' :: ' + detail : ''));
}

function setupSandbox() {
  const repo = path.join(tmp, 'repo');
  const wc = path.join(tmp, 'wc');
  const wc2 = path.join(tmp, 'wc2');
  execFileSync('svnadmin', ['create', repo]);
  svn(['mkdir', '-m', 'init', 'file://' + repo + '/trunk']);
  svn(['checkout', 'file://' + repo + '/trunk', wc]);
  fs.mkdirSync(path.join(wc, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'src', 'a.txt'), 'a\nb\nc\n');
  fs.writeFileSync(path.join(wc, 'b.txt'), 'x\n');
  svn(['add', 'src', 'b.txt'], wc);
  svn(['commit', '-m', 'init files', '.'], wc);
  // 之后的本地改动
  fs.writeFileSync(path.join(wc, 'src', 'a.txt'), 'a\nB2\nc\nd\n');
  fs.writeFileSync(path.join(wc, 'c.txt'), 'new file\n');
  fs.mkdirSync(path.join(wc, 'newdir'));
  fs.writeFileSync(path.join(wc, 'newdir', 'd.txt'), 'in dir\n');
  fs.mkdirSync(path.join(wc, 'logs'));
  fs.writeFileSync(path.join(wc, 'logs', 'app.log'), 'log line\n');
  svn(['checkout', 'file://' + repo + '/trunk', wc2]);
  return { repo, wc, wc2 };
}

async function run() {
  const { repo, wc, wc2 } = setupSandbox();
  let win = null;
  for (let i = 0; i < 150 && !win; i++) { win = main.getWindow(); if (!win) await sleep(100); }
  if (!win) { console.error('窗口未创建'); app.exit(2); return; }

  win.webContents.on('console-message', (e, a, b) => {
    const level = typeof e === 'object' ? e.level : a;
    const text = typeof e === 'object' ? e.message : b;
    if (level === 'error' || level === 3) errors.push(text);
  });
  win.webContents.setBackgroundThrottling(false);
  win.show();

  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => {
    try {
      fs.mkdirSync(SHOTS, { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(SHOTS, name + '.png'), img.toPNG());
      console.log('SHOT ' + path.join(SHOTS, name + '.png'));
    } catch (e) { console.log('SHOT-FAIL ' + name + ' ' + e.message); }
  };
  const waitFor = async (expr, ms, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 8000)) {
      let v = false;
      try { v = await js('!!(' + expr + ')'); } catch (e) { v = false; }
      if (v) return true;
      await sleep(120);
    }
    console.log('TIMEOUT ' + (label || expr));
    return false;
  };

  /* ---------- 启动 ---------- */
  check('应用启动', await waitFor('window.NS && NS.app && NS.app.state.ready', 20000, 'app ready'));
  check('svn 可用', await js('!!NS.app.state.svnVersion'), await js('NS.app.state.svnVersion'));
  check('五个视图模块都已注册', await js("['status','log','diff','ignore','terminal'].every(k => NS.views[k] && NS.views[k].init) && !!NS.commit && !!NS.quests && !!NS.log && !!NS.diff"));

  /* ---------- 添加项目 + 状态 ---------- */
  const pid = await js('(async () => { const r = await NS.app.call("projects:add", {path: ' + JSON.stringify(wc) + '}); NS.app.upsertProject(r.project); await NS.app.switchProject(r.project.id, {silent: true}); return r.project.id; })()');
  check('添加沙箱项目', !!pid, pid);
  check('有项目后欢迎浮层自动收起', await waitFor('!NS.app.isOverlayOpen("welcome")', 5000, 'welcome closed'));
  await waitFor('NS.app.state.status && NS.app.state.status.entries.length >= 4', 15000, 'status');
  const st = JSON.parse(await js('JSON.stringify(NS.app.state.status.entries.map(e => ({path: e.path, item: e.item, ign: !!e.commitIgnored, rule: e.ignoreRule, dir: !!e.isDir})))'));
  const by = (p) => st.find((e) => e.path === p);
  check('识别已修改文件', by('src/a.txt') && by('src/a.txt').item === 'modified', JSON.stringify(by('src/a.txt')));
  check('识别未版本化文件与目录', by('c.txt') && by('c.txt').item === 'unversioned' && by('newdir') && by('newdir').dir, JSON.stringify([by('c.txt'), by('newdir')]));
  check('未版本化目录 logs 被识别', by('logs') && by('logs').item === 'unversioned' && by('logs').dir, JSON.stringify(by('logs')));
  await shot('status');

  /* ---------- 状态页隐藏忽略项，开关可恢复显示 ---------- */
  const logsRow = '.st-row[data-path="logs"]';
  const logFileRow = '.st-row[data-path="logs/app.log"]';
  const ignoredToggle = 'button[aria-pressed][title="显示 SVN 忽略项及提交忽略清单中的文件和目录"]';
  const expandLogs = () => js(`document.querySelector('${logsRow} .st-tree-toggle').click()`);
  await expandLogs();
  check('展开未版本化目录时默认隐藏全局忽略文件', await waitFor(`document.querySelector('${logsRow} .st-tree-toggle').getAttribute('aria-expanded') === 'true' && !document.querySelector('${logFileRow}')`, 8000, 'expanded ignores hidden'));
  await js(`document.querySelector('${ignoredToggle}').click()`);
  await waitFor(`document.querySelector('${ignoredToggle}').getAttribute('aria-pressed') === 'true'`, 8000, 'show ignored');
  await expandLogs();
  check('开启显示忽略项后可查看全局忽略文件', await waitFor(`document.querySelector('${logFileRow} .tag.ign')`, 8000, 'expanded ignores shown'));
  await js('NS.ignoreView.add("project", "logs/")');
  check('被项目清单忽略的目录显示 IGN 标记', await waitFor(`document.querySelector('${logsRow} .tag.ign')`, 8000, 'directory ignore tag'));
  await js(`document.querySelector('${ignoredToggle}').click()`);
  check('关闭开关后隐藏被忽略的整个目录', await waitFor(`!document.querySelector('${logsRow}') && !document.querySelector('${logFileRow}') && !NS.status.selection().includes('logs')`, 8000, 'directory ignored'));
  await js('NS.ignoreView.remove("project", "logs/")');
  check('移除目录规则后重新显示目录', await waitFor(`document.querySelector('${logsRow}')`, 8000, 'directory unignored'));

  svn(['propset', 'svn:ignore', 'logs/\n', '.'], wc);
  await js('NS.app.refreshStatus({quiet:true})');
  await js(`document.querySelector('${logsRow}').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true})); Array.from(document.querySelectorAll('.ctx-item')).find(e => e.textContent.includes('写入父目录的 svn:ignore')).click()`);
  check('右键 SVN 忽略目录修正旧版尾部斜杠规则', await waitFor(`!NS.app.state.status.entries.some(e => e.path === 'logs') && !document.querySelector('${logsRow}')`, 8000, 'svn ignored directory hidden') && svn(['propget', 'svn:ignore', '.'], wc).trim() === 'logs');
  await js(`document.querySelector('${ignoredToggle}').click()`);
  check('开启显示忽略项后可查看 SVN 忽略目录', await waitFor(`NS.app.state.status.entries.some(e => e.path === 'logs' && e.item === 'ignored') && document.querySelector('${logsRow}')`, 8000, 'svn ignored directory shown'));
  svn(['propdel', 'svn:ignore', '.'], wc);
  await js('NS.app.setSetting("showIgnored", false)');
  await waitFor(`NS.app.state.status.entries.some(e => e.path === 'logs' && e.item === 'unversioned') && document.querySelector('${logsRow}')`, 8000, 'restore sandbox logs');

  /* ---------- 忽略清单：被忽略的已修改文件默认在状态、计数、对比与目录提交预览中隐藏 ---------- */
  await js('NS.ignoreView.add("project", "a.txt")');
  check('被忽略的已修改文件在状态与计数中隐藏', await waitFor(`!document.querySelector('.st-row[data-path="src/a.txt"]') && document.querySelector('#tabs .tab[data-view="status"] .tab-count').textContent === '0' && NS.app.state.badges[${JSON.stringify(pid)}].changed === 0`, 8000, 'modified ignored hidden'));
  const dirPlanIgnored = await js(`NS.app.call('svn:commitPlan', {id: ${JSON.stringify(pid)}, directory: 'src'})`);
  check('目录提交预览默认不列出被忽略文件', !dirPlanIgnored.plan.targets.includes('src/a.txt') && !dirPlanIgnored.plan.blocked.some(b => b.path === 'src/a.txt'), JSON.stringify(dirPlanIgnored.plan));
  await js('NS.diff.openWorking()');
  check('工作副本对比默认隐藏被忽略文件', await waitFor(`!document.querySelector('.diff-tree-file[data-path="src/a.txt"]') && document.querySelector('.diff-main .empty') && document.querySelector('.diff-main .empty').textContent.includes('已隐藏')`, 15000, 'diff ignores hidden'));
  await js('NS.app.setSetting("showIgnored", true)');
  check('开启显示被忽略文件后工作副本对比恢复显示', await waitFor(`!!document.querySelector('.diff-tree-file[data-path="src/a.txt"]')`, 8000, 'diff ignores shown'));
  await js('NS.app.setSetting("showIgnored", false)');
  await js('NS.ignoreView.remove("project", "a.txt")');
  await js('NS.app.setView("status")');
  await waitFor(`!!document.querySelector('.st-row[data-path="src/a.txt"]') && document.querySelector('#tabs .tab[data-view="status"] .tab-count').textContent === '1'`, 8000, 'restore a.txt');

  /* ---------- 忽略清单：加一条项目规则 ---------- */
  await js('NS.ignoreView.add("project", "c.txt")');
  check('项目规则生效（c.txt 被排除）', await waitFor('NS.app.state.status.entries.some(e => e.path === "c.txt" && e.commitIgnored)', 8000, 'c.txt ignored'));

  /* ---------- 提交计划 ---------- */
  await js('NS.status.selectAll(true)');
  // 显式把被忽略的 c.txt 也塞进选择里，验证提交计划会把它拦下来
  await js('NS.commit.open({paths: NS.status.selection().concat(["c.txt"])})');
  await waitFor("document.querySelectorAll('.cm-file').length >= 3", 8000, 'commit plan');
  const plan1 = JSON.parse(await js("JSON.stringify(Array.from(document.querySelectorAll('.cm-file')).map(r => r.textContent))"));
  check('提交计划列出了目标', plan1.some((r) => r.indexOf('a.txt') >= 0), JSON.stringify(plan1));
  check('被忽略的 c.txt 出现在「不会提交」里', plan1.some((r) => r.indexOf('c.txt') >= 0 && r.indexOf('忽略') >= 0), JSON.stringify(plan1));
  check('已版本化的 src 目录不会被当成待添加', !plan1.some((r) => r.indexOf('src将加入版本控制') >= 0), JSON.stringify(plan1));
  check('日志文件根本没进计划', !plan1.some((r) => r.indexOf('app.log') >= 0));
  await shot('commit-dialog');

  await js("NS.app.closeOverlay('commit')");
  await js('NS.ignoreView.remove("project", "c.txt")');
  await waitFor('!NS.app.state.status.entries.some(e => e.path === "c.txt" && e.commitIgnored)', 8000, 'c.txt unignored');
  await js('NS.status.selectAll(true)');
  await js('NS.commit.open()');
  await waitFor("document.querySelectorAll('.cm-file').length >= 4", 8000, 'commit plan 2');
  const plan2 = JSON.parse(await js("JSON.stringify(Array.from(document.querySelectorAll('.cm-file')).map(r => r.textContent))"));
  check('移除规则后 c.txt 进入提交目标', plan2.some((r) => r.indexOf('c.txt') >= 0 && r.indexOf('忽略') < 0), JSON.stringify(plan2));
  const xpText = await js("(document.querySelector('.cm-xp') || {}).textContent || ''");
  check('提交面板给出经验预估', /\+\d+ XP/.test(xpText), xpText);

  /* ---------- 提交 ---------- */
  await js('(function(){ var ta = document.querySelector(".cm-msg"); ta.value = "e2e 提交测试"; ta.dispatchEvent(new Event("input", {bubbles: true})); })()');
  await js('NS.commit.submit()');
  check('提交完成并显示结果', await waitFor("document.querySelector('.cm-result')", 90000, 'commit result'));
  const rev = await js("(document.querySelector('.cm-result .rev') || {}).textContent || ''");
  check('提交得到新版本号', /^r\d+$/.test(rev), rev);
  await sleep(600);
  await shot('commit-result');
  check('提交后有经验入账', await js('NS.app.state.game.counters.commits >= 1 && NS.app.state.game.xp > 0'), await js('JSON.stringify({commits: NS.app.state.game.counters.commits, xp: NS.app.state.game.xp, level: NS.app.state.game.level})'));

  const safeLs = (url) => { try { return svn(['ls', url]); } catch (e) { return ''; } };
  const listing = safeLs('file://' + repo + '/trunk');
  check('仓库里出现了 c.txt 与 newdir', listing.indexOf('c.txt') >= 0 && listing.indexOf('newdir') >= 0, listing.trim().replace(/\s+/g, ' '));
  const sub = safeLs('file://' + repo + '/trunk/newdir');
  check('未版本化目录的内容也提交了', sub.indexOf('d.txt') >= 0, sub.trim());
  check('只含被忽略文件的 logs/ 没有进仓库', safeLs('file://' + repo + '/trunk/logs') === '');
  const excludedText = await js("(document.querySelector('.cm-excluded') || {}).textContent || ''");
  check('结果页说明了被忽略的文件', excludedText.indexOf('logs/app.log') >= 0, excludedText.slice(0, 200));

  await js("NS.app.closeOverlay('commit')");
  await waitFor('NS.app.state.status && NS.app.state.status.entries.length <= 2', 10000, 'status after commit');
  const after = JSON.parse(await js('JSON.stringify(NS.app.state.status.entries.map(e => e.path))'));
  check('提交后只剩被忽略的 logs 目录', after.length === 1 && after[0] === 'logs', JSON.stringify(after));

  /* ---------- 历史 ---------- */
  await sleep(4200); // 等升级横幅和彩带散掉，截图更干净
  await js('NS.app.setView("log")');
  await waitFor("document.querySelectorAll('.log-item').length >= 2", 20000, 'log items');
  await js("document.querySelector('.log-item').click()");
  await sleep(250);
  const logInfo = JSON.parse(await js("JSON.stringify({rev: (document.querySelector('.ld-rev') || {}).textContent, paths: document.querySelectorAll('.ld-path').length, msg: (document.querySelector('.ld-msg') || {}).textContent})"));
  check('历史首条就是刚提交的版本', logInfo.rev === rev, JSON.stringify(logInfo));
  check('版本详情列出了改动路径', logInfo.paths >= 3, String(logInfo.paths));
  await shot('log');
  await js("document.querySelectorAll('.log-item')[1].dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true}))");
  check('Shift+点击进入区间对比', await waitFor("document.querySelector('.ld-rev') && document.querySelector('.ld-rev').textContent.indexOf('↔') >= 0", 5000, 'range panel'));
  await js("Array.from(document.querySelectorAll('.ld-actions .btn')).find(b => b.textContent.indexOf('对比 r') === 0).click()");
  check('区间对比有结果', await waitFor("document.querySelectorAll('.diff-file').length >= 1", 30000, 'range diff'));
  await shot('diff-range');

  /* ---------- 对比 ---------- */
  const revNum = Number(rev.replace('r', ''));
  await js('NS.diff.openRev(' + revNum + ')');
  await waitFor("document.querySelectorAll('.diff-file').length >= 1 && document.querySelectorAll('table.diff tr').length > 0", 30000, 'rev diff');
  const diffInfo = JSON.parse(await js("JSON.stringify({files: document.querySelectorAll('.diff-file').length, adds: document.querySelectorAll('table.diff tr.r-add').length, dels: document.querySelectorAll('table.diff tr.r-del').length, items: document.querySelectorAll('.diff-files .diff-fileitem').length})"));
  check('版本对比渲染出增删行', diffInfo.files >= 1 && diffInfo.adds + diffInfo.dels > 0, JSON.stringify(diffInfo));
  await shot('diff-rev');
  await js('NS.app.setSetting("diffLayout", "split").then(() => NS.views.diff.show())');
  check('并排布局可用', await waitFor("document.querySelector('table.diff.split')", 6000, 'split table'));
  check('布局开关与表格一致', await js("Array.from(document.querySelectorAll('.view-toolbar .seg button.on')).some(b => b.textContent === '并排')"));
  await shot('diff-split');
  await js('NS.app.setSetting("diffLayout", "unified").then(() => NS.views.diff.show())');

  fs.writeFileSync(path.join(wc, 'src', 'a.txt'), 'a\nB2\nc\nd\ne\n');
  await js('NS.diff.openWorking("src/a.txt")');
  await waitFor("document.querySelectorAll('table.diff tr.r-add').length >= 1", 20000, 'working diff');
  check('工作副本对比显示新增行', await js("document.querySelectorAll('table.diff tr.r-add').length >= 1"));
  await shot('diff-working');

  /* ---------- 追溯 ---------- */
  await js('NS.diff.openBlame("src/a.txt")');
  await waitFor("document.querySelectorAll('.blame-table tr').length >= 4", 30000, 'blame');
  const blameInfo = JSON.parse(await js("JSON.stringify({rows: document.querySelectorAll('.blame-table tr').length, authors: document.querySelectorAll('.diff-files .diff-fileitem').length})"));
  check('追溯显示每一行的版本与作者', blameInfo.rows >= 4 && blameInfo.authors >= 2, JSON.stringify(blameInfo));
  await shot('blame');

  /* ---------- 忽略中心 ---------- */
  await js('NS.app.setView("ignore")');
  await waitFor("document.querySelectorAll('.ig-wrap .panel').length >= 5", 12000, 'ignore panels');
  const igInfo = JSON.parse(await js("JSON.stringify({panels: document.querySelectorAll('.ig-wrap .panel').length, chips: document.querySelectorAll('.ig-wrap .ig-chip').length, quick: document.querySelectorAll('.ig-quick .st-row').length})"));
  check('忽略中心面板齐全', igInfo.panels >= 5 && igInfo.chips >= 8, JSON.stringify(igInfo));
  await shot('ignore');

  /* ---------- 任务中心 ---------- */
  await js('NS.quests.open()');
  await waitFor("document.querySelectorAll('.q-card').length >= 1", 10000, 'quest cards');
  check('任务中心有每日任务', await js("document.querySelectorAll('.q-card').length >= 1"));
  await shot('quests-daily');
  await js("document.querySelectorAll('.q-tabs .chip')[1].click()");
  check('成就墙', await waitFor("document.querySelectorAll('.ach-grid .ach').length >= 30", 8000, 'ach grid'));
  await shot('quests-ach');
  await js("document.querySelectorAll('.q-tabs .chip')[2].click()");
  check('等级与统计', await waitFor("document.querySelector('.lv-hero') && document.querySelectorAll('.lv-stat').length >= 8", 8000, 'level view'));
  await shot('quests-level');
  await js("NS.app.closeOverlay('quests')");

  /* ---------- 连接诊断 ---------- */
  await js('NS.app.openNetCheck()');
  await waitFor("document.querySelectorAll('.netcheck-line').length >= 3", 20000, 'netcheck lines');
  check('连接诊断面板可用', await js("document.querySelectorAll('.netcheck-line').length >= 3"), await js("document.querySelectorAll('.netcheck-line b').length + ' 项'"));
  await shot('netcheck');
  await js("NS.app.closeOverlay('netcheck')");

  /* ---------- 项目切换 ---------- */
  const pid2 = await js('(async () => { const r = await NS.app.call("projects:add", {path: ' + JSON.stringify(wc2) + '}); NS.app.upsertProject(r.project); return r.project.id; })()');
  await js('NS.app.switchProject(' + JSON.stringify(pid2) + ')');
  check('切到第二个项目', await waitFor('NS.app.state.project && NS.app.state.project.id === ' + JSON.stringify(pid2) + ' && !!NS.app.state.status', 30000, 'switch to 2'));
  await js('NS.app.switchToPrev()');
  check('「上一个项目」切回', await waitFor('NS.app.state.project && NS.app.state.project.path === ' + JSON.stringify(wc), 30000, 'switch back'));

  /* ---------- 目录树与限定范围的提交 ---------- */
  fs.writeFileSync(path.join(wc, 'b.txt'), 'outside scope\n');
  fs.mkdirSync(path.join(wc, 'src/new/deeper'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'src/new/deeper/new.txt'), 'inside scope\n');
  fs.mkdirSync(path.join(wc, 'src-other'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'src-other/keep.txt'), 'outside scope\n');
  await js('NS.app.setView("status"); NS.app.refreshStatus({quiet:true})');
  const srcFolder = '.st-dir-row[data-path="src"]';
  const srcFile = '.st-row[data-path="src/a.txt"]';
  check('状态目录树按路径组织文件', await waitFor(`document.querySelector('${srcFolder}') && document.querySelector('${srcFile}')`, 10000, 'status tree'));
  await js(`document.querySelector('${srcFolder} .st-tree-toggle').click()`);
  check('状态目录可以折叠', await js(`!document.querySelector('${srcFile}')`));
  await js(`document.querySelector('${srcFolder} .st-tree-toggle').click()`);
  check('状态目录可以展开', await js(`!!document.querySelector('${srcFile}')`));
  await js(`document.querySelector('${srcFolder} button[title="对比此目录"]').click()`);
  check('从状态树只对比指定目录', await waitFor(`document.querySelector('.diff-tree-file[data-path="src/a.txt"]') && !document.querySelector('.diff-tree-file[data-path="b.txt"]')`, 20000, 'directory diff'));
  await js('NS.diff.openWorking()');
  await waitFor(`document.querySelector('.diff-tree-file[data-path="b.txt"]')`, 20000, 'all diff');
  await js(`document.querySelector('.diff-tree-dir[data-path="src"] .dfi-toggle').click()`);
  check('对比目录可以折叠', await js(`!document.querySelector('.diff-tree-file[data-path="src/a.txt"]')`));
  await js(`document.querySelector('.diff-tree-dir[data-path="src"] .dfi-toggle').click()`);
  check('对比目录可以展开', await js(`!!document.querySelector('.diff-tree-file[data-path="src/a.txt"]')`));
  check('对比树显示文件名并保留完整路径提示', await js(`(() => { const row = document.querySelector('.diff-tree-file[data-path="src/a.txt"]'); const label = row.querySelector('.dfi-path'); return label.textContent === 'a.txt' && row.title === 'src/a.txt' && getComputedStyle(label).direction === 'rtl'; })()`));
  await js(`document.querySelector('.diff-tree-dir[data-path="src"] .dfi-more').click(); Array.from(document.querySelectorAll('.ctx-item')).find(el => el.textContent.includes('仅对比此目录')).click()`);
  check('从对比树限定目录范围', await waitFor(`document.querySelector('.diff-tree-file[data-path="src/a.txt"]') && !document.querySelector('.diff-tree-file[data-path="b.txt"]')`, 20000, 'diff tree directory scope'));
  await js(`document.querySelector('.diff-tree-dir[data-path="src"] .dfi-more').click(); Array.from(document.querySelectorAll('.ctx-item')).find(el => el.textContent.includes('提交此目录')).click()`);
  await waitFor("document.querySelector('.cm-scope') && document.querySelector('.cm-file')", 20000, 'directory commit preview');
  const scopedPreview = await js("document.querySelector('.cm-scope').textContent + ' ' + document.querySelector('.cm-files').textContent");
  check('对比目录提交预览限定目录范围', scopedPreview.includes('目录范围：src') && scopedPreview.includes('src/a.txt') && !scopedPreview.includes('b.txt') && !scopedPreview.includes('src-other'), scopedPreview);
  await js("document.querySelector('.cm-msg').value = 'directory scope test'; NS.commit.submit()");
  check('指定目录提交成功', await waitFor("document.querySelector('.cm-result .rev')", 30000, 'directory commit'));
  await js("NS.app.closeOverlay('commit')");
  check('目录提交包含嵌套新增文件', svn(['cat', 'file://' + repo + '/trunk/src/new/deeper/new.txt']).trim() === 'inside scope');
  check('目录之外的修改保持本地状态', svn(['cat', 'file://' + repo + '/trunk/b.txt']).trim() === 'x' && !safeLs('file://' + repo + '/trunk').includes('src-other/'));

  fs.mkdirSync(path.join(wc, 'pending/pick/deeper'), { recursive: true });
  fs.mkdirSync(path.join(wc, 'pending/keep'), { recursive: true });
  fs.writeFileSync(path.join(wc, 'pending/pick/deeper/selected.txt'), 'selected\n');
  fs.writeFileSync(path.join(wc, 'pending/keep/elsewhere.txt'), 'leave local\n');
  const nested = await js(`NS.app.call('svn:commitPlan', {id: NS.app.state.project.id, directory: 'pending/pick'})`);
  check('未版本化目录的提交计划只包含指定子目录及必要祖先', nested.plan.targets.includes('pending/pick') && nested.plan.targets.includes('pending') && !nested.plan.targets.some(p => p.startsWith('pending/keep')), JSON.stringify(nested.plan.targets));
  await js(`NS.app.call('svn:commit', {id: NS.app.state.project.id, directory: 'pending/pick', message: 'nested scope test'})`);
  check('新增祖先目录不会递归提交兄弟目录', svn(['cat', 'file://' + repo + '/trunk/pending/pick/deeper/selected.txt']).trim() === 'selected' && !safeLs('file://' + repo + '/trunk/pending').includes('keep/'));
  svn(['propset', 'neonsvn:scope', 'local parent property', 'src'], wc);
  fs.writeFileSync(path.join(wc, 'src/new/deeper/new.txt'), 'nested change\n');
  const nestedVersioned = await js(`NS.app.call('svn:commitPlan', {id: NS.app.state.project.id, directory: 'src/new'})`);
  check('目录范围之外的已版本化父目录属性不进入提交计划', nestedVersioned.plan.targets.length === 1 && nestedVersioned.plan.targets[0] === 'src/new/deeper/new.txt', JSON.stringify(nestedVersioned.plan.targets));

  /* ---------- 同一工作副本内的独立子目录项目 ---------- */
  const projectPath = path.join(wc, 'src/new');
  const scopeProject = await js(`NS.app.call('projects:add', {path: ${JSON.stringify(projectPath)}})`);
  const scopeId = scopeProject.project.id;
  check('添加项目保留所选 SVN 子目录', scopeProject.project.path === projectPath && scopeProject.project.name === 'new' && scopeId !== pid, scopeProject.project.path);
  const additional = await js(`NS.app.call('projects:addMany', {paths: ${JSON.stringify([path.join(wc, 'src'), path.join(wc, 'newdir')])}})`);
  check('同一工作副本下的多个目录独立添加', additional.added.length === 2 && new Set([pid, scopeId, ...additional.added.map(p => p.id)]).size === 4);
  const repeated = await js(`NS.app.call('projects:add', {path: ${JSON.stringify(projectPath + '/.')}})`);
  check('重复添加同一项目目录会复用项目', repeated.project.id === scopeId && !repeated.created);
  const scanned = await js(`NS.app.call('projects:scan', {dir: ${JSON.stringify(projectPath)}, depth: 2})`);
  check('扫描工作副本子目录可以识别该项目', scanned.items.some(p => p.path === projectPath && p.added));
  await js(`NS.app.upsertProject(${JSON.stringify(scopeProject.project)}); NS.app.switchProject(${JSON.stringify(scopeId)})`);
  check('子目录项目状态以项目路径为根', await waitFor(`NS.app.state.project.id === ${JSON.stringify(scopeId)} && NS.app.state.status && NS.app.state.status.entries.length === 1 && NS.app.state.status.entries[0].path === 'deeper/new.txt'`, 20000, 'scoped project status'));
  const scopeDiff = await js(`NS.app.call('svn:diff', {id: ${JSON.stringify(scopeId)}, mode: 'working'})`);
  check('子目录项目对比仅包含范围内的文件', scopeDiff.text.includes('Index: deeper/new.txt') && !scopeDiff.text.includes('Index: b.txt') && !scopeDiff.text.includes('Index: src'));
  const scopePlan = await js(`NS.app.call('svn:commitPlan', {id: ${JSON.stringify(scopeId)}, directory: '.'})`);
  check('子目录项目提交计划使用相对项目路径', scopePlan.plan.targets.length === 1 && scopePlan.plan.targets[0] === 'deeper/new.txt', JSON.stringify(scopePlan.plan.targets));
  await js(`NS.app.call('svn:commit', {id: ${JSON.stringify(scopeId)}, paths: ['deeper/new.txt'], message: 'scoped project commit'})`);
  check('子目录项目提交不包含相邻目录改动', svn(['cat', 'file://' + repo + '/trunk/src/new/deeper/new.txt']).trim() === 'nested change' && svn(['cat', 'file://' + repo + '/trunk/b.txt']).trim() === 'x');
  const history = await js(`NS.app.call('svn:log', {id: ${JSON.stringify(scopeId)}, limit: 50})`);
  check('子目录项目历史过滤同版本的范围外改动路径', history.entries.some(e => e.paths.some(p => p.path === '/trunk/src/new/deeper/new.txt')) && history.entries.every(e => e.paths.every(p => p.path === '/trunk/src/new' || p.path.startsWith('/trunk/src/new/'))));
  svn(['update'], wc2);
  fs.writeFileSync(path.join(wc2, 'src/new/deeper/new.txt'), 'remote update inside\n');
  fs.writeFileSync(path.join(wc2, 'b.txt'), 'remote update outside\n');
  svn(['commit', '-m', 'remote changes across directories', 'src/new/deeper/new.txt', 'b.txt'], wc2);
  const outsideRevision = svn(['info', '--show-item', 'revision', 'b.txt'], wc);
  await js(`NS.app.call('svn:update', {id: ${JSON.stringify(scopeId)}})`);
  check('更新子目录项目不更新工作副本其他路径', fs.readFileSync(path.join(projectPath, 'deeper/new.txt'), 'utf8') === 'remote update inside\n' && fs.readFileSync(path.join(wc, 'b.txt'), 'utf8') === 'outside scope\n' && svn(['info', '--show-item', 'revision', 'b.txt'], wc) === outsideRevision);
  fs.writeFileSync(path.join(projectPath, 'temporary.txt'), 'inside\n');
  fs.writeFileSync(path.join(wc, 'outside-temporary.txt'), 'outside\n');
  await js(`NS.app.call('svn:cleanup', {id: ${JSON.stringify(scopeId)}, removeUnversioned: true})`);
  check('子目录项目清理仅删除范围内的未版本化文件', !fs.existsSync(path.join(projectPath, 'temporary.txt')) && fs.existsSync(path.join(wc, 'outside-temporary.txt')));
  main.getStore().flush();
  const reopened = new (require('../src/store.js').Store)(process.env.NEONSVN_STORE);
  check('重新加载配置仍保留子目录项目路径', reopened.projects.some(p => p.id === scopeId && p.path === projectPath) && reopened.projects.some(p => p.id === pid && p.path === wc));

  /* ---------- 内置交互式终端 ---------- */
  await js(`window.smokeTerminalOutput = {}; NS.app.on('terminal:data', m => { window.smokeTerminalOutput[m.id] = (window.smokeTerminalOutput[m.id] || '') + m.data; }); NS.app.setView('terminal')`);
  const runningTerminal = ".term-tab.active .term-tab-dot.running";
  check('终端组件启动真实 PTY', await waitFor(`document.querySelector('${runningTerminal}') && document.querySelector('.term-session .xterm-screen')`, 20000, 'terminal running'));
  const terminalId = await js("document.querySelector('.term-tab.active').dataset.sessionId");
  const output = () => js(`window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || ''`);
  const input = async (command) => {
    await js("document.querySelector('.term-session:not([hidden]) .xterm-helper-textarea').focus()");
    win.webContents.insertText(command);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  };
  await sleep(500);
  await input(`printf '\\033[32mNEON_TTY_OK\\033[0m\\n'; printf 'PTY_SIZE:%s\\n' "$(stty size)"; printf 'REAL_CWD:%s\\n' "$(pwd -P)"; command -v codex >/dev/null && codex --version`);
  check('终端支持真实键盘输入和 ANSI 彩色输出', await waitFor(`(window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || '').includes('\\u001b[32mNEON_TTY_OK')`, 20000, 'PTY color output'));
  await waitFor(`(window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || '').includes(${JSON.stringify('REAL_CWD:' + fs.realpathSync(projectPath))})`, 20000, 'terminal cwd');
  const initialOutput = await output();
  check('终端在当前子目录项目启动真实 shell', initialOutput.includes('REAL_CWD:' + fs.realpathSync(projectPath)) && /PTY_SIZE:\d+ \d+/.test(initialOutput), (initialOutput.match(/PTY_SIZE:\d+ \d+/) || [''])[0]);
  const initialSize = (initialOutput.match(/PTY_SIZE:(\d+ \d+)/) || [])[1];
  win.setSize(1200, 800);
  await sleep(500);
  await input(`printf 'RESIZED_PTY:%s\\n' "$(stty size)"`);
  await waitFor(`/RESIZED_PTY:\\d+ \\d+/.test(window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || '')`, 10000, 'PTY resize');
  const resized = ((await output()).match(/RESIZED_PTY:(\d+ \d+)/) || [])[1];
  check('终端随窗口改变实际 PTY 行列', !!initialSize && !!resized && initialSize !== resized, initialSize + ' → ' + resized);
  win.setSize(1400, 900);
  await input('sleep 20');
  await sleep(400);
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] });
  await sleep(300);
  await input(`printf '\\033[32mPTY_INTERRUPT_OK\\033[0m\\n'`);
  check('终端可以用 Ctrl+C 中断前台进程', await waitFor(`(window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || '').includes('\\u001b[32mPTY_INTERRUPT_OK')`, 8000, 'PTY interrupt'));

  await js("document.querySelector('.term-toolbar button[title=\"在当前项目目录中新建终端\"]').click()");
  check('同一项目可以运行多个独立终端', await waitFor(`document.querySelectorAll('.term-tab').length === 2 && document.querySelector('${runningTerminal}')`, 20000, 'second terminal'));
  await js("document.querySelector('.term-tab.active .term-tab-close').click()");
  await js("Array.from(document.querySelectorAll('.ov-foot .btn')).find(b => b.textContent === '关闭终端').click()");
  check('关闭单个终端保留其他会话', await waitFor(`document.querySelectorAll('.term-tab').length === 1 && document.querySelector('.term-tab.active').dataset.sessionId === ${JSON.stringify(terminalId)}`, 10000, 'close terminal'));
  await js(`NS.app.switchProject(${JSON.stringify(pid)})`);
  check('切换 SVN 项目开启该项目的独立终端', await waitFor(`document.querySelectorAll('.term-tab').length === 2 && document.querySelector('${runningTerminal}') && document.querySelector('.term-directory').title.includes(${JSON.stringify(wc)})`, 20000, 'project terminal'));
  const otherTerminalId = await js("document.querySelector('.term-tab.active').dataset.sessionId");
  await js(`document.querySelector('.term-tab[data-session-id="${terminalId}"] .term-tab-select').click()`);
  check('切回既有终端自动匹配原 SVN 项目', await waitFor(`NS.app.state.project.id === ${JSON.stringify(scopeId)} && document.querySelector('.term-tab.active').dataset.sessionId === ${JSON.stringify(terminalId)}`, 20000, 'switch terminal project'));
  await input(`printf 'terminal edit\\n' > deeper/new.txt; printf '\\033[32mTERMINAL_EDIT_OK\\033[0m\\n'`);
  await waitFor(`(window.smokeTerminalOutput[${JSON.stringify(terminalId)}] || '').includes('\\u001b[32mTERMINAL_EDIT_OK')`, 10000, 'terminal edit');
  await js("NS.app.setView('status')");
  check('终端修改代码后切回状态自动刷新', await waitFor("NS.app.state.status && NS.app.state.status.entries.some(e => e.path === 'deeper/new.txt' && e.item === 'modified')", 10000, 'terminal to status'));
  await js("NS.commit.open()");
  check('终端修改可以直接在 SVN 界面提交预览', await waitFor("document.querySelector('.cm-files') && document.querySelector('.cm-files').textContent.includes('deeper/new.txt')", 10000, 'terminal commit preview'));
  await js("document.querySelector('.cm-msg').value = 'terminal integration test'; NS.commit.submit()");
  check('从终端编码到图形界面提交的完整流程', svn(['cat', 'file://' + repo + '/trunk/src/new/deeper/new.txt']).trim() === 'terminal edit');
  await js("NS.app.closeOverlay('commit'); NS.app.setView('terminal')");
  check('提交后切回终端保留原交互会话', await js(`document.querySelector('.term-tab.active').dataset.sessionId === ${JSON.stringify(terminalId)} && !!document.querySelector('${runningTerminal}')`));
  await js(`NS.app.call('terminal:write',{id:${JSON.stringify(terminalId)},data:'exit\\r'})`);
  check('shell 正常退出后终端显示退出状态', await waitFor("document.querySelector('.term-tab.active .term-tab-dot.exited')", 10000, 'terminal exit'));
  await js(`NS.app.call('terminal:close',{id:${JSON.stringify(otherTerminalId)}})`);

  /* ---------- 还原和冲突处理 ---------- */
  const conflictFiles = ['mine.txt', 'theirs.txt', 'property.txt', 'second.txt', 'tree.txt'];
  const revertFiles = ['revert-a.txt', 'revert-b.txt', 'restore/sub-a.txt', 'restore/sub-b.txt'];
  fs.mkdirSync(path.join(projectPath, 'restore'), { recursive: true });
  for (const file of conflictFiles.concat(revertFiles)) fs.writeFileSync(path.join(projectPath, file), 'base\n');
  svn(['add', ...conflictFiles, 'revert-a.txt', 'revert-b.txt', 'restore'], projectPath);
  svn(['propset', 'neonsvn:conflict', 'base', 'property.txt'], projectPath);
  svn(['commit', '-m', 'conflict and revert fixtures', ...conflictFiles, 'revert-a.txt', 'revert-b.txt', 'restore'], projectPath);
  svn(['update'], wc2);
  const remoteProject = path.join(wc2, 'src/new');
  for (const file of ['mine.txt', 'theirs.txt', 'second.txt']) {
    fs.writeFileSync(path.join(projectPath, file), 'local ' + file + '\n');
    fs.writeFileSync(path.join(remoteProject, file), 'incoming ' + file + '\n');
  }
  svn(['propset', 'neonsvn:conflict', 'local', 'property.txt'], projectPath);
  svn(['propset', 'neonsvn:conflict', 'incoming', 'property.txt'], remoteProject);
  fs.writeFileSync(path.join(projectPath, 'tree.txt'), 'local tree\n');
  svn(['delete', 'tree.txt'], remoteProject);
  svn(['commit', '-m', 'incoming conflicts', ...conflictFiles], remoteProject);
  await js("NS.app.setView('status'); NS.app.updateProject()");
  check('更新后显示文本、属性和树冲突', await waitFor("NS.app.state.status && NS.app.state.status.summary.conflicted === 5 && document.querySelector('.st-row[data-path=\"mine.txt\"] button[title=\"解决冲突\"]')", 20000, 'conflict list'));
  check('属性冲突残留 .prej 不出现在提交选择中', await js(`!document.querySelector('.st-row[data-path="property.txt.prej"]') && NS.app.state.status.summary.unversioned === 0`));
  await js(`document.querySelector('.st-row[data-path="mine.txt"] button[title="解决冲突"]').click()`);
  check('冲突对话框明确提供本地和仓库两方', await js("!!document.querySelector('.resolve-option[data-accept=\"mine-full\"]:not(:disabled)') && !!document.querySelector('.resolve-option[data-accept=\"theirs-full\"]:not(:disabled)')"));
  const applyResolve = async (choice) => {
    await js(`document.querySelector('.resolve-option[data-accept="${choice}"]').click(); Array.from(document.querySelectorAll('.ov-foot .btn')).find(b => b.textContent.includes('应用所选方式')).click()`);
  };
  await applyResolve('mine-full');
  check('使用本地版本后清除冲突并保留本地文件', await waitFor("NS.app.state.status.entries.some(e=>e.path==='mine.txt'&&e.item==='modified') && NS.status.selection().includes('mine.txt')", 15000, 'mine-full') && fs.readFileSync(path.join(projectPath, 'mine.txt'), 'utf8') === 'local mine.txt\n');

  await js("NS.diff.openWorking('theirs.txt')");
  check('对比界面直接提供冲突处理与还原', await waitFor("document.querySelector('.df-head button[title=\"解决冲突\"]') && document.querySelector('.df-head button[title=\"还原本地改动\"]')", 15000, 'diff conflict controls'));
  await js("document.querySelector('.df-head button[title=\"解决冲突\"]').click()");
  await applyResolve('theirs-full');
  check('使用仓库版本后自动刷新对比并清除冲突', await waitFor("!NS.app.state.status.entries.some(e=>e.path==='theirs.txt') && document.querySelector('.diff-main .empty-title') && document.querySelector('.diff-main .empty-title').textContent.includes('没有差异')", 15000, 'theirs-full') && fs.readFileSync(path.join(projectPath, 'theirs.txt'), 'utf8') === 'incoming theirs.txt\n');

  await js("NS.app.setView('status'); NS.conflicts.open(['property.txt','second.txt'])");
  await applyResolve('theirs-full');
  check('批量采用仓库版本可处理文本和属性冲突', await waitFor("!NS.app.state.status.entries.some(e=>e.path==='property.txt'||e.path==='second.txt')", 15000, 'batch resolve') && svn(['propget', 'neonsvn:conflict', 'property.txt'], projectPath).trim() === 'incoming' && fs.readFileSync(path.join(projectPath,'second.txt'), 'utf8') === 'incoming second.txt\n');
  await js("NS.conflicts.open(['tree.txt'])");
  check('树冲突不会提供不适用的完整版本覆盖选项', await js("document.querySelector('.resolve-option[data-accept=\"mine-full\"]').disabled && document.querySelector('.resolve-option[data-accept=\"theirs-full\"]').disabled && !document.querySelector('.resolve-option[data-accept=\"working\"]').disabled"));
  await applyResolve('working');
  check('手工处理后的树冲突可标记解决并保留当前文件', await waitFor("NS.app.state.status.entries.some(e=>e.path==='tree.txt'&&!e.treeConflicted)", 15000, 'tree conflict resolved') && fs.readFileSync(path.join(projectPath, 'tree.txt'), 'utf8') === 'local tree\n');

  for (const file of revertFiles) fs.writeFileSync(path.join(projectPath, file), 'local ' + file + '\n');
  fs.writeFileSync(path.join(projectPath, 'restore/keep-unversioned.txt'), 'unversioned\n');
  await js('NS.app.refreshStatus({quiet:true})');
  await js(`NS.status.selectAll(false); document.querySelector('.st-row[data-path="revert-a.txt"] .st-check').click(); document.querySelector('.st-row[data-path="restore/sub-a.txt"] .st-check').click()`);
  await js(`document.querySelector('button[title="还原选中的版本化改动"]').click()`);
  check('批量还原前显示选中路径确认', await js("document.querySelector('.ov-title').textContent.includes('还原 2 项') && document.querySelector('.ov-body').textContent.includes('restore/sub-a.txt')"));
  const confirmRevert = () => js("Array.from(document.querySelectorAll('.ov-foot .btn')).find(b => b.textContent === '还原').click()");
  await confirmRevert();
  check('批量精确还原只撤销所选本地改动', await waitFor("!NS.app.state.status.entries.some(e=>e.path==='revert-a.txt'||e.path==='restore/sub-a.txt')", 15000, 'selected revert') && fs.readFileSync(path.join(projectPath,'revert-a.txt'), 'utf8') === 'base\n' && fs.readFileSync(path.join(projectPath,'restore/sub-a.txt'), 'utf8') === 'base\n' && fs.readFileSync(path.join(projectPath,'restore/sub-b.txt'), 'utf8') === 'local restore/sub-b.txt\n');
  await js("NS.diff.openWorking('revert-b.txt')");
  await waitFor("document.querySelector('.df-head button[title=\"还原本地改动\"]')", 15000, 'diff revert button');
  await js("document.querySelector('.df-head button[title=\"还原本地改动\"]').click()");
  await confirmRevert();
  check('对比界面单文件还原后刷新差异', await waitFor("!NS.app.state.status.entries.some(e=>e.path==='revert-b.txt') && document.querySelector('.diff-main .empty-title')", 15000, 'diff reverted') && fs.readFileSync(path.join(projectPath, 'revert-b.txt'), 'utf8') === 'base\n');
  await js("NS.app.setView('status'); document.querySelector('.st-dir-row[data-path=\"restore\"] button[title=\"还原此目录全部改动\"]').click()");
  await confirmRevert();
  check('目录还原保留未版本化文件和其他目录修改', await waitFor("!NS.app.state.status.entries.some(e=>e.path==='restore/sub-b.txt')", 15000, 'directory revert') && fs.readFileSync(path.join(projectPath,'restore/sub-b.txt'), 'utf8') === 'base\n' && fs.existsSync(path.join(projectPath,'restore/keep-unversioned.txt')) && fs.readFileSync(path.join(projectPath,'mine.txt'), 'utf8') === 'local mine.txt\n');
  fs.mkdirSync(path.join(projectPath, 'added-dir'));
  fs.writeFileSync(path.join(projectPath,'added-dir/one.txt'), 'one\n');
  fs.writeFileSync(path.join(projectPath,'added-dir/two.txt'), 'two\n');
  svn(['add', 'added-dir'], projectPath);
  const unsafeRevert = await js(`NS.app.call('svn:revert',{id:${JSON.stringify(scopeId)},paths:['added-dir','added-dir/one.txt'],recursive:false}).then(()=>false,e=>e.message.includes('未选中的改动'))`);
  check('部分选择新增目录时阻止还原未选中的子项', unsafeRevert && svn(['status','added-dir'], projectPath).includes('added-dir/two.txt'));
  await js(`NS.app.call('svn:revert',{id:${JSON.stringify(scopeId)},paths:['added-dir','added-dir/one.txt','added-dir/two.txt'],recursive:false})`);
  check('完整选择新增目录后还原为未版本化且保留文件', /^\?\s+added-dir/m.test(svn(['status','added-dir'], projectPath)) && fs.existsSync(path.join(projectPath,'added-dir/one.txt')) && fs.existsSync(path.join(projectPath,'added-dir/two.txt')));

  const failed = results.filter((r) => !r.ok);
  console.log('ERRORS ' + JSON.stringify(errors));
  console.log('SUMMARY ' + JSON.stringify({ total: results.length, failed: failed.length, errors: errors.length }));
  try { main.getStore().flush(); } catch (e) { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  app.exit(failed.length || errors.length ? 1 : 0);
}

run().catch((e) => {
  console.error('SMOKE-CRASH ' + (e && e.stack ? e.stack : e));
  app.exit(3);
});
