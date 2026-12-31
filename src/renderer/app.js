// ShotTap renderer.
//
// Plain DOM, no framework: state lives in one object, each region of the UI has
// a render function, and every control is wired to a real main-process action.

(function () {
  const icons = window.SCIcons;
  const format = window.SCFormat;
  const api = window.shottap;

  const VIEWS = {
    captures: { label: "Captures", icon: "image", group: "library" },
    recordings: { label: "Recordings", icon: "video", group: "library" },
    clipboard: { label: "Clipboard", icon: "clipboard", group: "library" },
    favorites: { label: "Favorites", icon: "star", group: "library" },
    trash: { label: "Trash", icon: "trash", group: "library" },
    similar: { label: "Reverse Search", icon: "imageSearch", group: "tools" },
    editor: { label: "Editor", icon: "pencil", group: "tools" },
    hotkeys: { label: "Hotkeys", icon: "keyboard", group: "settings" },
    general: { label: "General", icon: "sliders", group: "settings" },
    appearance: { label: "Appearance", icon: "palette", group: "settings" },
    about: { label: "About ShotTap", icon: "info", group: "settings" }
  };

  const GROUPS = [
    { id: "library", title: "Capture library" },
    { id: "tools", title: "Tools" },
    { id: "settings", title: "Settings" }
  ];

  const ACTIONS = [
    {
      id: "screenshotArea",
      label: "Screenshot Area",
      kind: "screenshot",
      icon: "screenshotArea",
      description: "Drag a region and save it as an image"
    },
    {
      id: "screenshotFullScreen",
      label: "Screenshot Full Screen",
      kind: "screenshot",
      icon: "screenshotFull",
      description: "Capture the display under the pointer"
    },
    {
      id: "recordArea",
      label: "Record Area",
      kind: "record",
      icon: "recordArea",
      description: "Record a region as video — press again to stop"
    },
    {
      id: "recordFullScreen",
      label: "Record Full Screen",
      kind: "record",
      icon: "recordFull",
      description: "Record a whole display — press again to stop"
    },
    {
      id: "copyAll",
      label: "Copy All",
      kind: "utility",
      icon: "copy",
      description: "Put every capture from this session on the clipboard"
    },
    {
      id: "copyLatest",
      label: "Copy Latest Capture",
      kind: "utility",
      icon: "copy",
      description: "Copy the most recent saved screenshot to the clipboard"
    },
    {
      id: "clearAll",
      label: "Clear All",
      kind: "utility",
      icon: "close",
      description: "Clear the current session capture queue"
    },
    {
      id: "emptyTrash",
      label: "Empty Trash",
      kind: "utility",
      icon: "trash",
      description: "Permanently delete everything already in Trash"
    }
  ];

  const QUICK_ACTION_GROUPS = [
    { kind: "screenshot", title: "Screenshot", ids: ["screenshotArea", "screenshotFullScreen"] },
    { kind: "record", title: "Record", ids: ["recordArea", "recordFullScreen"] },
    { kind: "utility", title: "Utility", ids: ["copyAll"] }
  ];

  const state = {
    view: "captures",
    settings: null,
    info: null,
    items: [],
    sessionItemIds: [],
    lastCopy: null,
    recording: { state: "idle" },
    checkedIds: new Set(),
    updateCheck: null,
    layout: "grid",
    sort: "newest",
    filter: "all",
    search: "",
    listeningAction: null,
    searchState: {
      query: null,
      status: "idle",
      progress: null,
      results: [],
      scanned: 0,
      totalFound: 0,
      truncated: false,
      message: ""
    }
  };

  // Mirrors SEARCH_IMAGE_EXTENSIONS in shared/constants.js; the renderer checks
  // first so dropping a non-image gets a clear message instead of a decode
  // failure from the main process.
  const SEARCHABLE_EXTENSIONS = ["png", "jpg", "jpeg", "bmp"];
  // Mirrors SEARCH_MAX_FILE_BYTES: the query image is read, IPC-shipped and
  // decoded, so it gets the same cap as searched files.
  const QUERY_MAX_BYTES = 50 * 1024 * 1024;

  const elements = {
    nav: document.getElementById("nav"),
    main: document.getElementById("main"),
    infoDialog: document.getElementById("infoDialog"),
    toastHost: document.getElementById("toastHost"),
    recordingBar: document.getElementById("recordingBar"),
    recordingTime: document.getElementById("recordingTime"),
    stopRecordingButton: document.getElementById("stopRecordingButton"),
    stopRecordingIcon: document.getElementById("stopRecordingIcon"),
    brandShortcut: document.getElementById("brandShortcut"),
    quickCapture: document.getElementById("quickCapture"),
    quickCaptureIcon: document.getElementById("quickCaptureIcon"),
    quickCaptureShortcut: document.getElementById("quickCaptureShortcut"),
    storageCard: document.getElementById("storageCard"),
    storageIcon: document.getElementById("storageIcon"),
    storagePath: document.getElementById("storagePath")
  };

  let recordingTimer = null;
  let openMenu = null;
  let infoItemId = null;
  let infoTrigger = null;
  let selectionDrag = null;
  let suppressDragClick = false;
  let previewTimer = null;
  let clickedItem = null;
  const PREVIEW_DELAY = 250;
  const DOUBLE_CLICK_TIME = 500;

  // -------------------------------------------------------------------------
  // Derived data
  // -------------------------------------------------------------------------
  const isLive = (item) => !item.trashedAt;

  function itemsForView(view) {
    const items = state.items;

    switch (view) {
      case "captures":
        return items.filter((item) => isLive(item) && item.type === "image");
      case "recordings":
        return items.filter((item) => isLive(item) && item.type === "video");
      case "favorites":
        return items.filter((item) => isLive(item) && item.favorite);
      case "trash":
        return items.filter((item) => item.trashedAt);
      case "clipboard":
        return state.sessionItemIds
          .map((id) => items.find((item) => item.id === id))
          .filter((item) => item && isLive(item));
      case "editor":
        return items.filter((item) => isLive(item) && item.type === "image");
      default:
        return [];
    }
  }

  function counts() {
    return {
      captures: itemsForView("captures").length,
      recordings: itemsForView("recordings").length,
      clipboard: itemsForView("clipboard").length,
      favorites: itemsForView("favorites").length,
      trash: itemsForView("trash").length
    };
  }

  function applyFilters(items) {
    const search = state.search.trim().toLowerCase();

    let result = items.filter((item) => {
      if (state.filter === "favorites" && !item.favorite) {
        return false;
      }

      if (state.filter === "area" && item.source !== "area") {
        return false;
      }

      if (state.filter === "fullscreen" && item.source !== "fullscreen") {
        return false;
      }

      if (!search) {
        return true;
      }

      return [item.name, item.format, format.sourceLabel(item.source), format.shortDate(item.createdAt)]
        .join(" ")
        .toLowerCase()
        .includes(search);
    });

    const sorters = {
      newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
      oldest: (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
      name: (a, b) => a.name.localeCompare(b.name),
      size: (a, b) => b.size - a.size
    };

    return result.sort(sorters[state.sort] || sorters.newest);
  }

  const supportsMultiSelect = (view) => view === "captures" || view === "recordings";

  function selectionCheckbox(item) {
    if (!supportsMultiSelect(state.view)) return "";

    return `<input class="item-checkbox" type="checkbox" data-check-item="${item.id}" ${state.checkedIds.has(item.id) ? "checked" : ""} aria-label="Select ${format.escapeHtml(item.name)}" />`;
  }

  function shortcutFor(action) {
    return state.settings?.shortcuts?.[action] || "";
  }

  function shortcutStatusFor(action) {
    return state.settings?.shortcutStatus?.[action]?.status || "failed";
  }

  const isRecording = () => state.recording.state === "recording" || state.recording.state === "preparing";

  // -------------------------------------------------------------------------
  // Chrome
  // -------------------------------------------------------------------------
  function renderStaticChrome() {
    elements.quickCaptureIcon.innerHTML = icons.icon("screenshotArea", { size: 18 });
    elements.storageIcon.innerHTML = icons.icon("folder", { size: 15 });
    elements.stopRecordingIcon.innerHTML = icons.icon("stop", { size: 14 });
  }

  function renderNav() {
    const count = counts();

    elements.nav.innerHTML = GROUPS.map((group) => {
      const items = Object.entries(VIEWS)
        .filter(([, view]) => view.group === group.id)
        .map(([id, view]) => {
          const badge =
            count[id] !== undefined ? `<span class="nav-count">${count[id].toLocaleString()}</span>` : "";

          return `
            <button class="nav-item" type="button" data-view="${id}" ${state.view === id ? 'aria-current="page"' : ""} title="${view.label}">
              ${icons.icon(view.icon, { size: 17 })}
              <span class="nav-label">${view.label}</span>
              ${badge}
            </button>`;
        })
        .join("");

      return `<div class="nav-heading">${group.title}</div>${items}`;
    }).join("");
  }

  function renderSidebarShortcut() {
    const accelerator = shortcutFor("screenshotArea");
    const active = shortcutStatusFor("screenshotArea") === "active";
    elements.brandShortcut.textContent = active ? accelerator : "Shortcut off";
    elements.brandShortcut.title = active
      ? `Screenshot Area: ${format.accelerator(accelerator)}`
      : "The Screenshot Area shortcut is not registered — open Hotkeys";
    elements.quickCaptureShortcut.textContent = active ? accelerator : "—";
    elements.storagePath.textContent = state.settings?.saveDirectory || "—";
    elements.storageCard.title = `Open ${state.settings?.saveDirectory || "the ShotTap folder"}`;
  }

  function renderRecordingBar() {
    const active = isRecording();
    elements.recordingBar.hidden = !active;

    if (recordingTimer) {
      clearInterval(recordingTimer);
      recordingTimer = null;
    }

    if (!active) {
      return;
    }

    const tick = () => {
      const startedAt = state.recording.startedAt;
      elements.recordingTime.textContent = startedAt ? format.duration(Date.now() - startedAt) : "00:00";
    };

    tick();
    recordingTimer = setInterval(tick, 500);
  }

  // -------------------------------------------------------------------------
  // Quick capture panel
  // -------------------------------------------------------------------------
  function actionCard(action) {
    const status = shortcutStatusFor(action.id);
    const accelerator = shortcutFor(action.id);
    const recordingNow = isRecording() && action.kind === "record";
    const label = recordingNow ? "Stop Recording" : action.label;
    const iconName = recordingNow ? "stop" : action.icon;
    const disabled = isRecording() && action.kind !== "record" && action.id !== "copyAll";

    const shortcutLine =
      status === "active"
        ? `<kbd>${format.escapeHtml(accelerator)}</kbd>`
        : `<span class="shortcut-warning">${status === "conflict" ? "Shortcut conflict" : "Shortcut inactive"}</span>`;

    return `
      <button class="action-card ${recordingNow ? "recording" : ""}" type="button" data-action="${action.id}" data-kind="${action.kind}" ${disabled ? "disabled" : ""} title="${format.escapeHtml(action.description)}">
        <span class="action-icon">${icons.icon(iconName, { size: 21 })}</span>
        <span class="action-name">${format.escapeHtml(label)}</span>
        ${shortcutLine}
      </button>`;
  }

  function renderQuickPanel() {
    return `
      <section class="panel hotkey-panel">
        <div class="hotkey-head">
          <span class="hotkey-head-icon">${icons.icon("zap", { size: 19 })}</span>
          <div class="hotkey-head-text">
            <h2>Capture faster with hotkeys</h2>
            <p>ShotTap runs in the background — every action below has a global shortcut that works from any application.</p>
          </div>
          <button class="button" type="button" data-navigate="hotkeys">${icons.icon("keyboard", { size: 16 })} Customize Hotkeys</button>
        </div>
        <div class="action-groups">
          ${QUICK_ACTION_GROUPS.map(
            (group) => `
            <div class="action-group" data-kind="${group.kind}">
              <div class="action-group-title">
                ${icons.icon(group.kind === "screenshot" ? "image" : group.kind === "record" ? "recordFull" : "copy", { size: 13 })}
                ${group.title}
              </div>
              <div class="action-list">
                ${group.ids.map((id) => actionCard(ACTIONS.find((action) => action.id === id))).join("")}
              </div>
            </div>`
          ).join("")}
        </div>
      </section>`;
  }

  // -------------------------------------------------------------------------
  // Library views
  // -------------------------------------------------------------------------
  function thumbFor(item) {
    if (item.thumb) {
      return `<img src="${format.mediaUrl(item.thumb, item.editedAt || item.createdAt)}" alt="" loading="lazy" />`;
    }

    if (item.type === "image") {
      return `<img src="${format.mediaUrl(item.relPath, item.editedAt || item.createdAt)}" alt="" loading="lazy" />`;
    }

    return `<span class="thumb-fallback">${icons.icon("video", { size: 26 })}</span>`;
  }

  function mediaCard(item) {
    return `
      <article class="media-card" data-id="${item.id}" data-checked="${state.checkedIds.has(item.id)}" tabindex="0">
        <div class="media-thumb">
          ${thumbFor(item)}
          <span class="thumb-badge">${format.escapeHtml(item.format || (item.type === "video" ? "WEBM" : "PNG"))}</span>
          ${item.type === "video" ? `<span class="thumb-duration">${format.duration(item.durationMs)}</span><span class="thumb-play"><span>${icons.icon("play", { size: 16 })}</span></span>` : ""}
        </div>
        ${selectionCheckbox(item)}
        <div class="media-body">
          <div class="media-title-row">
            <span class="media-title" title="${format.escapeHtml(item.name)}">${format.escapeHtml(item.name)}</span>
            <button class="star-button" type="button" data-star="${item.id}" aria-pressed="${item.favorite}" aria-label="${item.favorite ? "Remove from favorites" : "Add to favorites"}" title="${item.favorite ? "Remove from favorites" : "Add to favorites"}">${icons.icon("star", { size: 15 })}</button>
            <button class="star-button" type="button" data-menu="${item.id}" aria-label="More actions" title="More actions">${icons.icon("more", { size: 15 })}</button>
          </div>
          <div class="media-meta">
            <span>${format.shortDate(item.createdAt)}</span>
            <span class="dot-sep">${format.fileSize(item.size)}</span>
          </div>
        </div>
      </article>`;
  }

  function mediaRow(item) {
    const thumbnail = item.thumb || (item.type === "image" ? item.relPath : null);

    return `
      <article class="media-row" tabindex="0" data-id="${item.id}" data-checked="${state.checkedIds.has(item.id)}">
        ${thumbnail ? `<img class="row-thumb" src="${format.mediaUrl(thumbnail, item.editedAt || item.createdAt)}" alt="" loading="lazy" />` : `<span class="row-thumb row-video-placeholder">${icons.icon("video", { size: 18 })}</span>`}
        <span class="row-name">${format.escapeHtml(item.name)}</span>
        <span class="row-meta">${format.escapeHtml(item.format)}${item.type === "video" ? ` · ${format.duration(item.durationMs)}` : ""}</span>
        <span class="row-meta hide-narrow">${item.width} × ${item.height} · ${format.sourceLabel(item.source)}</span>
        <span class="row-meta">${format.fileSize(item.size)}</span>
        <span class="row-actions">
          ${selectionCheckbox(item)}
          <button class="star-button" type="button" data-star="${item.id}" aria-pressed="${item.favorite}" aria-label="Toggle favorite" title="Toggle favorite">${icons.icon("star", { size: 15 })}</button>
          <button class="star-button" type="button" data-menu="${item.id}" aria-label="More actions" title="More actions">${icons.icon("more", { size: 15 })}</button>
        </span>
      </article>`;
  }

  const EMPTY_STATES = {
    captures: {
      icon: "image",
      title: "No screenshots yet",
      body: "Use Screenshot Area or Screenshot Full Screen above — or press the hotkey from any application without opening ShotTap.",
      action: "screenshotArea"
    },
    recordings: {
      icon: "video",
      title: "No recordings yet",
      body: "Start a screen or area recording using the controls above, or press your recording hotkey from anywhere.",
      action: "recordFullScreen"
    },
    clipboard: {
      icon: "clipboard",
      title: "Nothing captured this session",
      body: "Everything you capture while ShotTap is running is queued here, ready for Copy All.",
      action: "screenshotArea"
    },
    favorites: {
      icon: "star",
      title: "No favorites yet",
      body: "Star a screenshot or recording and it will show up here for quick access.",
      action: null
    },
    trash: {
      icon: "trash",
      title: "Trash is empty",
      body: "Deleted captures wait here until you restore them or delete them permanently.",
      action: null
    },
    editor: {
      icon: "pencil",
      title: "Nothing to edit yet",
      body: "Take a screenshot and it will appear here, ready for markup.",
      action: "screenshotArea"
    },
    filtered: {
      icon: "search",
      title: "Nothing matches",
      body: "No capture matches the current search or filter. Clear them to see everything again.",
      action: null
    }
  };

  function emptyState(key) {
    const config = EMPTY_STATES[key] || EMPTY_STATES.captures;
    const action = config.action ? ACTIONS.find((entry) => entry.id === config.action) : null;
    const status = action ? shortcutStatusFor(action.id) : null;

    return `
      <div class="empty-state">
        <span class="empty-icon">${icons.icon(config.icon, { size: 24 })}</span>
        <h3>${config.title}</h3>
        <p>${config.body}</p>
        ${
          action
            ? `<div class="empty-hint">
                 <button class="button primary" type="button" data-action="${action.id}">${icons.icon(action.icon, { size: 15 })} ${action.label}</button>
                 ${status === "active" ? `<span>or press <kbd>${format.escapeHtml(shortcutFor(action.id))}</kbd> anywhere</span>` : ""}
               </div>`
            : ""
        }
      </div>`;
  }

  function libraryToolbar(view, total, shown) {
    const showTrashTools = view === "trash";
    const showCaptureTools = view === "captures";
    const showRecordingTools = view === "recordings";
    const showClipboardTools = view === "clipboard";
    const trashCount = counts().trash;

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>${VIEWS[view].label}</h1>
          <p>${shown === total ? `${total} item${total === 1 ? "" : "s"}` : `${shown} of ${total} items`}</p>
        </div>
        <div class="view-tools">
          ${
            showTrashTools
              ? `<button class="button" type="button" data-command="empty-trash" ${total === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Empty Trash</button>`
              : ""
          }
          ${
            showCaptureTools
              ? `<button class="button danger" type="button" data-command="trash-captures" ${total === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Clear Captures</button>
                 <button class="button" type="button" data-command="empty-trash" ${trashCount === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Empty Trash</button>`
              : ""
          }
          ${
            showRecordingTools
              ? `<button class="button danger" type="button" data-command="trash-recordings" ${total === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Clear Recordings</button>`
              : ""
          }
          ${
            showClipboardTools
              ? `<button class="button danger" type="button" data-command="trash-clipboard" ${total === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Move Queue to Trash</button>
                 <button class="button" type="button" data-command="clear-capture-queue" ${total === 0 ? "disabled" : ""}>${icons.icon("close", { size: 15 })} Clear Queue</button>
                 <button class="button" type="button" data-command="empty-trash" ${trashCount === 0 ? "disabled" : ""}>${icons.icon("trash", { size: 15 })} Empty Trash</button>`
              : ""
          }
          <div class="segmented" role="group" aria-label="Layout">
            <button type="button" data-layout="grid" aria-pressed="${state.layout === "grid"}" aria-label="Grid view" title="Grid view">${icons.icon("grid", { size: 15 })}</button>
            <button type="button" data-layout="list" aria-pressed="${state.layout === "list"}" aria-label="List view" title="List view">${icons.icon("list", { size: 15 })}</button>
          </div>
          <select class="field" data-control="sort" aria-label="Sort by">
            <option value="newest" ${state.sort === "newest" ? "selected" : ""}>Sort: Newest</option>
            <option value="oldest" ${state.sort === "oldest" ? "selected" : ""}>Sort: Oldest</option>
            <option value="name" ${state.sort === "name" ? "selected" : ""}>Sort: Name</option>
            <option value="size" ${state.sort === "size" ? "selected" : ""}>Sort: File size</option>
          </select>
          <select class="field" data-control="filter" aria-label="Filter">
            <option value="all" ${state.filter === "all" ? "selected" : ""}>All captures</option>
            <option value="favorites" ${state.filter === "favorites" ? "selected" : ""}>Favorites only</option>
            <option value="area" ${state.filter === "area" ? "selected" : ""}>Selected area</option>
            <option value="fullscreen" ${state.filter === "fullscreen" ? "selected" : ""}>Full screen</option>
          </select>
          <div class="search-box">
            ${icons.icon("search", { size: 15 })}
            <input class="field" type="search" data-control="search" placeholder="Search captures" aria-label="Search captures" value="${format.escapeHtml(state.search)}" />
          </div>
        </div>
      </div>`;
  }

  function renderSelectionToolbar() {
    const count = state.checkedIds.size;
    return `<div class="selection-toolbar" ${count ? "" : "hidden"} data-selection-toolbar>
      <strong data-selection-count role="status">${count} selected</strong>
      <button class="button small" type="button" data-command="copy-selected">${icons.icon("copy", { size: 15 })} Copy selected</button>
      <button class="button small" type="button" data-command="trash-selected">${icons.icon("trash", { size: 15 })} Move selected to Trash</button>
      <button class="button small" type="button" data-command="clear-selection">Clear selection</button>
    </div>`;
  }

  function renderLibraryView(view) {
    const all = itemsForView(view);
    const visible = applyFilters(all);
    const showQuickPanel = view === "captures" || view === "recordings";
    const multiSelect = supportsMultiSelect(view);
    if (multiSelect && state.checkedIds.size) {
      const visibleIds = new Set(visible.map((item) => item.id));
      state.checkedIds = new Set([...state.checkedIds].filter((id) => visibleIds.has(id)));
    }
    const selectionClass = multiSelect ? " media-selection" : "";
    const body =
      visible.length === 0
        ? emptyState(all.length === 0 ? view : "filtered")
        : state.layout === "grid"
          ? `<div class="media-grid${selectionClass}">${visible.map(mediaCard).join("")}</div>`
          : `<div class="media-list${selectionClass}">${visible.map(mediaRow).join("")}</div>`;

    const clipboardNote =
      view === "clipboard"
        ? `<div class="note" style="margin-bottom:16px">
             ${icons.icon("info", { size: 16 })}
             <span>
               This is the capture queue for the current ShotTap session — the exact set that
                <strong>Copy All</strong>, and every new screenshot while Auto copy is on, puts on the clipboard.
                ${state.lastCopy ? `Last copy: ${format.shortDate(state.lastCopy.at)} (${state.lastCopy.count} item${state.lastCopy.count === 1 ? "" : "s"}).` : "Nothing has been copied yet."}
              </span>
              <div class="note-actions">
                <button class="button small primary" type="button" data-action="copyAll" ${all.length === 0 ? "disabled" : ""}>${icons.icon("copy", { size: 14 })} Copy All</button>
                <button class="button small" type="button" data-command="clear-clipboard">${icons.icon("close", { size: 14 })} Clear Clipboard</button>
              </div>
            </div>`
        : "";

    return `${showQuickPanel ? renderQuickPanel() : ""}${libraryToolbar(view, all.length, visible.length)}${clipboardNote}${multiSelect ? renderSelectionToolbar() : ""}${body}`;
  }

  function renderEditorView() {
    const images = applyFilters(itemsForView("editor"));

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>Editor</h1>
          <p>Pick a screenshot to mark up. Recordings cannot be edited.</p>
        </div>
      </div>
      ${
        images.length === 0
          ? emptyState("editor")
          : `<div class="media-grid">${images.map((item) => mediaCard(item)).join("")}</div>`
      }`;
  }

  // -------------------------------------------------------------------------
  // Reverse search view
  // -------------------------------------------------------------------------
  function setQueryPreview(query) {
    const previous = state.searchState.query?.preview;

    if (previous && previous.startsWith("blob:")) {
      URL.revokeObjectURL(previous);
    }

    state.searchState.query = query;
  }

  function resetSearchState() {
    setQueryPreview(null);
    state.searchState.status = "idle";
    state.searchState.progress = null;
    state.searchState.results = [];
    state.searchState.scanned = 0;
    state.searchState.totalFound = 0;
    state.searchState.truncated = false;
    state.searchState.message = "";
  }

  function isSearchableFile(fileName) {
    const extension = String(fileName).split(".").pop().toLowerCase();

    return SEARCHABLE_EXTENSIONS.includes(extension);
  }

  function folderNameFor(folderPath) {
    const parts = String(folderPath).split(/[\\/]+/).filter(Boolean);

    return parts[parts.length - 1] || folderPath;
  }

  function parentNameFor(filePath) {
    const parts = String(filePath).split(/[\\/]+/).filter(Boolean);

    return parts.length > 1 ? parts[parts.length - 2] : "";
  }

  function searchResultCard(result) {
    const preview = result.preview
      ? `<img src="${result.preview}" alt="" loading="lazy" />`
      : `<span class="thumb-fallback">${icons.icon("image", { size: 26 })}</span>`;

    return `
      <article class="media-card result-card">
        <div class="media-thumb">
          ${preview}
          <span class="thumb-badge similarity-badge">${result.similarity}% match</span>
        </div>
        <div class="media-body">
          <div class="media-title-row">
            <span class="media-title" title="${format.escapeHtml(result.path)}">${format.escapeHtml(result.name)}</span>
          </div>
          <div class="media-meta">
            <span>${format.fileSize(result.size)}</span>
            <span class="dot-sep">${format.escapeHtml(result.libraryItemId ? "Library" : parentNameFor(result.path) || "Folder")}</span>
          </div>
          <div class="result-actions">
            <button class="button small" type="button" data-search-open="${format.escapeHtml(result.path)}">${icons.icon("open", { size: 13 })} Open</button>
            <button class="button small" type="button" data-search-reveal="${format.escapeHtml(result.path)}">${icons.icon("folder", { size: 13 })} Show in folder</button>
          </div>
        </div>
      </article>`;
  }

  function renderSimilarView() {
    const search = state.searchState;
    const folders = state.settings?.search?.folders || [];
    const wholeComputer = state.settings?.search?.wholeComputer === true;

    const summary =
      search.status === "searching"
        ? "Searching…"
        : search.status === "error"
          ? "Search failed"
          : search.status === "done"
            ? search.truncated
              ? `${search.results.length} match${search.results.length === 1 ? "" : "es"} in the newest ${search.scanned} of ${search.totalFound} images`
              : `${search.results.length} match${search.results.length === 1 ? "" : "es"} across ${search.scanned} image${search.scanned === 1 ? "" : "s"}`
            : "Find copies of an image stored on this computer";

    const chips = `
      <div class="scope-chips">
        <span class="scope-chip library">${icons.icon("image", { size: 13 })} Library</span>
        <button class="scope-chip toggle${wholeComputer ? " on" : ""}" type="button" data-command="search-whole-computer" aria-pressed="${wholeComputer}" title="${state.info?.os === "darwin" ? "Search your home folder" : "Search every drive on this computer (system folders excluded)"}">${icons.icon("monitor", { size: 13 })} ${state.info?.os === "darwin" ? "Home folder" : "Whole computer"}</button>
        ${folders
          .map(
            (folder) => `
            <span class="scope-chip" title="${format.escapeHtml(folder)}">
              ${icons.icon("folder", { size: 13 })}
              <span class="scope-chip-name">${format.escapeHtml(folderNameFor(folder))}</span>
              <button class="scope-chip-remove" type="button" data-remove-folder="${format.escapeHtml(folder)}" aria-label="Remove folder" title="Remove folder">${icons.icon("close", { size: 12 })}</button>
            </span>`
          )
          .join("")}
        <button class="scope-chip add" type="button" data-command="search-add-folder">${icons.icon("open", { size: 13 })} Add folder</button>
      </div>`;

    const previewInner = search.query?.preview
      ? `<img src="${search.query.preview}" alt="" />`
      : `<span class="drop-zone-icon">${icons.icon("imageSearch", { size: 30 })}</span>`;

    const dropZone = `
      <div class="drop-zone" id="dropZone">
        <div class="drop-zone-preview">${previewInner}</div>
        <div class="drop-zone-text">
          <h3>${search.query ? format.escapeHtml(search.query.name) : "Drop an image here"}</h3>
          <p>${
            search.query
              ? "Comparing this image against your library and the folders below."
              : "Or browse for a file. ShotTap looks for visual copies — PNG, JPG, JPEG and BMP — stored on this computer, fully offline."
          }</p>
          <div class="drop-zone-actions">
            <button class="button primary" type="button" data-command="search-browse">${icons.icon("open", { size: 15 })} Browse images…</button>
            ${search.query ? `<button class="button" type="button" data-command="search-new">${icons.icon("close", { size: 15 })} Start over</button>` : ""}
          </div>
        </div>
      </div>`;

    const progressBlock =
      search.status === "searching"
        ? `<div class="search-progress">
             <div class="progress-track"><div class="progress-bar" id="searchProgressBar" style="width: 8%"></div></div>
             <span class="search-progress-label" id="searchProgressLabel">Scanning folders…</span>
             <button class="button small" type="button" data-command="search-cancel">${icons.icon("close", { size: 13 })} Cancel</button>
           </div>`
        : "";

    let resultsBlock = "";

    if (search.status === "error") {
      resultsBlock = `
        <div class="empty-state">
          <span class="empty-icon">${icons.icon("alert", { size: 24 })}</span>
          <h3>Search failed</h3>
          <p>${format.escapeHtml(search.message || "That image could not be read.")}</p>
        </div>`;
    } else if (search.status === "done" && search.results.length === 0) {
      resultsBlock = `
        <div class="empty-state">
          <span class="empty-icon">${icons.icon("search", { size: 24 })}</span>
          <h3>No matches found</h3>
          <p>Searched ${search.scanned} image${search.scanned === 1 ? "" : "s"} — nothing looked like this one. The closest copies may have been cropped or heavily edited.</p>
        </div>`;
    } else if (search.status === "done") {
      resultsBlock = `<div class="media-grid">${search.results.map(searchResultCard).join("")}</div>`;
    }

    const truncatedNote =
      search.status === "done" && search.truncated
        ? `<div class="note" style="margin-top:16px">
             ${icons.icon("info", { size: 16 })}
             <span>
               The search scope holds ${search.totalFound.toLocaleString()} images — more unseen images than one pass can compare.
               This pass covered the newest ${search.scanned.toLocaleString()}, plus everything already indexed from earlier searches.
               Repeat the search to pick up where it left off, or pick a narrower folder for full coverage.
             </span>
           </div>`
        : "";

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>Reverse Search</h1>
          <p>${summary}</p>
        </div>
      </div>
      ${dropZone}
      ${progressBlock}
      ${resultsBlock}
      ${truncatedNote}
      ${chips}`;
  }

  // Applies a search response from the main process. Superseded results are
  // dropped silently — a newer search owns the view.
  function applySearchResult(result) {
    if (!result || result.superseded) {
      return;
    }

    if (!result.ok) {
      state.searchState.status = "error";
      state.searchState.message = result.message || "That image could not be read.";
      state.searchState.progress = null;
      state.searchState.results = [];
      renderMain();
      return;
    }

    if (result.query) {
      setQueryPreview(result.query);
    }

    state.searchState.status = "done";
    state.searchState.progress = null;
    state.searchState.results = result.results || [];
    state.searchState.scanned = result.scanned || 0;
    state.searchState.totalFound = result.totalFound || result.scanned || 0;
    state.searchState.truncated = Boolean(result.truncated);
    state.searchState.message = "";
    renderMain();
  }

  async function runImageSearch(file) {
    if (!isSearchableFile(file.name)) {
      showToast({
        message: "That is not a supported image. Drop a PNG, JPG, JPEG or BMP file — to search inside a folder, add it with Add folder below.",
        tone: "error"
      });
      return;
    }

    let buffer;

    try {
      if (file.size > QUERY_MAX_BYTES) {
        showToast({ message: "That image is larger than 50 MB — too large to compare.", tone: "error" });
        return;
      }

      buffer = await file.arrayBuffer();
    } catch (_error) {
      showToast({ message: "That file could not be read.", tone: "error" });
      return;
    }

    // Knowing the dropped file's path lets the search exclude the file itself
    // from its own results when it lives inside the search scope.
    const queryPath = typeof api.search.pathForFile === "function" ? api.search.pathForFile(file) : "";

    setQueryPreview({ name: file.name, preview: URL.createObjectURL(file) });
    state.searchState.status = "searching";
    state.searchState.progress = null;
    state.searchState.results = [];
    state.searchState.scanned = 0;
    state.searchState.totalFound = 0;
    state.searchState.truncated = false;
    state.searchState.message = "";
    renderMain();

    let result;

    try {
      result = await api.search.findByImage(buffer, queryPath);
    } catch (_error) {
      result = { ok: false, message: "The search failed unexpectedly. Please try again." };
    }

    applySearchResult(result);
  }

  async function findSimilarForItem(id) {
    navigate("similar");
    state.searchState.status = "searching";
    state.searchState.progress = null;
    state.searchState.results = [];
    state.searchState.scanned = 0;
    state.searchState.totalFound = 0;
    state.searchState.truncated = false;
    state.searchState.message = "";
    renderMain();

    let result;

    try {
      result = await api.search.findByItem(id);
    } catch (_error) {
      result = { ok: false, message: "The search failed unexpectedly. Please try again." };
    }

    applySearchResult(result);
  }

  // Progress events patch the DOM in place — a full re-render per chunk would
  // rebuild the grid dozens of times per search.
  function updateSearchProgressUi() {
    const bar = document.getElementById("searchProgressBar");
    const label = document.getElementById("searchProgressLabel");

    if (!bar || !label || state.searchState.status !== "searching") {
      return;
    }

    const progress = state.searchState.progress;

    if (!progress || progress.phase === "scan") {
      label.textContent =
        progress && progress.scanned > 0
          ? `Scanning folders… ${progress.scanned.toLocaleString()} images found`
          : "Scanning folders…";
      bar.style.width = "8%";
      return;
    }

    const total = progress.total || 0;
    const scanned = Math.min(progress.scanned || 0, total);

    label.textContent = total > 0 ? `Comparing ${scanned} of ${total} images…` : "Comparing images…";
    bar.style.width = total > 0 ? `${Math.round((scanned / total) * 100)}%` : "8%";
  }

  // -------------------------------------------------------------------------
  // Settings views
  // -------------------------------------------------------------------------
  function statusPill(action) {
    const status = shortcutStatusFor(action);
    const info = state.settings?.shortcutStatus?.[action] || {};
    const config = {
      active: { icon: "check", label: "Active" },
      failed: { icon: "alert", label: "Not registered" },
      conflict: { icon: "alert", label: "Conflict" },
      suspended: { icon: "minus", label: "Paused" }
    }[status] || { icon: "alert", label: "Unknown" };

    return `<span class="status-pill" data-status="${status}" title="${format.escapeHtml(info.message || config.label)}">${icons.icon(config.icon, { size: 13 })}${config.label}</span>`;
  }

  function renderHotkeysView() {
    return `
      <div class="view-head">
        <div class="view-title">
          <h1>Hotkeys</h1>
          <p>Active global shortcuts work while ShotTap is in the background.</p>
        </div>
      </div>
      <div class="settings-stack">
        <section class="panel setting-card">
          ${ACTIONS.map(
            (action) => `
            <div class="hotkey-row" data-kind="${action.kind}">
              <span class="hotkey-icon">${icons.icon(action.icon, { size: 18 })}</span>
              <div class="hotkey-info">
                <strong>${action.label}</strong>
                <span>${action.description}</span>
              </div>
              <div class="hotkey-binding">
                ${statusPill(action.id)}
                ${state.listeningAction === action.id
                  ? `<form class="shortcut-entry" data-shortcut-entry>
                      <input class="field" data-shortcut-text aria-label="Type the shortcut" placeholder="Ctrl+Shift+K" autocomplete="off" spellcheck="false" />
                      <button class="button small" type="submit">Save</button>
                      <button class="button small" type="button" data-command="cancel-shortcut">Cancel</button>
                    </form>`
                  : `<button class="shortcut-button" type="button" data-shortcut="${action.id}">${format.escapeHtml(format.accelerator(shortcutFor(action.id)))}</button>`}
              </div>
            </div>`
          ).join("")}
        </section>
        <div class="note">
          ${icons.icon("info", { size: 16 })}
          <span>
            Click a shortcut and press the new combination, or type it and select Save. Every other ShotTap shortcut is paused while you do, so the
            old binding cannot fire. If the operating system or another application already uses the combination, your current shortcut stays active. Press Esc to cancel.
          </span>
        </div>
        <div class="note">
          ${icons.icon("recordFull", { size: 16 })}
          <span>The recording shortcuts are toggles: the same keys that start a recording stop it, so a recording started while ShotTap is hidden can always be stopped from the keyboard.</span>
        </div>
      </div>`;
  }

  function settingRow({ title, description, control }) {
    return `
      <div class="setting-row">
        <div class="setting-text">
          <strong>${title}</strong>
          <span>${description}</span>
        </div>
        <div class="setting-control">${control}</div>
      </div>`;
  }

  function toggleControl(name, checked, label) {
    return `<input class="switch" type="checkbox" data-preference="${name}" ${checked ? "checked" : ""} aria-label="${format.escapeHtml(label)}" />`;
  }

  function renderGeneralView() {
    const preferences = state.settings.preferences;

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>General</h1>
          <p>Capture behaviour, recording quality and where ShotTap keeps your files.</p>
        </div>
      </div>
      <div class="settings-stack">
        <section class="panel setting-card">
          <div class="card-header">${icons.icon("image", { size: 16 })}<h2>After a screenshot</h2></div>
          ${settingRow({
            title: "Auto copy screenshots to clipboard",
            description: "Every screenshot is placed on the clipboard the moment it is taken. Once the session queue holds more than one, all of them go on together so a single paste drops the whole set.",
            control: toggleControl("autoCopyAfterCapture", preferences.autoCopyAfterCapture, "Auto copy screenshots to clipboard")
          })}
          ${settingRow({
            title: "Bring ShotTap forward after screenshot",
            description: "Off keeps the app in the background so you can paste into the window you were using.",
            control: toggleControl("bringToFrontAfterCapture", preferences.bringToFrontAfterCapture, "Bring ShotTap forward after screenshot")
          })}
        </section>

        <section class="panel setting-card">
          <div class="card-header">${icons.icon("recordFull", { size: 16 })}<h2>Recording</h2></div>
          ${settingRow({
            title: "Record system audio",
            description: state.info?.os === "win32" ? "Captures what the computer is playing. If the stream is unavailable, recording continues without system audio." : "System audio is available on Windows. You can enable microphone audio below.",
            control: state.info?.os === "win32" ? toggleControl("recordSystemAudio", preferences.recordSystemAudio, "Record system audio") : ""
          })}
          ${settingRow({
            title: "Record microphone",
            description: "Include your microphone in the recording.",
            control: toggleControl("recordMicrophone", preferences.recordMicrophone, "Record microphone")
          })}
          ${settingRow({
            title: "Recording quality",
            description: "Native records at the display's own resolution. The other options scale the video down before encoding.",
            control: `<select class="field" data-preference-select="recordingQuality" aria-label="Recording quality">
                ${["native", "1080p", "720p"]
                  .map(
                    (value) =>
                      `<option value="${value}" ${preferences.recordingQuality === value ? "selected" : ""}>${value === "native" ? "Native resolution" : value}</option>`
                  )
                  .join("")}
              </select>`
          })}
          ${settingRow({
            title: "Frame rate",
            description: "Frames per second requested from the display stream.",
            control: `<select class="field" data-preference-select="recordingFrameRate" aria-label="Frame rate">
                ${[24, 30, 60]
                  .map(
                    (value) =>
                      `<option value="${value}" ${Number(preferences.recordingFrameRate) === value ? "selected" : ""}>${value} FPS</option>`
                  )
                  .join("")}
              </select>`
          })}
          ${settingRow({
            title: "Recording format",
            description: "Recordings are written as WebM (VP9 when the encoder supports it, otherwise VP8) with Opus audio.",
            control: `<span class="badge">WEBM</span>`
          })}
        </section>

        <section class="panel setting-card">
          <div class="card-header">${icons.icon("folder", { size: 16 })}<h2>Save location</h2></div>
          ${settingRow({
            title: "ShotTap folder",
            description: `Screenshots go to <code>Screenshots</code>, recordings to <code>Recordings</code>, deleted items to <code>Trash</code>.<br />${format.escapeHtml(state.settings.saveDirectory)}`,
            control: `<button class="button" type="button" data-command="open-folder">${icons.icon("open", { size: 15 })} Open</button>
                      <button class="button" type="button" data-command="choose-folder">${icons.icon("folder", { size: 15 })} Change…</button>`
          })}
        </section>
      </div>`;
  }

  function renderAppearanceView() {
    const theme = state.settings.appearance.theme;
    const options = [
      { id: "system", title: "System", description: "Follow the Windows theme" },
      { id: "light", title: "Light", description: "Always light" },
      { id: "dark", title: "Dark", description: "Always dark" }
    ];

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>Appearance</h1>
          <p>The theme applies immediately and is remembered between launches.</p>
        </div>
      </div>
      <div class="settings-stack">
        <section class="panel setting-card">
          <div class="card-header">${icons.icon("palette", { size: 16 })}<h2>Theme</h2></div>
          <div class="theme-options">
            ${options
              .map(
                (option) => `
              <button class="theme-option" type="button" data-theme="${option.id}" aria-pressed="${theme === option.id}">
                <span class="theme-swatch" data-variant="${option.id}">
                  <span class="swatch-nav"></span>
                  <span class="swatch-body">
                    <span class="swatch-line accent" style="width:60%"></span>
                    <span class="swatch-line" style="width:85%"></span>
                    <span class="swatch-line" style="width:70%"></span>
                  </span>
                </span>
                <strong>${option.title}</strong>
                <span>${option.description}</span>
              </button>`
              )
              .join("")}
          </div>
        </section>
      </div>`;
  }

  function renderAboutView() {
    const info = state.info || {};
    const update = state.updateCheck;
    const checking = update?.status === "checking";
    const updateMessage = {
      checking: "Checking GitHub for the latest ShotTap release…",
      available: `ShotTap ${update?.latest} is available on GitHub.`,
      current: "You’re using the latest published release.",
      "local-newer": `Your local build is newer than the latest published release (${update?.latest}).`,
      unavailable: "Could not check for updates. Try again or open GitHub Releases."
    }[update?.status] || "";

    return `
      <div class="view-head">
        <div class="view-title">
          <h1>About ShotTap</h1>
          <p>Version and runtime information for this installation.</p>
        </div>
      </div>
      <div class="settings-stack">
        <section class="panel setting-card">
          <div class="about-head">
            <span class="about-mark"><img src="./assets/shottap-mark.png" alt="" /></span>
            <div>
              <h1>ShotTap</h1>
              <p>Fast screenshots and screen recordings driven by global hotkeys.</p>
            </div>
          </div>
          ${settingRow({ title: "Version", description: "Installed ShotTap build", control: `<span class="badge">${format.escapeHtml(info.version || "—")}</span>` })}
          ${settingRow({
            title: "Updates",
            description: `<span role="status">${format.escapeHtml(updateMessage || "Check GitHub for a newer release.")}</span>`,
            control: `<button class="button" type="button" data-command="check-for-updates" ${checking ? "disabled" : ""}>Check for updates</button>
              ${update && !checking ? '<button class="button" type="button" data-command="open-releases">GitHub Releases</button>' : ""}`
          })}
          ${settingRow({ title: "Electron", description: "Application runtime", control: `<span class="badge">${format.escapeHtml(info.electron || "—")}</span>` })}
          ${settingRow({ title: "Chromium", description: "Rendering and capture engine", control: `<span class="badge">${format.escapeHtml(info.chrome || "—")}</span>` })}
          ${settingRow({ title: "Node", description: "Main process runtime", control: `<span class="badge">${format.escapeHtml(info.node || "—")}</span>` })}
          ${settingRow({ title: "Platform", description: "Operating system and architecture", control: `<span class="badge">${format.escapeHtml(info.platform || "—")}</span>` })}
        </section>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // Capture information
  // -------------------------------------------------------------------------
  function cancelPreview() {
    clearTimeout(previewTimer);
    previewTimer = null;
  }

  // Wait briefly so a double click opens the default app without flashing the
  // preview first. A slower second click is handled by the dialog itself.
  function schedulePreview(id) {
    cancelPreview();
    const view = state.view;
    clickedItem = { id, at: performance.now() };
    previewTimer = setTimeout(() => {
      previewTimer = null;
      const item = state.items.find((entry) => entry.id === id);
      if (item && state.view === view && !openMenu && !window.SCEditor.isOpen()) {
        openItemInfo(item, { previewOnly: true });
      }
    }, PREVIEW_DELAY);
  }

  // Zoom is relative to the fitted picture, so 1 always means "whole picture".
  const ZOOM_MIN = 0.25;
  const ZOOM_MAX = 8;
  let previewZoom = null;

  function applyPreviewZoom(zoom = previewZoom?.zoom, anchor = { x: 0, y: 0 }) {
    const view = previewZoom;
    if (!view) return;

    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom));
    const ratio = next / view.zoom;
    const limitX = Math.max(0, (view.image.offsetWidth * next - view.viewport.clientWidth) / 2);
    const limitY = Math.max(0, (view.image.offsetHeight * next - view.viewport.clientHeight) / 2);
    view.x = Math.max(-limitX, Math.min(limitX, anchor.x - (anchor.x - view.x) * ratio));
    view.y = Math.max(-limitY, Math.min(limitY, anchor.y - (anchor.y - view.y) * ratio));
    view.zoom = next;
    view.image.style.transform = `translate(${view.x}px, ${view.y}px) scale(${next})`;
    view.viewport.classList.toggle("can-pan", limitX > 0 || limitY > 0);
    elements.infoDialog.querySelector("[data-zoom-level]").textContent = `${Math.round(next * 100)}%`;
  }

  function panPreview(dx, dy) {
    previewZoom.x += dx;
    previewZoom.y += dy;
    applyPreviewZoom();
  }

  function zoomPreview(command) {
    if (command === "in") applyPreviewZoom(previewZoom.zoom * 1.25);
    else if (command === "out") applyPreviewZoom(previewZoom.zoom / 1.25);
    else applyPreviewZoom(1);
  }

  function setupPreviewZoom() {
    const viewport = elements.infoDialog.querySelector(".info-preview");
    const image = viewport.querySelector("img");
    previewZoom = { viewport, image, zoom: 1, x: 0, y: 0 };
    let drag = null;

    viewport.addEventListener("wheel", (event) => {
      event.preventDefault();
      const box = viewport.getBoundingClientRect();
      applyPreviewZoom(previewZoom.zoom * Math.exp(-event.deltaY * 0.002), {
        x: event.clientX - box.left - box.width / 2,
        y: event.clientY - box.top - box.height / 2
      });
    }, { passive: false });
    viewport.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
      viewport.setPointerCapture(event.pointerId);
    });
    viewport.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag = { id: drag.id, x: event.clientX, y: event.clientY, moved: true };
      clickedItem = null;
      viewport.classList.add("panning");
      panPreview(dx, dy);
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      viewport.addEventListener(type, () => {
        drag = null;
        viewport.classList.remove("panning");
      });
    }
  }

  elements.infoDialog.addEventListener("keydown", (event) => {
    if (!previewZoom) return;
    const zoomKeys = { "+": "in", "=": "in", "-": "out", "0": "fit" };
    const panKeys = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] };
    if (zoomKeys[event.key]) zoomPreview(zoomKeys[event.key]);
    else if (panKeys[event.key]) panPreview(...panKeys[event.key]);
    else return;
    event.preventDefault();
  });

  function openItemInfo(item, { previewOnly = false } = {}) {
    cancelPreview();
    const dialog = elements.infoDialog;
    if (dialog.open) return;

    infoItemId = item.id;
    infoTrigger = elements.main.querySelector(`[${previewOnly ? "data-id" : "data-menu"}="${CSS.escape(item.id)}"]`);
    dialog.classList.toggle("preview-only", previewOnly);
    const isVideo = item.type === "video";
    const version = item.editedAt || item.createdAt;
    const inTrash = Boolean(item.trashedAt);
    const separator = state.info?.os === "win32" ? "\\" : "/";
    const directory = state.settings.saveDirectory.replace(/[\\/]$/, "");
    const fullPath = [directory, ...item.relPath.split("/")].join(separator);

    const preview = isVideo
      ? `<video src="${format.mediaUrl(item.relPath, version)}" controls preload="metadata" ${item.thumb ? `poster="${format.mediaUrl(item.thumb, version)}"` : ""}></video>`
      : `<img src="${format.mediaUrl(item.relPath, version)}" alt="${format.escapeHtml(item.name)}" draggable="false" />`;
    const zoomable = previewOnly && !isVideo;
    dialog.classList.toggle("zoomable", zoomable);

    dialog.innerHTML = `
      <div class="info-head">
        <div>
          <h2 id="infoTitle">${format.escapeHtml(item.name)}</h2>
          <p>${format.escapeHtml(item.format)} ${isVideo ? "video" : "image"}${inTrash ? " · in Trash" : ""}</p>
        </div>
        <form class="info-controls" method="dialog">
          ${zoomable ? `<button class="button small" type="button" data-zoom="out" aria-label="Zoom out" title="Zoom out (-)">−</button>
          <span class="zoom-level" data-zoom-level role="status">100%</span>
          <button class="button small" type="button" data-zoom="in" aria-label="Zoom in" title="Zoom in (+)">+</button>
          <button class="button small" type="button" data-zoom="fit" title="Fit to window (0)">Fit</button>` : ""}
          <button class="icon-button" type="submit" aria-label="Close" title="Close" autofocus>${icons.icon("close", { size: 16 })}</button>
        </form>
      </div>
      <div class="info-preview">${preview}</div>
      ${previewOnly ? "" : `<dl class="detail-list">
        <div class="detail-row"><dt>Captured</dt><dd>${format.relativeDate(item.createdAt)}</dd></div>
        ${isVideo ? `<div class="detail-row"><dt>Duration</dt><dd>${format.duration(item.durationMs)}</dd></div>` : ""}
        <div class="detail-row"><dt>Method</dt><dd>${format.sourceLabel(item.source)}</dd></div>
        <div class="detail-row"><dt>Dimensions</dt><dd>${item.width} × ${item.height}</dd></div>
        <div class="detail-row"><dt>File size</dt><dd>${format.fileSize(item.size)}</dd></div>
        ${item.editedAt ? `<div class="detail-row"><dt>Edited</dt><dd>${format.relativeDate(item.editedAt)}</dd></div>` : ""}
        <div class="detail-row"><dt>Saved to</dt><dd class="path" title="${format.escapeHtml(fullPath)}">${format.escapeHtml(fullPath)}</dd></div>
      </dl>`}`;
    dialog.showModal();
    if (zoomable) setupPreviewZoom();
  }

  function isInfoBackdrop(event) {
    if (event.target !== elements.infoDialog) return false;
    const rect = elements.infoDialog.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom;
  }

  let pressedInfoBackdrop = false;
  elements.infoDialog.addEventListener("pointerdown", (event) => {
    pressedInfoBackdrop = isInfoBackdrop(event);
  });
  elements.infoDialog.addEventListener("click", (event) => {
    const previous = clickedItem;
    clickedItem = null;
    if (previous && elements.infoDialog.classList.contains("preview-only") && event.detail > 0 &&
      performance.now() - previous.at < DOUBLE_CLICK_TIME) {
      const item = state.items.find((entry) => entry.id === previous.id);
      if (item && !item.trashedAt) {
        event.preventDefault();
        elements.infoDialog.close();
        api.library.open(item.id);
        return;
      }
    }
    const zoomButton = event.target.closest("[data-zoom]");
    if (zoomButton && previewZoom) zoomPreview(zoomButton.dataset.zoom);
    if (pressedInfoBackdrop && isInfoBackdrop(event)) elements.infoDialog.close();
    pressedInfoBackdrop = false;
  });
  elements.infoDialog.addEventListener("close", () => {
    if (elements.infoDialog.open) return;

    elements.infoDialog.innerHTML = "";
    previewZoom = null;
    const trigger = infoTrigger?.isConnected ? infoTrigger
      : infoItemId && elements.main.querySelector(`[data-menu="${CSS.escape(infoItemId)}"]`);
    (trigger || elements.main).focus({ preventScroll: true });
    infoItemId = null;
    infoTrigger = null;
  });

  // -------------------------------------------------------------------------
  // Render entry points
  // -------------------------------------------------------------------------
  function renderMain() {
    if (!state.settings) {
      return;
    }

    const renderers = {
      hotkeys: renderHotkeysView,
      general: renderGeneralView,
      appearance: renderAppearanceView,
      about: renderAboutView,
      editor: renderEditorView,
      similar: renderSimilarView
    };

    finishSelectionDrag(true);
    const focusedCheckbox = document.activeElement?.dataset.checkItem;
    elements.main.innerHTML = renderers[state.view] ? renderers[state.view]() : renderLibraryView(state.view);
    if (focusedCheckbox) {
      elements.main.querySelector(`[data-check-item="${CSS.escape(focusedCheckbox)}"]`)?.focus({ preventScroll: true });
    }
  }

  function render() {
    renderNav();
    renderSidebarShortcut();
    renderMain();
    renderRecordingBar();
  }

  function navigate(view) {
    if (!VIEWS[view]) {
      return;
    }

    if (state.view !== view) {
      if (elements.infoDialog.open) elements.infoDialog.close();
      if (state.listeningAction) stopShortcutCapture();
      finishSelectionDrag(true);
      state.checkedIds.clear();
    }
    state.view = view;
    closeMenu();
    render();
    elements.main.scrollTop = 0;
  }

  // -------------------------------------------------------------------------
  // Toasts
  // -------------------------------------------------------------------------
  function showToast({ message, tone }) {
    const element = document.createElement("div");
    element.className = "toast";
    element.dataset.tone = tone || "info";
    element.innerHTML = `${icons.icon(tone === "error" ? "alert" : tone === "success" ? "check" : "info", { size: 16 })}<span>${format.escapeHtml(message)}</span>`;
    elements.toastHost.append(element);

    setTimeout(() => {
      element.style.transition = "opacity 200ms ease";
      element.style.opacity = "0";
      setTimeout(() => element.remove(), 220);
    }, 3400);

    while (elements.toastHost.children.length > 4) {
      elements.toastHost.firstElementChild.remove();
    }
  }

  // -------------------------------------------------------------------------
  // Item commands
  // -------------------------------------------------------------------------
  async function runItemCommand(command, id) {
    const item = state.items.find((entry) => entry.id === id);

    if (!item) {
      return;
    }

    switch (command) {
      case "info":
        openItemInfo(item);
        break;
      case "open":
        await api.library.open(id);
        break;
      case "copy":
        await api.library.copy(id);
        break;
      case "edit":
        await window.SCEditor.open(item);
        break;
      case "similar":
        await findSimilarForItem(id);
        break;
      case "reveal":
        await api.library.reveal(id);
        break;
      case "favorite":
        await api.library.setFavorite(id, !item.favorite);
        break;
      case "trash":
        await api.library.trash(id);
        break;
      case "restore":
        await api.library.restore(id);
        break;
      case "delete":
        await api.library.deletePermanently(id);
        break;
      default:
        break;
    }
  }

  function closeMenu() {
    if (openMenu) {
      openMenu.remove();
      openMenu = null;
    }
  }

  function openContextMenu(id, x, y) {
    closeMenu();

    const item = state.items.find((entry) => entry.id === id);

    if (!item) {
      return;
    }

    const entries = item.trashedAt
      ? [
          { command: "restore", icon: "restore", label: "Restore" },
          { command: "delete", icon: "trash", label: "Delete permanently", destructive: true }
        ]
      : [
          { command: "open", icon: "open", label: item.type === "video" ? "Play video" : "Open" },
          ...(item.type === "image"
            ? [
                { command: "edit", icon: "pencil", label: "Edit image" },
                { command: "copy", icon: "copy", label: "Copy" },
                { command: "similar", icon: "imageSearch", label: "Find similar images" }
              ]
            : []),
          { command: "reveal", icon: "folder", label: "Show in folder" },
          { command: "favorite", icon: "star", label: item.favorite ? "Remove from favorites" : "Add to favorites" },
          { separator: true },
          { command: "trash", icon: "trash", label: "Move to Trash", destructive: true }
        ];
    entries.unshift({ command: "info", icon: "info", label: "Get Info" });

    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.innerHTML = entries
      .map((entry) =>
        entry.separator
          ? "<hr />"
          : `<button type="button" data-item-command="${entry.command}" data-id="${id}" class="${entry.destructive ? "destructive" : ""}">${icons.icon(entry.icon, { size: 15 })}${entry.label}</button>`
      )
      .join("");

    document.body.append(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;
    openMenu = menu;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------
  function syncCheckedItems(items = elements.main.querySelectorAll(".media-selection [data-id]")) {
    for (const item of items) {
      const checked = state.checkedIds.has(item.dataset.id);
      item.dataset.checked = String(checked);
      item.querySelector(".item-checkbox").checked = checked;
    }
  }

  function syncSelectionToolbar() {
    const toolbar = elements.main.querySelector("[data-selection-toolbar]");
    if (!toolbar) return;

    const count = state.checkedIds.size;
    toolbar.hidden = count === 0;
    toolbar.querySelector("[data-selection-count]").textContent = `${count} selected`;
  }

  function toggleChecked(id, checked = !state.checkedIds.has(id)) {
    if (checked) state.checkedIds.add(id);
    else state.checkedIds.delete(id);
    syncCheckedItems();
    syncSelectionToolbar();
  }

  function finishSelectionDrag(cancelled) {
    const drag = selectionDrag;
    if (!drag) return;

    selectionDrag = null;
    if (!drag.box) return;

    cancelAnimationFrame(drag.frame);
    drag.box.remove();
    drag.surface.classList.remove("selecting");
    if (drag.surface.hasPointerCapture(drag.pointerId)) drag.surface.releasePointerCapture(drag.pointerId);
    if (cancelled) state.checkedIds = drag.previous;
    syncCheckedItems();
    syncSelectionToolbar();
  }

  function drawSelectionDrag(drag) {
    const main = elements.main;
    const bounds = main.getBoundingClientRect();
    const edge = 36;
    const scrollBefore = main.scrollTop;
    if (drag.y > bounds.bottom - edge) main.scrollBy({ top: 18, behavior: "instant" });
    else if (drag.y < bounds.top + edge) main.scrollBy({ top: -18, behavior: "instant" });

    const endX = Math.max(bounds.left, Math.min(drag.x, bounds.right));
    const endY = Math.max(bounds.top, Math.min(drag.y, bounds.bottom));
    const scrollOffset = drag.scrollTop - main.scrollTop;
    const startY = drag.startY + scrollOffset;
    const left = Math.min(drag.startX, endX);
    const right = Math.max(drag.startX, endX);
    const selectionTop = Math.min(startY, endY);
    const selectionBottom = Math.max(startY, endY);
    const boxTop = Math.max(bounds.top, drag.surfaceTop + scrollOffset, selectionTop);
    const boxBottom = Math.min(bounds.bottom, selectionBottom);
    Object.assign(drag.box.style, {
      left: `${left}px`,
      top: `${boxTop}px`,
      width: `${Math.max(1, right - left)}px`,
      height: `${Math.max(0, boxBottom - boxTop)}px`
    });

    const selected = new Set(drag.additive ? drag.previous : []);
    for (const { item, rect } of drag.targets) {
      if (rect.left <= right && rect.right >= left &&
        rect.top + scrollOffset <= selectionBottom && rect.bottom + scrollOffset >= selectionTop) {
        selected.add(item.dataset.id);
      }
    }
    const changed = drag.targets.filter(({ item }) => selected.has(item.dataset.id) !== state.checkedIds.has(item.dataset.id));
    state.checkedIds = selected;
    syncCheckedItems(changed.map(({ item }) => item));
    drag.frame = main.scrollTop !== scrollBefore ? requestAnimationFrame(() => drawSelectionDrag(drag)) : null;
  }

  elements.main.addEventListener("pointerdown", (event) => {
    // A drag may start anywhere below the library toolbar, not only on an item.
    const surface = elements.main.querySelector(".media-selection");
    if (selectionDrag || !surface || event.button !== 0 || event.pointerType === "touch" ||
      event.target.closest("button, input, select, a, .selection-toolbar")) return;
    const onScrollbar = event.clientX >= elements.main.getBoundingClientRect().left + elements.main.clientWidth;
    const toolbarBottom = elements.main.querySelector(".view-head").getBoundingClientRect().bottom;
    if (onScrollbar || event.clientY < toolbarBottom) return;

    selectionDrag = {
      surface, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      scrollTop: elements.main.scrollTop, previous: new Set(state.checkedIds),
      additive: event.ctrlKey || event.metaKey || event.shiftKey
    };
  });

  window.addEventListener("pointerdown", () => {
    suppressDragClick = false;
    cancelPreview();
  }, true);
  window.addEventListener("pointermove", (event) => {
    const drag = selectionDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;

    drag.x = event.clientX;
    drag.y = event.clientY;
    if (drag.box) {
      cancelAnimationFrame(drag.frame);
      drag.frame = requestAnimationFrame(() => drawSelectionDrag(drag));
      return;
    }
    if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 5) return;

    suppressDragClick = true;
    drag.surface.setPointerCapture(event.pointerId);
    drag.surface.classList.add("selecting");
    drag.surfaceTop = drag.surface.getBoundingClientRect().top;
    drag.targets = Array.from(drag.surface.querySelectorAll("[data-id]"), (item) => ({
      item,
      rect: item.getBoundingClientRect()
    }));
    drag.box = document.createElement("div");
    drag.box.className = "selection-rectangle";
    drag.box.setAttribute("aria-hidden", "true");
    document.body.append(drag.box);
    drawSelectionDrag(drag);
  });

  window.addEventListener("pointerup", (event) => {
    const drag = selectionDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.box) {
      cancelAnimationFrame(drag.frame);
      drag.x = event.clientX;
      drag.y = event.clientY;
      drawSelectionDrag(drag);
    }
    finishSelectionDrag(false);
  });
  window.addEventListener("pointercancel", () => finishSelectionDrag(true));
  elements.main.addEventListener("dragstart", (event) => {
    if (event.target.closest(".media-selection")) event.preventDefault();
  });

  function checkedItemsInOrder() {
    return applyFilters(itemsForView(state.view)).map((item) => item.id).filter((id) => state.checkedIds.has(id));
  }

  async function trashItemsFromView(view) {
    const ids = itemsForView(view).map((item) => item.id);

    if (ids.length === 0) {
      return;
    }

    await api.library.trashMany(ids);
  }

  async function copyAllForCurrentView() {
    if (state.view === "captures") {
      const ids = applyFilters(itemsForView("captures")).map((item) => item.id);
      await api.library.copyMany(ids);
      return;
    }

    await api.run("copyAll");
  }

  document.addEventListener("click", async (event) => {
    if (suppressDragClick && event.detail > 0) {
      suppressDragClick = false;
      return;
    }
    const target = event.target;

    if (state.checkedIds.size && !target.closest(
      "[data-id], button, input, select, label, a, dialog, .selection-toolbar, .context-menu, .toast-host, .overlay"
    )) {
      state.checkedIds.clear();
      syncCheckedItems();
      syncSelectionToolbar();
    }

    const menuButton = target.closest("[data-menu]");

    if (menuButton) {
      event.stopPropagation();
      const rect = menuButton.getBoundingClientRect();
      openContextMenu(menuButton.dataset.menu, rect.left, rect.bottom + 4);
      return;
    }

    closeMenu();

    const star = target.closest("[data-star]");

    if (star) {
      event.stopPropagation();
      const item = state.items.find((entry) => entry.id === star.dataset.star);
      await api.library.setFavorite(star.dataset.star, !item?.favorite);
      return;
    }

    const itemCommand = target.closest("[data-item-command]");

    if (itemCommand) {
      event.stopPropagation();
      await runItemCommand(itemCommand.dataset.itemCommand, itemCommand.dataset.id);
      return;
    }

    const actionButton = target.closest("[data-action]");

    if (actionButton) {
      const action = actionButton.dataset.action;

      if (action === "copyAll") {
        await copyAllForCurrentView();
      } else if (isRecording() && (action === "recordArea" || action === "recordFullScreen")) {
        await api.stopRecording();
      } else {
        await api.run(action);
      }

      return;
    }

    const navButton = target.closest("[data-view]");

    if (navButton) {
      navigate(navButton.dataset.view);
      return;
    }

    const navigateButton = target.closest("[data-navigate]");

    if (navigateButton) {
      navigate(navigateButton.dataset.navigate);
      return;
    }

    const layoutButton = target.closest("[data-layout]");

    if (layoutButton) {
      state.layout = layoutButton.dataset.layout;
      render();
      return;
    }

    const themeButton = target.closest("[data-theme]");

    if (themeButton) {
      const payload = await api.settings.update({ appearance: { theme: themeButton.dataset.theme } });
      state.settings = payload;
      render();
      return;
    }

    const shortcutButton = target.closest("[data-shortcut]");

    if (shortcutButton) {
      startShortcutCapture(shortcutButton.dataset.shortcut);
      return;
    }

    const removeFolderButton = target.closest("[data-remove-folder]");

    if (removeFolderButton) {
      const folder = removeFolderButton.dataset.removeFolder;
      const folders = (state.settings?.search?.folders || []).filter((entry) => entry !== folder);
      state.settings = await api.settings.update({ search: { folders } });
      render();
      return;
    }

    const searchOpenButton = target.closest("[data-search-open]");

    if (searchOpenButton) {
      await api.search.open(searchOpenButton.dataset.searchOpen);
      return;
    }

    const searchRevealButton = target.closest("[data-search-reveal]");

    if (searchRevealButton) {
      await api.search.reveal(searchRevealButton.dataset.searchReveal);
      return;
    }

    const commandButton = target.closest("[data-command]");

    if (commandButton) {
      const command = commandButton.dataset.command;

      if (command === "empty-trash") {
        await api.library.emptyTrash();
      } else if (command === "trash-captures") {
        await trashItemsFromView("captures");
      } else if (command === "trash-recordings") {
        await trashItemsFromView("recordings");
      } else if (command === "copy-selected") {
        await api.library.copyMany(checkedItemsInOrder());
      } else if (command === "trash-selected") {
        await api.library.trashMany(checkedItemsInOrder());
      } else if (command === "clear-selection") {
        state.checkedIds.clear();
        syncCheckedItems();
        syncSelectionToolbar();
      } else if (command === "check-for-updates") {
        if (state.updateCheck?.status === "checking") return;
        state.updateCheck = { status: "checking" };
        renderMain();
        state.updateCheck = await api.checkForUpdates().catch(() => ({ status: "unavailable" }));
        if (state.view === "about") renderMain();
      } else if (command === "cancel-shortcut") {
        await stopShortcutCapture();
        render();
      } else if (command === "open-releases") {
        await api.openReleases().catch(() => showToast({ message: "Could not open GitHub Releases.", tone: "error" }));
      } else if (command === "trash-clipboard") {
        await trashItemsFromView("clipboard");
      } else if (command === "clear-capture-queue") {
        await api.clearCaptureQueue();
      } else if (command === "clear-clipboard") {
        await api.clearClipboard();
      } else if (command === "open-folder") {
        await api.settings.openDirectory();
      } else if (command === "choose-folder") {
        const result = await api.settings.chooseDirectory();

        if (result?.settings) {
          state.settings = result.settings;
          render();
        }
      } else if (command === "search-browse") {
        let result;

        try {
          result = await api.search.pickImage();
        } catch (_error) {
          result = { ok: false, message: "The search failed unexpectedly. Please try again." };
        }

        if (!result?.canceled) {
          applySearchResult(result);
        }
      } else if (command === "search-add-folder") {
        const result = await api.search.pickFolders();

        if (result?.settings) {
          state.settings = result.settings;
          render();
        }
      } else if (command === "search-whole-computer") {
        state.settings = await api.settings.update({
          search: { wholeComputer: !(state.settings?.search?.wholeComputer === true) }
        });
        render();
      } else if (command === "search-new") {
        api.search.cancel();
        resetSearchState();
        render();
      } else if (command === "search-cancel") {
        api.search.cancel();
        state.searchState.status = "idle";
        state.searchState.progress = null;
        state.searchState.results = [];
        renderMain();
      }

      return;
    }

    const card = target.closest("[data-id]");

    if (card) {
      if (target.closest("[data-check-item]")) return;
      if (supportsMultiSelect(state.view) && (event.ctrlKey || event.metaKey)) {
        toggleChecked(card.dataset.id);
        return;
      }
      if (state.view === "editor") {
        const item = state.items.find((entry) => entry.id === card.dataset.id);

        if (item) {
          await window.SCEditor.open(item);
        }

        return;
      }

      if (card.matches(".media-card, .media-row") && event.detail < 2 && !event.shiftKey &&
        !target.closest("button, input, a")) {
        schedulePreview(card.dataset.id);
      }
    }
  });

  document.addEventListener("contextmenu", (event) => {
    const card = event.target.closest("[data-id]");

    if (card) {
      event.preventDefault();
      openContextMenu(card.dataset.id, event.clientX, event.clientY);
    }
  });

  document.addEventListener("dblclick", async (event) => {
    if (event.target.closest("button, input") || event.ctrlKey || event.metaKey) return;
    const card = event.target.closest("[data-id]");

    if (card) {
      const item = state.items.find((entry) => entry.id === card.dataset.id);

      if (item && !item.trashedAt) {
        await api.library.open(item.id);
      }
    }
  });

  // Reverse Search accepts drops only while its view is open, so dropping a
  // file on the library or settings can never trigger an unexpected search.
  document.addEventListener("dragover", (event) => {
    if (state.view !== "similar") {
      return;
    }

    event.preventDefault();
    document.getElementById("dropZone")?.classList.add("drag-over");
  });

  document.addEventListener("dragleave", (event) => {
    if (state.view !== "similar" || event.relatedTarget) {
      return;
    }

    document.getElementById("dropZone")?.classList.remove("drag-over");
  });

  document.addEventListener("drop", async (event) => {
    if (state.view !== "similar") {
      return;
    }

    event.preventDefault();
    document.getElementById("dropZone")?.classList.remove("drag-over");

    const file = event.dataTransfer?.files?.[0];

    if (file) {
      await runImageSearch(file);
    }
  });

  elements.main.addEventListener("change", async (event) => {
    const control = event.target;

    if (control.dataset.checkItem) {
      toggleChecked(control.dataset.checkItem, control.checked);
    } else if (control.dataset.control === "sort") {
      state.sort = control.value;
      renderMain();
    } else if (control.dataset.control === "filter") {
      state.filter = control.value;
      renderMain();
    } else if (control.dataset.preferenceSelect) {
      const value =
        control.dataset.preferenceSelect === "recordingFrameRate" ? Number(control.value) : control.value;
      state.settings = await api.settings.update({ preferences: { [control.dataset.preferenceSelect]: value } });
    }
  });

  elements.main.addEventListener("input", (event) => {
    if (event.target.dataset.control === "search") {
      state.search = event.target.value;
      const selectionStart = event.target.selectionStart;
      renderMain();
      const nextInput = elements.main.querySelector('[data-control="search"]');

      if (nextInput) {
        nextInput.focus();
        if (selectionStart !== null) nextInput.setSelectionRange(selectionStart, selectionStart);
      }
    }
  });

  // Preference switches re-render using the persisted settings.
  document.addEventListener("change", async (event) => {
    const control = event.target;

    if (!control.dataset.preference) {
      return;
    }

    state.settings = await api.settings.update({
      preferences: { [control.dataset.preference]: control.checked }
    });
    render();
  });

  elements.quickCapture.addEventListener("click", () => api.run("screenshotArea"));
  elements.storageCard.addEventListener("click", () => api.settings.openDirectory());
  elements.stopRecordingButton.addEventListener("click", () => api.stopRecording());

  // -------------------------------------------------------------------------
  // Shortcut capture
  // -------------------------------------------------------------------------
  const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

  function acceleratorFromEvent(event) {
    if (MODIFIER_KEYS.has(event.key)) {
      return "";
    }

    const parts = [];

    if (event.ctrlKey) {
      parts.push("Ctrl");
    }

    if (event.altKey) {
      parts.push("Alt");
    }

    if (event.shiftKey) {
      parts.push("Shift");
    }

    if (event.metaKey) {
      parts.push(state.info?.os === "darwin" ? "Command" : "Super");
    }

    let key = "";

    if (event.code.startsWith("Key")) {
      key = event.code.slice(3);
    } else if (event.code.startsWith("Digit")) {
      key = event.code.slice(5);
    } else if (event.code.startsWith("Numpad")) {
      key = `num${event.code.slice(6).toLowerCase()}`;
    } else if (/^F\d{1,2}$/.test(event.code)) {
      key = event.code;
    } else {
      key = {
        Space: "Space",
        Enter: "Return",
        Tab: "Tab",
        Backspace: "Backspace",
        Delete: "Delete",
        Insert: "Insert",
        Home: "Home",
        End: "End",
        PageUp: "PageUp",
        PageDown: "PageDown",
        ArrowUp: "Up",
        ArrowDown: "Down",
        ArrowLeft: "Left",
        ArrowRight: "Right",
        Backquote: "`",
        Minus: "-",
        Equal: "=",
        BracketLeft: "[",
        BracketRight: "]",
        Backslash: "\\",
        Semicolon: ";",
        Quote: "'",
        Comma: ",",
        Period: ".",
        Slash: "/",
        PrintScreen: "PrintScreen"
      }[event.code] || "";
    }

    if (!key && /^[a-z0-9]$|^F(?:[1-9]|1[0-9]|2[0-4])$/i.test(event.key)) {
      key = event.key.toUpperCase();
    }

    if (!key || parts.length === 0) {
      return "";
    }

    return [...parts, key].join("+");
  }

  async function startShortcutCapture(action) {
    if (state.listeningAction) {
      await stopShortcutCapture();
    }

    state.listeningAction = action;
    const result = await api.settings.beginShortcutCapture();
    if (!result?.ok && state.listeningAction === action) state.listeningAction = null;
    render();
  }

  async function stopShortcutCapture() {
    state.listeningAction = null;
    const result = await api.settings.endShortcutCapture();
    return result;
  }

  async function saveShortcut(accelerator) {
    const action = state.listeningAction;
    if (!action) return;

    state.listeningAction = null;
    const result = await api.settings.setShortcut(action, accelerator);
    if (result?.settings) state.settings = result.settings;
    if (!result?.ok) {
      showToast({ message: result?.message || "That shortcut could not be used.", tone: "error" });
      await api.settings.endShortcutCapture();
    }
    render();
  }

  elements.main.addEventListener("submit", (event) => {
    if (!event.target.matches("[data-shortcut-entry]")) return;

    event.preventDefault();
    const accelerator = event.target.querySelector("[data-shortcut-text]").value.trim()
      .split("+").map((part) => part.trim()).join("+");
    if (accelerator) saveShortcut(accelerator);
  });

  window.addEventListener("keydown", async (event) => {
    cancelPreview();
    if (elements.infoDialog.open) return;
    if (state.listeningAction) {
      if (event.key !== "Escape" && event.target.matches?.("[data-shortcut-text], [data-shortcut-entry] button")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      if (event.key === "Escape") {
        await stopShortcutCapture();
        render();
        return;
      }

      const accelerator = acceleratorFromEvent(event);

      if (!accelerator) {
        return;
      }

      await saveShortcut(accelerator);
      return;
    }

    if (event.key === "Escape") {
      if (selectionDrag) {
        finishSelectionDrag(true);
      } else if (openMenu) {
        closeMenu();
      } else if (state.checkedIds.size && !window.SCEditor.isOpen()) {
        state.checkedIds.clear();
        syncCheckedItems();
        syncSelectionToolbar();
      }
    }
    if (event.target.matches?.(".media-card[data-id], .media-row[data-id]") && !window.SCEditor.isOpen()) {
      if (event.key === " " && supportsMultiSelect(state.view)) {
        event.preventDefault();
        toggleChecked(event.target.dataset.id);
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (state.view === "editor") event.target.click();
        else if (state.view !== "trash") await runItemCommand("open", event.target.dataset.id);
      }
    }
  });

  window.addEventListener("blur", () => {
    cancelPreview();
    closeMenu();
    finishSelectionDrag(true);
    if (state.listeningAction) {
      stopShortcutCapture();
      renderMain();
    }
  });
  window.addEventListener("resize", () => {
    closeMenu();
    applyPreviewZoom();
    finishSelectionDrag(true);
  });

  // -------------------------------------------------------------------------
  // Main process events
  // -------------------------------------------------------------------------
  api.onLibrary((payload) => {
    state.items = payload.items;
    state.sessionItemIds = payload.sessionItemIds;
    state.lastCopy = payload.lastCopy;

    if (elements.infoDialog.open && !state.items.some((item) => item.id === infoItemId)) {
      elements.infoDialog.close();
    }

    render();
  });

  api.onSettings((payload) => {
    state.settings = payload;
    if (state.listeningAction && payload.shortcutStatus?.[state.listeningAction]?.status !== "suspended") {
      state.listeningAction = null;
    }
    render();
  });

  api.onRecording((payload) => {
    state.recording = payload;
    render();
  });

  api.onSearchProgress((payload) => {
    if (state.view !== "similar" || !payload) {
      return;
    }

    state.searchState.progress = payload;
    updateSearchProgressUi();
  });

  // Sent when a file picked from the Browse dialog starts searching — the pick
  // and the search share one invoke, so this push is the renderer's only signal
  // that the dialog closed and work has begun.
  api.onSearchStarted((query) => {
    if (state.view !== "similar" || !query) {
      return;
    }

    setQueryPreview(query);
    state.searchState.status = "searching";
    state.searchState.progress = null;
    state.searchState.results = [];
    state.searchState.scanned = 0;
    state.searchState.totalFound = 0;
    state.searchState.truncated = false;
    state.searchState.message = "";
    renderMain();
  });

  api.onToast((payload) => showToast(payload));

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  async function boot() {
    const initial = await api.getState();
    state.settings = initial.settings;
    state.items = initial.library.items;
    state.sessionItemIds = initial.library.sessionItemIds;
    state.lastCopy = initial.library.lastCopy;
    state.recording = initial.recording;
    state.info = initial.info;

    renderStaticChrome();
    render();
    document.body.dataset.ready = "true";
  }

  boot();

  // Exposed for the automated self-test, which drives the real UI rather than a
  // mock of it.
  window.__shottapTest = {
    navigate,
    state,
    runItemCommand,
    findSimilarForItem
  };
})();
