const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zcodeDesktop', {
  version: '0.1.0',
  bootAppearance: process.argv.includes('--yoycode-desktop-shell') ? ipcRenderer.sendSync('window.appearance') : null,
  windowMenu: {
    open: (menu, point) => ipcRenderer.invoke('window.menu', menu, point),
    onAction: (handler) => {
      const listener = (_event, action) => handler(action);
      ipcRenderer.on('window.menuAction', listener);
      return () => ipcRenderer.removeListener('window.menuAction', listener);
    },
  },
  workspace: {
    open: () => ipcRenderer.invoke('workspace.open'),
    setRoot: (root) => ipcRenderer.invoke('workspace.setRoot', root),
    restore: () => ipcRenderer.invoke('workspace.restore'),
    getTree: (relativePath) => ipcRenderer.invoke('workspace.getTree', relativePath),
    reveal: (relativePath) => ipcRenderer.invoke('workspace.reveal', relativePath),
  },
  fs: {
    read: (relativePath) => ipcRenderer.invoke('fs.read', relativePath),
    write: (relativePath, content) => ipcRenderer.invoke('fs.write', relativePath, content),
    saveTempImage: (filename, base64Data) => ipcRenderer.invoke('fs.saveTempImage', filename, base64Data),
    readImageDataUrl: (absolutePath) => ipcRenderer.invoke('fs.readImageDataUrl', absolutePath),
  },
  // 通用的「选一个文件」入口（新标签页的工件格用）。只给 openFile 语义，
  // 不暴露 showOpenDialog 的任何其他形态。
  files: {
    pick: (options) => ipcRenderer.invoke('files.pick', options),
    inspect: (paths) => ipcRenderer.invoke('files.inspect', paths),
  },
  editor: {
    readFile: (relativePath) => ipcRenderer.invoke('editor.readFile', relativePath),
    saveFile: (relativePath, content) => ipcRenderer.invoke('editor.saveFile', relativePath, content),
    watchFile: (relativePath) => ipcRenderer.invoke('editor.watchFile', relativePath),
    unwatchFile: (relativePath) => ipcRenderer.invoke('editor.unwatchFile', relativePath),
    stat: (relativePath) => ipcRenderer.invoke('editor.stat', relativePath),
    onFileChanged: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('editor.fileChanged', listener);
      return () => ipcRenderer.removeListener('editor.fileChanged', listener);
    },
  },
  settings: {
    get: () => ipcRenderer.invoke('settings.get'),
    set: (next) => ipcRenderer.invoke('settings.set', next),
  },
  settingsIntegrations: {
    connections: {
      list: () => ipcRenderer.invoke('settingsIntegrations.connections.list'),
      add: (input) => ipcRenderer.invoke('settingsIntegrations.connections.add', input),
      remove: (id) => ipcRenderer.invoke('settingsIntegrations.connections.remove', id),
      test: (id) => ipcRenderer.invoke('settingsIntegrations.connections.test', id),
    },
    environments: {
      pick: () => ipcRenderer.invoke('settingsIntegrations.environments.pick'),
      list: () => ipcRenderer.invoke('settingsIntegrations.environments.list'),
      add: (projectPath) => ipcRenderer.invoke('settingsIntegrations.environments.add', projectPath),
      refresh: (id) => ipcRenderer.invoke('settingsIntegrations.environments.refresh', id),
      open: (id) => ipcRenderer.invoke('settingsIntegrations.environments.open', id),
      remove: (id) => ipcRenderer.invoke('settingsIntegrations.environments.remove', id),
    },
  },
  hooks: {
    get: () => ipcRenderer.invoke('hooks.get'),
    set: (config) => ipcRenderer.invoke('hooks.set', config),
    validate: (config) => ipcRenderer.invoke('hooks.validate', config),
  },
  appearance: {
    pickBackground:   () => ipcRenderer.invoke('appearance.pickBackground'),
    readBackground:   () => ipcRenderer.invoke('appearance.readBackground'),
    clearBackground:  () => ipcRenderer.invoke('appearance.clearBackground'),
  },
  secrets: {
    setApiKey: (providerId, apiKey) => ipcRenderer.invoke('secrets.setApiKey', providerId, apiKey),
    hasApiKey: (providerId) => ipcRenderer.invoke('secrets.hasApiKey', providerId),
  },
  connectivity: {
    test: (providerId) => ipcRenderer.invoke('connectivity.test', providerId),
  },
  usage: {
    summary: (days) => ipcRenderer.invoke('usage.summary', days),
    hourly:  (hours) => ipcRenderer.invoke('usage.hourly', hours),
    cachePrediction: (model) => ipcRenderer.invoke('usage.cachePrediction', model),
    records: (hours, offset, limit) => ipcRenderer.invoke('usage.records', hours, offset, limit),
    exportCsv: (hours) => ipcRenderer.invoke('usage.exportCsv', hours),
  },
  sessions: {
    list: () => ipcRenderer.invoke('sessions.list'),
    listArchived: () => ipcRenderer.invoke('sessions.listArchived'),
    load: (id) => ipcRenderer.invoke('sessions.load', id),
    delete: (id) => ipcRenderer.invoke('sessions.delete', id),
    fork: (id) => ipcRenderer.invoke('sessions.fork', id),
    rename: (id, title) => ipcRenderer.invoke('sessions.rename', id, title),
    pin: (id, pinned) => ipcRenderer.invoke('sessions.pin', id, pinned),
    archive: (id, archived) => ipcRenderer.invoke('sessions.archive', id, archived),
    reveal: (id) => ipcRenderer.invoke('sessions.reveal', id),
    export: (id) => ipcRenderer.invoke('sessions.export', id),
    trajectory: (id) => ipcRenderer.invoke('sessions.trajectory', id),
  },
  checkpoints: {
    create: () => ipcRenderer.invoke('checkpoints.create'),
    list: () => ipcRenderer.invoke('checkpoints.list'),
    diff: (fromCheckpointId, toCheckpointId) => ipcRenderer.invoke('checkpoints.diff', fromCheckpointId, toCheckpointId),
    restore: (fromCheckpointId, toCheckpointId, force) => ipcRenderer.invoke('checkpoints.restore', fromCheckpointId, toCheckpointId, force),
    delete: (checkpointId) => ipcRenderer.invoke('checkpoints.delete', checkpointId),
  },
  fileSearch: {
    search: (query, limit) => ipcRenderer.invoke('files.search', query, limit),
  },
  resources: {
    sample: () => ipcRenderer.invoke('resources.sample'),
  },
  commands: {
    list: () => ipcRenderer.invoke('commands.list'),
    save: (name, config) => ipcRenderer.invoke('commands.save', name, config),
    delete: (name) => ipcRenderer.invoke('commands.delete', name),
  },
  settingsPortability: {
    exportBundle: () => ipcRenderer.invoke('settings.exportBundle'),
    importBundle: (bundle) => ipcRenderer.invoke('settings.importBundle', bundle),
  },
  system: {
    info: () => ipcRenderer.invoke('system.info'),
  },
  sessionCleanup: {
    analyze: (dirs) => ipcRenderer.invoke('sessions.analyzeCleanup', dirs),
    deleteFiles: (dir, ids) => ipcRenderer.invoke('sessions.cleanupDelete', dir, ids),
  },
  gitSuggest: {
    suggestCommitMessage: (sessionId) => ipcRenderer.invoke('git.suggestCommitMessage', sessionId),
  },
  memory: {
    listProjects: () => ipcRenderer.invoke('memory.listProjects'),
    read: (workspaceId, fileName) => ipcRenderer.invoke('memory.read', workspaceId, fileName),
    global: () => ipcRenderer.invoke('memory.global'),
  },
  media: {
    prepare: (relativePath, expectedKind) => ipcRenderer.invoke('media.prepare', relativePath, expectedKind),
  },
  window: {
    minimize: () => ipcRenderer.invoke('window.minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window.toggleMaximize'),
    close: () => ipcRenderer.invoke('window.close'),
  },
  clipboard: {
    write: (text) => ipcRenderer.invoke('clipboard.write', text),
  },
  automation: {
    list: () => ipcRenderer.invoke('automation.list'),
    get: (taskId) => ipcRenderer.invoke('automation.get', taskId),
    create: (input) => ipcRenderer.invoke('automation.create', input),
    update: (taskId, updates) => ipcRenderer.invoke('automation.update', taskId, updates),
    delete: (taskId) => ipcRenderer.invoke('automation.delete', taskId),
    start: (taskId) => ipcRenderer.invoke('automation.start', taskId),
    stop: (taskId) => ipcRenderer.invoke('automation.stop', taskId),
    run: (taskId) => ipcRenderer.invoke('automation.run', taskId),
    history: (taskId, limit) => ipcRenderer.invoke('automation.history', taskId, limit),
    active: () => ipcRenderer.invoke('automation.active'),
    onChanged: (handler) => {
      const listener = () => handler();
      ipcRenderer.on('automation.changed', listener);
      return () => ipcRenderer.removeListener('automation.changed', listener);
    },
  },
  messageQueue: {
    load: (root) => ipcRenderer.invoke('messageQueue.load', root),
    save: (root, state) => ipcRenderer.invoke('messageQueue.save', root, state),
    restore: (root, messages) => ipcRenderer.invoke('messageQueue.restore', root, messages),
  },
  composerDraft: {
    load: (root) => ipcRenderer.invoke('composerDraft.load', root),
    save: (root, drafts) => ipcRenderer.invoke('composerDraft.save', root, drafts),
    flush: () => ipcRenderer.invoke('composerDraft.flush'),
  },
  agent: {
    // The trailing sessionId on each call targets one conversation's CLI child.
    // Several can be running at once, so an un-addressed call could reach the
    // wrong one.
    start: (resumeSessionId) => ipcRenderer.invoke('agent.start', resumeSessionId),
    prompt: (text, files, toolScope, sessionId) => ipcRenderer.invoke('agent.prompt', text, files, toolScope, sessionId),
    taskBoardAction: (action, taskId, sessionId) => ipcRenderer.invoke('agent.taskBoardAction', action, taskId, sessionId),
    setEffort: (reasoningEffort, sessionId) => ipcRenderer.invoke('agent.setEffort', reasoningEffort, sessionId),
    setToolScope: (toolScope, sessionId) => ipcRenderer.invoke('agent.setToolScope', toolScope, sessionId),
    cancel: (sessionId) => ipcRenderer.invoke('agent.cancel', sessionId),
    restart: (resumeSessionId) => ipcRenderer.invoke('agent.restart', resumeSessionId),
    stopSession: (sessionId) => ipcRenderer.invoke('agent.stopSession', sessionId),
    approve: (requestId, decision, sessionId) => ipcRenderer.invoke('agent.approve', requestId, decision, sessionId),
    guardConfirmation: (requestId, selectedLabel, sessionId) => ipcRenderer.invoke('agent.guardConfirmation', requestId, selectedLabel, sessionId),
    undo: (checkpointIds, undoId, sessionId) => ipcRenderer.invoke('agent.undo', checkpointIds, undoId, sessionId),
    onEvent: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('agent.event', listener);
      return () => ipcRenderer.removeListener('agent.event', listener);
    },
    onNotificationClick: (handler) => {
      const listener = (_event, payload) => handler(payload?.sessionId);
      ipcRenderer.on('agent.notificationClick', listener);
      return () => ipcRenderer.removeListener('agent.notificationClick', listener);
    },
  },
  // Side chat runs its own bridge/session; events arrive on a separate channel
  // so they never interleave with the main conversation stream.
  sideChat: {
    prompt: (text) => ipcRenderer.invoke('sidechat.prompt', text),
    cancel: () => ipcRenderer.invoke('sidechat.cancel'),
    reset: () => ipcRenderer.invoke('sidechat.reset'),
    onEvent: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('sidechat.event', listener);
      return () => ipcRenderer.removeListener('sidechat.event', listener);
    },
  },
  ai: {
    complete: (request) => ipcRenderer.invoke('ai.complete', request),
    edit: (selection, instruction, context) => ipcRenderer.invoke('ai.edit', selection, instruction, context),
  },
  terminal: {
    create: (options) => ipcRenderer.invoke('terminal.create', options),
    write: (id, data) => ipcRenderer.invoke('terminal.write', id, data),
    resize: (id, cols, rows) => ipcRenderer.invoke('terminal.resize', id, cols, rows),
    kill: (id) => ipcRenderer.invoke('terminal.kill', id),
    onEvent: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('terminal.event', listener);
      return () => ipcRenderer.removeListener('terminal.event', listener);
    },
  },
  preview: {
    watchBrowser: (request) => ipcRenderer.invoke('preview.watchBrowser', request),
    unwatchBrowser: (requestId) => ipcRenderer.invoke('preview.unwatchBrowser', requestId),
    restorePresentation: (sessionId) => ipcRenderer.invoke('preview.restorePresentation', sessionId),
    onPresentation: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('preview.presentation', listener);
      return () => ipcRenderer.removeListener('preview.presentation', listener);
    },
    onLiveFrame: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('preview.liveFrame', listener);
      return () => ipcRenderer.removeListener('preview.liveFrame', listener);
    },
    showPane:        (id, url, allowedPort)              => ipcRenderer.invoke('preview.showPane', id, url, allowedPort),
    setPaneBounds:   (id, bounds)                       => ipcRenderer.invoke('preview.setPaneBounds', id, bounds),
    hidePane:        (id)                               => ipcRenderer.invoke('preview.hidePane', id),
    closePane:       (id)                               => ipcRenderer.invoke('preview.closePane', id),
    stopPane:        (id)                               => ipcRenderer.invoke('preview.stopPane', id),
    backPane:        (id)                               => ipcRenderer.invoke('preview.backPane', id),
    forwardPane:     (id)                               => ipcRenderer.invoke('preview.forwardPane', id),
    reloadPane:      (id)                               => ipcRenderer.invoke('preview.reloadPane', id),
    annotationPane:  (id, action)                      => ipcRenderer.invoke('preview.annotationPane', id, action),
    annotationStatePane: (id)                          => ipcRenderer.invoke('preview.annotationStatePane', id),
    describe:        (relativePath)                     => ipcRenderer.invoke('preview.describe',        relativePath),
    inspectProject:  (relativePath)                     => ipcRenderer.invoke('preview.inspectProject',  relativePath),
    startStatic:     (relativePath, token)              => ipcRenderer.invoke('preview.startStatic',     relativePath, token),
    startDevServer:  (relativePath, script, pm, token)  => ipcRenderer.invoke('preview.startDevServer',  relativePath, script, pm, token),
    stopPreview:     (token)                            => ipcRenderer.invoke('preview.stopPreview',     token),
    installDeps:     (relativePath, pkgManager)         => ipcRenderer.invoke('preview.installDeps',     relativePath, pkgManager),
    setBounds:       (bounds)                           => ipcRenderer.invoke('preview.setBounds',       bounds),
    show:            (url, allowedPort)                 => ipcRenderer.invoke('preview.show',            url, allowedPort),
    hide:            ()                                 => ipcRenderer.invoke('preview.hide'),
    back:            ()                                 => ipcRenderer.invoke('preview.back'),
    forward:         ()                                 => ipcRenderer.invoke('preview.forward'),
    reload:          ()                                 => ipcRenderer.invoke('preview.reload'),
    annotation:      (action)                          => ipcRenderer.invoke('preview.annotation', action),
    annotationState: ()                               => ipcRenderer.invoke('preview.annotationState'),
    canNavigate:     ()                                 => ipcRenderer.invoke('preview.canNavigate'),
    openExternal:    (url)                              => ipcRenderer.invoke('preview.openExternal',    url),
    pick:            (category)                         => ipcRenderer.invoke('preview.pick',             category),
    readDocx:        (relativePath, token)              => ipcRenderer.invoke('preview.readDocx',        relativePath, token),
    readXlsx:        (relativePath, token)              => ipcRenderer.invoke('preview.readXlsx',        relativePath, token),
    readPptx:        (relativePath, token)              => ipcRenderer.invoke('preview.readPptx',        relativePath, token),
    onState: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('preview.state', listener);
      return () => ipcRenderer.removeListener('preview.state', listener);
    },
    onLog: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('preview.log', listener);
      return () => ipcRenderer.removeListener('preview.log', listener);
    },
  },
  backgroundApp: {
    execute: (tool, input) => ipcRenderer.invoke('backgroundApp.execute', tool, input),
    close: () => ipcRenderer.invoke('backgroundApp.close'),
  },
  backgroundBrowser: {
    execute: (tool, input, sessionId) => ipcRenderer.invoke('backgroundBrowser.execute', tool, input, sessionId),
    close: (sessionId) => ipcRenderer.invoke('backgroundBrowser.close', sessionId),
    status: () => ipcRenderer.invoke('backgroundBrowser.status'),
  },
  computer: {
    detectBrowserExtension: () => ipcRenderer.invoke('computer.detectBrowserExtension'),
  },
  // 电脑操控 panel: one computer_* tool per call, run headlessly by the CLI.
  // Separate from `quality` (read-only analysis) and from `agent` (model turns)
  // because this drives the user's real windows.
  guiControl: {
    status: () => ipcRenderer.invoke('guiControl.status'),
    invoke: (tool, input) => ipcRenderer.invoke('guiControl.invoke', tool, input),
  },
  quality: {
    revision: () => ipcRenderer.invoke('quality.revision'),
    invoke: (toolName, input, revision) => ipcRenderer.invoke('quality.invoke', toolName, input, revision),
    listTools: () => ipcRenderer.invoke('quality.listTools'),
    latest: (toolName) => ipcRenderer.invoke('quality.latest', toolName),
    history: (toolName, limit) => ipcRenderer.invoke('quality.history', toolName, limit),
  },
  app: {
    getVersion: () => ipcRenderer.invoke('app.version'),
  },
  nav: {
    symbols:          (pattern)            => ipcRenderer.invoke('nav.symbols',          pattern),
    fileSearch:       (pattern)            => ipcRenderer.invoke('nav.fileSearch',        pattern),
    readSymbolContext:(filePath, line)      => ipcRenderer.invoke('nav.readSymbolContext', filePath, line),
  },
  search: {
    text: (query, options) => ipcRenderer.invoke('search.text', query, options),
    sessions: (query, options) => ipcRenderer.invoke('search.sessions', query, options),
  },
  quickopen: {
    index: (force) => ipcRenderer.invoke('quickopen.index', force),
  },
  bookmarks: {
    listAll:    ()                        => ipcRenderer.invoke('bookmarks.listAll'),
    listFor:    (relPath)                 => ipcRenderer.invoke('bookmarks.listFor', relPath),
    toggle:     (relPath, line, anchor)   => ipcRenderer.invoke('bookmarks.toggle', relPath, line, anchor),
    annotate:   (relPath, line, note)     => ipcRenderer.invoke('bookmarks.annotate', relPath, line, note),
    move:       (relPath, fromLine, toLine) => ipcRenderer.invoke('bookmarks.move', relPath, fromLine, toLine),
    remove:     (relPath, line)           => ipcRenderer.invoke('bookmarks.remove', relPath, line),
    clearFile:  (relPath)                 => ipcRenderer.invoke('bookmarks.clearFile', relPath),
  },
  history: {
    list:    (relPath)            => ipcRenderer.invoke('history.list', relPath),
    read:    (relPath, id)        => ipcRenderer.invoke('history.read', relPath, id),
    restore: (relPath, id)        => ipcRenderer.invoke('history.restore', relPath, id),
    remove:  (relPath, id)        => ipcRenderer.invoke('history.remove', relPath, id),
    clear:   (relPath)            => ipcRenderer.invoke('history.clear', relPath),
    tracked: ()                   => ipcRenderer.invoke('history.tracked'),
  },
  stats: {
    census: (options) => ipcRenderer.invoke('stats.census', options),
  },
  notes: {
    list:    (sessionId)              => ipcRenderer.invoke('notes.list', sessionId),
    add:     (sessionId, input)       => ipcRenderer.invoke('notes.add', sessionId, input),
    update:  (sessionId, noteId, patch) => ipcRenderer.invoke('notes.update', sessionId, noteId, patch),
    remove:  (sessionId, noteId)      => ipcRenderer.invoke('notes.remove', sessionId, noteId),
    clear:   (sessionId)              => ipcRenderer.invoke('notes.clear', sessionId),
    summary: ()                       => ipcRenderer.invoke('notes.summary'),
  },
  tags: {
    listAll: ()                    => ipcRenderer.invoke('tags.listAll'),
    set:     (sessionId, tags)     => ipcRenderer.invoke('tags.set', sessionId, tags),
    toggle:  (sessionId, tag)      => ipcRenderer.invoke('tags.toggle', sessionId, tag),
    remove:  (sessionId)           => ipcRenderer.invoke('tags.remove', sessionId),
  },
  subagents: {
    list:   (sessionId)            => ipcRenderer.invoke('subagents.list', sessionId),
    remove: (sessionId)            => ipcRenderer.invoke('subagents.remove', sessionId),
  },
  keybindings: {
    get: ()                     => ipcRenderer.invoke('keybindings.get'),
    set: (actionId, chord)      => ipcRenderer.invoke('keybindings.set', actionId, chord),
  },
  plugins: {
    catalog: () => ipcRenderer.invoke('plugins.catalog'),
    status:    () => ipcRenderer.invoke('plugins.status'),
    workspace: () => ipcRenderer.invoke('plugins.workspace'),
  },
  snippets: {
    list:    ()            => ipcRenderer.invoke('snippets.list'),
    search:  (query)       => ipcRenderer.invoke('snippets.search', query),
    create:  (input)       => ipcRenderer.invoke('snippets.create', input),
    update:  (id, patch)   => ipcRenderer.invoke('snippets.update', id, patch),
    remove:  (id)          => ipcRenderer.invoke('snippets.remove', id),
    touch:   (id)          => ipcRenderer.invoke('snippets.touch', id),
    export:  ()            => ipcRenderer.invoke('snippets.export'),
    import:  (rawJson)     => ipcRenderer.invoke('snippets.import', rawJson),
  },
  fim: {
    complete:   (req) => ipcRenderer.invoke('fim.complete',  req),
    configure:  (opts) => ipcRenderer.invoke('fim.configure', opts),
  },
  language: {
    hover:       (req) => ipcRenderer.invoke('language.hover', req),
    definition:  (req) => ipcRenderer.invoke('language.definition', req),
    references:  (req) => ipcRenderer.invoke('language.references', req),
    completions: (req) => ipcRenderer.invoke('language.completions', req),
  },
  git: {
    status:       ()                           => ipcRenderer.invoke('git.status'),
    init:         (options)                    => ipcRenderer.invoke('git.init', options),
    branches:     ()                           => ipcRenderer.invoke('git.branches'),
    worktrees:    ()                           => ipcRenderer.invoke('git.worktrees'),
    log:          (n)                          => ipcRenderer.invoke('git.log', n),
    graph:        (n)                          => ipcRenderer.invoke('git.graph', n),
    diff:         (staged)                     => ipcRenderer.invoke('git.diff', staged),
    diffStats:    ()                           => ipcRenderer.invoke('git.diffStats'),
    fileStats:    ()                           => ipcRenderer.invoke('git.fileStats'),
    fileDiff:     (filePath, staged, ref)      => ipcRenderer.invoke('git.fileDiff', filePath, staged, ref),
    commitDetail: (ref)                        => ipcRenderer.invoke('git.commitDetail', ref),
    fileChangeRanges: (filePath)               => ipcRenderer.invoke('git.fileChangeRanges', filePath),
    stage:        (paths)                      => ipcRenderer.invoke('git.stage', paths),
    unstage:      (paths)                      => ipcRenderer.invoke('git.unstage', paths),
    discard:      (paths)                      => ipcRenderer.invoke('git.discard', paths),
    commit:       (message)                    => ipcRenderer.invoke('git.commit', message),
    push:         (remote, branch, force, setUpstream) => ipcRenderer.invoke('git.push', remote, branch, force, setUpstream),
    pull:         (remote, branch, strategy)   => ipcRenderer.invoke('git.pull', remote, branch, strategy),
    checkout:     (branch)                     => ipcRenderer.invoke('git.checkout', branch),
    createBranch: (name)                       => ipcRenderer.invoke('git.createBranch', name),
    deleteBranch: (name, force)                => ipcRenderer.invoke('git.deleteBranch', name, force),
    createPr:     (opts)                       => ipcRenderer.invoke('git.createPr', opts),
    mergePr:      (target, method)             => ipcRenderer.invoke('git.mergePr', target, method),
    prReadiness:  ()                           => ipcRenderer.invoke('git.prReadiness'),
  },
  worktrees: {
    list:    ()       => ipcRenderer.invoke('worktrees.list'),
    create:  (input)  => ipcRenderer.invoke('worktrees.create', input),
    archive: (id)     => ipcRenderer.invoke('worktrees.archive', id),
    restore: (id)     => ipcRenderer.invoke('worktrees.restore', id),
    reveal:  (id)     => ipcRenderer.invoke('worktrees.reveal', id),
  },
});
