const { contextBridge, ipcRenderer } = require('electron');

// The preload script runs sandboxed — it can't require('os') or
// require('path') itself, so anything like that goes through main via IPC.
contextBridge.exposeInMainWorld('retriever', {
  getHomeDir: () => ipcRenderer.invoke('get-home-dir'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  watchFolder: (rootDir, watchId) => ipcRenderer.invoke('watch-folder', { rootDir, watchId }),
  tagFile: (filePath, tagName) => ipcRenderer.invoke('tag-file', { filePath, tagName }),
  getTags: (filePath) => ipcRenderer.invoke('get-tags', filePath),
  getAllTags: () => ipcRenderer.invoke('get-all-tags'),
  createGroup: (name, filePaths) => ipcRenderer.invoke('create-group', { name, filePaths }),
  deleteGroup: (groupId) => ipcRenderer.invoke('delete-group', groupId),
  addToGroup: (groupId, filePaths, mergeIds) => ipcRenderer.invoke('add-to-group', { groupId, filePaths, mergeIds }),
  removeFromGroup: (groupId, filePaths) => ipcRenderer.invoke('remove-from-group', { groupId, filePaths }),
  getAllGroups: () => ipcRenderer.invoke('get-all-groups'),
  getAllNotes: () => ipcRenderer.invoke('get-all-notes'),
  setNote: (filePath, body, knownId, candidates) => ipcRenderer.invoke('set-note', { filePath, body, knownId, candidates }),
  getLostFiles: () => ipcRenderer.invoke('get-lost-files'),
  getFileInfo: (filePath) => ipcRenderer.invoke('get-file-info', filePath),
  getDimensions: (filePaths) => ipcRenderer.invoke('get-dimensions', filePaths),
  tagFiles: (filePaths, action, tagName) => ipcRenderer.invoke('tag-files', { filePaths, action, tagName }),
  clearTags: (filePath) => ipcRenderer.invoke('clear-tags', filePath),
  revealInFinder: (filePath) => ipcRenderer.invoke('reveal-in-finder', filePath),
  openPrivacySettings: () => ipcRenderer.invoke('open-privacy-settings'),
  openFolder: (filePath) => ipcRenderer.invoke('open-folder', filePath),
  renameFile: (filePath, newName) => ipcRenderer.invoke('rename-file', { filePath, newName }),
  trashPath: (targetPath) => ipcRenderer.invoke('trash-path', targetPath),
  duplicateFile: (filePath) => ipcRenderer.invoke('duplicate-file', filePath),
  chooseDestinationFolder: () => ipcRenderer.invoke('choose-destination-folder'),
  findTransferConflicts: (filePaths, destDir) => ipcRenderer.invoke('find-transfer-conflicts', { filePaths, destDir }),
  moveFiles: (filePaths, destDir, resolutions) => ipcRenderer.invoke('move-files', { filePaths, destDir, resolutions }),
  copyFiles: (filePaths, destDir, resolutions) => ipcRenderer.invoke('copy-files', { filePaths, destDir, resolutions }),
  stripMetadata: (filePaths, options) => ipcRenderer.invoke('strip-metadata', { filePaths, options }),
  rotateFiles: (items) => ipcRenderer.invoke('rotate-files', items),
  openInExternalEditor: (filePaths) => ipcRenderer.invoke('open-in-external-editor', filePaths),
  listSubfolders: (dir) => ipcRenderer.invoke('list-subfolders', dir),
  listOtherFiles: (dir) => ipcRenderer.invoke('list-other-files', dir),
  getImagePreview: (filePath) => ipcRenderer.invoke('get-image-preview', filePath),
  getThumbnail: (filePath) => ipcRenderer.invoke('get-thumbnail', filePath),
  exportContactSheet: (payload) => ipcRenderer.invoke('export-contact-sheet', payload),
  loadSession: () => ipcRenderer.invoke('load-session'),
  saveSession: (session) => ipcRenderer.invoke('save-session', session),
  setMenuState: (state) => ipcRenderer.send('set-menu-state', state),
  onMenuAction: (callback) => {
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('menu-action', listener);
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
  onFsEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('fs-event', listener);
    return () => ipcRenderer.removeListener('fs-event', listener);
  },
  onExportContactSheetProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('export-contact-sheet-progress', listener);
    return () => ipcRenderer.removeListener('export-contact-sheet-progress', listener);
  },
});
