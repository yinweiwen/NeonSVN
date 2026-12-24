'use strict';
/*
 * 心流 (Xinliu) 本地回环桥接：
 *  - 暴露 127.0.0.1:47891 供心流读取当前项目/视图/终端标签页，并在点击卡片时精准聚焦对应终端。
 *  - 提供向心流 127.0.0.1:47890 主动固定会话的 helper。
 */
const http = require('http');

const DEFAULT_BRIDGE_PORT = Number(process.env.XINLIU_NEONSVN_PORT || 47891);
const DEFAULT_XINLIU_PORT = Number(process.env.XINLIU_PORT || 47890);

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 262144) req.destroy();
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

class XinliuBridge {
  constructor({ getWindow, getStore, terminals, send, onFocus }) {
    this.getWindow = getWindow;
    this.getStore = getStore;
    this.terminals = terminals;
    this.send = send;
    this.onFocus = onFocus;
    this.server = null;
    this.port = DEFAULT_BRIDGE_PORT;
    this.uiState = {
      view: 'status',
      projectId: null,
      projectName: null,
      projectPath: null,
      activeTerminalId: null,
      terminals: []
    };
  }

  updateState(next) {
    if (!next || typeof next !== 'object') return;
    this.uiState = Object.assign({}, this.uiState, next);
  }

  currentContext() {
    const store = this.getStore ? this.getStore() : null;
    const projectId = this.uiState.projectId || (store && store.data && store.data.activeId) || null;
    const projectObj = (store && projectId && store.projects.find((p) => p.id === projectId)) || null;
    const project = projectObj
      ? { id: projectObj.id, name: projectObj.name, path: projectObj.path }
      : (projectId ? { id: projectId, name: this.uiState.projectName || '', path: this.uiState.projectPath || '' } : null);

    const terminalList = this.listTerminals();
    const activeTerminal = this.uiState.activeTerminalId
      ? terminalList.find((t) => t.id === this.uiState.activeTerminalId) || null
      : null;

    return {
      app: 'NeonSVN',
      bundleId: 'com.neonsvn.app',
      view: this.uiState.view || 'status',
      project,
      activeTerminal
    };
  }

  listTerminals() {
    const backendList = this.terminals && typeof this.terminals.list === 'function' ? this.terminals.list() : [];
    const byId = new Map(backendList.map((item) => [item.id, item]));
    const uiList = Array.isArray(this.uiState.terminals) ? this.uiState.terminals : [];
    const merged = [];
    const seen = new Set();

    for (const uiItem of uiList) {
      if (!uiItem || !uiItem.id) continue;
      seen.add(uiItem.id);
      const live = byId.get(uiItem.id);
      merged.push({
        id: uiItem.id,
        number: uiItem.number || (live && live.number) || 1,
        projectId: uiItem.projectId || (live && live.projectId) || null,
        projectName: uiItem.projectName || (live && live.projectName) || '本机',
        cwd: uiItem.cwd || (live && live.cwd) || '',
        status: live ? 'running' : (uiItem.status || 'exited'),
        pid: live ? live.pid : null
      });
    }

    for (const live of backendList) {
      if (seen.has(live.id)) continue;
      merged.push(live);
    }

    return merged;
  }

  start() {
    if (this.server) return;
    const server = http.createServer(async (req, res) => {
      const urlPath = (req.url || '/').split('?')[0];

      if (req.method === 'GET' && urlPath === '/api/xinliu/health') {
        return sendJson(res, 200, { status: 'ok', app: 'NeonSVN', port: this.port });
      }

      if (req.method === 'GET' && urlPath === '/api/xinliu/context') {
        return sendJson(res, 200, this.currentContext());
      }

      if (req.method === 'GET' && urlPath === '/api/xinliu/sessions') {
        const ctx = this.currentContext();
        return sendJson(res, 200, {
          app: 'NeonSVN',
          bundleId: 'com.neonsvn.app',
          activeContext: ctx,
          terminals: this.listTerminals()
        });
      }

      if (req.method === 'POST' && urlPath === '/api/xinliu/focus') {
        const body = await readJsonBody(req);
        try {
          if (typeof this.onFocus === 'function') this.onFocus(body);
          if (typeof this.send === 'function') {
            this.send('xinliu:focus', {
              projectId: body.projectId || null,
              view: body.view || (body.terminalId ? 'terminal' : 'status'),
              terminalId: body.terminalId || null
            });
          }
          return sendJson(res, 200, { ok: true });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        }
      }

      sendJson(res, 404, { error: 'not found' });
    });

    server.on('error', (err) => {
      // 端口冲突不影响 NeonSVN 主功能
      console.warn('[XinliuBridge] listen failed:', err && err.message ? err.message : err);
    });

    server.listen(this.port, '127.0.0.1');
    this.server = server;
  }

  stop() {
    if (!this.server) return;
    try { this.server.close(); } catch (e) { /* ignore */ }
    this.server = null;
  }

  pinToXinliu(payload) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload || {}), 'utf8');
      const req = http.request({
        hostname: '127.0.0.1',
        port: DEFAULT_XINLIU_PORT,
        path: '/api/pin',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length
        },
        timeout: 2000
      }, (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { out += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(out || '{}')); } catch (e) { resolve({ ok: true }); }
          } else {
            reject(new Error('心流返回错误（HTTP ' + res.statusCode + '）'));
          }
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('连接心流超时，请确认「心流」已启动'));
      });
      req.on('error', () => {
        reject(new Error('无法连接到「心流」(127.0.0.1:' + DEFAULT_XINLIU_PORT + ')，请先启动心流'));
      });
      req.write(data);
      req.end();
    });
  }
}

module.exports = { XinliuBridge, DEFAULT_BRIDGE_PORT, DEFAULT_XINLIU_PORT };
