'use strict';
/*
 * 网络诊断：用应用自己的 IPC 处理器去连真实工作副本（只读操作），
 * 打印每一步的原始报错，用来定位「连不上局域网 SVN」的真正原因。
 * 用法：electron tests/net.js [工作副本路径]
 */
process.env.NEONSVN_SMOKE = '1';
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neonsvn-net-'));
process.env.NEONSVN_STORE = path.join(tmp, 'store.json');
const main = require('../src/main.js');
const svn = require('../src/shared/svn.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const target = process.argv[process.argv.length - 1];
const steps = [];

async function run() {
  for (let i = 0; i < 120; i++) {
    if (main.getStore && main.getStore() && main.getStore().projects) break;
    await sleep(100);
  }
  console.log('目标工作副本: ' + target);

  // 0) svn 二进制与版本
  try {
    console.log('svn 版本: ' + (await svn.version()) + '  路径: ' + svn.resolveBin());
  } catch (e) {
    console.log('svn 版本读取失败: ' + e.message);
  }

  // 1) 用应用封装直接跑一次 info（只读）
  try {
    const info = await svn.info(target, { timeout: 30000 });
    console.log('svn.info OK  url=' + info.url + '  rev=' + info.revision);
  } catch (e) {
    console.log('svn.info 失败: ' + e.message + '  code=' + e.code);
  }

  // 2) 走主进程 IPC 处理器
  let id = null;
  try {
    const add = await main.HANDLERS['projects:add']({ path: target });
    id = add.project.id;
    console.log('projects:add OK  ' + add.project.path);
  } catch (e) {
    console.log('projects:add 失败: ' + e.message);
  }
  if (id) {
    for (const [name, payload] of [
      ['svn:info', { id }],
      ['svn:status', { id }],
      ['svn:log', { id, limit: 5 }],
      ['svn:diff', { id, mode: 'working' }]
    ]) {
      const t0 = Date.now();
      try {
        const r = await main.HANDLERS[name](payload);
        const detail = name === 'svn:log' ? (r.entries || []).length + ' 条, offline=' + r.offline
          : name === 'svn:status' ? (r.status.entries || []).length + ' 条'
            : name === 'svn:diff' ? '文本 ' + (r.text || '').length + ' 字符'
              : 'rev=' + (r.info && r.info.revision);
        console.log('IPC ' + name + ' OK  ' + detail + '  (' + (Date.now() - t0) + 'ms)');
      } catch (e) {
        console.log('IPC ' + name + ' 失败: ' + e.message + '  code=' + e.code + '  hint=' + (e.hint || '') + '  (' + (Date.now() - t0) + 'ms)');
      }
    }
  }

  // 3) 裸跑一次 svn 进程，看 stderr 原文
  try {
    const r = await svn.run(['info', '--xml', target], { timeout: 30000 });
    console.log('裸跑 exit=' + r.code + ' stderr=' + String(r.stderr || '').trim().slice(0, 300));
  } catch (e) {
    console.log('裸跑失败: ' + e.message);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  app.exit(0);
}

app.whenReady().then(run).catch((e) => { console.error(e); app.exit(1); });
