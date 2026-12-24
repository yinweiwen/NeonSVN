/* 交互式终端：每个项目可保留多个独立的 PTY 会话，切换视图时保持运行。 */
(function () {
  'use strict';

  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const sessions = new Map();
  const lastByProject = new Map();
  let activeId = null;
  let nextNumber = 0;
  let root, toolbar, tabs, viewport, empty;
  let fitFrame = null;

  function currentProjectId() { return app.state.project ? app.state.project.id : null; }
  function activeSession() { return sessions.get(activeId); }
  function notifyError(error) { ui.showError(error); }
  function send(name, payload) { return app.call(name, payload).catch(notifyError); }

  function scheduleFit(focus = false) {
    if (fitFrame != null) cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      const session = activeSession();
      if (!session || app.state.view !== 'terminal' || session.host.hidden) return;
      session.fit.fit();
      if (focus && !app.topOverlay()) session.term.focus();
    });
  }

  function copy(session) {
    if (!session) return;
    const text = session.term.getSelection();
    if (text) send('clipboard:write', { text });
    else ui.toast('请先选择终端中的文字');
    session.term.focus();
  }

  async function paste(session) {
    if (!session || session.status !== 'running') return;
    try {
      const { text } = await app.call('clipboard:read');
      if (sessions.has(session.id) && session.status === 'running') {
        session.term.paste(text);
        session.term.focus();
      }
    } catch (error) { notifyError(error); }
  }

  function renderToolbar() {
    const session = activeSession();
    const running = session && session.status === 'running';
    const statusText = !session ? '' : session.status === 'starting' ? '正在启动' : running ? '运行中' : '已退出' + (session.exitCode == null ? '' : ' · ' + session.exitCode);
    ui.fill(toolbar,
      h('span', { class: 'view-title' }, 'TERMINAL'),
      h('button', { class: 'btn primary', onclick: createSession, title: '在当前项目目录中新建终端' }, ui.icon('plus'), '新建终端'),
      session ? h('div', { class: 'term-directory', title: '启动目录：' + session.cwd }, ui.icon('folder'), h('span', { class: 'nowrap grow' }, session.cwd)) : null,
      h('span', { class: 'grow' }),
      session ? h('span', { class: 'term-status' + (running ? ' running' : '') }, h('i'), statusText) : null,
      h('button', { class: 'btn sm', disabled: !session, onclick: () => pinToXinliu(session), title: '将此终端固定到「心流」边缘悬浮条' }, '固定到心流'),
      h('button', { class: 'btn sm', disabled: !session, onclick: () => copy(session), title: '复制选中的终端内容' }, ui.icon('copy'), '复制'),
      h('button', { class: 'btn sm', disabled: !running, onclick: () => paste(session), title: '粘贴剪贴板文本到终端' }, '粘贴'),
      h('button', { class: 'btn sm', disabled: !session, onclick: () => { session.term.clear(); session.term.focus(); } }, '清屏'),
      app.state.project ? h('button', { class: 'btn sm', onclick: () => app.setView('status'), title: '刷新并查看当前 SVN 项目的改动' }, ui.icon('diff'), '查看改动') : null);
  }

  function syncXinliuState() {
    const list = Array.from(sessions.values(), (s) => ({
      id: s.id,
      number: s.number,
      projectId: s.projectId,
      projectName: s.projectName,
      cwd: s.cwd,
      status: s.status
    }));
    window.ns.call('xinliu:syncState', {
      view: app.state.view,
      projectId: app.state.project ? app.state.project.id : null,
      projectName: app.state.project ? app.state.project.name : null,
      projectPath: app.state.project ? app.state.project.path : null,
      activeTerminalId: activeId,
      terminals: list
    }).catch(() => {});
  }

  async function pinToXinliu(session) {
    if (!session) return;
    try {
      await app.call('xinliu:pin', {
        app: 'NeonSVN',
        title: session.projectName + ' · 终端 #' + session.number,
        view: 'terminal',
        projectId: session.projectId,
        projectName: session.projectName,
        projectPath: session.cwd,
        terminalId: session.id,
        terminalNumber: session.number,
        cwd: session.cwd
      });
      ui.toast('已固定到心流：' + session.projectName + ' · 终端 #' + session.number, { kind: 'ok', ms: 2000 });
    } catch (error) {
      notifyError(error);
    }
  }

  function renderTabs() {
    ui.fill(tabs, Array.from(sessions.values(), (session) => h('div', {
      class: 'term-tab' + (session.id === activeId ? ' active' : ''),
      title: session.cwd,
      dataset: { sessionId: session.id }
    },
      h('button', { class: 'term-tab-select', onclick: () => selectSession(session) },
        h('span', { class: 'term-tab-dot ' + session.status }),
        h('span', { class: 'nowrap' }, session.projectName + ' · ' + session.number)),
      h('button', { class: 'term-tab-close', title: '关闭终端', onclick: () => closeSession(session) }, ui.icon('close')))));
    tabs.hidden = !sessions.size;
    empty.hidden = !!activeSession();
    renderToolbar();
    syncXinliuState();
  }

  function activate(session) {
    activeId = session.id;
    lastByProject.set(session.projectId, session.id);
    for (const item of sessions.values()) item.host.hidden = item.id !== activeId;
    if (!session.opened) {
      session.term.open(session.host);
      session.opened = true;
      session.fit.fit();
    }
    renderTabs();
    scheduleFit(true);
  }

  async function selectSession(session) {
    if (session.projectId && currentProjectId() !== session.projectId && app.projectById(session.projectId)) {
      lastByProject.set(session.projectId, session.id);
      if (!await app.switchProject(session.projectId, { silent: true })) return;
    }
    if (sessions.has(session.id)) activate(session);
  }

  async function createSession() {
    if (!root || !app.state.ready) return;
    if (!window.Terminal || !window.FitAddon) {
      notifyError(new Error('终端组件未加载，请重新安装应用')); return;
    }
    const project = app.state.project;
    const id = crypto.randomUUID();
    const term = new window.Terminal({
      fontFamily: 'SF Mono, Menlo, Monaco, PingFang SC, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 8000,
      disableStdin: true,
      theme: {
        background: '#090e1b', foreground: '#d9e6ff', cursor: '#3ef2ff', cursorAccent: '#090e1b',
        selectionBackground: '#245a7180', black: '#151e31', red: '#ff5a6e', green: '#4dffb0', yellow: '#ffc24b',
        blue: '#78a0ff', magenta: '#ff4fd8', cyan: '#3ef2ff', white: '#d9e6ff', brightBlack: '#7786a8',
        brightRed: '#ff8795', brightGreen: '#90ffc9', brightYellow: '#ffdf91', brightBlue: '#afc6ff',
        brightMagenta: '#ff9be9', brightCyan: '#92f8ff', brightWhite: '#ffffff'
      }
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    const session = {
      id, term, fit, number: ++nextNumber,
      projectId: project ? project.id : null,
      projectName: project ? project.name : '本机',
      cwd: project ? project.path : app.state.home,
      status: 'starting', opened: false,
      host: h('div', { class: 'term-session', dataset: { sessionId: id }, hidden: true })
    };
    session.host.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      ui.menu(event.clientX, event.clientY, [
        { label: '复制', icon: 'copy', disabled: !term.hasSelection(), action: () => copy(session) },
        { label: '粘贴', disabled: session.status !== 'running', action: () => paste(session) },
        { label: '选择全部', action: () => term.selectAll() },
        { label: '清屏', action: () => { term.clear(); term.focus(); } }
      ]);
    });
    term.onData((data) => { if (session.status === 'running') send('terminal:write', { id, data }); });
    term.onResize(({ cols, rows }) => { if (session.status === 'running') send('terminal:resize', { id, cols, rows }); });
    sessions.set(id, session);
    viewport.appendChild(session.host);
    activate(session);
    try {
      const result = await app.call('terminal:start', {
        id,
        projectId: session.projectId,
        projectName: session.projectName,
        number: session.number,
        cols: term.cols,
        rows: term.rows
      });
      if (!sessions.has(id)) { await send('terminal:close', { id }); return; }
      session.cwd = result.cwd;
      if (session.status === 'starting') {
        session.status = 'running';
        term.options.disableStdin = false;
        send('terminal:resize', { id, cols: term.cols, rows: term.rows });
      }
      renderTabs();
      if (activeId === id) scheduleFit(true);
    } catch (error) {
      if (!sessions.has(id)) return;
      session.status = 'exited';
      term.write('\r\n[终端启动失败] ' + error.message + '\r\n');
      renderTabs();
      notifyError(error);
    }
  }

  async function closeSession(session) {
    if (session.status !== 'exited') {
      const confirmed = await app.confirmDialog({ title: '关闭终端', message: '关闭此终端将结束其中运行的命令。', detail: session.cwd, danger: true, okText: '关闭终端' });
      if (!confirmed) { scheduleFit(true); return; }
      try { await app.call('terminal:close', { id: session.id }); }
      catch (error) { notifyError(error); return; }
    }
    session.term.dispose();
    session.host.remove();
    sessions.delete(session.id);
    if (lastByProject.get(session.projectId) === session.id) lastByProject.delete(session.projectId);
    if (activeId === session.id) {
      activeId = null;
      const next = Array.from(sessions.values()).reverse().find((item) => item.projectId === currentProjectId());
      if (next) activate(next);
      else renderTabs();
    } else renderTabs();
  }

  async function focusSession(terminalId) {
    if (!terminalId) return false;
    const session = sessions.get(terminalId);
    if (!session) return false;
    await selectSession(session);
    return true;
  }

  function show(opts) {
    if (opts && opts.terminalId && sessions.has(opts.terminalId)) {
      activate(sessions.get(opts.terminalId));
      return;
    }
    const projectId = currentProjectId();
    const previous = sessions.get(lastByProject.get(projectId));
    const session = previous || Array.from(sessions.values()).find((item) => item.projectId === projectId);
    if (session) activate(session);
    else createSession();
  }

  function init(el) {
    root = el;
    toolbar = h('div', { class: 'view-toolbar term-toolbar' });
    tabs = h('div', { class: 'term-tabs', hidden: true });
    empty = h('div', { class: 'term-empty' }, ui.icon('terminal'), h('div', null, '打开终端，在项目目录运行命令'),
      h('button', { class: 'btn primary', onclick: createSession }, ui.icon('plus'), '新建终端'));
    viewport = h('div', { class: 'term-viewport' }, empty);
    ui.fill(root, toolbar, tabs, viewport);
    new ResizeObserver(() => scheduleFit()).observe(viewport);
    renderTabs();
  }

  app.on('terminal:data', (message) => {
    const acknowledge = () => { app.call('terminal:ack', { id: message.id, sequence: message.sequence }).catch(() => {}); };
    const session = sessions.get(message.id);
    if (session) session.term.write(message.data, acknowledge);
    else acknowledge();
  });
  app.on('terminal:exit', (message) => {
    const session = sessions.get(message.id);
    if (!session) return;
    session.status = 'exited';
    session.exitCode = message.exitCode;
    session.term.options.disableStdin = true;
    session.term.write('\r\n[终端已退出，退出码 ' + message.exitCode + ']\r\n');
    renderTabs();
  });
  app.on('project', () => {
    if (app.state.view === 'terminal') show();
    else syncXinliuState();
  });
  app.on('view', () => syncXinliuState());

  NS.views = NS.views || {};
  NS.views.terminal = { init, show, focusSession, syncXinliuState };
})();
