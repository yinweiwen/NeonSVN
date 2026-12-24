'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUTPUT_HIGH_WATER = 512 * 1024;
const OUTPUT_LOW_WATER = 64 * 1024;

function terminalSize(cols, rows) {
  const dimension = (value, fallback) => Number.isFinite(Number(value))
    ? Math.max(2, Math.min(2000, Math.floor(Number(value)))) : fallback;
  return { cols: dimension(cols, 80), rows: dimension(rows, 24) };
}

function loginShell() {
  const candidates = [os.userInfo().shell, process.env.SHELL, '/bin/zsh', '/bin/bash'];
  for (const file of candidates) {
    if (!file || !path.isAbsolute(file)) continue;
    try { fs.accessSync(file, fs.constants.X_OK); return file; } catch (e) { /* 尝试下一个 shell */ }
  }
  return '/bin/sh';
}

function shellEnvironment(shell, extraEnv) {
  const home = os.homedir();
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  paths.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin');
  const env = {
    ...process.env,
    SHELL: shell,
    PATH: Array.from(new Set(paths)).join(path.delimiter),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'NeonSVN',
    LANG: process.env.LANG || 'en_US.UTF-8',
    ...(extraEnv || {})
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

class TerminalSessions {
  constructor(send) {
    this.send = send;
    this.sessions = new Map();
  }

  start({ id, cwd, projectId, projectName, number, cols, rows }) {
    if (typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id) || this.sessions.has(id)) throw new Error('无效或重复的终端会话 ID');
    const shell = loginShell();
    const pty = require('node-pty');
    const size = terminalSize(cols, rows);
    const ptyProcess = pty.spawn(shell, ['-l'], {
      cwd,
      env: shellEnvironment(shell, {
        XINLIU_APP: 'NeonSVN',
        XINLIU_TERMINAL_ID: id,
        XINLIU_PROJECT_ID: projectId || '',
        XINLIU_PROJECT_NAME: projectName || '',
        XINLIU_TERMINAL_NUMBER: number != null ? String(number) : ''
      }),
      name: 'xterm-256color',
      ...size
    });
    const session = {
      id,
      projectId: projectId || null,
      projectName: projectName || path.basename(cwd || '') || '本机',
      number: number || 1,
      cwd,
      pid: ptyProcess.pid,
      process: ptyProcess,
      buffer: '',
      timer: null,
      sequence: 0,
      pending: new Map(),
      outstanding: 0,
      paused: false
    };
    this.sessions.set(id, session);
    session.dataSubscription = ptyProcess.onData((data) => {
      session.buffer += data;
      if (session.buffer.length >= 8192) this.flush(session);
      else if (!session.timer) session.timer = setTimeout(() => this.flush(session), 12);
    });
    session.exitSubscription = ptyProcess.onExit(({ exitCode, signal }) => {
      this.flush(session);
      this.release(session);
      this.send('terminal:exit', { id, exitCode, signal });
    });
    return { id, cwd, shell, pid: ptyProcess.pid };
  }

  list() {
    return Array.from(this.sessions.values(), (s) => ({
      id: s.id,
      projectId: s.projectId,
      projectName: s.projectName,
      number: s.number,
      cwd: s.cwd,
      pid: s.pid,
      status: 'running'
    }));
  }

  flush(session) {
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    if (!session.buffer || this.sessions.get(session.id) !== session) return;
    const data = session.buffer;
    session.buffer = '';
    const sequence = ++session.sequence;
    session.pending.set(sequence, data.length);
    session.outstanding += data.length;
    if (session.outstanding >= OUTPUT_HIGH_WATER && !session.paused) {
      session.process.pause();
      session.paused = true;
    }
    this.send('terminal:data', { id: session.id, sequence, data });
  }

  acknowledge(id, sequence) {
    const session = this.sessions.get(id);
    if (!session || !session.pending.has(sequence)) return;
    session.outstanding -= session.pending.get(sequence);
    session.pending.delete(sequence);
    if (session.paused && session.outstanding <= OUTPUT_LOW_WATER) {
      session.paused = false;
      session.process.resume();
    }
  }

  write(id, data) {
    const session = this.sessions.get(id);
    if (session && typeof data === 'string' && data) session.process.write(data);
  }

  resize(id, cols, rows) {
    const session = this.sessions.get(id);
    if (!session) return;
    const size = terminalSize(cols, rows);
    session.process.resize(size.cols, size.rows);
  }

  release(session) {
    if (session.timer) clearTimeout(session.timer);
    session.dataSubscription.dispose();
    session.exitSubscription.dispose();
    this.sessions.delete(session.id);
  }

  close(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.release(session);
    // 关闭 PTY 本身会向当前前台进程组发送 hangup，避免遗留交互程序。
    session.process.destroy();
  }

  closeAll() {
    for (const id of this.sessions.keys()) this.close(id);
  }
}

module.exports = { TerminalSessions };
