'use strict';
/* 渲染层唯一的对外通道：只暴露 invoke / 事件订阅 / 拖拽路径解析。 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ns', {
  call: (name, payload) => ipcRenderer.invoke('ns', name, payload),
  on: (cb) => {
    const handler = (_e, msg) => {
      try { cb(msg); } catch (err) { console.error('event handler failed', err); }
    };
    ipcRenderer.on('ns:event', handler);
    return () => ipcRenderer.removeListener('ns:event', handler);
  },
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch (e) { return ''; }
  },
  platform: process.platform
});
