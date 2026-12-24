(function () {
  'use strict';
  const NS = window.NS;
  const app = NS.app;
  const ui = NS.ui;
  const h = ui.h;
  const C = NS.classify;

  const strategies = [
    { accept: 'mine-full', label: '使用本地版本', icon: 'user', detail: '保留冲突前的本地完整文件或属性，舍弃传入版本。' },
    { accept: 'theirs-full', label: '使用仓库版本', icon: 'cloud', detail: '采用 SVN 传入的完整文件或属性，舍弃本地修改。' },
    { accept: 'working', label: '保留当前合并结果', icon: 'check', detail: '确认已经手工处理，保留当前内容并标记已解决。正文中的冲突标记需自行处理。' },
    { accept: 'base', label: '恢复共同基准', icon: 'undo', detail: '采用冲突前的共同版本，放弃双方后续修改。' }
  ];

  function entries(paths) {
    const list = (app.state.status ? app.state.status.entries : []).filter(C.isConflicted);
    if (paths == null) return list;
    const wanted = new Set(paths);
    return list.filter((e) => wanted.has(e.path));
  }

  function kind(e) {
    const types = [];
    if (e.item === 'conflicted') types.push('文本冲突');
    if (e.props === 'conflicted') types.push('属性冲突');
    if (e.treeConflicted) types.push('树冲突');
    return types.join(' / ');
  }

  function open(paths) {
    if (!app.state.project) return;
    const projectId = app.state.project.id;
    const list = entries(paths);
    if (!list.length) { ui.toast('当前没有需要处理的冲突'); return; }
    const selected = new Set(list.map((e) => e.path));
    let choice = '';
    const files = h('div', { class: 'resolve-files' });
    const options = h('div', { class: 'resolve-options' });
    const count = h('span', { class: 'muted grow' });
    const apply = h('button', { class: 'btn primary', disabled: true, onclick: () => {
      if (!choice || !selected.size || !app.state.project || app.state.project.id !== projectId) return;
      app.closeOverlay('resolve-conflicts');
      app.act('resolve', Array.from(selected), { accept: choice });
    } }, ui.icon('check'), '应用所选方式');

    function render() {
      const hasTree = list.some((e) => selected.has(e.path) && e.treeConflicted);
      if (hasTree && choice !== 'working') choice = '';
      const allSelected = selected.size === list.length;
      const all = h('input', { type: 'checkbox', checked: allSelected, onchange: (ev) => {
        selected.clear();
        if (ev.target.checked) list.forEach((e) => selected.add(e.path));
        render();
      } });
      all.indeterminate = selected.size > 0 && !allSelected;
      ui.fill(files,
        h('label', { class: 'resolve-file resolve-file-head' }, all, h('span', { class: 'grow' }, '冲突路径'), h('span', { class: 'muted' }, '类型')),
        list.map((e) => h('label', { class: 'resolve-file', title: e.path },
          h('input', { type: 'checkbox', checked: selected.has(e.path), onchange: (ev) => { if (ev.target.checked) selected.add(e.path); else selected.delete(e.path); render(); } }),
          ui.icon(e.isDir ? 'folder' : 'file'), h('span', { class: 'grow nowrap' }, e.path), h('span', { class: 'tag tree' }, kind(e)))));
      ui.fill(options,
        strategies.map((s) => h('button', {
          class: 'resolve-option' + (choice === s.accept ? ' active' : ''),
          disabled: hasTree && s.accept !== 'working',
          dataset: { accept: s.accept },
          onclick: () => { choice = s.accept; render(); }
        }, ui.icon(s.icon), h('div', { class: 'grow' }, h('b', null, s.label), h('div', { class: 'muted' }, s.detail)), choice === s.accept ? ui.icon('check') : null)),
        hasTree ? h('div', { class: 'resolve-note' }, '树冲突涉及文件或目录结构，先完成结构调整，再选择保留当前合并结果。可取消勾选树冲突，单独处理文本或属性冲突。') : null);
      count.textContent = '已选 ' + selected.size + ' / ' + list.length + ' 项';
      apply.disabled = !selected.size || !choice;
    }
    render();
    app.openOverlay({
      id: 'resolve-conflicts', cls: 'wide', icon: 'merge', title: '处理 SVN 冲突',
      body: h('div', { class: 'resolve-wrap' }, files, options),
      foot: [count, h('button', { class: 'btn', onclick: () => app.closeOverlay('resolve-conflicts') }, '取消'), apply]
    });
  }

  NS.conflicts = { open, entries };
})();
