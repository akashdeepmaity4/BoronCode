document.addEventListener('DOMContentLoaded', () => {
  'use strict';

  let activeFile = {
    id: null,
    path: null,
    handle: null,
    handleParent: null,
    name: 'untitled.py',
    ext: 'py',
    dirty: false,
    deleted: false,
    content: '',
    viewState: null,
    revision: 0,
  };
  const openDocuments = [];

  let monacoEditor = null;
  let isMonacoReady = false;
  let fallbackEditor = null;
  let isFallbackReady = false;
  let fallbackStarted = false;
  let editorTextCache = '';
  let isApplyingEditorContent = false;
  let autoSaveTimeout = null;
  let currentRootDir = null;
  let currentRootPath = null;
  let currentTreeProvider = 'none';
  let ctrlKPending = false;

  // Retained file-tree state for surgical watcher updates. The tree is
  // built eagerly (all folders loaded), so a node is "loaded" when it is
  // present in this index; collapsed only means its group is display:none.
  let currentTreeData = null;
  let currentTreeRootName = '';
  let treeRootContainerEl = null;
  let selectedFolderRel = null;
  let selectedTreeRel = null;
  let treePathIndex = new Map(); // pathCompareKey(relPath) -> tree entry
  let currentRootHandle = null;
  let activeFileDeleted = false;
  let serverWatchRoot = null;
  let workspaceEventSource = null;
  let pendingFsEvents = [];
  let fsFlushTimer = null;

  // Drag-and-drop state. Drop targets are recalculated on every dragover so
  // the indicators always reflect the row the pointer is actually over.
  let dragEntry = null;
  let dropTarget = null;
  let dropIndicatorEl = null;
  let autoExpandTimer = null;
  let autoExpandFolderKey = null;

  // Explorer file-filter state. Folder expansion is captured when filtering
  // starts and restored when the filter is cleared; filterExpandedKeys tracks
  // folders auto-expanded during the current filter session so a manual
  // collapse is not undone by a later filesystem refresh.
  let explorerFilterQuery = '';
  let explorerFilterCaseSensitive = false;
  let explorerFilterRegex = false;
  let explorerFilterActive = false;
  let explorerFilterTimer = null;
  let explorerFilterRefreshQueued = false;
  let savedFolderExpansion = null;
  const filterExpandedKeys = new Set();
  const EXPLORER_FILTER_DEBOUNCE_MS = 120;

  const el = (id) => document.getElementById(id);
  const monacoContainer = el('monacoContainer');
  const fileTabs = el('fileTabs');
  const tabCloseDialog = el('tabCloseDialog');
  const tabCloseDialogMessage = el('tabCloseDialogMessage');
  const saveFileBtn = el('saveFileBtn');
  const runFileBtn = el('runFileBtn');
  const filePicker = el('filePicker');
  const folderPicker = el('folderPicker');
  const treeView = el('treeView');
  const explorerFilterInput = el('explorerFilterInput');
  const explorerFilterClearBtn = el('explorerFilterClearBtn');
  const explorerFilterCaseBtn = el('explorerFilterCaseBtn');
  const explorerFilterRegexBtn = el('explorerFilterRegexBtn');
  const explorerFilterCount = el('explorerFilterCount');
  const explorerContextMenu = el('explorerContextMenu');
  const sidebarResizer = el('sidebarResizer');

  const fileMenuBtn = el('file-menu-btn');
  const fileDropdown = el('file-dropdown');
  const editMenuBtn = el('edit-menu-btn');
  const editDropdown = el('edit-dropdown');
  const viewMenuBtn = el('view-menu-btn');
  const viewDropdown = el('view-dropdown');
  const themeMenuBtn = el('theme-menu-btn');
  const themeDropdown = el('theme-dropdown');
  const settingsMenuBtn = el('settings-menu-btn');
  const settingsDropdown = el('settings-dropdown');
  const helpMenuBtn = el('help-menu-btn');
  const helpDropdown = el('help-dropdown');

  const themeTweakerToggle = el('theme-tweaker-toggle');
  const themeTweakerPanel = el('theme-tweaker-panel');
  const applySyntaxThemeBtn = el('apply-syntax-theme');
  const syntaxColorInputs = Array.from(document.querySelectorAll('[data-syntax-color]'));
  const linesStatusText = el('lines-status-text');
  const fontSettingsToggle = el('font-settings-toggle');
  const fontSettingsPanel = el('font-settings-panel');
  const fontSizeInput = el('fontSizeInput');
  const applyFontSizeBtn = el('applyFontSizeBtn');
  const boldToggle = el('boldToggle');
  const italicToggle = el('italicToggle');
  const configEditorToggle = el('config-editor-toggle');
  const configEditorPanel = el('config-editor-panel');
  const configPathText = el('configPathText');
  const configThemeInput = el('configThemeInput');
  const configFontSizeInput = el('configFontSizeInput');
  const configBoldInput = el('configBoldInput');
  const configStoragePathInput = el('configStoragePathInput');
  const configFormStatus = el('configFormStatus');

  // ---- Persisted UI preferences (config.json is the source of truth) ----
  const THEME_STORAGE_KEY = 'boron.theme';
  const SYNTAX_COLORS_STORAGE_KEY = 'boron.syntaxColors';
  const FONT_SETTINGS_STORAGE_KEY = 'boron.fontSettings';
  const SIDEBAR_WIDTH_KEY = 'boron.sidebar.width';
  const SIDEBAR_DEFAULT_WIDTH = 240;
  const SIDEBAR_MIN_WIDTH = 160;
  const EXPLORER_EXECUTABLE_NAME = String(window.__BORON_EXECUTABLE_NAME__ || '');
  const EXPLORER_OS_KIND = String(window.__BORON_OS_KIND__ || '');

  // Serialize writes so rapid UI changes cannot overwrite each other on disk.
  let configSyncQueue = Promise.resolve();
  function persistConfig(patch) {
    configSyncQueue = configSyncQueue
      .then(() => fetch('/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      }))
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (data && data.status === 'success') {
          window.__BORON_CONFIG__ = data.config;
          populateConfigForm(data.config);
        }
      })
      .catch(err => console.warn('[config] sync failed:', err));
    return configSyncQueue;
  }

  function isAbsoluteFilesystemPath(path) {
    return typeof path === 'string'
      && (/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/).test(path);
  }

  async function persistStoragePath(path) {
    if (!isAbsoluteFilesystemPath(path)) {
      showStatus('Folder opened for this session only; this browser did not provide an absolute path, so storage_path was not persisted.', 'warn');
      return false;
    }
    try {
      const response = await fetch('/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storage_path: path }),
      });
      const data = await response.json();
      if (!response.ok || data.status !== 'success') {
        throw new Error(data.message || 'Storage folder could not be saved.');
      }
      window.__BORON_CONFIG__ = data.config;
      populateConfigForm(data.config, data.path);
      showStatus('Storage folder saved to config.json: ' + data.storage_path, 'success');
      return true;
    } catch (err) {
      showStatus('Folder opened, but storage_path was not persisted: ' + (err.message || err), 'warn');
      return false;
    }
  }

  function setConfigFormStatus(message, isError) {
    if (!configFormStatus) return;
    configFormStatus.textContent = message || '';
    configFormStatus.classList.toggle('error', Boolean(isError));
  }

  function populateConfigForm(config, path) {
    if (configPathText && path) configPathText.textContent = path;
    if (!config || typeof config !== 'object') return;
    if (configThemeInput) configThemeInput.value = config.theme || 'dark';
    if (configFontSizeInput) configFontSizeInput.value = String(config.font_size ?? 15);
    if (configBoldInput) configBoldInput.checked = Boolean(config.bold);
    if (configStoragePathInput) configStoragePathInput.value = config.storage_path || '';
  }

  async function applyConfigResponse(data) {
    window.__BORON_CONFIG__ = data.config;
    populateConfigForm(data.config, data.path);
    const appliedTheme = applyConfigToUI(data.config);
    if (!appliedTheme) syncSyntaxColorInputsFromCss();
    if (data.rootChanged) {
      window.dispatchEvent(new CustomEvent('boron-config-reloaded', { detail: data }));
    }
  }

  async function saveConfigForm() {
    const patch = {
      theme: (configThemeInput && configThemeInput.value || '').trim(),
      storage_path: (configStoragePathInput && configStoragePathInput.value || '').trim(),
      font_size: configFontSizeInput ? configFontSizeInput.value : 15,
      bold: Boolean(configBoldInput && configBoldInput.checked),
    };
    configSyncQueue = configSyncQueue.then(async () => {
      try {
        const res = await fetch('/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        });
        const data = await res.json();
        if (data.status !== 'success') throw new Error(data.message || 'Save failed');
        await applyConfigResponse(data);
        setConfigFormStatus('Saved and applied to config.json.');
        showStatus('Settings saved to config.json.');
      } catch (err) {
        setConfigFormStatus('Could not save: ' + (err.message || err), true);
      }
    });
    return configSyncQueue;
  }

  async function reloadConfigForm() {
    try {
      const res = await fetch('/config/reload', { method: 'POST' });
      const data = await res.json();
      if (data.status !== 'success') throw new Error(data.message || 'Reload failed');
      await applyConfigResponse(data);
      setConfigFormStatus('Reloaded from config.json.');
      showStatus('Reloaded config.json.');
    } catch (err) {
      setConfigFormStatus('Could not reload: ' + (err.message || err), true);
    }
  }

  function clampSidebarWidth(width) {
    const max = Math.min(800, Math.floor(window.innerWidth * 0.7));
    return Math.max(SIDEBAR_MIN_WIDTH, Math.min(max, width));
  }

  function applySidebarWidth(width, persist) {
    if (!sidebar) return;
    const next = clampSidebarWidth(width);
    sidebar.style.width = next + 'px';
    if (persist) {
      try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next)); } catch (err) { }
    }
  }

  function restoreSidebarWidth() {
    try {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
      const width = parseInt(raw || '', 10);
      if (Number.isFinite(width)) applySidebarWidth(width, false);
    } catch (err) { }
  }

  function initSidebarResize() {
    if (!sidebar || !sidebarResizer) return;

    let dragging = false;
    let startX = 0;
    let startWidth = SIDEBAR_DEFAULT_WIDTH;

    const finishDrag = (event) => {
      if (!dragging) return;
      dragging = false;
      document.body.classList.remove('sidebar-resizing');
      if (event && sidebarResizer.releasePointerCapture) {
        try { sidebarResizer.releasePointerCapture(event.pointerId); } catch (err) { }
      }
      const width = parseInt(sidebar.style.width || '', 10);
      if (Number.isFinite(width)) applySidebarWidth(width, true);
    };

    sidebarResizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || sidebar.classList.contains('collapsed')) return;
      dragging = true;
      startX = event.clientX;
      startWidth = sidebar.getBoundingClientRect().width;
      document.body.classList.add('sidebar-resizing');
      if (sidebarResizer.setPointerCapture) {
        try { sidebarResizer.setPointerCapture(event.pointerId); } catch (err) { }
      }
      event.preventDefault();
    });

    sidebarResizer.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      applySidebarWidth(startWidth + (event.clientX - startX), false);
    });

    sidebarResizer.addEventListener('pointerup', finishDrag);
    sidebarResizer.addEventListener('pointercancel', finishDrag);

    sidebarResizer.addEventListener('dblclick', () => {
      if (sidebar.classList.contains('collapsed')) return;
      applySidebarWidth(SIDEBAR_DEFAULT_WIDTH, true);
    });

    window.addEventListener('resize', () => {
      if (sidebar.classList.contains('collapsed')) return;
      const width = parseInt(sidebar.style.width || '', 10);
      if (Number.isFinite(width)) applySidebarWidth(width, false);
    });
  }

  function saveThemePreference(themeClass) {
    try { localStorage.setItem(THEME_STORAGE_KEY, themeClass); } catch (err) { }
    const configTheme = ({ 'theme-light': 'light', 'theme-dark': 'dark', 'theme-amoled': 'amoled' })[themeClass];
    if (configTheme) persistConfig({ theme: configTheme });
  }

  function restoreThemePreference() {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (['theme-light', 'theme-dark', 'theme-amoled'].includes(saved)) {
        setTheme(saved, false);
        return true;
      }
    } catch (err) { }
    return false;
  }

  function saveSyntaxColorsPreference(colors) {
    try { localStorage.setItem(SYNTAX_COLORS_STORAGE_KEY, JSON.stringify(colors)); } catch (err) { }
  }

  function restoreSyntaxColorsPreference() {
    try {
      const raw = localStorage.getItem(SYNTAX_COLORS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      const base = readSyntaxColorsFromCss();
      const colors = { ...base };
      let found = false;
      Object.keys(syntaxTokenRules).forEach((key) => {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) {
          colors[key] = parsed[key];
          found = true;
        }
      });
      if (!found) return;
      appliedSyntaxColors = colors;
      applySyntaxColorVariables(appliedSyntaxColors);
      syntaxColorInputs.forEach(input => {
        const color = appliedSyntaxColors[input.dataset.syntaxColor];
        if (color) input.value = color;
      });
    } catch (err) { }
  }

  function getFontSettingsFromControls() {
    const parsedSize = parseInt((fontSizeInput && fontSizeInput.value) || '15', 10);
    return {
      fontSize: Number.isFinite(parsedSize) ? Math.min(72, Math.max(8, parsedSize)) : 15,
      bold: Boolean(boldToggle && boldToggle.checked),
      italic: Boolean(italicToggle && italicToggle.checked),
    };
  }

  function saveFontSettingsPreference() {
    const settings = getFontSettingsFromControls();
    try { localStorage.setItem(FONT_SETTINGS_STORAGE_KEY, JSON.stringify(settings)); } catch (err) { }
    persistConfig({ font_size: settings.fontSize, bold: settings.bold });
  }

  function applyMonacoFontSettings() {
    if (!monacoEditor || !isMonacoReady) return;
    const settings = getFontSettingsFromControls();
    monacoEditor.updateOptions({
      fontSize: settings.fontSize,
      fontWeight: settings.bold ? 'bold' : 'normal',
      fontStyle: settings.italic ? 'italic' : 'normal',
    });
  }

  function restoreFontSettingsPreference() {
    try {
      const raw = localStorage.getItem(FONT_SETTINGS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      if (fontSizeInput && Number.isFinite(Number(parsed.fontSize))) {
        const size = Math.min(72, Math.max(8, parseInt(parsed.fontSize, 10)));
        fontSizeInput.value = String(size);
      }
      if (boldToggle && typeof parsed.bold === 'boolean') boldToggle.checked = parsed.bold;
      if (italicToggle && typeof parsed.italic === 'boolean') italicToggle.checked = parsed.italic;
    } catch (err) { }
  }

  // Apply effective config.json settings to the UI without writing back.
  // Returns true when a valid theme was applied.
  function applyConfigToUI(config) {
    if (!config || typeof config !== 'object') return false;
    let appliedTheme = false;
    const themeClass = ({ light: 'theme-light', dark: 'theme-dark', amoled: 'theme-amoled' })[config.theme];
    if (themeClass) {
      setTheme(themeClass, false);
      appliedTheme = true;
    }
    if (Number.isFinite(Number(config.font_size)) && fontSizeInput) {
      fontSizeInput.value = String(Math.min(72, Math.max(8, parseInt(config.font_size, 10))));
    }
    if (typeof config.bold === 'boolean' && boldToggle) boldToggle.checked = config.bold;
    applyMonacoFontSettings();
    return appliedTheme;
  }

  const syntaxTokenRules = {
    default: [''],
    comment: ['comment'],
    keyword: ['keyword'],
    string: ['string'],
    number: ['number'],
    variable: ['identifier', 'variable'],
    parameter: ['parameter', 'variable.parameter'],
    function: ['function', 'support.function', 'entity.name.function', 'meta.function-call'],
    type: ['type', 'type.identifier', 'support.type', 'entity.name.type', 'entity.name.class', 'entity.name.interface'],
    constant: ['constant', 'constant.language', 'support.constant', 'variable.language'],
    operator: ['operator'],
    punctuation: ['delimiter', 'delimiter.bracket', 'punctuation'],
    regex: ['regexp'],
    property: ['property', 'member', 'variable.other.property', 'entity.name.property'],
    namespace: ['namespace', 'module', 'entity.name.namespace'],
    decorator: ['annotation', 'decorator', 'meta.annotation'],
    tag: ['tag', 'entity.name.tag'],
    attribute: ['attribute.name', 'attribute.value'],
    invalid: ['invalid', 'invalid.illegal', 'invalid.deprecated'],
  };
  let appliedSyntaxColors = null;
  let monacoThemeVersion = 0;

  const sidebar = el('sidebar');
  const notesToggleBtn = el('notesToggleBtn');
  const logoBtn = el('logoBtn');
  const actionNewFileBtn = el('actionNewFileBtn');
  const actionNewFolderBtn = el('actionNewFolderBtn');

  const GITHUB_REPO_URL = 'https://github.com/akashdeepmaity4/BoronCode/blob/main';

  function normalizePath(p) { return p ? p.replace(/\\/g, '/') : null; }

  function renderFileTabs() {
    if (!fileTabs) return;
    fileTabs.replaceChildren();
    openDocuments.forEach((documentState) => {
      const tab = document.createElement('div');
      tab.className = 'editor-tab' + (documentState === activeFile ? ' active' : '');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', documentState === activeFile ? 'true' : 'false');
      tab.tabIndex = documentState === activeFile ? 0 : -1;
      tab.title = documentState.path || documentState.name;
      if (documentState === activeFile && activeFileDeleted) {
        tab.title = 'This file was deleted outside the editor. Save will recreate it.';
      }

      const label = document.createElement('span');
      label.className = 'editor-tab-label';
      label.textContent = documentState.name;
      tab.appendChild(label);

      if (documentState.dirty) {
        const dirtyMark = document.createElement('span');
        dirtyMark.className = 'editor-tab-dirty';
        dirtyMark.setAttribute('aria-label', 'Unsaved changes');
        tab.appendChild(dirtyMark);
      }

      const close = document.createElement('button');
      close.className = 'editor-tab-close';
      close.type = 'button';
      close.textContent = '×';
      close.title = 'Close ' + documentState.name;
      close.setAttribute('aria-label', 'Close ' + documentState.name);
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        closeFileTab(documentState.id);
      });
      tab.appendChild(close);

      tab.addEventListener('click', () => switchToFileDocument(documentState));
      tab.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          switchToFileDocument(documentState);
        }
      });
      fileTabs.appendChild(tab);
    });
  }

  function persistActiveEditorState() {
    if (!activeFile || !activeFile.id) return;
    activeFile.content = getEditorContent();
    if (monacoEditor && isMonacoReady) activeFile.viewState = monacoEditor.saveViewState();
  }

  function flushPendingAutoSave() {
    if (!autoSaveTimeout) return;
    clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
    if (activeFile.dirty && (activeFile.path || activeFile.handle)) {
      saveCurrentFile(true, activeFile);
    }
  }

  function restoreDocumentViewState(documentState) {
    if (documentState.viewState && monacoEditor && isMonacoReady) {
      monacoEditor.restoreViewState(documentState.viewState);
    }
  }

  function switchToFileDocument(documentState, shouldFocus = true) {
    if (!documentState || documentState === activeFile) return;
    persistActiveEditorState();
    flushPendingAutoSave();
    activeFile = documentState;
    activeFileDeleted = Boolean(documentState.deleted);
    setEditorContent(documentState.content, documentState.name);
    restoreDocumentViewState(documentState);
    renderFileTabs();
    if (shouldFocus) focusEditor();
  }

  function openFileDocument(path, handle, label, parentHandle, content, shouldFocus = true) {
    const existing = openDocuments.find((documentState) => {
      if (path && documentState.path) return pathCompareKey(path) === pathCompareKey(documentState.path);
      return Boolean(handle && documentState.handle === handle);
    });
    if (existing) {
      switchToFileDocument(existing, shouldFocus);
      return existing;
    }
    persistActiveEditorState();
    flushPendingAutoSave();
    const documentState = {
      id: 'open-document-' + Date.now() + '-' + Math.random().toString(36).slice(2),
      path: path || null,
      handle: handle || null,
      handleParent: parentHandle || null,
      name: label || 'untitled.txt',
      ext: extOf(label || 'untitled.txt'),
      dirty: false,
      deleted: false,
      content: content || '',
      viewState: null,
      revision: 0,
    };
    openDocuments.push(documentState);
    activeFile = documentState;
    activeFileDeleted = false;
    setEditorContent(documentState.content, documentState.name);
    renderFileTabs();
    if (shouldFocus) focusEditor();
    return documentState;
  }

  function setActiveDocument(path, handle, label, parentHandle = null) {
    if (autoSaveTimeout) clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
    activeFile.path = path || null;
    activeFile.handle = handle || null;
    activeFile.handleParent = parentHandle || null;
    if (label) {
      activeFile.name = label;
      activeFile.ext = extOf(label);
    }
    activeFile.content = getEditorContent();
    activeFile.dirty = false;
    activeFile.deleted = false;
    activeFileDeleted = false;
    if (!activeFile.id && activeFile.name !== 'No file open') {
      activeFile.id = 'open-document-' + Date.now() + '-' + Math.random().toString(36).slice(2);
      activeFile.content = getEditorContent();
      openDocuments.push(activeFile);
    }
    renderFileTabs();
  }

  function showTabClosePrompt(documentState) {
    if (!tabCloseDialog || !tabCloseDialogMessage) return Promise.resolve('cancel');
    tabCloseDialogMessage.textContent = `Do you want to save the changes you made to "${documentState.name}"?`;
    tabCloseDialog.classList.remove('hidden');
    return new Promise((resolve) => {
      const finish = (choice) => {
        tabCloseDialog.classList.add('hidden');
        tabCloseDialog.removeEventListener('click', onClick);
        document.removeEventListener('keydown', onKeyDown, true);
        resolve(choice);
      };
      const onClick = (event) => {
        const choice = event.target.closest('[data-tab-choice]');
        if (choice) finish(choice.dataset.tabChoice);
        else if (event.target === tabCloseDialog) finish('cancel');
      };
      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          finish('cancel');
        }
      };
      tabCloseDialog.addEventListener('click', onClick);
      document.addEventListener('keydown', onKeyDown, true);
      const saveButton = tabCloseDialog.querySelector('[data-tab-choice="save"]');
      if (saveButton) saveButton.focus();
    });
  }

  async function closeFileTab(documentId) {
    const documentState = openDocuments.find(item => item.id === documentId);
    if (!documentState) return;
    if (documentState.dirty) {
      const choice = await showTabClosePrompt(documentState);
      if (choice === 'cancel') return;
      if (choice === 'save') {
        if (activeFile !== documentState) switchToFileDocument(documentState);
        await saveCurrentFile(false, documentState);
        if (documentState.dirty) return;
      }
    }

    const index = openDocuments.indexOf(documentState);
    if (activeFile === documentState && autoSaveTimeout) {
      clearTimeout(autoSaveTimeout);
      autoSaveTimeout = null;
    }
    openDocuments.splice(index, 1);
    if (activeFile === documentState) {
      const next = openDocuments[Math.min(index, openDocuments.length - 1)];
      if (next) {
        activeFile = {
          id: null, path: null, handle: null, handleParent: null,
          name: 'No file open', ext: 'txt', dirty: false, deleted: false, content: '', viewState: null,
        };
        switchToFileDocument(next);
      } else {
        activeFile = {
          id: null, path: null, handle: null, handleParent: null,
          name: 'No file open', ext: 'txt', dirty: false, deleted: false, content: '', viewState: null,
        };
        setEditorContent('', 'No file open');
        renderFileTabs();
      }
    } else {
      renderFileTabs();
    }
  }

  function triggerAutoSave() {
    if (autoSaveTimeout) clearTimeout(autoSaveTimeout);
    if (!activeFile.path && !activeFile.handle) return;
    const documentState = activeFile;
    autoSaveTimeout = setTimeout(() => {
      if (activeFile === documentState) autoSaveTimeout = null;
      saveCurrentFile(true, documentState);
    }, 1000);
  }

  function downloadText(content, filename) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function extOf(name) {
    if (!name) return 'py';
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i + 1).toLowerCase() : 'py';
  }

  async function handleJsonResponse(res) {
    const ct = res ? res.headers.get('content-type') || '' : '';
    if (ct.includes('application/json')) {
      try { return await res.json(); }
      catch (e) { return { status: 'error', message: 'Invalid JSON response from server.' }; }
    }
    const text = res ? await res.text() : '';
    return { status: 'error', message: `Server returned non-JSON (HTTP ${res ? res.status : 'unknown'}): ${text.slice(0, 120)}` };
  }

  function sanitizeInput(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;').replace(/`/g, '&#x60;').trim();
  }

  function routeUIAction(action) {
    if (!action) return;
    switch (action) {
      case 'new-file': handleNewFileShortcut(); break;
      case 'new-folder': newFolderAction(); break;
      case 'open-file': openFilePicker(); break;
      case 'open-folder': openFolderPicker(); break;
      case 'save': saveCurrentFile(); break;
      case 'save-as': triggerSaveAsFile(); break;
      case 'save-copy-as': triggerSaveCopyAsFile(); break;
      case 'run-file': runCurrentFile(); break;
      case 'toggle-line-numbers': toggleLineNumbers(); break;
      case 'toggle-preview': toggleMarkdownPreview(); break;
      case 'print-window': window.print(); break;
      case 'close-window': freshWindow(); break;
      case 'exit-app':
        if (window.pywebview && window.pywebview.api && window.pywebview.api.close) window.pywebview.api.close();
        else window.close();
        break;
      case 'undo': document.execCommand('undo'); break;
      case 'redo': document.execCommand('redo'); break;
      case 'cut': document.execCommand('cut'); break;
      case 'copy': document.execCommand('copy'); break;
      case 'paste': document.execCommand('paste'); break;
      case 'select-all':
        if (monacoEditor && isMonacoReady) {
          const model = monacoEditor.getModel();
          if (model) monacoEditor.setSelection(model.getFullModelRange());
        } else if (isFallbackReady && fallbackEditor) fallbackEditor.selectAll();
        break;
    }
  }

  let toastTimer = null;
  function showStatus(message, kind) {
    let toast = el('vc-status-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'vc-status-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.background = kind === 'error' ? 'var(--danger)'
      : kind === 'warn' ? 'var(--warn)' : 'var(--success)';
    toast.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.opacity = '0'; }, 2800);
  }

  function flashSaveBtn() {
    if (!saveFileBtn) return;
    const orig = saveFileBtn.style.backgroundColor;
    saveFileBtn.style.backgroundColor = 'var(--success)';
    setTimeout(() => { saveFileBtn.style.backgroundColor = orig; }, 600);
  }

  function getMonacoLanguage(ext) {
    const map = {
      js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
      py: 'python', pyw: 'python', html: 'html', htm: 'html', css: 'css',
      scss: 'scss', less: 'less', json: 'json', md: 'markdown', markdown: 'markdown',
      c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', java: 'java',
      sh: 'shell', bash: 'shell', zsh: 'shell', yml: 'yaml', yaml: 'yaml',
      xml: 'xml', sql: 'sql', php: 'php', rb: 'ruby', go: 'go', rs: 'rust',
      cs: 'csharp', bat: 'bat', ps1: 'powershell', ini: 'ini',
      dockerfile: 'dockerfile', txt: 'plaintext', coffee: 'coffeescript',
      ftl: 'freemarker2', dax: 'msdax', mm: 'objective-c', pas: 'pascal',
      rest: 'restructuredtext', sol: 'solidity', vb: 'vb', wgsl: 'wgsl'
    };
    const extension = (ext || '').toLowerCase().replace(/^\./, '');
    const directMonacoIds = new Set([
      'abap', 'apex', 'azcli', 'bat', 'bicep', 'cameligo', 'clojure', 'coffeescript', 'cpp', 'csharp',
      'csp', 'css', 'cypher', 'dart', 'dockerfile', 'ecl', 'elixir', 'flow9', 'fsharp', 'freemarker2',
      'go', 'graphql', 'handlebars', 'hcl', 'html', 'ini', 'java', 'javascript', 'julia', 'kotlin',
      'less', 'lexon', 'lua', 'liquid', 'm3', 'markdown', 'mdx', 'mips', 'msdax', 'mysql',
      'objective-c', 'pascal', 'pascaligo', 'perl', 'pgsql', 'php', 'pla', 'postiats', 'powerquery',
      'powershell', 'protobuf', 'pug', 'python', 'qsharp', 'r', 'razor', 'redis', 'redshift',
      'restructuredtext', 'ruby', 'rust', 'sb', 'scala', 'scheme', 'scss', 'shell', 'solidity',
      'sophia', 'sparql', 'sql', 'st', 'swift', 'systemverilog', 'tcl', 'twig', 'typescript', 'vb',
      'wgsl', 'xml', 'yaml', 'json', 'plaintext', 'c'
    ]);
    return map[extension] || (directMonacoIds.has(extension) ? extension : 'plaintext');
  }

  const MONACO_VERSION = '0.45.0';
  const MONACO_CDNS = [
    'https://cdn.jsdelivr.net/npm/monaco-editor@' + MONACO_VERSION + '/min/vs',
    'https://unpkg.com/monaco-editor@' + MONACO_VERSION + '/min/vs',
    'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/' + MONACO_VERSION + '/min/vs'
  ];

  let monacoVsPath = (window.__monacoVsPath) || MONACO_CDNS[0];

  window.MonacoEnvironment = {
    getWorkerUrl: function () {
      const workerProbe = monacoVsPath + '/base/worker/workerMain.js';
      const shim =
        "self.MonacoEnvironment={baseUrl:'" + monacoVsPath + "'};" +
        "importScripts('" + workerProbe + "');";
      const blob = new Blob([shim], { type: 'application/javascript' });
      return URL.createObjectURL(blob);
    }
  };

  function initMonaco() {
    const loaderReady = () => typeof window.require !== 'undefined' && !!window.require.config;
    const beginMonaco = () => { if (loaderReady()) startMonaco(); };
    window.addEventListener('monaco-loader-ready', beginMonaco);
    window.addEventListener('monaco-loader-failed', () => {
      window.__monacoLoadState = 'failed';
      activateFallbackEditor('All Monaco loader CDNs failed.');
    });
    if (loaderReady()) startMonaco();
    else if (window.__monacoLoadState === 'failed') activateFallbackEditor('All Monaco loader CDNs failed.');
  }

  function startMonaco() {
    if (isMonacoReady || fallbackStarted || !window.require || !window.require.config) return;
    const paths = [monacoVsPath, ...MONACO_CDNS.filter(path => path !== monacoVsPath)];
    let attemptIndex = 0;
    const loadFromNextPath = () => {
      if (fallbackStarted || isMonacoReady) return;
      if (attemptIndex >= paths.length) {
        window.__monacoLoadState = 'failed';
        activateFallbackEditor('Monaco editor resources failed on all configured CDNs.');
        return;
      }
      monacoVsPath = paths[attemptIndex++];
      try {
        require.config({ paths: { vs: monacoVsPath }, waitSeconds: 12 });
        require(['vs/editor/editor.main'], function () {
          if (fallbackStarted || !monacoContainer) return;
          try {
            const language = getMonacoLanguage(activeFile.ext);
            const isLight = document.body.classList.contains('theme-light');
            monacoEditor = monaco.editor.create(monacoContainer, {
              value: editorTextCache,
              language,
              theme: isLight ? 'vs' : 'vs-dark',
              automaticLayout: true,
              fontSize: getFontSettingsFromControls().fontSize,
              fontWeight: boldToggle && boldToggle.checked ? 'bold' : 'normal',
              fontStyle: italicToggle && italicToggle.checked ? 'italic' : 'normal',
              minimap: { enabled: true },
              scrollBeyondLastLine: true,
              renderWhitespace: 'selection',
              lineNumbers: 'on',
              wordWrap: 'on',
              wrappingIndent: 'same',
              tabSize: 4,
              insertSpaces: true,
              fontFamily: "'Consolas', 'Courier New', monospace"
            });
            isMonacoReady = true;
            window.__monacoLoadState = 'ready';
            applyMonacoSyntaxTheme();
            console.log('Monaco editor ready.');
            monacoEditor.onDidChangeModelContent(() => {
              if (isApplyingEditorContent) return;
              editorTextCache = monacoEditor.getValue();
              activeFile.content = editorTextCache;
              activeFile.revision += 1;
              markActiveFileDirty();
              triggerAutoSave();
            });
            monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveCurrentFile());
            monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => triggerSaveAsFile());
            monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyN, () => freshWindow());
            monacoEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO, () => openFilePicker());
          } catch (err) {
            console.error('BoronCode: Monaco editor initialization failed:', err);
            if (monacoEditor) monacoEditor.dispose();
            monacoEditor = null;
            isMonacoReady = false;
            loadFromNextPath();
          }
        }, function (err) {
          console.error('BoronCode: Monaco failed from ' + monacoVsPath + ':', err);
          loadFromNextPath();
        });
      } catch (err) {
        console.error('BoronCode: Monaco request failed from ' + monacoVsPath + ':', err);
        loadFromNextPath();
      }
    };
    loadFromNextPath();
  }

  async function activateFallbackEditor(reason) {
    if (isMonacoReady || fallbackStarted || !monacoContainer) return;
    fallbackStarted = true;
    console.warn('BoronCode: activating offline editor:', reason);
    try {
      const urls = window.__fallbackAssetUrls || {};
      if (!urls.component || !urls.codejar || !urls.prism || !urls.prismLanguageMap) {
        throw new Error('Offline editor asset paths are missing.');
      }
      const fallbackModule = await import(urls.component);
      isApplyingEditorContent = true;
      fallbackEditor = await fallbackModule.createFallbackEditor(monacoContainer, {
        codejarUrl: urls.codejar,
        prismUrl: urls.prism,
        languageMapUrl: urls.prismLanguageMap,
        languageId: getMonacoLanguage(activeFile.ext),
        initialValue: editorTextCache,
        onUpdate: (code) => {
          if (isApplyingEditorContent) return;
          editorTextCache = code;
          activeFile.content = editorTextCache;
          activeFile.revision += 1;
          markActiveFileDirty();
          triggerAutoSave();
        }
      });
      isFallbackReady = true;
      isApplyingEditorContent = false;
      applyFallbackEditorOptions();
      showStatus(fallbackEditor.isHighlighted
        ? 'Monaco is unavailable; using the offline syntax editor.'
        : 'Monaco is unavailable; using plain text editing.');
    } catch (err) {
      isApplyingEditorContent = false;
      console.error('BoronCode: offline CodeJar/Prism editor failed to initialize:', err);
      showStatus('Offline editor could not initialize.', 'error');
    }
  }

  function applyFallbackEditorOptions() {
    if (!fallbackEditor) return;
    const size = parseInt(fontSizeInput ? fontSizeInput.value : '14', 10);
    const options = {
      fontSize: size >= 8 && size <= 72 ? size : 14,
      fontWeight: boldToggle && boldToggle.checked ? 'bold' : 'normal',
    };
    options.fontStyle = italicToggle && italicToggle.checked ? 'italic' : 'normal';
    fallbackEditor.setOptions(options);
  }

  function setEditorContent(content, name) {
    activeFile.name = name || activeFile.name;
    activeFile.ext = extOf(activeFile.name);
    editorTextCache = content || '';
    activeFile.content = editorTextCache;
    if (monacoEditor && isMonacoReady) {
      isApplyingEditorContent = true;
      monacoEditor.setValue(editorTextCache);
      isApplyingEditorContent = false;
      const model = monacoEditor.getModel();
      if (model) monaco.editor.setModelLanguage(model, getMonacoLanguage(activeFile.ext));
    } else if (isFallbackReady && fallbackEditor) {
      isApplyingEditorContent = true;
      fallbackEditor.setLanguage(getMonacoLanguage(activeFile.ext));
      fallbackEditor.setValue(editorTextCache);
      isApplyingEditorContent = false;
    }
  }

  function markActiveFileDirty() {
    if (activeFile.dirty) return;
    activeFile.dirty = true;
    renderFileTabs();
  }

  function getEditorContent() {
    if (monacoEditor && isMonacoReady) return monacoEditor.getValue();
    if (isFallbackReady && fallbackEditor) return fallbackEditor.getValue();
    return editorTextCache;
  }

  function focusEditor() {
    if (monacoEditor && isMonacoReady) monacoEditor.focus();
    else if (isFallbackReady && fallbackEditor) fallbackEditor.focus();
  }

  // Apply config.json before the editor is created so theme, highlight, and
  // font settings apply to the initial editor instance; localStorage is only
  // a fallback when config.json is unavailable (e.g. plain file:// preview).
  const bootConfig = window.__BORON_CONFIG__ || null;
  populateConfigForm(bootConfig, window.__BORON_CONFIG_PATH__);
  restoreThemePreference();
  restoreSyntaxColorsPreference();
  restoreFontSettingsPreference();
  restoreSidebarWidth();
  const hadSavedTheme = applyConfigToUI(bootConfig) || Boolean(document.body.classList.contains('theme-light')
    || document.body.classList.contains('theme-dark') || document.body.classList.contains('theme-amoled'));
  if (!hadSavedTheme || !appliedSyntaxColors) syncSyntaxColorInputsFromCss();
  initSidebarResize();
  initMonaco();

  function handleNewFileShortcut() {
    if (isProjectOpen()) newFileAction();
  }

  function isProjectOpen() {
    return Boolean(currentTreeData && (currentRootPath || currentRootDir));
  }

  function nextFolderName(childrenObj, base = 'untitled') {
    const existing = new Set(Object.keys(childrenObj || {}).map(name => name.toLowerCase()));
    if (!existing.has(base)) return base;
    let index = 2;
    while (existing.has(`${base}(${index})`)) index += 1;
    return `${base}(${index})`;
  }

  function nextFileName(childrenObj, base = 'untitled.txt') {
    const existing = new Set(Object.keys(childrenObj || {}).map(name => name.toLowerCase()));
    if (!existing.has(base)) return base;
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const extension = dot > 0 ? base.slice(dot) : '';
    let index = 2;
    while (existing.has(`${stem}(${index})${extension}`)) index += 1;
    return `${stem}(${index})${extension}`;
  }

  function updateFolderSelection() {
    if (!treeView) return;
    treeView.querySelectorAll('.tree-folder.selected-folder').forEach(node => {
      node.classList.remove('selected-folder');
    });
    if (!selectedFolderRel) return;
    const entry = treePathIndex.get(pathCompareKey(selectedFolderRel));
    if (entry && entry.buttonEl) entry.buttonEl.classList.add('selected-folder');
  }

  function updateExplorerSelection() {
    if (!treeView) return;
    treeView.querySelectorAll('.tree-file.selected-item, .tree-folder.selected-item').forEach(node => {
      node.classList.remove('selected-item');
    });
    if (!selectedTreeRel) return;
    const entry = treePathIndex.get(pathCompareKey(selectedTreeRel));
    if (entry && entry.buttonEl) entry.buttonEl.classList.add('selected-item');
  }

  function closeExplorerContextMenu() {
    if (explorerContextMenu) explorerContextMenu.classList.add('hidden');
  }

  function showExplorerContextMenu(entry, event) {
    if (!explorerContextMenu || !entry || isHiddenExplorerItem(entry.name, entry.node)) return;
    selectedTreeRel = entry.relPath;
    selectedFolderRel = entry.isDir ? entry.relPath : null;
    updateFolderSelection();
    updateExplorerSelection();
    if (entry.buttonEl) entry.buttonEl.focus();
    explorerContextMenu.classList.remove('hidden');
    const bounds = explorerContextMenu.getBoundingClientRect();
    explorerContextMenu.style.left = Math.max(4, Math.min(event.clientX, window.innerWidth - bounds.width - 4)) + 'px';
    explorerContextMenu.style.top = Math.max(4, Math.min(event.clientY, window.innerHeight - bounds.height - 4)) + 'px';
  }

  function beginInlineRename(entry) {
    if (!entry || !entry.buttonEl) return;
    if (isHiddenExplorerItem(entry.name, entry.node)) return;
    closeExplorerContextMenu();
    const button = entry.buttonEl;
    const label = button.querySelector('.tree-label');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tree-rename-input';
    input.value = entry.name;
    input.setAttribute('aria-label', 'Rename ' + entry.name);
    input.style.width = Math.max(100, Math.min(260, entry.name.length * 8 + 24)) + 'px';
    if (label) label.style.display = 'none';
    button.appendChild(input);
    input.focus();
    input.select();

    let finishing = false;
    const finish = async (commit) => {
      if (finishing) return;
      if (!commit) {
        finishing = true;
        input.remove();
        if (label) label.style.display = '';
        button.focus();
        return;
      }
      const name = input.value.trim();
      if (!name || name.toLowerCase() === entry.name.toLowerCase()) {
        finishing = true;
        input.remove();
        if (label) label.style.display = '';
        button.focus();
        return;
      }
      finishing = true;
      const success = await renameTreeEntry(entry, name);
      if (success) {
        input.remove();
        if (label) label.style.display = '';
        button.focus();
      } else {
        finishing = false;
        input.focus();
        input.select();
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('mousedown', event => event.stopPropagation());
    input.addEventListener('blur', () => finish(true));
  }

  async function renameTreeEntry(entry, newName) {
    if (!entry || !newName || /[\\/]/.test(newName) || newName === '.' || newName === '..'
      || isHiddenExplorerItem(newName, null)) {
      showStatus('The new name is invalid.', 'error');
      return false;
    }
    const newRel = entry.parentRel ? entry.parentRel + '/' + newName : newName;
    const collision = Array.from(treePathIndex.values()).find(candidate =>
      candidate !== entry && candidate.parentRel === entry.parentRel
      && candidate.name.toLowerCase() === newName.toLowerCase());
    if (collision) {
      showStatus('An item with that name already exists.', 'error');
      return false;
    }
    const oldRel = entry.relPath;
    const oldAbs = entry.node && entry.node.desktopPath
      ? entry.node.desktopPath : absoluteForRel(oldRel);
    const newAbs = currentRootPath ? absoluteForRel(newRel) : null;
    const api = window.pywebview && window.pywebview.api;
    try {
      if (api && typeof api.move_path === 'function' && oldAbs && newAbs) {
        const result = await api.move_path(oldAbs, newAbs);
        if (!result || result.status !== 'success') throw new Error((result && result.message) || 'Rename failed.');
        applyRenamedTreeNode({
          path: newRel, oldPath: oldRel, oldAbsolutePath: oldAbs,
          absolutePath: result.destination || newAbs, isDir: entry.isDir,
        });
      } else if (entry.node && entry.node.handle) {
        const destinationHandle = destinationHandleFor(entry.parentRel);
        if (!destinationHandle || typeof entry.node.handle.move !== 'function') {
          throw new Error('Rename is unavailable for this folder provider.');
        }
        await entry.node.handle.move(destinationHandle, newName);
        entry.node.parentHandle = destinationHandle;
        applyRenamedTreeNode({ path: newRel, oldPath: oldRel, isDir: entry.isDir });
      } else if (currentTreeProvider === 'server') {
        const response = await fetch('/move-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: oldRel, destination: newRel }),
        });
        const result = await handleJsonResponse(response);
        if (!result || result.status !== 'success') throw new Error((result && result.message) || 'Rename failed.');
        applyRenamedTreeNode({ path: newRel, oldPath: oldRel, isDir: entry.isDir });
      } else {
        throw new Error('Rename is unavailable for this project.');
      }
      showStatus('Renamed to ' + newName, 'success');
      return true;
    } catch (err) {
      showStatus('Rename failed: ' + err.message, 'error');
      return false;
    }
  }

  function documentPathRelativeToProject(documentState) {
    if (!documentState.path) return null;
    const path = cleanRelPath(documentState.path);
    const root = cleanRelPath(currentRootPath || currentRootDir || '');
    if (root && pathCompareKey(path).startsWith(pathCompareKey(root) + '/')) {
      return path.slice(root.length + 1);
    }
    if (/^[A-Za-z]:\//.test(path) || path.startsWith('/')) return null;
    return path;
  }

  function markDocumentsDeleted(relPath, absolutePath) {
    const affectedTreeNodes = [];
    treePathIndex.forEach(entry => {
      if (entry.relPath === relPath || entry.relPath.startsWith(relPath + '/')) affectedTreeNodes.push(entry.node);
    });
    openDocuments.forEach(documentState => {
      const documentRel = documentPathRelativeToProject(documentState);
      const byPath = (documentRel && (pathCompareKey(documentRel) === pathCompareKey(relPath)
        || pathCompareKey(documentRel).startsWith(pathCompareKey(relPath) + '/')))
        || (absolutePath && documentState.path && (pathCompareKey(documentState.path) === pathCompareKey(absolutePath)
          || pathCompareKey(documentState.path).startsWith(pathCompareKey(absolutePath) + '/')));
      const byHandle = documentState.handle && affectedTreeNodes.some(node =>
        node && (node.fileHandle === documentState.handle || node.handle === documentState.handle));
      if (byPath || byHandle) {
        documentState.deleted = true;
        documentState.dirty = true;
        if (documentState === activeFile) activeFileDeleted = true;
      }
    });
    renderFileTabs();
  }

  async function deleteTreeEntry(entry) {
    if (!entry) return;
    if (isHiddenExplorerItem(entry.name, entry.node)) return;
    const relPath = entry.relPath;
    const absolutePath = entry.node && entry.node.desktopPath
      ? entry.node.desktopPath : absoluteForRel(relPath);
    const api = window.pywebview && window.pywebview.api;
    const canMoveToTrash = Boolean((api && typeof api.delete_path === 'function' && absolutePath)
      || currentTreeProvider === 'server');
    if (!canMoveToTrash) {
      showStatus('Moving items from this browser-picked folder to the OS Recycle Bin/Trash is unavailable.', 'warn');
      return;
    }
    const description = entry.isDir ? 'the folder and all of its contents' : 'the file';
    if (!window.confirm(`Move ${description} "${entry.name}" to the Recycle Bin/Trash?`)) return;
    try {
      if (api && typeof api.delete_path === 'function' && absolutePath) {
        const result = await api.delete_path(absolutePath);
        if (!result || result.status !== 'success') throw new Error((result && result.message) || 'Delete failed.');
      } else if (currentTreeProvider === 'server') {
        const response = await fetch('/delete-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: relPath }),
        });
        const result = await handleJsonResponse(response);
        if (!result || result.status !== 'success') throw new Error((result && result.message) || 'Delete failed.');
      } else throw new Error('Delete is unavailable for this folder provider.');
      markDocumentsDeleted(relPath, absolutePath);
      removeDeletedTreeNode({ path: relPath, absolutePath, isDir: entry.isDir });
      showStatus('Moved to Recycle Bin/Trash: ' + entry.name, 'success');
    } catch (err) {
      showStatus('Delete failed: ' + err.message, 'error');
    }
  }

  function retargetSelectedFolder(oldRel, newRel) {
    if (selectedTreeRel) {
      if (pathCompareKey(selectedTreeRel) === pathCompareKey(oldRel)) selectedTreeRel = newRel;
      else if (selectedTreeRel.startsWith(oldRel + '/')) {
        selectedTreeRel = newRel + selectedTreeRel.slice(oldRel.length);
      }
    }
    if (!selectedFolderRel) return;
    if (pathCompareKey(selectedFolderRel) === pathCompareKey(oldRel)) selectedFolderRel = newRel;
    else if (selectedFolderRel.startsWith(oldRel + '/')) {
      selectedFolderRel = newRel + selectedFolderRel.slice(oldRel.length);
    }
  }

  function absoluteForRel(relPath) {
    if (!currentRootPath) return null;
    return currentRootPath.replace(/\/+$/, '') + (relPath ? '/' + relPath : '');
  }

  async function newFolderAction() {
    if (!isProjectOpen()) {
      await createProjectFolderFromPicker();
      return;
    }
    const targetRel = selectedFolderRel || '';
    const targetEntry = targetRel ? treePathIndex.get(pathCompareKey(targetRel)) : null;
    const parentChildren = targetEntry && targetEntry.node ? targetEntry.node.children : currentTreeData;
    await createFolderInProject(targetRel, nextFolderName(parentChildren));
  }

  async function createFolderInProject(targetRel, name) {
    const rel = targetRel ? targetRel + '/' + name : name;
    const targetAbs = absoluteForRel(targetRel);
    const api = window.pywebview && window.pywebview.api;
    try {
      if (api && typeof api.create_folder === 'function' && targetAbs) {
        const result = await api.create_folder(targetAbs, name);
        if (!result || result.status !== 'success') {
          throw new Error((result && result.message) || 'Folder creation failed.');
        }
        insertCreatedTreeNode({ path: rel, absolutePath: result.path, isDir: true });
        showStatus('Folder created: ' + result.path, 'success');
        return;
      }
      if (currentRootHandle) {
        const destHandle = destinationHandleFor(targetRel);
        if (!destHandle || typeof destHandle.getDirectoryHandle !== 'function') {
          throw new Error('Destination folder is unavailable.');
        }
        const directoryHandle = await destHandle.getDirectoryHandle(name, { create: true });
        insertCreatedTreeNode({ path: rel, isDir: true, directoryHandle, parentHandle: destHandle });
        showStatus('Folder created: ' + rel, 'success');
        return;
      }
      const response = await fetch('/create-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, targetDir: targetRel || currentRootDir || '.' }),
      });
      const data = await handleJsonResponse(response);
      if (data.status !== 'success') throw new Error(data.message || 'Folder creation failed.');
      insertCreatedTreeNode({ path: rel, absolutePath: data.path, isDir: true });
      showStatus('Folder created: ' + data.path, 'success');
    } catch (err) {
      showStatus('Folder creation failed: ' + err.message, 'error');
    }
  }

  async function createProjectFolderFromPicker() {
    const api = window.pywebview && window.pywebview.api;
    try {
      if (api && typeof api.open_folder_dialog === 'function' && typeof api.create_folder === 'function') {
        const picked = await api.open_folder_dialog();
        if (!picked) return;
        const name = nextFolderName(buildDesktopTree(picked.tree));
        const created = await api.create_folder(picked.path, name);
        if (!created || created.status !== 'success') {
          throw new Error((created && created.message) || 'Folder creation failed.');
        }
        currentRootDir = created.name || name;
        currentRootPath = created.path || null;
        currentTreeProvider = 'desktop';
        currentRootHandle = null;
        selectedFolderRel = null;
        renderTree(currentRootDir, buildDesktopTree(created.tree));
        if (currentRootPath) {
          await persistStoragePath(currentRootPath);
          watchWorkspaceAt(currentRootPath);
        }
        showStatus('Project root created: ' + (currentRootPath || currentRootDir), 'success');
        return;
      }
      if (typeof window.showDirectoryPicker === 'function') {
        const parent = await window.showDirectoryPicker({ mode: 'readwrite' });
        const name = nextFolderName(await buildHandleTree(parent));
        const created = await parent.getDirectoryHandle(name, { create: true });
        currentRootDir = created.name;
        currentRootPath = '';
        currentTreeProvider = 'handle';
        currentRootHandle = created;
        selectedFolderRel = null;
        renderTree(currentRootDir, await buildHandleTree(created));
        stopWatchingWorkspace();
        showStatus('Project root created for this session only; no absolute path was available, so storage_path was not persisted.', 'warn');
        return;
      }
      if (folderPicker) folderPicker.click();
      showStatus('Folder creation needs a writable folder picker in this browser mode.', 'warn');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      showStatus('Could not create project folder: ' + err.message, 'error');
    }
  }

  function newBlankFile() {
    openFileDocument(null, null, 'untitled.py', null, '');
    showStatus('New blank file (unsaved)');
  }

  async function newFileAction() {
    if (!isProjectOpen()) {
      await createStandaloneTextFile();
      return;
    }

    const targetRel = selectedFolderRel || '';
    const targetEntry = targetRel ? treePathIndex.get(pathCompareKey(targetRel)) : null;
    const parentChildren = targetEntry && targetEntry.node ? targetEntry.node.children : currentTreeData;
    const name = nextFileName(parentChildren);
    const rel = targetRel ? targetRel + '/' + name : name;
    const targetAbs = absoluteForRel(targetRel);
    const api = window.pywebview && window.pywebview.api;

    try {
      if (api && typeof api.create_file === 'function' && targetAbs) {
        const result = await api.create_file(targetAbs, name);
        if (!result || result.status !== 'success') {
          throw new Error((result && result.message) || 'File creation failed.');
        }
        insertCreatedTreeNode({ path: rel, absolutePath: result.path, isDir: false });
        openFileDocument(result.path, null, name, null, '');
      } else if (currentRootHandle) {
        const destHandle = destinationHandleFor(targetRel);
        if (!destHandle || typeof destHandle.getFileHandle !== 'function') {
          throw new Error('Destination folder is unavailable.');
        }
        const fileHandle = await destHandle.getFileHandle(name, { create: true });
        insertCreatedTreeNode({ path: rel, isDir: false, fileHandle, parentHandle: destHandle });
        openFileDocument(null, fileHandle, name, destHandle, '');
      } else {
        throw new Error('File creation is unavailable for this project.');
      }
      showStatus('File created: ' + rel, 'success');
    } catch (err) {
      showStatus('File creation failed: ' + err.message, 'error');
    }
  }

  async function createStandaloneTextFile() {
    const api = window.pywebview && window.pywebview.api;
    try {
      if (api && typeof api.save_file_dialog === 'function' && typeof api.write_file === 'function') {
        const path = await api.save_file_dialog('untitled.txt');
        if (!path) return;
        const result = await api.write_file(path, '');
        if (!result || result.status !== 'success') throw new Error((result && result.message) || 'File creation failed.');
        const name = path.split(/[\\/]/).pop();
        openFileDocument(path, null, name, null, '');
        showStatus('File created: ' + path, 'success');
        return;
      }
      if (typeof window.showSaveFilePicker === 'function') {
        const fileHandle = await window.showSaveFilePicker({ suggestedName: 'untitled.txt' });
        const writable = await fileHandle.createWritable();
        await writable.write('');
        await writable.close();
        openFileDocument(null, fileHandle, fileHandle.name, null, '');
        showStatus('File created: ' + fileHandle.name, 'success');
        return;
      }
      showStatus('A native Save File picker is unavailable in this browser.', 'warn');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      showStatus('Could not create file: ' + err.message, 'error');
    }
  }

  async function freshWindow() {
    const documentIds = openDocuments.map(documentState => documentState.id);
    for (const documentId of documentIds) {
      await closeFileTab(documentId);
      if (openDocuments.some(documentState => documentState.id === documentId)) return;
    }
    if (autoSaveTimeout) clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
    activeFile = {
      id: null, path: null, handle: null, handleParent: null,
      name: 'No file open', ext: 'txt', dirty: false, deleted: false, content: '', viewState: null,
    };
    setEditorContent('', 'No file open');
    renderFileTabs();
    currentRootDir = null;
    currentRootPath = null;
    currentTreeProvider = 'none';
    currentRootHandle = null;
    currentTreeData = null;
    treeRootContainerEl = null;
    treePathIndex = new Map();
    selectedFolderRel = null;
    selectedTreeRel = null;
    closeExplorerContextMenu();
    if (treeView) treeView.replaceChildren();
    updateExplorerFilterEnabled();
    updateFolderSelection();
    updateExplorerSelection();
    stopWatchingWorkspace();
    connectWorkspaceEvents();
    showStatus('Fresh window initialized');
  }

  async function openFilePicker() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_file_dialog) {
      try {
        const result = await window.pywebview.api.open_file_dialog();
        if (!result) return;
        openFileDocument(result.path, null, result.name, null, result.content);
        showStatus('Opened: ' + result.path);
      } catch (err) { showStatus('Could not open file: ' + err, 'error'); }
      return;
    }
    if (typeof window.showOpenFilePicker === 'function') {
      try {
        const [handle] = await window.showOpenFilePicker({ multiple: false });
        if (!handle) return;
        const file = await handle.getFile();
        openFileDocument(null, handle, file.name, null, await file.text());
        showStatus('Opened: ' + file.name);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.error('Native file open failed:', err);
        showStatus('Could not open file: ' + err, 'error');
        return;
      }
    }
    if (filePicker) filePicker.click();
  }

  async function openFolderPicker() {
    if (window.pywebview && window.pywebview.api && window.pywebview.api.open_folder_dialog) {
      try {
        const result = await window.pywebview.api.open_folder_dialog();
        if (!result) return;
        currentRootDir = result.name;
        currentRootPath = result.path || '';
        currentTreeProvider = 'desktop';
        renderTree(result.name, buildDesktopTree(result.tree));
        if (currentRootPath) {
          await persistStoragePath(currentRootPath);
          watchWorkspaceAt(currentRootPath);
        }
        else stopWatchingWorkspace();
      } catch (err) { showStatus('Could not open folder: ' + err, 'error'); }
      return;
    }
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        const directoryHandle = await window.showDirectoryPicker();
        currentRootDir = directoryHandle.name;
        currentRootPath = '';
        currentTreeProvider = 'handle';
        currentRootHandle = directoryHandle;
        renderTree(directoryHandle.name, await buildHandleTree(directoryHandle));
        showStatus('Folder opened for this session only; this browser did not provide an absolute path, so storage_path was not persisted.', 'warn');
        // The browser File System Access API does not expose the folder's
        // absolute path, so the server cannot watch it directly. If this
        // folder is the server workspace itself (same root name), the
        // default server watcher stays on and its workspace-relative
        // paths align with this tree; otherwise stop the watcher rather
        // than applying another workspace's events to this tree.
        if (!isServerWatchRootName(directoryHandle.name)) stopWatchingWorkspace();
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.error('Native folder open failed:', err);
        showStatus('Could not open folder: ' + err, 'error');
      }
      return;
    }
    if (folderPicker) folderPicker.click();
  }

  // Native Windows title bar theming is handled by launcher.py via DWM;
  // this is a no-op in browser mode and on non-Windows platforms.
  function syncNativeTitleBarTheme() {
    const api = window.pywebview && window.pywebview.api;
    if (!api || typeof api.apply_titlebar_theme !== 'function') return;
    const styles = window.getComputedStyle(document.body);
    const bg = styles.getPropertyValue('--bg-header').trim();
    const text = styles.getPropertyValue('--text-main').trim();
    const isDark = !document.body.classList.contains('theme-light');
    try { api.apply_titlebar_theme(bg, text, isDark); } catch (err) { }
  }

  function initNativeTitleBarTheme() {
    syncNativeTitleBarTheme();
    window.addEventListener('pywebviewready', syncNativeTitleBarTheme);
  }

  function setTheme(themeClass, persist = true) {
    const themes = ['theme-light', 'theme-dark', 'theme-amoled'];
    if (!themes.includes(themeClass)) return;
    document.body.classList.remove(...themes);
    document.body.classList.add(themeClass);
    if (themeDropdown) {
      themeDropdown.querySelectorAll('[data-theme]').forEach((item) => {
        item.setAttribute('aria-checked', String(item.dataset.theme === themeClass));
      });
    }
    if (persist) saveThemePreference(themeClass);
    if (!appliedSyntaxColors) syncSyntaxColorInputsFromCss();
    applyMonacoSyntaxTheme();
    syncNativeTitleBarTheme();
  }

  function readSyntaxColorsFromCss() {
    const styles = window.getComputedStyle(document.body);
    return Object.keys(syntaxTokenRules).reduce((colors, key) => {
      const input = syntaxColorInputs.find(item => item.dataset.syntaxColor === key);
      colors[key] = styles.getPropertyValue('--syntax-color-' + key).trim() || (input && input.value) || '#ffffff';
      return colors;
    }, {});
  }

  function syncSyntaxColorInputsFromCss() {
    const colors = readSyntaxColorsFromCss();
    syntaxColorInputs.forEach(input => {
      const color = colors[input.dataset.syntaxColor];
      if (color) input.value = color;
    });
  }

  const monacoColorVars = {
    'editor.background': '--bg-dark',
    'editor.foreground': '--text-main',
    'editorGutter.background': '--bg-dark',
    'editorLineNumber.foreground': '--text-muted',
    'editorLineNumber.activeForeground': '--text-main',
    'editor.lineHighlightBackground': '--bg-hover',
    'editor.selectionBackground': '--editor-selection',
    'editor.inactiveSelectionBackground': '--editor-selection-inactive',
    'editorCursor.foreground': '--text-main',
    'editorIndentGuide.background1': '--border-color',
    'editorWidget.background': '--menu-bg',
    'editorWidget.border': '--menu-border',
    'editorSuggestWidget.background': '--menu-bg',
    'editorSuggestWidget.border': '--menu-border'
  };

  function normalizeMonacoColor(value) {
    const color = String(value || '').trim();
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(color);
    return short ? '#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3] : color;
  }

  function readMonacoColorsFromCss() {
    const styles = window.getComputedStyle(document.body);
    return Object.entries(monacoColorVars).reduce((colors, [key, variable]) => {
      const value = normalizeMonacoColor(styles.getPropertyValue(variable));
      if (value) colors[key] = value;
      return colors;
    }, {});
  }

  function applyMonacoSyntaxTheme() {
    const colors = appliedSyntaxColors || readSyntaxColorsFromCss();
    if (!window.monaco || !isMonacoReady) return;
    const rules = [];
    Object.entries(syntaxTokenRules).forEach(([key, tokenScopes]) => {
      const foreground = normalizeMonacoColor(colors[key]).replace(/^#/, '').toUpperCase();
      tokenScopes.forEach(token => rules.push({ token, foreground }));
    });
    const themeName = 'boron-session-theme-' + (++monacoThemeVersion);
    const isLight = document.body.classList.contains('theme-light');
    monaco.editor.defineTheme(themeName, {
      base: isLight ? 'vs' : 'vs-dark',
      inherit: true,
      rules,
      colors: readMonacoColorsFromCss(),
    });
    monaco.editor.setTheme(themeName);
  }

  function applySyntaxColorVariables(colors) {
    Object.entries(colors).forEach(([key, color]) => {
      document.body.style.setProperty('--syntax-color-' + key, color);
    });
  }

  function toggleLineNumbers() {
    if (monacoEditor && isMonacoReady) {
      const opt = monacoEditor.getOption(monaco.editor.EditorOption.lineNumbers);
      const isOff = opt.renderType === 0;
      const next = isOff ? 'on' : 'off';
      monacoEditor.updateOptions({ lineNumbers: next });
      if (linesStatusText) linesStatusText.textContent = next === 'on' ? 'Hide Line Numbers' : 'Show Line Numbers';
    }
  }

  function toggleMarkdownPreview() {
    if (!['md', 'markdown'].includes(extOf(activeFile.name))) {
      showStatus('Markdown preview is only available for Markdown files.', 'warn');
      return;
    }
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${sanitizeInput(activeFile.name)}</title><style>body{font-family:system-ui;padding:2rem;line-height:1.5;color:#111;background:#fff;}pre{background:#f5f5f5;padding:1rem;border-radius:6px;overflow:auto;}code{background:#f3f3f3;padding:0.1rem 0.3rem;border-radius:4px;}</style></head><body>${(getEditorContent() || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</body></html>`;
    const popup = window.open('', '_blank', 'noopener,noreferrer');
    if (!popup) {
      showStatus('Preview blocked by the browser. Allow popups and try again.', 'warn');
      return;
    }
    popup.document.write(html);
    popup.document.close();
  }

  function runCFileInTerminal() {
    fetch('/run-c-in-terminal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: activeFile.path,
        activePath: activeFile.path || '',
        folderPath: currentRootPath || ''
      })
    })
      .then(handleJsonResponse)
      .then(data => {
        if (data.status !== 'success') showStatus(data.message || 'Could not start terminal.', 'error');
        else showStatus(data.message, 'success');
      })
      .catch(err => showStatus('Run failed: ' + err, 'error'));
  }

  function runCurrentFile() {
    if (!activeFile.path) { showStatus('No saved disk file active to run.', 'warn'); return; }
    if ((activeFile.path || '').toLowerCase().endsWith('.c')) {
      runCFileInTerminal();
      return;
    }
    fetch('/run-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: activeFile.path,
        activePath: activeFile.path || '',
        folderPath: currentRootPath || ''
      })
    })
      .then(handleJsonResponse)
      .then(data => {
        if (data.status === 'interpreter-missing') {
          showStatus(data.message, 'warn');
          return;
        }
        if (data.warning) showStatus(data.warning, 'warn');
        if (data.status === 'error') {
          showStatus('Execution error: ' + data.message, 'error');
          return;
        }
        // Script runs in a real terminal window (no 15s timeout, output stays visible).
        if (data.message) showStatus(data.message, 'success');
        else if (data.stdout || data.stderr) alert(data.stdout || data.stderr);
        else showStatus('Execution completed.', 'success');
      })
      .catch(err => showStatus('Run failed: ' + err, 'error'));
  }

  function launchNativeTerminal() {
    fetch('/launch-native-terminal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activePath: activeFile.path || '',
        folderPath: currentRootPath || ''
      })
    })
      .then(handleJsonResponse)
      .then(data => {
        if (data.status !== 'success') showStatus('Terminal error: ' + data.message, 'error');
        else showStatus(data.message, 'success');
      })
      .catch(err => showStatus('Terminal request failed: ' + err, 'error'));
  }

  if (filePicker) {
    filePicker.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {

        openFileDocument(file.path ? normalizePath(file.path) : null, null, file.name, null, ev.target.result);
        showStatus(activeFile.path ? ('Opened: ' + activeFile.path) : ('Opened: ' + file.name + ' (unsaved — Save As to write to disk)'));
      };
      reader.readAsText(file);
      filePicker.value = '';
    });
  }

  async function saveCurrentFile(isAutoSave = false, documentState = activeFile) {
    const content = documentState === activeFile ? getEditorContent() : documentState.content;
    const savedRevision = documentState.revision || 0;

    if (documentState.path && window.pywebview && window.pywebview.api && window.pywebview.api.write_file) {
      try {
        const result = await window.pywebview.api.write_file(documentState.path, content);
        if (result.status !== 'success') throw new Error(result.message || 'Save failed.');
        if ((documentState.revision || 0) === savedRevision) documentState.dirty = false;
        if (documentState === activeFile) clearActiveFileDeleted();
        renderFileTabs();
        if (!isAutoSave) flashSaveBtn();
        return;
      } catch (err) {
        console.error('Desktop save failed:', err);
        if (!isAutoSave) showStatus('Save failed: ' + err, 'error');
        return;
      }
    }

    if (documentState.handle) {
      try {
        const writable = await documentState.handle.createWritable();
        await writable.write(content);
        await writable.close();
        if ((documentState.revision || 0) === savedRevision) documentState.dirty = false;
        if (documentState === activeFile) clearActiveFileDeleted();
        renderFileTabs();
        if (!isAutoSave) flashSaveBtn();
        return;
      } catch (err) {
        console.error('Save via handle failed:', err);
        if (!documentState.path) {
          if (!isAutoSave) showStatus('Save failed: ' + err, 'error');
          return;
        }
      }
    }

    if (documentState.path) {
      try {
        const res = await fetch('/save-file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: documentState.path, content })
        });
        const data = await handleJsonResponse(res);
        if (data.status === 'success') {
          if (data.path) documentState.path = data.path;
          if ((documentState.revision || 0) === savedRevision) documentState.dirty = false;
          if (documentState === activeFile) clearActiveFileDeleted();
          renderFileTabs();
          if (!isAutoSave) flashSaveBtn();
        } else {
          if (isAutoSave) console.error('Autosave failed:', data.message);
          else showStatus('Save failed: ' + data.message, 'error');
        }
      } catch (err) {
        console.error('Save failed:', err);
        if (!isAutoSave) showStatus('Save failed: ' + err, 'error');
      }
      return;
    }

    if (!isAutoSave && documentState === activeFile) return triggerSaveAsFile();
  }

  async function triggerSaveAsFile() {
    const previousPath = activeFile.path;
    const previousHandle = activeFile.handle;
    const previousParentHandle = activeFile.handleParent;
    const content = getEditorContent();
    const defaultName = (activeFile.name && activeFile.name !== 'No file open')
      ? activeFile.name : 'untitled.' + (activeFile.ext || 'py');

    if (window.pywebview && window.pywebview.api && window.pywebview.api.save_file_dialog) {
      const destination = await window.pywebview.api.save_file_dialog(defaultName);
      if (!destination) return;
      const result = await window.pywebview.api.write_file(destination, content);
      if (result.status !== 'success') {
        showStatus('Save As failed: ' + result.message, 'error');
        return;
      }
      if (previousPath && previousPath !== destination && window.pywebview.api.delete_file) {
        const removed = await window.pywebview.api.delete_file(previousPath);
        if (removed.status !== 'success') console.warn('Saved new file but could not remove old file:', removed.message);
      }
      setActiveDocument(destination, null, destination.split(/[\\/]/).pop());
      flashSaveBtn();
      showStatus('Saved: ' + destination);
      return;
    }
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({ suggestedName: defaultName });
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();
        if (previousHandle && previousHandle !== handle) {
          try {
            if (typeof previousHandle.remove === 'function') await previousHandle.remove();
            else if (previousParentHandle && previousHandle.name) await previousParentHandle.removeEntry(previousHandle.name);
          } catch (removeErr) { console.warn('Saved new file but could not remove old file:', removeErr); }
        } else if (previousPath) {
          try {
            await fetch('/delete-file', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: previousPath })
            });
          } catch (removeErr) { console.warn('Saved new file but could not remove old file:', removeErr); }
        }
        setActiveDocument(null, handle, handle.name || defaultName);
        flashSaveBtn();
        showStatus('Saved: ' + activeFile.name);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.error('Save As picker failed:', err);
        showStatus('Save picker unavailable; using fallback destination.', 'warn');
      }
    }

    let namePrompt = null;
    try { namePrompt = prompt('Save file as:', defaultName); }
    catch (e) { console.error('prompt() threw:', e); }

    if (namePrompt === null) { showStatus('Save As cancelled (prompt blocked or dismissed).', 'warn'); return }
    if (!namePrompt.trim()) return;

    const cleanName = namePrompt.trim().replace(/\\/g, '/');
    if (!cleanName || cleanName.startsWith('/') || /^[A-Za-z]:/.test(cleanName)
      || cleanName.split('/').some(part => !part || part === '.' || part === '..')) {
      showStatus('Invalid file path.', 'error');
      return;
    }

    const targetPath = currentRootDir ? normalizePath(currentRootDir + '/' + cleanName) : cleanName;

    try {
      const res = await fetch('/save-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath, content, old_path: previousPath })
      });
      const data = await handleJsonResponse(res);
      if (data.status === 'success') {
        let warning = data.warning || '';
        if (previousHandle) {
          try {
            if (typeof previousHandle.remove === 'function') await previousHandle.remove();
            else if (previousParentHandle && previousHandle.name) await previousParentHandle.removeEntry(previousHandle.name);
            else warning = warning || 'New file was saved, but the previous file could not be removed.';
          } catch (removeErr) {
            console.warn('Saved new file but could not remove old file:', removeErr);
            warning = warning || 'New file was saved, but the previous file could not be removed.';
          }
        }
        setActiveDocument(data.path || targetPath, null, cleanName);
        flashSaveBtn();
        if (warning) showStatus(warning, 'warn');
      } else {
        downloadText(content, cleanName);
        showStatus('Backend save failed; downloaded a copy instead: ' + data.message, 'warn');
      }
    } catch (err) {
      console.error('Save As failed:', err);
      showStatus('Save failed: ' + err, 'error');
    }
  }

  async function triggerSaveCopyAsFile() {
    const content = getEditorContent();
    if (window.pywebview && window.pywebview.api && window.pywebview.api.save_file_dialog) {
      const destination = await window.pywebview.api.save_file_dialog('copy_' + (activeFile.name || 'untitled.txt'));
      if (!destination) return;
      const result = await window.pywebview.api.write_file(destination, content);
      if (result.status === 'success') showStatus('Copy saved: ' + destination);
      else showStatus('Save copy failed: ' + result.message, 'error');
      return;
    }
    const defaultName = 'copy_' + (activeFile.name || 'untitled.' + (activeFile.ext || 'py'));
    let namePrompt = null;
    try { namePrompt = prompt('Save copy as:', defaultName); } catch (e) { }
    if (!namePrompt || !namePrompt.trim()) return;
    const cleanName = namePrompt.trim().replace(/[\\/]+/g, '');
    if (!cleanName) { showStatus('Invalid file name.', 'error'); return; }
    downloadText(content, cleanName);
    showStatus('Downloaded copy: ' + cleanName);
  }

  function closeAllDropdowns() {
    document.querySelectorAll('.app-dropdown-menu').forEach(m => m.classList.add('hidden'));
    document.querySelectorAll('.menu-dropdown-container').forEach(c => c.classList.remove('active'));
    document.querySelectorAll('.menu-item[aria-expanded]').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
    if (fontSettingsPanel) fontSettingsPanel.classList.add('hidden');
    if (themeTweakerPanel) themeTweakerPanel.classList.add('hidden');
    if (configEditorPanel) configEditorPanel.classList.add('hidden');
  }

  function bindMenuToggle(btn, dropdown) {
    if (!btn || !dropdown) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasHidden = dropdown.classList.contains('hidden');
      closeAllDropdowns();
      if (wasHidden) {
        dropdown.classList.remove('hidden');
        btn.closest('.menu-dropdown-container')?.classList.add('active');
        if (btn.hasAttribute('aria-expanded')) btn.setAttribute('aria-expanded', 'true');
      }
    });
  }

  bindMenuToggle(fileMenuBtn, fileDropdown);
  bindMenuToggle(editMenuBtn, editDropdown);
  bindMenuToggle(viewMenuBtn, viewDropdown);
  bindMenuToggle(themeMenuBtn, themeDropdown);
  bindMenuToggle(settingsMenuBtn, settingsDropdown);
  bindMenuToggle(helpMenuBtn, helpDropdown);
  document.addEventListener('click', () => closeAllDropdowns());

  // File dropdown router
  if (fileDropdown) {
    fileDropdown.addEventListener('click', (e) => {
      const item = e.target.closest('.dropdown-item');
      if (!item || item.classList.contains('disabled')) return;
      const action = item.dataset.action;
      closeAllDropdowns();
      routeUIAction(action);
    });
  }

  // Edit dropdown router
  if (editDropdown) {
    editDropdown.addEventListener('click', async (e) => {
      const item = e.target.closest('.dropdown-item');
      if (!item || item.classList.contains('disabled')) return;
      const action = item.dataset.action;
      closeAllDropdowns();
      focusEditor();
      if ((!monacoEditor || !isMonacoReady) && !isFallbackReady) return;
      routeUIAction(action);
    });
  }

  // View dropdown router
  if (viewDropdown) {
    viewDropdown.addEventListener('click', (e) => {
      const item = e.target.closest('.dropdown-item');
      if (!item || item.classList.contains('disabled')) return;
      const action = item.dataset.action;
      closeAllDropdowns();
      routeUIAction(action);
    });
  }

  if (themeDropdown) {
    const currentTheme = ['theme-light', 'theme-dark', 'theme-amoled']
      .find(themeClass => document.body.classList.contains(themeClass)) || 'theme-dark';
    themeDropdown.querySelectorAll('[data-theme]').forEach((item) => {
      item.setAttribute('aria-checked', String(item.dataset.theme === currentTheme));
    });
    themeDropdown.addEventListener('click', (e) => {
      const item = e.target.closest('[data-theme]');
      if (!item) return;
      setTheme(item.dataset.theme);
      closeAllDropdowns();
    });
  }
  syncSyntaxColorInputsFromCss();

  // Help dropdown router
  if (helpDropdown) {
    helpDropdown.addEventListener('click', (e) => {
      const item = e.target.closest('.dropdown-item');
      if (!item || item.classList.contains('disabled')) return;
      const action = item.dataset.action;
      closeAllDropdowns();
      const urls = {
        'setup-usage': GITHUB_REPO_URL + '/setupandusage.md',
        'license': GITHUB_REPO_URL + '/LICENSE',
        'faqs': GITHUB_REPO_URL + '/FAQs.md'
      };
      const url = urls[action];
      if (!url) return;
      if (window.pywebview && window.pywebview.api && window.pywebview.api.open_external_url) window.pywebview.api.open_external_url(url);
      else window.open(url, '_blank', 'noopener,noreferrer');
    });
  }

  // Settings subpanels
  if (fontSettingsPanel) fontSettingsPanel.addEventListener('click', (e) => e.stopPropagation());
  if (themeTweakerPanel) themeTweakerPanel.addEventListener('click', (e) => e.stopPropagation());
  if (configEditorPanel) configEditorPanel.addEventListener('click', (e) => e.stopPropagation());
  if (themeTweakerToggle && themeTweakerPanel) {
    themeTweakerToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = themeTweakerPanel.classList.contains('hidden');
      themeTweakerPanel.classList.toggle('hidden');
      if (fontSettingsPanel && isHidden) fontSettingsPanel.classList.add('hidden');
      if (configEditorPanel && isHidden) configEditorPanel.classList.add('hidden');
    });
  }
  if (configEditorToggle && configEditorPanel) {
    configEditorToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = configEditorPanel.classList.contains('hidden');
      configEditorPanel.classList.toggle('hidden');
      if (isHidden) {
        if (fontSettingsPanel) fontSettingsPanel.classList.add('hidden');
        if (themeTweakerPanel) themeTweakerPanel.classList.add('hidden');
        populateConfigForm(window.__BORON_CONFIG__, window.__BORON_CONFIG_PATH__);
        setConfigFormStatus('');
      }
    });
  }
  [configThemeInput, configFontSizeInput, configBoldInput, configStoragePathInput].forEach(input => {
    if (input) input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveConfigForm();
      }
    });
  });
  const saveConfigFormBtn = el('saveConfigFormBtn');
  const reloadConfigFormBtn = el('reloadConfigFormBtn');
  if (saveConfigFormBtn) saveConfigFormBtn.addEventListener('click', saveConfigForm);
  if (reloadConfigFormBtn) reloadConfigFormBtn.addEventListener('click', reloadConfigForm);
  if (applySyntaxThemeBtn) {
    applySyntaxThemeBtn.addEventListener('click', () => {
      appliedSyntaxColors = syntaxColorInputs.reduce((colors, input) => {
        colors[input.dataset.syntaxColor] = input.value;
        return colors;
      }, {});
      applySyntaxColorVariables(appliedSyntaxColors);
      applyMonacoSyntaxTheme();
      saveSyntaxColorsPreference(appliedSyntaxColors);
      showStatus('Highlight colors applied and saved.');
    });
  }
  if (fontSettingsToggle && fontSettingsPanel) {
    fontSettingsToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      fontSettingsPanel.classList.toggle('hidden');
      if (!fontSettingsPanel.classList.contains('hidden')) {
        if (themeTweakerPanel) themeTweakerPanel.classList.add('hidden');
        if (configEditorPanel) configEditorPanel.classList.add('hidden');
      }
    });
  }
  if (applyFontSizeBtn && fontSizeInput) {
    applyFontSizeBtn.addEventListener('click', () => {
      const size = parseInt(fontSizeInput.value, 10);
      if (size >= 8 && size <= 72) applyMonacoFontSettings();
      else applyFallbackEditorOptions();
      saveFontSettingsPreference();
    });
  }
  if (boldToggle) boldToggle.addEventListener('change', () => {
    applyMonacoFontSettings();
    applyFallbackEditorOptions();
    saveFontSettingsPreference();
  });
  if (italicToggle) italicToggle.addEventListener('change', () => {
    applyMonacoFontSettings();
    applyFallbackEditorOptions();
    saveFontSettingsPreference();
  });

  const reloadConfigItem = el('reload-config-item');
  if (reloadConfigItem) {
    reloadConfigItem.addEventListener('click', (e) => {
      e.stopPropagation();
      reloadConfigForm();
    });
  }

  // Global shortcuts captured before editor/widget keybinding handling.
  document.addEventListener('keydown', (e) => {
    if (e.altKey && e.key === 'F4') {
      e.preventDefault();
      routeUIAction('exit-app');
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'q') {
      e.preventDefault();
      freshWindow();
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    const isCtrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.key === 'Escape' && explorerContextMenu && !explorerContextMenu.classList.contains('hidden')) {
      closeExplorerContextMenu();
      return;
    }
    const explorerHasFocus = Boolean(treeView && treeView.contains(document.activeElement));
    const typingInExplorer = Boolean(e.target.closest && e.target.closest('input, textarea, [contenteditable="true"]'));
    if (!isCtrl && !e.altKey && explorerHasFocus && selectedTreeRel && !typingInExplorer) {
      if (e.key === 'Delete') {
        e.preventDefault();
        closeExplorerContextMenu();
        const selected = treePathIndex.get(pathCompareKey(selectedTreeRel));
        if (selected) deleteTreeEntry(selected);
        return;
      }
      if (e.key === 'F2') {
        e.preventDefault();
        beginInlineRename(treePathIndex.get(pathCompareKey(selectedTreeRel)));
        return;
      }
    }

    // Ctrl + K chord handling (Ctrl+K -> Ctrl+O)
    if (isCtrl && key === 'k') {
      e.preventDefault();
      ctrlKPending = true;
      setTimeout(() => { ctrlKPending = false; }, 2000);
      return;
    }

    if (ctrlKPending && isCtrl && key === 'o') {
      e.preventDefault();
      ctrlKPending = false;
      openFolderPicker();
      return;
    }
    ctrlKPending = false;

    // Ctrl + Shift + N: New folder, only while a project is open.
    if (isCtrl && e.shiftKey && key === 'n') {
      e.preventDefault();
      if (isProjectOpen()) newFolderAction();
      return;
    }

    // Ctrl + N: New file via sidebar button or fallback prompt
    if (isCtrl && !e.shiftKey && key === 'n' && isProjectOpen()) {
      e.preventDefault();
      handleNewFileShortcut();
      return;
    }

    // Ctrl + Shift + V: Markdown preview toggle when applicable
    if (isCtrl && e.shiftKey && key === 'v') {
      e.preventDefault();
      toggleMarkdownPreview();
      return;
    }

    // Ctrl + ` : Launch the OS-native terminal in the project folder
    if (isCtrl && (e.key === '`' || e.code === 'Backquote')) {
      e.preventDefault();
      launchNativeTerminal();
      return;
    }

    // Ctrl + S: Save file
    if (isCtrl && !e.shiftKey && key === 's') {
      e.preventDefault();
      saveCurrentFile();
      return;
    }

    // Ctrl + Shift + S: Save As
    if (isCtrl && e.shiftKey && key === 's') {
      e.preventDefault();
      triggerSaveAsFile();
      return;
    }

    // Alt + Shift + S: Save copy as
    if (e.altKey && e.shiftKey && key === 's') {
      e.preventDefault();
      triggerSaveCopyAsFile();
      return;
    }

    // Ctrl + O: Open single file picker
    if (isCtrl && key === 'o') {
      e.preventDefault();
      openFilePicker();
      return;
    }

    // Ctrl + Z: Undo
    if (isCtrl && !e.shiftKey && key === 'z') {
      e.preventDefault();
      document.execCommand('undo');
      return;
    }

    // Ctrl + Y: Redo
    if (isCtrl && key === 'y') {
      e.preventDefault();
      document.execCommand('redo');
      return;
    }

    // Ctrl + X: Cut
    if (isCtrl && key === 'x') {
      e.preventDefault();
      document.execCommand('cut');
      return;
    }

    // Ctrl + C: Copy
    if (isCtrl && key === 'c') {
      e.preventDefault();
      document.execCommand('copy');
      return;
    }

    // Ctrl + V: Paste
    if (isCtrl && key === 'v') {
      // Standard native canvas paste handling allowed
      return;
    }

    // Ctrl + P: Print window
    if (isCtrl && key === 'p') {
      e.preventDefault();
      window.print();
      return;
    }
  });

  if (saveFileBtn) saveFileBtn.addEventListener('click', () => saveCurrentFile());

  if (runFileBtn) {
    runFileBtn.addEventListener('click', () => routeUIAction('run-file'));
  }

  function toggleSidebarCollapsed() { sidebar.classList.toggle('collapsed'); }
  if (notesToggleBtn) notesToggleBtn.addEventListener('click', toggleSidebarCollapsed);
  if (logoBtn) {
    logoBtn.addEventListener('click', toggleSidebarCollapsed);
    logoBtn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggleSidebarCollapsed();
      }
    });
  }
  if (actionNewFileBtn) actionNewFileBtn.addEventListener('click', () => routeUIAction('new-file'));
  if (actionNewFolderBtn) actionNewFolderBtn.addEventListener('click', () => routeUIAction('new-folder'));
  initExplorerFilter();
  initNativeTitleBarTheme();

  // Folder picker -> build tree
  if (folderPicker) {
    folderPicker.addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const rootName = normalizePath(files[0].webkitRelativePath).split('/')[0];
      currentRootDir = rootName;
      currentRootPath = '';
      currentTreeProvider = 'readonly';
      const tree = {};
      files.forEach(file => {
        const rel = normalizePath(file.webkitRelativePath);
        const parts = rel.split('/');
        if (parts.some(part => isHiddenExplorerItem(part, null))) return;
        parts.shift();
        let cur = tree;
        parts.forEach((part, i) => {
          if (i === parts.length - 1) cur[part] = { __type__: 'file', fileObj: file };
          else { if (!cur[part]) cur[part] = { __type__: 'dir', children: {} }; cur = cur[part].children; }
        });
      });
      renderTree(rootName, tree);
      showStatus('Folder opened for this session only; the browser did not provide an absolute path, so storage_path was not persisted.', 'warn');
      // <input webkitdirectory> exposes no absolute path to watch; keep
      // the server watcher only when this is the server workspace itself.
      if (!isServerWatchRootName(rootName)) stopWatchingWorkspace();
      folderPicker.value = '';
    });
  }

  async function buildHandleTree(directoryHandle) {
    const tree = {};
    for await (const [name, handle] of directoryHandle.entries()) {
      if (isHiddenExplorerItem(name, null)) continue;
      if (handle.kind === 'directory') {
        tree[name] = {
          __type__: 'dir',
          children: await buildHandleTree(handle),
          handle,
          parentHandle: directoryHandle,
        };
      } else {
        tree[name] = {
          __type__: 'file',
          fileHandle: handle,
          handle,
          parentHandle: directoryHandle,
        };
      }
    }
    return tree;
  }

  function buildDesktopTree(source) {
    const tree = {};
    Object.keys(source || {}).forEach(name => {
      const value = source[name];
      if (isHiddenExplorerItem(name, value)) return;
      if (value && value.__desktop_path__) {
        tree[name] = {
          __type__: 'file',
          desktopPath: value.__desktop_path__,
          is_executable: Boolean(value.__is_executable__),
        };
      } else {
        tree[name] = { __type__: 'dir', children: buildDesktopTree(value) };
      }
    });
    return tree;
  }

  function isHiddenExplorerItem(name, node) {
    if (!name) return true;
    const normalized = String(name);
    const insensitive = EXPLORER_OS_KIND === 'win32' || EXPLORER_OS_KIND === 'darwin';
    const comparable = insensitive ? normalized.toLowerCase() : normalized;
    const executableName = insensitive
      ? EXPLORER_EXECUTABLE_NAME.toLowerCase()
      : EXPLORER_EXECUTABLE_NAME;
    return comparable === '.git'
      || comparable === 'config.json'
      || (executableName && comparable === executableName)
      || Boolean(node && node.is_executable)
      || Boolean(node && node.__is_executable__);
  }

  function renderTree(rootName, treeData) {
    if (!treeView) return;
    selectedTreeRel = null;
    selectedFolderRel = null;
    closeExplorerContextMenu();
    currentTreeData = treeData;
    currentTreeRootName = rootName;
    treePathIndex = new Map();
    applySavedTreeOrder(treeData, '', loadTreeOrder());
    treeView.replaceChildren();
    const root = document.createElement('button');
    root.className = 'tree-folder';
    root.append(document.createTextNode('^ '));
    appendTreeIcon(root, 'folder.svg', 'Folder');
    root.append(document.createTextNode(rootName));
    root.addEventListener('click', () => {
      selectedFolderRel = null;
      selectedTreeRel = null;
      updateFolderSelection();
      updateExplorerSelection();
    });
    treeView.appendChild(root);
    treeRootContainerEl = buildTreeNodes(treeData);
    treeView.appendChild(treeRootContainerEl);
    collapseAllTreeFolders();
    filterExpandedKeys.clear();
    savedFolderExpansion = null;
    updateExplorerFilterEnabled();
    applyExplorerFilter();
  }

  // ---- Explorer file filter ----
  function mergeMatchRanges(ranges) {
    if (ranges.length <= 1) return ranges;
    const merged = [ranges[0].slice()];
    for (let i = 1; i < ranges.length; i++) {
      const last = merged[merged.length - 1];
      const next = ranges[i];
      if (next[0] <= last[1]) last[1] = Math.max(last[1], next[1]);
      else merged.push(next.slice());
    }
    return merged;
  }

  function literalFilterMatcher(needle, caseSensitive, literalFallback = false) {
    const haystack = caseSensitive ? needle : needle.toLowerCase();
    const ranges = (name) => {
      const text = caseSensitive ? name : name.toLowerCase();
      const index = text.indexOf(haystack);
      return index === -1 ? [] : [[index, index + haystack.length]];
    };
    return {
      literalFallback,
      matches: (name) => ranges(name).length > 0,
      ranges,
    };
  }

  function buildExplorerFilterMatcher() {
    const query = explorerFilterQuery;
    if (!query) return null;
    if (!explorerFilterRegex) return literalFilterMatcher(query, explorerFilterCaseSensitive);
    const flags = explorerFilterCaseSensitive ? '' : 'i';
    try {
      const testRe = new RegExp(query, flags);
      return {
        literalFallback: false,
        matches: (name) => testRe.test(name),
        ranges: (name) => {
          const found = [];
          const globalRe = new RegExp(query, flags + 'g');
          let match;
          while ((match = globalRe.exec(name)) !== null) {
            if (match[0].length === 0) { globalRe.lastIndex++; continue; }
            found.push([match.index, match.index + match[0].length]);
          }
          return mergeMatchRanges(found);
        },
      };
    } catch (err) {
      // An invalid pattern falls back to literal substring matching.
      return literalFilterMatcher(query, explorerFilterCaseSensitive, true);
    }
  }

  function syncExplorerFilterControls() {
    const hasQuery = explorerFilterQuery.length > 0;
    if (explorerFilterClearBtn) explorerFilterClearBtn.classList.toggle('hidden', !hasQuery);
    if (explorerFilterCaseBtn) {
      explorerFilterCaseBtn.classList.toggle('active', explorerFilterCaseSensitive);
      explorerFilterCaseBtn.setAttribute('aria-pressed', String(explorerFilterCaseSensitive));
      explorerFilterCaseBtn.title = explorerFilterCaseSensitive ? 'Match Case (Active)' : 'Match Case';
    }
    if (explorerFilterRegexBtn) {
      explorerFilterRegexBtn.classList.toggle('active', explorerFilterRegex);
      explorerFilterRegexBtn.setAttribute('aria-pressed', String(explorerFilterRegex));
    }
  }

  function captureFolderExpansion() {
    savedFolderExpansion = new Map();
    treePathIndex.forEach((entry, key) => {
      if (entry.isDir && entry.kidsEl) {
        savedFolderExpansion.set(key, entry.kidsEl.style.display !== 'none');
      }
    });
  }

  function setFolderExpanded(entry, expanded) {
    if (!entry.kidsEl || !entry.buttonEl) return;
    entry.kidsEl.style.display = expanded ? 'block' : 'none';
    const caret = entry.buttonEl.querySelector('span');
    if (caret) caret.textContent = expanded ? '^ ' : 'v ';
    entry.buttonEl.setAttribute('aria-expanded', String(expanded));
  }

  function collapseAllTreeFolders() {
    treePathIndex.forEach((entry) => {
      if (entry.isDir) setFolderExpanded(entry, false);
    });
  }

  function restoreFolderExpansion() {
    if (!savedFolderExpansion) return;
    savedFolderExpansion.forEach((expanded, key) => {
      const entry = treePathIndex.get(key);
      if (entry && entry.isDir && entry.kidsEl) setFolderExpanded(entry, expanded);
    });
    savedFolderExpansion = null;
  }

  function setFilterHidden(nodeEl, hidden) {
    if (nodeEl) nodeEl.classList.toggle('filter-hidden', hidden);
  }

  function renderHighlightedLabel(entry, matcher) {
    const label = entry.buttonEl && entry.buttonEl.querySelector('.tree-label');
    if (!label) return;
    const name = String(entry.name || '');
    const ranges = matcher ? matcher.ranges(name) : [];
    if (!ranges.length) {
      label.textContent = name;
      return;
    }
    const frag = document.createDocumentFragment();
    let pos = 0;
    ranges.forEach(([start, end]) => {
      if (start > pos) frag.appendChild(document.createTextNode(name.slice(pos, start)));
      const mark = document.createElement('mark');
      mark.className = 'tree-match';
      mark.textContent = name.slice(start, end);
      frag.appendChild(mark);
      pos = end;
    });
    if (pos < name.length) frag.appendChild(document.createTextNode(name.slice(pos)));
    label.replaceChildren(frag);
  }

  function syncExplorerFilterEmptyState(show) {
    if (!treeView) return;
    const existing = treeView.querySelector('.explorer-filter-empty');
    if (!show) {
      if (existing) existing.remove();
      return;
    }
    if (!existing) {
      const empty = document.createElement('div');
      empty.className = 'explorer-filter-empty';
      empty.textContent = 'No matching files';
      treeView.appendChild(empty);
    }
  }

  function applyExplorerFilter() {
    if (explorerFilterTimer) { clearTimeout(explorerFilterTimer); explorerFilterTimer = null; }
    if (!treeView) return;

    if (explorerFilterQuery && isProjectOpen() && !explorerFilterActive) {
      captureFolderExpansion();
    }
    const active = Boolean(explorerFilterQuery && isProjectOpen());
    explorerFilterActive = active;

    if (!active) {
      restoreFolderExpansion();
      filterExpandedKeys.clear();
      treePathIndex.forEach(entry => {
        setFilterHidden(entry.buttonEl, false);
        setFilterHidden(entry.kidsEl, false);
        renderHighlightedLabel(entry, null);
      });
      if (explorerFilterCount) explorerFilterCount.classList.add('hidden');
      syncExplorerFilterControls();
      syncExplorerFilterEmptyState(false);
      return;
    }

    const matcher = buildExplorerFilterMatcher();
    if (explorerFilterRegexBtn) {
      explorerFilterRegexBtn.title = matcher.literalFallback
        ? 'Use Regular Expression (invalid pattern - matching literally)'
        : 'Use Regular Expression (Active)';
    }

    // Bottom-up visibility: a file matches by name, a folder matches by name
    // or by having visible descendants; a matching folder's own name makes
    // all of its descendants visible unfiltered.
    const childrenByParent = new Map();
    treePathIndex.forEach(entry => {
      const parentKey = pathCompareKey(entry.parentRel || '');
      if (!childrenByParent.has(parentKey)) childrenByParent.set(parentKey, []);
      childrenByParent.get(parentKey).push(entry);
    });

    const entryStates = new Map();
    let visibleFiles = 0;

    function evaluateEntries(parentKey, ancestorMatched) {
      const children = childrenByParent.get(parentKey) || [];
      let hasVisibleDescendant = false;
      children.forEach(entry => {
        const selfMatch = matcher.matches(String(entry.name || ''));
        const unfilteredBranch = ancestorMatched || selfMatch;
        const childResult = evaluateEntries(pathCompareKey(entry.relPath), unfilteredBranch);
        const visible = unfilteredBranch || childResult.hasVisible;
        entryStates.set(entry, { visible, hasVisibleDescendant: childResult.hasVisible });
        if (visible) {
          hasVisibleDescendant = true;
          if (!entry.isDir) visibleFiles++;
        }
      });
      return { hasVisible: hasVisibleDescendant };
    }
    evaluateEntries('', false);

    treePathIndex.forEach(entry => {
      const state = entryStates.get(entry) || { visible: false, hasVisibleDescendant: false };
      setFilterHidden(entry.buttonEl, !state.visible);
      setFilterHidden(entry.kidsEl, !state.visible);
      renderHighlightedLabel(entry, matcher);
      if (entry.isDir && state.visible && state.hasVisibleDescendant) {
        const key = pathCompareKey(entry.relPath);
        if (!filterExpandedKeys.has(key)) {
          setFolderExpanded(entry, true);
          filterExpandedKeys.add(key);
        }
      }
    });

    if (explorerFilterCount) {
      explorerFilterCount.textContent = String(visibleFiles);
      explorerFilterCount.title = visibleFiles + ' matching file' + (visibleFiles === 1 ? '' : 's');
      explorerFilterCount.classList.remove('hidden');
    }
    syncExplorerFilterControls();
    syncExplorerFilterEmptyState(visibleFiles === 0);
  }

  function updateExplorerFilterEnabled() {
    const enabled = isProjectOpen();
    [explorerFilterInput, explorerFilterCaseBtn, explorerFilterRegexBtn].forEach(control => {
      if (control) control.disabled = !enabled;
    });
    if (!enabled) {
      if (explorerFilterTimer) { clearTimeout(explorerFilterTimer); explorerFilterTimer = null; }
      explorerFilterQuery = '';
      explorerFilterCaseSensitive = false;
      explorerFilterRegex = false;
      if (explorerFilterInput) explorerFilterInput.value = '';
      applyExplorerFilter();
    }
  }

  function queueExplorerFilterRefresh() {
    if (!explorerFilterActive || explorerFilterTimer || explorerFilterRefreshQueued) return;
    explorerFilterRefreshQueued = true;
    setTimeout(() => {
      explorerFilterRefreshQueued = false;
      applyExplorerFilter();
    }, 0);
  }

  function initExplorerFilter() {
    if (explorerFilterInput) {
      explorerFilterInput.addEventListener('input', () => {
        explorerFilterQuery = explorerFilterInput.value;
        if (explorerFilterTimer) clearTimeout(explorerFilterTimer);
        syncExplorerFilterControls();
        explorerFilterTimer = setTimeout(() => {
          explorerFilterTimer = null;
          applyExplorerFilter();
        }, EXPLORER_FILTER_DEBOUNCE_MS);
      });
    }
    if (explorerFilterClearBtn) {
      explorerFilterClearBtn.addEventListener('click', () => {
        if (explorerFilterTimer) { clearTimeout(explorerFilterTimer); explorerFilterTimer = null; }
        explorerFilterQuery = '';
        if (explorerFilterInput) { explorerFilterInput.value = ''; explorerFilterInput.focus(); }
        applyExplorerFilter();
      });
    }
    if (explorerFilterCaseBtn) {
      explorerFilterCaseBtn.addEventListener('click', () => {
        explorerFilterCaseSensitive = !explorerFilterCaseSensitive;
        applyExplorerFilter();
        if (explorerFilterInput) explorerFilterInput.focus();
      });
    }
    if (explorerFilterRegexBtn) {
      explorerFilterRegexBtn.addEventListener('click', () => {
        explorerFilterRegex = !explorerFilterRegex;
        applyExplorerFilter();
        if (explorerFilterInput) explorerFilterInput.focus();
      });
    }
    updateExplorerFilterEnabled();
    syncExplorerFilterControls();
  }

  function appendTreeIcon(button, iconName, label) {
    const icon = document.createElement('img');
    icon.className = 'tree-icon';
    icon.src = '/static/icons/' + iconName;
    icon.alt = '';
    icon.setAttribute('aria-hidden', 'true');
    icon.title = label;
    button.appendChild(icon);
  }

  function fileIconForName(fileName) {
    const extension = fileName.split('.').pop().toLowerCase();
    const icons = {
      yaml: 'file-yaml.svg', yml: 'file-yaml.svg',
      xml: 'file-xml.svg',
      ts: 'file-ts.svg', tsx: 'file-ts.svg',
      txt: 'file-text.svg',
      py: 'file-python.svg',
      md: 'file-markdown.svg', markdown: 'file-markdown.svg',
      json: 'file-json.svg',
      js: 'file-js.svg', mjs: 'file-js.svg', cjs: 'file-js.svg',
      html: 'file-html.svg', htm: 'file-html.svg',
      css: 'file-css.svg'
    };
    return icons[extension] || 'file-generic.svg';
  }

  function openTreeFileNode(node, key, shouldFocus = false) {
    if (isHiddenExplorerItem(key, node)) return;
    if (node.fileHandle) {
      node.fileHandle.getFile().then(file => file.text()).then(content => {
        openFileDocument(null, node.fileHandle, key, node.parentHandle, content, shouldFocus);
        showStatus('Opened: ' + key);
      }).catch(err => showStatus('Could not read file: ' + err, 'error'));
      return;
    }
    if (node.desktopPath && window.pywebview && window.pywebview.api && window.pywebview.api.read_file) {
      window.pywebview.api.read_file(node.desktopPath).then(result => {
        if (result.status !== 'success') throw new Error(result.message || 'Could not read file.');
        openFileDocument(node.desktopPath, null, key, null, result.content, shouldFocus);
        showStatus('Opened: ' + node.desktopPath);
      }).catch(err => showStatus('Could not read file: ' + err, 'error'));
      return;
    }
    if (node.desktopPath) {
      // Externally created node in browser mode (no pywebview bridge):
      // the Flask server can read it when it is inside its workspace.
      fetch('/read-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: node.desktopPath }),
      })
        .then(handleJsonResponse)
        .then(data => {
          if (data.status !== 'success') throw new Error(data.message || 'Could not read file.');
          openFileDocument(data.path || node.desktopPath, null, key, null, data.content, shouldFocus);
          showStatus('Opened: ' + (data.path || node.desktopPath));
        })
        .catch(err => showStatus('Could not read file: ' + err, 'error'));
      return;
    }
    if (!node.fileObj) {
      // Node inserted from an external filesystem event in a mode with no
      // readable handle for it (e.g. created outside a handle-backed tree).
      showStatus(key + ' was created outside the editor and cannot be opened until the folder is reopened.', 'warn');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const pathVal = node.fileObj ? (node.fileObj.path || node.fileObj.webkitRelativePath) : null;
      openFileDocument(pathVal ? normalizePath(pathVal) : null, null, key, null, ev.target.result, shouldFocus);
      showStatus('Opened: ' + (activeFile.path || key));
    };
    reader.readAsText(node.fileObj);
  }

  function buildTreeNodes(nodeObj, depth = 0, parentRel = '') {
    const container = document.createElement('div');
    container.className = 'tree-node-group';
    if (depth > 0) container.dataset.depth = String(depth);
    Object.keys(nodeObj).forEach(key => {
      const node = nodeObj[key];
      if (isHiddenExplorerItem(key, node)) return;
      const relPath = parentRel ? parentRel + '/' + key : key;
      if (node.__type__ === 'file') {
        const btn = document.createElement('button');
        btn.className = 'tree-file';
        btn.dataset.treePath = relPath;
        btn.draggable = true;
        btn.title = 'Drag to move';
        appendTreeIcon(btn, fileIconForName(key), key + ' file');
        const label = document.createElement('span');
        label.className = 'tree-label';
        label.textContent = key;
        btn.appendChild(label);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectedTreeRel = relPath;
          selectedFolderRel = null;
          updateFolderSelection();
          updateExplorerSelection();
          const currentName = btn.dataset.treePath
            ? btn.dataset.treePath.split('/').pop()
            : key;
          openTreeFileNode(node, currentName, false);
        });
        treePathIndex.set(pathCompareKey(relPath), {
          name: key, node, relPath, parentRel, isDir: false, buttonEl: btn, kidsEl: null,
        });
        container.appendChild(btn);
      } else if (node.__type__ === 'dir') {
        const fb = document.createElement('button');
        fb.className = 'tree-folder';
        fb.dataset.treePath = relPath;
        fb.draggable = true;
        fb.title = 'Drag to move';
        const caret = document.createElement('span');
        caret.textContent = 'v ';
        fb.appendChild(caret);
        appendTreeIcon(fb, 'folder.svg', 'Folder');
        const label = document.createElement('span');
        label.className = 'tree-label';
        label.textContent = key;
        fb.appendChild(label);
        const kids = buildTreeNodes(node.children, depth + 1, relPath);
        // Projects open with all folders collapsed; the filter can still
        // auto-expand only the ancestors of matching entries.
        kids.style.display = 'none';
        fb.setAttribute('aria-expanded', 'true');
        fb.addEventListener('click', (e) => {
          e.stopPropagation();
          selectedTreeRel = relPath;
          selectedFolderRel = relPath;
          updateFolderSelection();
          updateExplorerSelection();
          const hidden = kids.style.display === 'none';
          kids.style.display = hidden ? 'block' : 'none';
          caret.textContent = (hidden ? '^ ' : 'v ');
          fb.setAttribute('aria-expanded', String(hidden));
        });
        treePathIndex.set(pathCompareKey(relPath), {
          name: key, node, relPath, parentRel, isDir: true, buttonEl: fb, kidsEl: kids,
        });
        container.appendChild(fb);
        container.appendChild(kids);
      }
    });
    return container;
  }

  // ---- Real-time filesystem watching (native watcher -> SSE stream) ----
  // The server debounces OS events into batches; the client batches again
  // for a short fixed window, then surgically inserts/removes/moves only
  // the affected tree node. The whole tree is never re-rendered here, so
  // expanded/collapsed folder state is preserved.
  const IGNORED_TREE_NAMES = new Set([
    '.git', 'node_modules', 'dist', 'build', '__pycache__', '.venv', 'venv',
    '.mypy_cache', '.pytest_cache', '.tox', '.eggs', 'target', '.next', '.cache',
  ]);

  function isServerWatchRootName(rootName) {
    if (!serverWatchRoot || !rootName) return false;
    const base = normalizePath(serverWatchRoot).split('/').filter(Boolean).pop() || '';
    return base.toLowerCase() === String(rootName).toLowerCase();
  }

  function pathCompareKey(p) {
    // normalizePath('') returns null, so coerce before calling .replace().
    // The empty key is used for the tree root when grouping/filtering entries.
    const n = String(normalizePath(p) || '').replace(/\/+$/, '');
    // Windows absolute paths are case-insensitive; relative tree paths and
    // POSIX paths keep their case.
    return /^[A-Za-z]:\//.test(n) ? n.toLowerCase() : n;
  }

  function cleanRelPath(p) {
    return normalizePath(p || '').replace(/^\.\//, '').replace(/^\/+/, '');
  }

  function isIgnoredTreePath(rel) {
    return cleanRelPath(rel).split('/').some(part => IGNORED_TREE_NAMES.has(part.toLowerCase()));
  }

  function getParentTreeEntry(parentRel) {
    if (!parentRel) {
      if (!treeRootContainerEl) return null;
      return { relPath: '', parentRel: null, isDir: true, kidsEl: treeRootContainerEl, node: { children: currentTreeData } };
    }
    return treePathIndex.get(pathCompareKey(parentRel)) || null;
  }

  function siblingTreeEntries(parentRel) {
    const parentEntry = getParentTreeEntry(parentRel);
    if (!parentEntry || !parentEntry.kidsEl) return [];
    const list = [];
    treePathIndex.forEach(entry => { if (entry.parentRel === parentRel) list.push(entry); });
    const order = new Map();
    Array.from(parentEntry.kidsEl.children).forEach((el, i) => order.set(el, i));
    list.sort((a, b) => {
      const ao = order.has(a.buttonEl) ? order.get(a.buttonEl) : Number.MAX_SAFE_INTEGER;
      const bo = order.has(b.buttonEl) ? order.get(b.buttonEl) : Number.MAX_SAFE_INTEGER;
      return ao - bo;
    });
    return list;
  }

  function compareSiblingSpecs(a, b) {
    if (Boolean(a.isDir) !== Boolean(b.isDir)) return a.isDir ? -1 : 1;
    const an = String(a.name).toLowerCase();
    const bn = String(b.name).toLowerCase();
    return an < bn ? -1 : an > bn ? 1 : 0;
  }

  function insertionReferenceEl(parentRel, spec, excludeEntry) {
    const siblings = siblingTreeEntries(parentRel).filter(entry => entry !== excludeEntry);
    const savedOrder = loadTreeOrder()[parentRel];
    if (Array.isArray(savedOrder) && savedOrder.includes(spec.name)) {
      const rank = savedOrder.indexOf(spec.name);
      for (const sibling of siblings) {
        const siblingRank = savedOrder.indexOf(sibling.name);
        if (siblingRank === -1 || siblingRank > rank) return sibling.buttonEl;
      }
      return null;
    }
    let firstFolderEl = null;
    for (const sibling of siblings) {
      if (compareSiblingSpecs(spec, sibling) < 0) return sibling.buttonEl;
      if (!spec.isDir && sibling.isDir) {
        // A file spec sorts after folders under the folders-first
        // comparator, but the initially rendered tree is not strictly
        // folders-first; remember the first folder so a file that
        // follows every other file still lands before the folder group
        // instead of being appended after it.
        if (!firstFolderEl) firstFolderEl = sibling.buttonEl;
      } else if (!sibling.isDir) {
        firstFolderEl = null;
      }
    }
    return firstFolderEl;
  }

  function syncChildrenObjectOrder(parentRel) {
    const parentEntry = getParentTreeEntry(parentRel);
    const childrenObj = parentRel ? (parentEntry && parentEntry.node ? parentEntry.node.children : null) : currentTreeData;
    if (!childrenObj || !parentEntry || !parentEntry.kidsEl) return;
    const values = new Map(Object.entries(childrenObj));
    const ordered = siblingTreeEntries(parentRel)
      .filter(entry => values.has(entry.name))
      .map(entry => entry.name);
    const extras = Object.keys(childrenObj).filter(name => !ordered.includes(name));
    Object.keys(childrenObj).forEach(name => { delete childrenObj[name]; });
    ordered.forEach(name => { childrenObj[name] = values.get(name); });
    extras.forEach(name => { childrenObj[name] = values.get(name); });
  }

  function findEntryByRelOrAbsolute(rel, absolutePath) {
    if (rel) {
      const byRel = treePathIndex.get(pathCompareKey(cleanRelPath(rel)));
      if (byRel) return byRel;
    }
    if (absolutePath) {
      const key = pathCompareKey(absolutePath);
      let found = null;
      treePathIndex.forEach(entry => {
        if (!found && entry.node && entry.node.desktopPath
          && pathCompareKey(entry.node.desktopPath) === key) found = entry;
      });
      return found;
    }
    return null;
  }

  // ---- Drag-and-drop tree reordering / nesting ----
  function treeOrderStorageKey() {
    const root = pathCompareKey(cleanRelPath(currentRootPath || currentRootDir || ''));
    return 'boron.tree.order.' + root;
  }

  function loadTreeOrder() {
    try {
      return JSON.parse(localStorage.getItem(treeOrderStorageKey()) || '{}') || {};
    } catch (err) {
      return {};
    }
  }

  function saveTreeOrder() {
    if (!currentTreeData) return;
    try {
      const order = {};
      const parents = new Set(['']);
      treePathIndex.forEach(entry => { if (entry.isDir) parents.add(pathCompareKey(entry.relPath)); });
      parents.forEach(parentRel => {
        const names = siblingTreeEntries(parentRel).map(entry => entry.name);
        if (names.length) order[parentRel] = names;
      });
      localStorage.setItem(treeOrderStorageKey(), JSON.stringify(order));
    } catch (err) {
      // Storage may be unavailable; manual order then lasts until reopen.
    }
  }

  function applySavedTreeOrder(nodeObj, parentRel, orderMap) {
    const saved = orderMap[parentRel];
    if (!Array.isArray(saved) || !saved.length) return;
    const rank = new Map(saved.map((name, index) => [name, index]));
    const names = Object.keys(nodeObj).sort((a, b) => {
      const ra = rank.has(a) ? rank.get(a) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b) ? rank.get(b) : Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
    const ordered = {};
    names.forEach(name => {
      const node = nodeObj[name];
      if (node && node.__type__ === 'dir' && node.children) {
        applySavedTreeOrder(node.children, parentRel ? parentRel + '/' + name : name, orderMap);
      }
      ordered[name] = node;
    });
    Object.keys(nodeObj).forEach(name => { delete nodeObj[name]; });
    names.forEach(name => { nodeObj[name] = ordered[name]; });
  }

  function treeRowFromEvent(event) {
    const row = event.target && event.target.closest
      ? event.target.closest('.tree-file, .tree-folder')
      : null;
    if (!row || !treeView || !treeView.contains(row)) return null;
    return treePathIndex.get(pathCompareKey(row.dataset.treePath || '')) || null;
  }

  function groupFromEvent(event) {
    const group = event.target && event.target.closest
      ? event.target.closest('.tree-node-group')
      : null;
    if (!group || !treeView || !treeView.contains(group)) return null;
    return group;
  }

  function entryForGroup(group) {
    if (group === treeRootContainerEl) return null;
    const previous = group.previousElementSibling;
    if (!previous || !previous.classList.contains('tree-folder') || !previous.dataset.treePath) return null;
    const entry = treePathIndex.get(pathCompareKey(previous.dataset.treePath));
    return entry && entry.isDir ? entry : null;
  }

  function afterElementForEntry(entry) {
    if (!entry) return null;
    if (entry.kidsEl) return entry.kidsEl.nextSibling;
    return entry.buttonEl ? entry.buttonEl.nextSibling : null;
  }

  function nextEntryAfter(entry) {
    const nextEl = afterElementForEntry(entry);
    if (!nextEl || !nextEl.dataset || !nextEl.dataset.treePath) return null;
    return treePathIndex.get(pathCompareKey(nextEl.dataset.treePath)) || null;
  }

  function clearAutoExpand() {
    if (autoExpandTimer) clearTimeout(autoExpandTimer);
    autoExpandTimer = null;
    autoExpandFolderKey = null;
  }

  function scheduleAutoExpand(entry) {
    const key = entry ? pathCompareKey(entry.relPath) : null;
    if (!entry || !entry.isDir || !entry.kidsEl || entry.kidsEl.style.display !== 'none') {
      clearAutoExpand();
      return;
    }
    if (autoExpandFolderKey === key && autoExpandTimer) return;
    clearAutoExpand();
    autoExpandFolderKey = key;
    autoExpandTimer = setTimeout(() => {
      autoExpandTimer = null;
      if (entry.kidsEl.style.display !== 'none') return;
      entry.kidsEl.style.display = 'block';
      const caret = entry.buttonEl.querySelector('span');
      if (caret) caret.textContent = '^ ';
      entry.buttonEl.setAttribute('aria-expanded', 'false');
    }, 500);
  }

  function clearDropVisuals() {
    if (dropIndicatorEl && dropIndicatorEl.parentNode) dropIndicatorEl.remove();
    if (treeView) {
      treeView.querySelectorAll('.drop-into, .drop-root').forEach(node => {
        node.classList.remove('drop-into', 'drop-root');
      });
    }
    dropTarget = null;
  }

  function showDropIndicator(parentRel, beforeEntry) {
    if (!dropIndicatorEl) {
      dropIndicatorEl = document.createElement('div');
      dropIndicatorEl.className = 'tree-drop-indicator';
      dropIndicatorEl.setAttribute('aria-hidden', 'true');
    }
    const parent = getParentTreeEntry(parentRel);
    if (!parent || !parent.kidsEl) return;
    let refEl = beforeEntry && beforeEntry !== dragEntry ? beforeEntry.buttonEl : null;
    if (refEl && !parent.kidsEl.contains(refEl)) refEl = null;
    parent.kidsEl.insertBefore(dropIndicatorEl, refEl);
  }

  function isForbiddenDrop(source, destinationParentRel) {
    if (!source || !source.isDir) return false;
    const sourceKey = pathCompareKey(source.relPath);
    return destinationParentRel === source.relPath || destinationParentRel.startsWith(sourceKey + '/');
  }

  function resolveDropTarget(event) {
    const row = treeRowFromEvent(event);
    if (row && row.buttonEl) {
      const rect = row.buttonEl.getBoundingClientRect();
      const ratio = rect.height ? (event.clientY - rect.top) / rect.height : 0.5;
      // VS Code-style: the middle of a folder means "drop inside it"; the
      // top and bottom edges mean "reorder among its siblings".
      if (row.isDir && ratio > 0.25 && ratio < 0.75) {
        return { kind: 'into', entry: row, parentRel: row.relPath, beforeEntry: null };
      }
      const before = ratio < 0.5 ? row : nextEntryAfter(row);
      return {
        kind: ratio < 0.5 ? 'before' : 'after',
        entry: row,
        parentRel: row.parentRel || '',
        beforeEntry: before && before !== dragEntry ? before : null,
      };
    }
    const group = groupFromEvent(event);
    if (group && group !== treeRootContainerEl) {
      const folder = entryForGroup(group);
      if (folder) return { kind: 'into', entry: folder, parentRel: folder.relPath, beforeEntry: null };
    }
    return { kind: 'root', entry: null, parentRel: '', beforeEntry: null };
  }

  function applyDropVisuals(target) {
    clearDropVisuals();
    dropTarget = target;
    if (target.kind === 'into' && target.entry && target.entry.buttonEl) {
      target.entry.buttonEl.classList.add('drop-into');
    } else if (target.kind === 'root' && treeRootContainerEl) {
      treeRootContainerEl.classList.add('drop-root');
    } else {
      showDropIndicator(target.parentRel, target.beforeEntry);
    }
  }

  function handleTreeDragStart(event) {
    const row = treeRowFromEvent(event);
    if (!row || !row.buttonEl) return;
    dragEntry = row;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', row.relPath);
    }
    requestAnimationFrame(() => {
      if (dragEntry === row) row.buttonEl.classList.add('dragging');
    });
  }

  function handleTreeDragOver(event) {
    if (!dragEntry || !treeView) return;
    const target = resolveDropTarget(event);
    if (!target || isForbiddenDrop(dragEntry, target.parentRel)) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      clearDropVisuals();
      clearAutoExpand();
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const targetKey = target.entry ? pathCompareKey(target.entry.relPath) : '__root__';
    const previousKey = !dropTarget ? null
      : (dropTarget.entry ? pathCompareKey(dropTarget.entry.relPath) : '__root__');
    if (targetKey !== previousKey || !dropTarget || dropTarget.kind !== target.kind) {
      applyDropVisuals(target);
    }
    scheduleAutoExpand(target.kind === 'into' ? target.entry : null);
  }

  function handleTreeDragLeave(event) {
    if (!treeView || treeView.contains(event.relatedTarget)) return;
    clearDropVisuals();
    clearAutoExpand();
  }

  async function handleTreeDrop(event) {
    if (!dragEntry || !dropTarget) return;
    event.preventDefault();
    const source = dragEntry;
    const target = dropTarget;
    clearDropVisuals();
    clearAutoExpand();
    dragEntry = null;
    if (isForbiddenDrop(source, target.parentRel)) {
      showStatus('A folder cannot be moved inside itself.', 'error');
      return;
    }
    await moveTreeEntry(source, target.parentRel, target.beforeEntry);
  }

  function handleTreeDragEnd() {
    dragEntry = null;
    clearDropVisuals();
    clearAutoExpand();
    if (treeView) treeView.querySelectorAll('.dragging').forEach(node => node.classList.remove('dragging'));
  }

  function destinationHandleFor(parentRel) {
    if (!parentRel) return currentRootHandle;
    const entry = treePathIndex.get(pathCompareKey(parentRel));
    return entry && entry.node ? (entry.node.handle || null) : null;
  }

  function retagGroupDepth(groupEl, depth) {
    if (!groupEl) return;
    if (depth > 0) groupEl.dataset.depth = String(depth);
    else delete groupEl.dataset.depth;
    Array.from(groupEl.children).forEach(child => {
      const entry = treePathIndex.get(pathCompareKey(child.dataset.treePath || ''));
      if (entry && entry.isDir && entry.kidsEl) retagGroupDepth(entry.kidsEl, depth + 1);
    });
  }

  async function moveTreeEntry(source, newParentRel, beforeEntry) {
    if (!source || !currentTreeData) return;
    const name = source.name;
    const oldRel = source.relPath;
    const newRel = newParentRel ? newParentRel + '/' + name : name;
    const oldAbs = currentRootPath ? currentRootPath + '/' + oldRel : null;
    const newAbs = currentRootPath ? currentRootPath + '/' + newRel : null;
    const api = window.pywebview && window.pywebview.api;
    let success = false;

    try {
      if (api && typeof api.move_path === 'function' && oldAbs && newAbs) {
        const result = await api.move_path(oldAbs, newAbs);
        success = Boolean(result && result.status === 'success');
        if (!success) showStatus((result && result.message) || 'Move failed.', 'error');
      } else if (source.node.handle && typeof source.node.handle.move === 'function') {
        const destHandle = destinationHandleFor(newParentRel);
        if (!destHandle) throw new Error('Destination folder is unavailable.');
        await source.node.handle.move(destHandle, name);
        source.node.parentHandle = destHandle;
        success = true;
      } else if (oldAbs && newAbs && (currentRootPath || isServerWatchRootName(currentTreeRootName))) {
        const response = await fetch('/move-path', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: oldRel, destination: newRel }),
        });
        const result = await handleJsonResponse(response);
        success = Boolean(result && result.status === 'success');
        if (!success) showStatus((result && result.message) || 'Move failed.', 'error');
      } else {
        showStatus('Drag-and-drop moves are not available for this folder.', 'warn');
        return;
      }
    } catch (err) {
      showStatus('Move failed: ' + err, 'error');
      return;
    }

    if (success) applyLocalTreeMove(source, newParentRel, newRel, beforeEntry, oldAbs, newAbs);
  }

  function applyLocalTreeMove(source, newParentRel, newRel, beforeEntry, oldAbs, newAbs) {
    if (!currentTreeData) return;
    // The watcher may have applied this move already; reuse its entry.
    let entry = findEntryByRelOrAbsolute(source.relPath, oldAbs);
    if (!entry) entry = findEntryByRelOrAbsolute(newRel, newAbs);
    if (!entry || !entry.buttonEl) return;

    const oldRel = entry.relPath;
    const oldParentRel = entry.parentRel || '';
    const affected = [];
    treePathIndex.forEach(candidate => {
      if (candidate.relPath === oldRel || candidate.relPath.startsWith(oldRel + '/')) affected.push(candidate);
    });
    updateActiveFilePathOnRename(oldRel, newRel, oldAbs, newAbs, affected);
    affected.forEach(candidate => treePathIndex.delete(pathCompareKey(candidate.relPath)));

    const oldAbsNorm = oldAbs ? normalizePath(oldAbs) : null;
    const newAbsNorm = newAbs ? normalizePath(newAbs) : null;
    affected.forEach(candidate => {
      const suffix = candidate.relPath.slice(oldRel.length);
      candidate.relPath = newRel + suffix;
      if (candidate === entry) {
        candidate.name = newRel.split('/').pop();
        candidate.parentRel = newParentRel;
      } else if (candidate.parentRel === oldRel) {
        candidate.parentRel = newRel;
      } else if (candidate.parentRel && candidate.parentRel.startsWith(oldRel + '/')) {
        candidate.parentRel = newRel + candidate.parentRel.slice(oldRel.length);
      }
      if (candidate.node && candidate.node.desktopPath && oldAbsNorm && newAbsNorm) {
        const dp = normalizePath(candidate.node.desktopPath);
        const dpKey = pathCompareKey(dp);
        const oldKey = pathCompareKey(oldAbsNorm);
        if (dpKey === oldKey) candidate.node.desktopPath = newAbsNorm;
        else if (dpKey.startsWith(oldKey + '/')) {
          candidate.node.desktopPath = newAbsNorm + dp.slice(oldAbsNorm.length);
        }
      }
      if (candidate.buttonEl) candidate.buttonEl.dataset.treePath = candidate.relPath;
      treePathIndex.set(pathCompareKey(candidate.relPath), candidate);
    });

    const oldParentEntry = getParentTreeEntry(oldParentRel);
    const newParentEntry = getParentTreeEntry(newParentRel);
    const oldChildren = oldParentRel
      ? (oldParentEntry && oldParentEntry.node ? oldParentEntry.node.children : null)
      : currentTreeData;
    const newChildren = newParentRel
      ? (newParentEntry && newParentEntry.node ? newParentEntry.node.children : null)
      : currentTreeData;
    if (oldChildren && newChildren) {
      delete oldChildren[source.name];
      delete oldChildren[entry.name];
      newChildren[entry.name] = entry.node;
    }

    let refEntry = beforeEntry === entry ? nextEntryAfter(entry) : beforeEntry;
    let refEl = null;
    if (refEntry && refEntry.buttonEl && newParentEntry && newParentEntry.kidsEl
      && refEntry.buttonEl.parentNode === newParentEntry.kidsEl) {
      refEl = refEntry.buttonEl;
    }
    if (newParentEntry && newParentEntry.kidsEl) {
      newParentEntry.kidsEl.insertBefore(entry.buttonEl, refEl);
      if (entry.kidsEl) newParentEntry.kidsEl.insertBefore(entry.kidsEl, refEl);
      if (entry.isDir) {
        retagGroupDepth(entry.kidsEl, newParentRel ? newParentRel.split('/').length + 1 : 1);
      }
    }

    if (oldParentRel !== newParentRel) syncChildrenObjectOrder(oldParentRel);
    syncChildrenObjectOrder(newParentRel);
    saveTreeOrder();
    retargetSelectedFolder(oldRel, newRel);
    updateFolderSelection();
    updateExplorerSelection();
    if (newAbsNorm) authorizeDesktopTreePath(newAbsNorm);
    queueExplorerFilterRefresh();
  }

  function relativePathForActiveFile() {
    if (!activeFile.path) return null;
    const p = cleanRelPath(activeFile.path);
    // Desktop mode stores the absolute root in currentRootPath; picker
    // modes store only the folder name in currentRootDir, which is also
    // the first segment of picker-mode activeFile paths
    // (e.g. 'myfolder/src/app.py' for tree-relative 'src/app.py').
    const root = cleanRelPath(currentRootPath || currentRootDir || '');
    if (root) {
      const pKey = pathCompareKey(p);
      const rKey = pathCompareKey(root);
      if (pKey === rKey) return '';
      if (pKey.startsWith(rKey + '/')) return p.slice(root.length + 1);
    }
    if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) return null;
    return p;
  }

  function clearActiveFileDeleted() {
    if (!activeFileDeleted) return;
    activeFileDeleted = false;
    activeFile.deleted = false;
    renderFileTabs();
  }

  function markActiveFileDeleted(deletedRel, deletedAbs, isDir) {
    const activeRel = relativePathForActiveFile();
    let affected = false;
    if (activeRel && deletedRel) {
      const aKey = pathCompareKey(activeRel);
      const dKey = pathCompareKey(cleanRelPath(deletedRel));
      affected = aKey === dKey || aKey.startsWith(dKey + '/');
    }
    if (!affected && deletedAbs && activeFile.path) {
      const aKey = pathCompareKey(activeFile.path);
      const dKey = pathCompareKey(deletedAbs);
      affected = aKey === dKey || aKey.startsWith(dKey + '/');
    }
    if (!affected || activeFileDeleted) return;
    activeFileDeleted = true;
    activeFile.deleted = true;
    markActiveFileDirty();
    if (autoSaveTimeout) { clearTimeout(autoSaveTimeout); autoSaveTimeout = null; }
    renderFileTabs();
    showStatus(activeFile.name + ' was deleted outside the editor. Unsaved changes are kept in the editor.', 'warn');
  }

  function updateActiveFilePathOnRename(oldRel, newRel, oldAbs, newAbs, affectedEntries = []) {
    let changed = false;
    const renamedEntry = affectedEntries.find(candidate => candidate.relPath === oldRel);
    const renamedDirectory = renamedEntry ? renamedEntry.isDir : false;
    openDocuments.forEach(documentState => {
      let documentChanged = false;
      const originalPath = documentState.path;
      const relative = documentPathRelativeToProject(documentState);
      let retargeted = null;
      let exactFileRename = false;

      if (originalPath && oldAbs && newAbs) {
        const path = normalizePath(originalPath);
        const oldPath = normalizePath(oldAbs);
        if (pathCompareKey(path) === pathCompareKey(oldPath)
          || pathCompareKey(path).startsWith(pathCompareKey(oldPath) + '/')) {
          retargeted = normalizePath(newAbs) + path.slice(oldPath.length);
          exactFileRename = pathCompareKey(path) === pathCompareKey(oldPath) && !renamedDirectory;
        }
      }

      if (!retargeted && originalPath && relative
        && (pathCompareKey(relative) === pathCompareKey(oldRel)
          || pathCompareKey(relative).startsWith(pathCompareKey(oldRel) + '/'))) {
        const suffix = relative.slice(oldRel.length);
        const prefix = originalPath.slice(0, originalPath.length - relative.length);
        retargeted = prefix + newRel + suffix;
        exactFileRename = !suffix && !renamedDirectory;
      }

      if (retargeted && retargeted !== originalPath) {
        documentState.path = retargeted;
        changed = documentChanged = true;
      }

      if (!retargeted && documentState.handle) {
        const matchingEntry = affectedEntries.find(candidate => candidate.node
          && (candidate.node.fileHandle === documentState.handle || candidate.node.handle === documentState.handle));
        if (matchingEntry && !matchingEntry.isDir) {
          const matchingNewRel = newRel + matchingEntry.relPath.slice(oldRel.length);
          documentState.name = matchingNewRel.split('/').pop();
          documentState.ext = extOf(documentState.name);
          changed = documentChanged = true;
          exactFileRename = matchingEntry.relPath === oldRel;
        }
      }

      if (exactFileRename) {
        documentState.name = newRel.split('/').pop();
        documentState.ext = extOf(documentState.name);
        if (documentState === activeFile && monacoEditor && isMonacoReady) {
          const model = monacoEditor.getModel();
          if (model) monaco.editor.setModelLanguage(model, getMonacoLanguage(documentState.ext));
        } else if (documentState === activeFile && fallbackEditor) {
          fallbackEditor.setLanguage(getMonacoLanguage(documentState.ext));
        }
        changed = documentChanged = true;
      }
      if (documentState === activeFile && documentChanged) clearActiveFileDeleted();
    });
    if (changed) renderFileTabs();
  }

  async function authorizeDesktopTreePath(absolutePath) {
    if (!absolutePath || !window.pywebview || !window.pywebview.api
      || typeof window.pywebview.api.authorize_path !== 'function') return;
    try {
      await window.pywebview.api.authorize_path(absolutePath);
    } catch (err) {
      console.warn('BoronCode: could not authorize created path for desktop reads:', err);
    }
  }

  function insertCreatedTreeNode(ev) {
    if (!currentTreeData) return false;
    const rel = cleanRelPath(ev.path);
    if (!rel || isIgnoredTreePath(rel)) return false;
    const name = rel.split('/').pop();
    if (isHiddenExplorerItem(name, { is_executable: ev.is_executable })) return false;
    if (treePathIndex.has(pathCompareKey(rel))) return false;
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    if (!name) return false;
    const parentEntry = getParentTreeEntry(parentRel);
    // Only insert when the parent directory is already loaded in the tree
    // (all folders are loaded eagerly; collapsed folders still get the
    // node inside their hidden group, preserving their collapsed state).
    if (!parentEntry || !parentEntry.kidsEl) return false;
    const parentChildren = parentRel
      ? (parentEntry.node ? parentEntry.node.children : null)
      : currentTreeData;
    if (!parentChildren) return false;

    const node = ev.isDir
      ? {
        __type__: 'dir',
        children: {},
        ...(ev.directoryHandle ? { handle: ev.directoryHandle, parentHandle: ev.parentHandle } : {}),
      }
      : {
        __type__: 'file',
        is_executable: Boolean(ev.is_executable),
        ...(ev.absolutePath ? { desktopPath: ev.absolutePath } : {}),
        ...(ev.fileHandle ? { fileHandle: ev.fileHandle, handle: ev.fileHandle, parentHandle: ev.parentHandle } : {}),
      };
    const refEl = insertionReferenceEl(parentRel, { name, isDir: !!ev.isDir }, null);
    const depth = parentRel ? parentRel.split('/').length : 0;
    parentChildren[name] = node;
    const frag = buildTreeNodes({ [name]: node }, depth, parentRel);
    // Move the button (and folder group) out of the temp wrapper so the
    // indentation groups of existing siblings are unchanged.
    while (frag.firstChild) parentEntry.kidsEl.insertBefore(frag.firstChild, refEl);
    syncChildrenObjectOrder(parentRel);
    if (ev.absolutePath) authorizeDesktopTreePath(ev.absolutePath);

    if (activeFileDeleted && activeFile.path) {
      const activeRel = relativePathForActiveFile();
      const recreated = (ev.absolutePath
        && pathCompareKey(ev.absolutePath) === pathCompareKey(activeFile.path))
        || (activeRel && ev.path
          && pathCompareKey(cleanRelPath(ev.path)) === pathCompareKey(activeRel));
      if (recreated) clearActiveFileDeleted();
    }
    queueExplorerFilterRefresh();
    return true;
  }

  function removeDeletedTreeNode(ev) {
    if (!currentTreeData) return false;
    const entry = findEntryByRelOrAbsolute(ev.path, ev.absolutePath);
    if (!entry) return false;
    const targetRel = entry.relPath;
    if (selectedFolderRel && (pathCompareKey(selectedFolderRel) === pathCompareKey(targetRel)
      || selectedFolderRel.startsWith(targetRel + '/'))) {
      selectedFolderRel = null;
    }
    if (selectedTreeRel && (pathCompareKey(selectedTreeRel) === pathCompareKey(targetRel)
      || selectedTreeRel.startsWith(targetRel + '/'))) selectedTreeRel = null;
    updateFolderSelection();
    updateExplorerSelection();
    markActiveFileDeleted(targetRel, ev.absolutePath || (entry.node ? entry.node.desktopPath : null), entry.isDir);

    const parentEntry = getParentTreeEntry(entry.parentRel);
    const parentChildren = entry.parentRel
      ? (parentEntry && parentEntry.node ? parentEntry.node.children : null)
      : currentTreeData;
    if (parentChildren) delete parentChildren[entry.name];

    const doomed = [];
    treePathIndex.forEach((candidate, key) => {
      if (candidate.relPath === targetRel || candidate.relPath.startsWith(targetRel + '/')) doomed.push(key);
    });
    doomed.forEach(key => treePathIndex.delete(key));
    if (entry.buttonEl) entry.buttonEl.remove();
    if (entry.kidsEl) entry.kidsEl.remove();
    queueExplorerFilterRefresh();
    return true;
  }

  function applyRenamedTreeNode(ev) {
    if (!currentTreeData) return false;
    const newRel = cleanRelPath(ev.path);
    if (!newRel) return false;
    const newName = newRel.split('/').pop();
    if (isHiddenExplorerItem(newName, { is_executable: ev.is_executable })) {
      return removeDeletedTreeNode({ path: ev.oldPath, absolutePath: ev.oldAbsolutePath });
    }
    const entry = findEntryByRelOrAbsolute(ev.oldPath, ev.oldAbsolutePath);
    if (!entry) {
      // A drag-and-drop move updates the tree locally before the filesystem
      // event arrives. When the watcher later reports the same rename, the
      // source is gone and the destination already exists: keep it as-is.
      if (findEntryByRelOrAbsolute(newRel, ev.absolutePath)) return true;
      return insertCreatedTreeNode({ ...ev, path: newRel });
    }

    const oldRel = entry.relPath;
    if (newRel === oldRel) return true;
    if (isIgnoredTreePath(newRel)) {
      return removeDeletedTreeNode({ path: oldRel, absolutePath: ev.oldAbsolutePath });
    }

    const newParentRel = newRel.includes('/') ? newRel.slice(0, newRel.lastIndexOf('/')) : '';
    const destExisting = treePathIndex.get(pathCompareKey(newRel));
    if (destExisting && destExisting !== entry) {
      removeDeletedTreeNode({ path: destExisting.relPath, absolutePath: destExisting.node ? destExisting.node.desktopPath : null });
    }

    const newParentEntry = getParentTreeEntry(newParentRel);
    if (!newParentEntry || !newParentEntry.kidsEl) {
      return removeDeletedTreeNode({ path: oldRel, absolutePath: ev.oldAbsolutePath });
    }
    const oldParentRel = entry.parentRel;
    const oldParentEntry = getParentTreeEntry(oldParentRel);
    const oldChildren = oldParentRel
      ? (oldParentEntry && oldParentEntry.node ? oldParentEntry.node.children : null)
      : currentTreeData;
    const newChildren = newParentRel
      ? (newParentEntry.node ? newParentEntry.node.children : null)
      : currentTreeData;
    if (!oldChildren || !newChildren) return false;

    const refEl = insertionReferenceEl(newParentRel, { name: newName, isDir: entry.isDir }, entry);
    delete oldChildren[entry.name];

    const affected = [];
    treePathIndex.forEach(candidate => {
      if (candidate.relPath === oldRel || candidate.relPath.startsWith(oldRel + '/')) affected.push(candidate);
    });
    const oldAbsNorm = ev.oldAbsolutePath ? normalizePath(ev.oldAbsolutePath) : null;
    const newAbsNorm = ev.absolutePath ? normalizePath(ev.absolutePath) : null;
    updateActiveFilePathOnRename(oldRel, newRel, oldAbsNorm, newAbsNorm, affected);
    affected.forEach(candidate => treePathIndex.delete(pathCompareKey(candidate.relPath)));
    affected.forEach(candidate => {
      const suffix = candidate.relPath.slice(oldRel.length);
      const isMovedEntry = candidate === entry;
      candidate.relPath = newRel + suffix;
      if (isMovedEntry) {
        candidate.name = newName;
        candidate.parentRel = newParentRel;
      } else if (candidate.parentRel === oldRel) {
        candidate.parentRel = newRel;
      } else if (candidate.parentRel && candidate.parentRel.startsWith(oldRel + '/')) {
        candidate.parentRel = newRel + candidate.parentRel.slice(oldRel.length);
      }
      if (candidate.node && candidate.node.desktopPath && oldAbsNorm && newAbsNorm) {
        const dp = normalizePath(candidate.node.desktopPath);
        if (pathCompareKey(dp).startsWith(pathCompareKey(oldAbsNorm))) {
          candidate.node.desktopPath = newAbsNorm + dp.slice(oldAbsNorm.length);
        }
      }
      treePathIndex.set(pathCompareKey(candidate.relPath), candidate);
    });
    if (entry.node && !entry.isDir && newAbsNorm) entry.node.desktopPath = newAbsNorm;
    newChildren[newName] = entry.node;

    const labelNode = entry.buttonEl.querySelector('.tree-label');
    if (labelNode) labelNode.textContent = newName;
    if (!entry.isDir) {
      const icon = entry.buttonEl.querySelector('img.tree-icon');
      if (icon) {
        icon.src = '/static/icons/' + fileIconForName(newName);
        icon.title = newName + ' file';
      }
    }
    entry.buttonEl.dataset.treePath = newRel;

    newParentEntry.kidsEl.insertBefore(entry.buttonEl, refEl);
    if (entry.isDir && entry.kidsEl) newParentEntry.kidsEl.insertBefore(entry.kidsEl, refEl);
    if (oldParentRel !== newParentRel) syncChildrenObjectOrder(oldParentRel);
    syncChildrenObjectOrder(newParentRel);

    retargetSelectedFolder(oldRel, newRel);
    updateFolderSelection();
    updateExplorerSelection();
    if (ev.absolutePath) authorizeDesktopTreePath(ev.absolutePath);
    queueExplorerFilterRefresh();
    return true;
  }

  function pairDeleteCreateForActiveFile(events) {
    // Some platforms report a rename as delete+create. Pair those only
    // when the deleted path is the open file (or its ancestor folder):
    // unrelated same-batch churn (e.g. git checkout) must not be
    // misread as a rename of the active document.
    const used = new Set();
    const syntheticByCreateIndex = new Map();
    const activeRel = relativePathForActiveFile();
    const isActiveAffected = (ev) => {
      if (activeRel && ev.path) {
        const aKey = pathCompareKey(activeRel);
        const dKey = pathCompareKey(cleanRelPath(ev.path));
        if (aKey === dKey || aKey.startsWith(dKey + '/')) return true;
      }
      if (ev.absolutePath && activeFile.path) {
        const aKey = pathCompareKey(activeFile.path);
        const dKey = pathCompareKey(ev.absolutePath);
        return aKey === dKey || aKey.startsWith(dKey + '/');
      }
      return false;
    };
    events.forEach((ev, i) => {
      if (!ev || ev.type !== 'deleted' || !isActiveAffected(ev)) return;
      const delRel = cleanRelPath(ev.path);
      const delParent = delRel.includes('/') ? delRel.slice(0, delRel.lastIndexOf('/')) : '';
      const createIdx = events.findIndex((candidate, j) =>
        j !== i && !used.has(j) && candidate && candidate.type === 'created'
        && Boolean(candidate.isDir) === Boolean(ev.isDir)
        && cleanRelPath(candidate.path).split('/').slice(0, -1).join('/') === delParent);
      if (createIdx >= 0) {
        used.add(i);
        used.add(createIdx);
        syntheticByCreateIndex.set(createIdx, {
          type: 'renamed',
          path: events[createIdx].path,
          absolutePath: events[createIdx].absolutePath,
          oldPath: ev.path,
          oldAbsolutePath: ev.absolutePath,
          isDir: ev.isDir,
        });
      }
    });
    if (!syntheticByCreateIndex.size) return events;
    const out = [];
    events.forEach((ev, i) => {
      if (syntheticByCreateIndex.has(i)) out.push(syntheticByCreateIndex.get(i));
      else if (!used.has(i)) out.push(ev);
    });
    return out;
  }

  function applyWorkspaceFsEvents(events) {
    if (!currentTreeData || !Array.isArray(events)) return;
    pairDeleteCreateForActiveFile(events).forEach(ev => {
      try {
        if (!ev || !ev.type) return;
        if (ev.type === 'created') insertCreatedTreeNode(ev);
        else if (ev.type === 'deleted') removeDeletedTreeNode(ev);
        else if (ev.type === 'renamed') applyRenamedTreeNode(ev);
        // 'modified' intentionally ignored: it does not change the tree.
      } catch (err) {
        console.warn('BoronCode: failed to apply filesystem event:', err, ev);
      }
    });
  }

  function queueWorkspaceFsEvents(events) {
    if (!events.length) return;
    pendingFsEvents.push(...events);
    if (!fsFlushTimer) {
      fsFlushTimer = setTimeout(() => {
        fsFlushTimer = null;
        const batch = pendingFsEvents;
        pendingFsEvents = [];
        applyWorkspaceFsEvents(batch);
      }, 75);
    }
  }

  function connectWorkspaceEvents() {
    if (workspaceEventSource || typeof EventSource === 'undefined') return;
    try {
      workspaceEventSource = new EventSource('/workspace-events');
    } catch (err) {
      console.warn('BoronCode: filesystem event stream unavailable:', err);
      workspaceEventSource = null;
      return;
    }
    workspaceEventSource.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data && data.root) serverWatchRoot = data.root;
        if (data && Array.isArray(data.events) && data.events.length) {
          queueWorkspaceFsEvents(data.events);
        }
      } catch (err) {
        console.warn('BoronCode: ignored malformed filesystem event:', err);
      }
    };
    workspaceEventSource.onerror = () => {
      // EventSource reconnects automatically; deliberately no polling.
    };
  }

  window.addEventListener('boron-config-reloaded', (event) => {
    const detail = event && event.detail;
    if (!detail || !detail.rootChanged) return;
    // A settings-form storage_path change selects a new default project root.
    // Do not keep showing the old folder under a watcher now attached elsewhere.
    currentRootDir = null;
    currentRootPath = null;
    currentTreeProvider = 'none';
    currentRootHandle = null;
    currentTreeData = null;
    currentTreeRootName = '';
    treeRootContainerEl = null;
    treePathIndex = new Map();
    selectedFolderRel = null;
    selectedTreeRel = null;
    closeExplorerContextMenu();
    if (treeView) treeView.replaceChildren();
    updateExplorerFilterEnabled();
    updateFolderSelection();
    updateExplorerSelection();
    disconnectWorkspaceEvents();
    connectWorkspaceEvents();
    showStatus('Default storage folder changed. Reopen a folder to display its files.', 'success');
  });

  function disconnectWorkspaceEvents() {
    if (workspaceEventSource) {
      workspaceEventSource.close();
      workspaceEventSource = null;
    }
    if (fsFlushTimer) { clearTimeout(fsFlushTimer); fsFlushTimer = null; }
    pendingFsEvents = [];
  }

  function watchWorkspaceAt(absolutePath) {
    disconnectWorkspaceEvents();
    fetch('/watch-workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: absolutePath }),
    })
      .then(handleJsonResponse)
      .then((data) => {
        if (data.status !== 'success') console.warn('BoronCode: watcher start failed:', data.message);
      })
      .catch(() => { })
      .then(() => connectWorkspaceEvents());
  }

  function stopWatchingWorkspace() {
    disconnectWorkspaceEvents();
    try {
      fetch('/unwatch-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        keepalive: true,
      }).catch(() => { });
    } catch (err) { /* server unreachable; nothing to release */ }
  }

  window.addEventListener('pagehide', () => stopWatchingWorkspace());


  const aiModalBtn = el('aiModalBtn');
  const apiformOverlay = el('apiformOverlay');
  const apiFormCloseBtn = el('apiFormCloseBtn');
  const btnExternalApi = el('btnExternalApi');
  const btnLocalModel = el('btnLocalModel');
  const sectionExternalApi = el('sectionExternalApi');
  const sectionLocalModel = el('sectionLocalModel');
  const apiProviderSelect = el('apiProviderSelect');
  const apiGatewayInput = el('apiGatewayInput');
  const apiModelInput = el('apiModelInput');
  const apiKeyInput = el('apiKeyInput');
  const toggleApiKeyVisBtn = el('toggleApiKeyVisBtn');
  const btnConnectApi = el('btnConnectApi');
  const localModelPathInput = el('localModelPathInput');
  const btnBrowseLocalModel = el('btnBrowseLocalModel');
  const btnLoadLocalModel = el('btnLoadLocalModel');
  const btnEnlightenMe = el('btnEnlightenMe');
  const localSetupToggle = el('localSetupToggle');
  const localSetupGuide = el('localSetupGuide');
  const folderPickerLocal = el('folderPickerLocal');
  const enlightenResultsArea = el('enlightenResultsArea');
  const foundModelsSelect = el('foundModelsSelect');
  const btnUseFoundModel = el('btnUseFoundModel');
  const apiFormStatus = el('apiFormStatus');

  const aiFloatingPopup = el('aiFloatingPopup');
  const aiPopupHeader = el('aiPopupHeader');
  const aiPopupTitle = el('aiPopupTitle');
  const aiPopupCloseBtn = el('aiPopupCloseBtn');
  const aiPopupConfigBtn = el('aiPopupConfigBtn');
  const aiPopupBody = el('aiPopupBody');
  const aiPopupInput = el('aiPopupInput');
  const aiPopupSendBtn = el('aiPopupSendBtn');

  let isAiConfigured = false;
  let activeAiProvider = 'AI Assistant';
  let activeAiKey = '';
  let activeModelPath = '';


  if (aiModalBtn) {
    aiModalBtn.addEventListener('click', (e) => {
      if (e.shiftKey) { if (apiformOverlay) apiformOverlay.classList.remove('hidden'); return; }
      if (isAiConfigured && aiFloatingPopup) {
        if (aiFloatingPopup.classList.contains('hidden')) aiFloatingPopup.classList.remove('hidden');
        else if (apiformOverlay) apiformOverlay.classList.remove('hidden');
      } else if (apiformOverlay) {
        apiformOverlay.classList.remove('hidden');
      }

    });
  }

  if (apiFormCloseBtn && apiformOverlay) apiFormCloseBtn.addEventListener('click', () => apiformOverlay.classList.add('hidden'));
  if (aiPopupConfigBtn && apiformOverlay) aiPopupConfigBtn.addEventListener('click', () => apiformOverlay.classList.remove('hidden'));
  if (aiPopupCloseBtn && aiFloatingPopup) aiPopupCloseBtn.addEventListener('click', () => aiFloatingPopup.classList.add('hidden'));

  if (btnExternalApi && btnLocalModel) {
    btnExternalApi.addEventListener('click', () => {
      btnExternalApi.classList.add('active'); btnLocalModel.classList.remove('active');
      if (sectionExternalApi) sectionExternalApi.classList.remove('hidden');
      if (sectionLocalModel) sectionLocalModel.classList.add('hidden');
    });
    btnLocalModel.addEventListener('click', () => {
      btnLocalModel.classList.add('active'); btnExternalApi.classList.remove('active');
      if (sectionLocalModel) sectionLocalModel.classList.remove('hidden');
      if (sectionExternalApi) sectionExternalApi.classList.add('hidden');
    });
  }

  if (toggleApiKeyVisBtn && apiKeyInput) {
    toggleApiKeyVisBtn.addEventListener('click', () => {
      if (apiKeyInput.type === 'password') { apiKeyInput.type = 'text'; toggleApiKeyVisBtn.textContent = 'Hide'; }
      else { apiKeyInput.type = 'password'; toggleApiKeyVisBtn.textContent = 'Show'; }
    });
  }

  if (btnConnectApi) {
    btnConnectApi.addEventListener('click', () => {
      const provider = sanitizeInput(apiProviderSelect ? apiProviderSelect.value : '');
      const apiKey = sanitizeInput(apiKeyInput ? apiKeyInput.value : '');
      const gatewayUrl = sanitizeInput(apiGatewayInput ? apiGatewayInput.value : '');
      const modelName = sanitizeInput(apiModelInput ? apiModelInput.value : '');
      const effectiveProvider = gatewayUrl ? 'Custom' : provider;

      if (!effectiveProvider || (!apiKey && effectiveProvider !== 'Custom')) {
        if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'Please select a provider and enter your API key.'; }
        return;
      }
      if (effectiveProvider === 'Custom' && !gatewayUrl) {
        if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'Please enter a gateway URL for custom API connections.'; }
        return;
      }
      fetch('/api/verify-external-api', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: effectiveProvider, apiKey, gatewayUrl, modelName })
      })
        .then(handleJsonResponse)
        .then(data => {
          if (data.status === 'success') {
            isAiConfigured = true;
            activeAiProvider = effectiveProvider; activeAiKey = apiKey; activeModelPath = gatewayUrl;
            if (apiFormStatus) { apiFormStatus.className = 'apiform-status success'; apiFormStatus.textContent = data.message; }
            setTimeout(() => {
              if (apiformOverlay) apiformOverlay.classList.add('hidden');
              openAiPopup('\u{1F916} AI Assistant (' + effectiveProvider + ')', 'Connected to ' + effectiveProvider + ' API successfully!');
            }, 400);
          } else if (apiFormStatus) {
            apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = data.message || 'API connection failed.';
          }
        })
        .catch(err => { if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'Connection error: ' + err; } });
    });
  }

  if (btnBrowseLocalModel && localModelPathInput) {
    btnBrowseLocalModel.addEventListener('click', () => {
      const p = prompt('Enter or paste local model file path:');
      if (p) localModelPathInput.value = sanitizeInput(p);
    });
  }

  if (btnLoadLocalModel) {
    btnLoadLocalModel.addEventListener('click', () => {
      const modelPath = sanitizeInput(localModelPathInput ? localModelPathInput.value : '');
      if (!modelPath) {
        if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'Please enter a local model file path.'; }
        return;
      }
      fetch('/api/verify-local-model', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelPath })
      })
        .then(handleJsonResponse)
        .then(data => {
          if (data.status === 'success' || data.status === 'warning') {
            isAiConfigured = true;
            activeAiProvider = 'Local (' + data.modelName + ')'; activeModelPath = data.modelPath;
            if (apiFormStatus) { apiFormStatus.className = 'apiform-status success'; apiFormStatus.textContent = data.message; }
            setTimeout(() => {
              if (apiformOverlay) apiformOverlay.classList.add('hidden');
              openAiPopup('\u{1F916} Local Model (' + data.modelName + ')', 'Loaded local model: ' + data.modelPath);
            }, 400);
          } else if (apiFormStatus) {
            apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = data.message || 'Model loading failed.';
          }
        })
        .catch(err => { if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'Model verification error: ' + err; } });
    });
  }

  if (localSetupToggle && localSetupGuide) {
    localSetupToggle.addEventListener('click', () => {
      const expanded = localSetupGuide.classList.toggle('hidden');
      localSetupToggle.setAttribute('aria-expanded', String(!expanded));
    });
  }

  if (btnEnlightenMe && folderPickerLocal) {
    btnEnlightenMe.addEventListener('click', () => {
      alert('Enlighten Me: select folder(s) to search for local AI model files (.gguf, .bin, .safetensors, .onnx, .pth, .pt).');
      folderPickerLocal.click();
    });
    folderPickerLocal.addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const filePaths = files.map(f => f.webkitRelativePath || f.name);
      fetch('/api/search-local-models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: filePaths })
      })
        .then(handleJsonResponse)
        .then(data => {
          if (data.status === 'success' && data.models && data.models.length) {
            if (foundModelsSelect) {
              foundModelsSelect.innerHTML = '';
              data.models.forEach(m => {
                const opt = document.createElement('option');
                opt.value = m; opt.textContent = m;
                foundModelsSelect.appendChild(opt);
              });
            }
            if (enlightenResultsArea) enlightenResultsArea.classList.remove('hidden');
            if (apiFormStatus) { apiFormStatus.className = 'apiform-status success'; apiFormStatus.textContent = 'Found ' + data.models.length + ' model file(s)!'; }
          } else {
            if (apiFormStatus) { apiFormStatus.className = 'apiform-status error'; apiFormStatus.textContent = 'No local model files found in selected folders.'; }
          }
        });
    });
  }

  if (btnUseFoundModel && foundModelsSelect && localModelPathInput) {
    btnUseFoundModel.addEventListener('click', () => {
      const m = foundModelsSelect.value;
      if (m) { localModelPathInput.value = sanitizeInput(m); if (btnLoadLocalModel) btnLoadLocalModel.click(); }
    });
  }

  function openAiPopup(title, sysMsg) {
    if (!aiFloatingPopup) return;
    if (aiPopupTitle) aiPopupTitle.textContent = title;
    if (aiPopupBody) aiPopupBody.innerHTML = '<div class="ai-popup-msg system">' + sanitizeInput(sysMsg) + '</div>';
    aiFloatingPopup.classList.remove('hidden');
  }

  // Drag the floating popup
  if (aiPopupHeader && aiFloatingPopup) {
    let dragging = false, ox = 0, oy = 0;
    aiPopupHeader.addEventListener('mousedown', (e) => {
      dragging = true; ox = e.clientX - aiFloatingPopup.offsetLeft; oy = e.clientY - aiFloatingPopup.offsetTop;
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      aiFloatingPopup.style.left = (e.clientX - ox) + 'px';
      aiFloatingPopup.style.top = (e.clientY - oy) + 'px';
      aiFloatingPopup.style.bottom = 'auto'; aiFloatingPopup.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => { dragging = false; });
  }

  function sendAiPrompt() {
    if (!aiPopupInput) return;
    const prompt = sanitizeInput(aiPopupInput.value);
    if (!prompt) return;
    aiPopupInput.value = '';
    if (aiPopupBody) {
      const m = document.createElement('div');
      m.className = 'ai-popup-msg user'; m.textContent = prompt;
      aiPopupBody.appendChild(m); aiPopupBody.scrollTop = aiPopupBody.scrollHeight;
    }
    const gatewayUrl = sanitizeInput(apiGatewayInput ? apiGatewayInput.value : '');
    const modelName = sanitizeInput(apiModelInput ? apiModelInput.value : '');
    const effectiveProvider = gatewayUrl ? 'Custom' : activeAiProvider;
    fetch('/api/ai-chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        provider: effectiveProvider,
        apiKey: activeAiKey,
        modelPath: activeModelPath,
        gatewayUrl,
        modelName,
        codeContext: getEditorContent()
      })
    })
      .then(handleJsonResponse)
      .then(data => {
        if (aiPopupBody) {
          const m = document.createElement('div');
          m.className = 'ai-popup-msg assistant'; m.textContent = data.reply || 'Request completed.';
          aiPopupBody.appendChild(m); aiPopupBody.scrollTop = aiPopupBody.scrollHeight;
        }
      })
      .catch(err => {
        if (aiPopupBody) {
          const m = document.createElement('div');
          m.className = 'ai-popup-msg system'; m.textContent = 'Error: ' + err;
          aiPopupBody.appendChild(m); aiPopupBody.scrollTop = aiPopupBody.scrollHeight;
        }
      });
  }

  if (aiPopupSendBtn) aiPopupSendBtn.addEventListener('click', sendAiPrompt);
  if (aiPopupInput) aiPopupInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendAiPrompt(); }
  });

  if (linesStatusText) linesStatusText.textContent = 'Hide Line Numbers';

  if (treeView) {
    treeView.addEventListener('click', (event) => {
      if (!event.target.closest || !event.target.closest('[data-tree-path]')) {
        selectedFolderRel = null;
        selectedTreeRel = null;
        updateFolderSelection();
        updateExplorerSelection();
      }
    });
    treeView.addEventListener('contextmenu', (event) => {
      const row = event.target.closest && event.target.closest('.tree-file, .tree-folder');
      if (!row) return;
      if (!row.dataset.treePath) {
        event.preventDefault();
        return;
      }
      const entry = treePathIndex.get(pathCompareKey(row.dataset.treePath));
      if (!entry) return;
      event.preventDefault();
      showExplorerContextMenu(entry, event);
    });
    treeView.addEventListener('dragstart', handleTreeDragStart);
    treeView.addEventListener('dragover', handleTreeDragOver);
    treeView.addEventListener('dragleave', handleTreeDragLeave);
    treeView.addEventListener('drop', handleTreeDrop);
    treeView.addEventListener('dragend', handleTreeDragEnd);
  }

  if (explorerContextMenu) {
    explorerContextMenu.addEventListener('click', (event) => {
      event.stopPropagation();
      const action = event.target.closest && event.target.closest('[data-explorer-action]');
      if (!action) return;
      closeExplorerContextMenu();
      const entry = selectedTreeRel
        ? treePathIndex.get(pathCompareKey(selectedTreeRel)) : null;
      if (!entry) return;
      if (action.dataset.explorerAction === 'rename') beginInlineRename(entry);
      else if (action.dataset.explorerAction === 'delete') deleteTreeEntry(entry);
    });
  }
  document.addEventListener('click', (event) => {
    if (explorerContextMenu && !explorerContextMenu.contains(event.target)) closeExplorerContextMenu();
  });
  window.addEventListener('resize', closeExplorerContextMenu);
  if (treeView) treeView.addEventListener('scroll', closeExplorerContextMenu, true);

  // Watch the server workspace by default; opening a folder via the
  // desktop dialog repoints the watcher at that folder, and handle-backed
  // pickers (which expose no absolute path) stop it in openFolderPicker.
  connectWorkspaceEvents();

  console.log('BoronCode: UI initialized. File menu handlers bound.');
});
