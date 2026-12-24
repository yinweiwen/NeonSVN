'use strict';
/* 配置持久化：userData/store.json，原子写入 + 防抖保存。 */
const fs = require('fs');
const path = require('path');
const game = require('./shared/game.js');

const VERSION = 1;

const DEFAULT_SETTINGS = {
  music: true,
  musicVolume: 0.5,
  sfxVolume: 0.7,
  animations: 'full',
  showIgnored: false,
  logLimit: 80,
  diffContext: 3,
  diffLayout: 'unified',
  refreshOnFocus: true,
  globalIgnore: ['.DS_Store', '*.log', 'node_modules', '__pycache__', '.idea', '*.iml', '*.swp', 'Thumbs.db']
};

function defaults() {
  return { version: VERSION, projects: [], activeId: null, prevId: null, settings: { ...DEFAULT_SETTINGS }, game: game.createState(), messages: [] };
}

function normalize(data) {
  const d = defaults();
  if (!data || typeof data !== 'object') return d;
  if (Array.isArray(data.projects)) {
    d.projects = data.projects
      .filter((p) => p && typeof p.path === 'string')
      .map((p) => ({
        id: String(p.id || ''),
        path: p.path,
        name: String(p.name || path.basename(p.path)),
        pinned: !!p.pinned,
        addedAt: Number(p.addedAt) || Date.now(),
        lastUsed: Number(p.lastUsed) || 0,
        ignore: Array.isArray(p.ignore) ? p.ignore.map(String) : []
      }))
      .filter((p) => p.id);
  }
  d.activeId = typeof data.activeId === 'string' ? data.activeId : null;
  d.prevId = typeof data.prevId === 'string' ? data.prevId : null;
  if (data.settings && typeof data.settings === 'object') {
    d.settings = { ...DEFAULT_SETTINGS, ...data.settings };
    if (!Array.isArray(d.settings.globalIgnore)) d.settings.globalIgnore = DEFAULT_SETTINGS.globalIgnore.slice();
  }
  if (data.game && typeof data.game === 'object' && data.game.counters) {
    d.game = { ...game.createState(), ...data.game, counters: { ...game.createState().counters, ...data.game.counters } };
  }
  if (Array.isArray(data.messages)) d.messages = data.messages.filter((m) => typeof m === 'string').slice(0, 30);
  return d;
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = normalize(this._read());
    this._timer = null;
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      return null;
    }
  }

  get settings() { return this.data.settings; }
  get projects() { return this.data.projects; }
  get game() { return this.data.game; }

  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 250);
    if (this._timer.unref) this._timer.unref();
  }

  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('保存配置失败：', e.message);
    }
  }

  resetGame() {
    const projects = this.data.game.counters.projects || 0;
    this.data.game = game.createState();
    this.data.game.counters.projects = projects;
    this.save();
  }
}

module.exports = { Store, DEFAULT_SETTINGS, defaults, normalize, VERSION };
