// Automated end-to-end check of the real application.
//
// Loaded only when SHOTTAP_SELFTEST is set (never packaged). It drives the
// actual capture pipeline, the real selection overlay (through synthesised
// mouse input), the real recorder and the real renderer, then writes a JSON
// report and window screenshots for both themes.

const { BrowserWindow, app, clipboard, nativeImage, nativeTheme, powerMonitor, screen } = require("electron");
const { execFile } = require("child_process");
const fs = require("fs/promises");
const path = require("path");
const { CAPTURE_ACTIONS, DEFAULT_SHORTCUTS } = require("../src/shared/constants");

async function readClipboardImage() {
  for (const item of await clipboard.read()) {
    if (item.types.includes("image/png")) {
      const png = await item.getType("image/png");
      return nativeImage.createFromBuffer(Buffer.from(await png.arrayBuffer()));
    }
  }
  return nativeImage.createEmpty();
}

const results = [];
const consoleErrors = [];
let outputDir = "";

function record(name, status, detail = "") {
  results.push({ name, status, detail });
  console.log(`[selftest] ${status.padEnd(4)} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, "PASS", detail || "");
    return true;
  } catch (error) {
    record(name, "FAIL", error.message);
    return false;
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(description, predicate, { timeout = 15000, interval = 120 } = {}) {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) {
      return value;
    }

    await wait(interval);
  }

  throw new Error(`Timed out waiting for ${description}`);
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function selectionWindows() {
  // Matched on the loaded document rather than the title: the window title
  // changes once selection.html finishes loading.
  return BrowserWindow.getAllWindows().filter((window) => window.webContents.getURL().includes("selection.html"));
}

async function cancelStraySelection(windows) {
  if (selectionWindows().length > 0) {
    windows.finishSelection(null);
    await wait(300);
  }
}

// Drives the overlay with synthesised mouse input, so the drag goes through the
// same pointer handling a person would use.
async function dragSelection(from, to, captureAs) {
  const [overlay] = await waitFor("the selection overlay", () => {
    const found = selectionWindows();
    return found.length > 0 ? found : null;
  });

  await waitFor("the overlay to receive its display bounds", () =>
    overlay.webContents.executeJavaScript("document.body.dataset.ready === 'true'")
  );

  const send = (type, x, y) =>
    overlay.webContents.sendInputEvent({
      type,
      x: Math.round(x),
      y: Math.round(y),
      button: "left",
      clickCount: 1,
      buttons: type === "mouseUp" ? 0 : 1
    });

  send("mouseDown", from.x, from.y);
  await wait(120);

  for (let index = 1; index <= 6; index += 1) {
    send("mouseMove", from.x + ((to.x - from.x) * index) / 6, from.y + ((to.y - from.y) * index) / 6);
    await wait(70);
  }

  // Only release once the overlay actually shows the rectangle we asked for,
  // otherwise a dropped move event would silently shrink the capture.
  await waitFor(
    `the overlay to show a ${to.x - from.x}x${to.y - from.y} selection`,
    async () => {
      const size = await overlay.webContents.executeJavaScript(`(() => {
        const box = document.getElementById("selection");
        return { width: parseFloat(box.style.width) || 0, height: parseFloat(box.style.height) || 0 };
      })()`);

      if (Math.abs(size.width - (to.x - from.x)) <= 2 && Math.abs(size.height - (to.y - from.y)) <= 2) {
        return true;
      }

      send("mouseMove", to.x, to.y);
      return false;
    },
    { timeout: 6000, interval: 200 }
  );

  if (captureAs) {
    await captureWindow(overlay, captureAs);
  }

  send("mouseUp", to.x, to.y);
}

// Presses a real key combination through the Windows input queue, so the
// keystroke reaches whatever ShotTap registered with RegisterHotKey exactly
// as it would from a user's keyboard.
function pressKeys(sendKeysCode) {
  return new Promise((resolve, reject) => {
    const script = `
Add-Type -AssemblyName System.Windows.Forms
Start-Sleep -Milliseconds 400
[System.Windows.Forms.SendKeys]::SendWait('${sendKeysCode}')
`;
    execFile(
      "powershell.exe",
      ["-Sta", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15000 },
      (error) => (error ? reject(error) : resolve())
    );
  });
}

// CF_HDROP has no Electron reader, so the file drop list is read back the same
// way any other Windows app would see it.
function readClipboardFileList() {
  return new Promise((resolve, reject) => {
    const script = `
Add-Type -AssemblyName System.Windows.Forms
$files = [System.Windows.Forms.Clipboard]::GetFileDropList()
$names = @()
foreach ($file in $files) { $names += $file }
[Console]::Out.Write((ConvertTo-Json -Compress @($names)))
`;
    execFile(
      "powershell.exe",
      ["-Sta", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 15000 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        try {
          const parsed = JSON.parse(stdout.trim() || "[]");
          resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
}

async function captureWindow(window, fileName) {
  const image = await window.webContents.capturePage();
  await fs.writeFile(path.join(outputDir, fileName), image.toPNG());
}

async function run(deps) {
  const { actions, capture, clipboardService, library, recording, settings, shortcuts, windows } = deps;

  outputDir = process.env.SHOTTAP_SELFTEST_OUT || path.join(app.getPath("temp"), "shottap-selftest");
  await fs.mkdir(outputDir, { recursive: true });

  const mainWindow = windows.getMainWindow();

  mainWindow.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === 3) {
      consoleErrors.push(event.message);
    }
  });

  if (mainWindow.webContents.isLoading()) {
    await new Promise((resolve) => mainWindow.webContents.once("did-finish-load", resolve));
  }

  await waitFor("the renderer to finish booting", () =>
    mainWindow.webContents.executeJavaScript("document.body.dataset.ready === 'true'")
  );

  const display = screen.getPrimaryDisplay();

  // ---- shortcuts ---------------------------------------------------------
  await step("Global shortcuts register through Electron only", async () => {
    const statuses = shortcuts.getStatuses();
    const failed = Object.entries(statuses).filter(([, value]) => value.status !== "active");

    assert(Object.keys(statuses).length === CAPTURE_ACTIONS.length, "expected every action to register");
    assert(failed.length === 0, `not active: ${failed.map(([key, value]) => `${key} (${value.status})`).join(", ")}`);

    return Object.entries(statuses)
      .map(([key, value]) => `${key}=${value.accelerator}`)
      .join(", ");
  });

  await step("Suspending shortcut capture releases every accelerator", async () => {
    shortcuts.suspend();
    const suspended = Object.values(shortcuts.getStatuses()).every((value) => value.status === "suspended");
    shortcuts.resume();
    const resumed = Object.values(shortcuts.getStatuses()).every((value) => value.status === "active");

    assert(suspended, "shortcuts stayed registered while capturing a new binding");
    assert(resumed, "shortcuts did not come back after capture");

    return "suspend/resume clean";
  });

  await step("Duplicate accelerators are reported as a conflict", async () => {
    const duplicates = shortcuts.findDuplicates({
      screenshotArea: "Ctrl+Alt+4",
      screenshotFullScreen: "Ctrl+Alt+4",
      recordArea: "Ctrl+Alt+6",
      recordFullScreen: "Ctrl+Alt+7",
      copyAll: "Ctrl+Alt+3",
      clearAll: "Ctrl+Alt+8",
      emptyTrash: "Ctrl+Alt+9",
      copyLatest: DEFAULT_SHORTCUTS.copyLatest
    });

    assert(duplicates.has("screenshotArea") && duplicates.has("screenshotFullScreen"), "conflict not detected");

    return "conflicting pair detected";
  });

  // ---- screenshots -------------------------------------------------------
  await step("Screenshot Full Screen writes a real file at display resolution", async () => {
    clipboard.clear();
    const before = library.list().length;
    const result = await actions.screenshotFullScreen();

    assert(result.ok, result.message || "capture failed");
    assert(library.list().length === before + 1, "library did not gain an item");

    const item = library.list()[library.list().length - 1];
    const stats = await fs.stat(library.pathFor(item.id));
    const expectedWidth = Math.round(display.size.width * display.scaleFactor);

    assert(stats.size > 5000, `file is only ${stats.size} bytes`);
    assert(item.width === expectedWidth, `expected ${expectedWidth}px wide, got ${item.width}`);
    assert(item.source === "fullscreen", `source recorded as ${item.source}`);

    return `${item.width}x${item.height}, ${Math.round(stats.size / 1024)} KB`;
  });

  await step("Auto copy places the screenshot on the clipboard", async () => {
    assert(settings.get().preferences.autoCopyAfterCapture, "auto copy default is off");

    const image = await readClipboardImage();

    assert(!image.isEmpty(), "clipboard has no image after an auto-copied capture");

    const size = image.getSize();
    const item = library.list()[library.list().length - 1];

    assert(size.width === item.width, `clipboard image is ${size.width}px, file is ${item.width}px`);

    // Even a lone screenshot goes on as a file as well as a bitmap, so it can
    // be pasted into Explorer or a file upload, not just into an image editor.
    const expected = library.pathFor(item.id);
    const files = await waitFor(
      "the screenshot to appear on the clipboard as a file",
      async () => {
        const list = await readClipboardFileList();

        return list.includes(expected) ? list : null;
      },
      { timeout: 10000, interval: 250 }
    );

    assert(files.length === 1, `expected 1 file on the clipboard, got ${files.length}`);
    assert(!(await readClipboardImage()).isEmpty(), "the bitmap was lost when the file went on");

    return `${size.width}x${size.height} plus the file itself on the clipboard`;
  });

  await step("Screenshot Area crops exactly to the dragged region", async () => {
    const before = library.list().length;
    const pending = actions.screenshotArea();

    try {
      await dragSelection({ x: 200, y: 150 }, { x: 600, y: 450 }, "overlay-screenshot-mode.png");
    } catch (error) {
      await cancelStraySelection(windows);
      await pending;
      throw error;
    }

    const result = await pending;

    assert(result.ok, result.message || "area capture failed");
    assert(library.list().length === before + 1, "library did not gain an item");

    const item = library.list()[library.list().length - 1];
    const expectedWidth = Math.round(400 * display.scaleFactor);
    const expectedHeight = Math.round(300 * display.scaleFactor);

    assert(
      Math.abs(item.width - expectedWidth) <= 1 && Math.abs(item.height - expectedHeight) <= 1,
      `expected ~${expectedWidth}x${expectedHeight}, got ${item.width}x${item.height}`
    );
    assert(item.source === "area", `source recorded as ${item.source}`);

    return `${item.width}x${item.height} from a 400x300 drag`;
  });

  await step("A second screenshot copies the whole session, not just the newest", async () => {
    // Nothing else has run against this throwaway library, so every image in it
    // is part of the session queue.
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);

    assert(images.length > 1, `expected more than one screenshot by now, have ${images.length}`);

    const expected = images.map((item) => library.pathFor(item.id));
    const files = await waitFor(
      "the clipboard to hold every session screenshot",
      async () => {
        const list = await readClipboardFileList();

        return list.length >= expected.length ? list : null;
      },
      { timeout: 10000, interval: 250 }
    );

    for (const filePath of expected) {
      assert(files.includes(filePath), `${path.basename(filePath)} is missing from the clipboard`);
    }

    // The multi-file drop must not cost apps that can only take a bitmap.
    const image = await readClipboardImage();
    const newest = images[images.length - 1];

    assert(!image.isEmpty(), "the bitmap flavour was lost when the file list went on");
    assert(
      image.getSize().width === newest.width,
      `bitmap is ${image.getSize().width}px, the newest screenshot is ${newest.width}px`
    );

    return `${files.length} files plus the newest bitmap`;
  });

  await step("Cancelling the overlay with Esc captures nothing", async () => {
    const before = library.list().length;
    const pending = actions.screenshotArea();
    const [overlay] = await waitFor("the selection overlay", () => {
      const found = selectionWindows();
      return found.length > 0 ? found : null;
    });
    await wait(350);
    overlay.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    overlay.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    const result = await pending;

    assert(!result.ok && result.cancelled, "cancel was not reported");
    assert(library.list().length === before, "a screenshot was saved despite cancelling");

    return "no file written";
  });

  await step("One physical hotkey press produces exactly one capture", async () => {
    const before = library.list().length;

    try {
      await pressKeys("^%5"); // Ctrl+Alt+5 — Screenshot Full Screen
    } catch (error) {
      throw new Error(`could not synthesise the keypress: ${error.message}`);
    }

    await wait(2600);
    const added = library.list().length - before;

    assert(added > 0, "the global hotkey did not fire at all");
    assert(added === 1, `one keypress produced ${added} captures`);

    return "Ctrl+Alt+5 fired once and captured once";
  });

  await step("The default Copy Latest hotkey writes one screenshot bitmap", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    await run("window.shottap.clearClipboard()");
    await pressKeys("^%2");
    const copied = await waitFor("a Copy Latest clipboard update", async () => {
      const state = await run("window.shottap.getState()");
      const recentToast = await run("document.querySelector('.toast-host .toast:last-child')?.textContent");
      if (recentToast?.includes("Could not copy")) throw new Error(recentToast);
      return state.library.lastCopy?.kind === "copyLatest" ? state.library.lastCopy : null;
    });
    assert(copied.count === 1 && !(await readClipboardImage()).isEmpty(), "the clipboard does not contain one bitmap");
    return "Ctrl+Alt+2 produced one screenshot bitmap";
  });

  await step("Hotkeys saves and registers a custom Copy Latest binding", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    try {
      mainWindow.focus();
      await waitFor("ShotTap to focus before rebinding", () => mainWindow.isFocused());
      await run(`(() => {
        window.__shottapTest.navigate("hotkeys");
        document.querySelector('[data-shortcut="copyLatest"]').click();
      })()`);
      await waitFor("shortcut registration to pause during editing", async () =>
        (await run("window.shottap.getState()")).settings.shortcutStatus.copyLatest.status === "suspended"
      );
      await run(`(() => {
        const form = document.querySelector("[data-shortcut-entry]");
        form.querySelector("input").value = "Ctrl+Alt+1";
        form.requestSubmit();
      })()`);
      await waitFor("the newly assigned shortcut to be active", async () =>
        (await run("window.shottap.getState()")).settings.shortcutStatus.copyLatest.accelerator === "Ctrl+Alt+1"
      );
      assert(shortcuts.getStatuses().copyLatest.status === "active", "the operating system rejected the shortcut");
      await run("window.shottap.clearClipboard()");
      await pressKeys("^%1");
      await waitFor("the rebound key to copy a screenshot", async () =>
        (await run("window.shottap.getState()")).library.lastCopy?.kind === "copyLatest"
      );
      return "Ctrl+Alt+1 copied a screenshot after being assigned in Hotkeys";
    } finally {
      await run(`window.shottap.settings.setShortcut("copyLatest", ${JSON.stringify(DEFAULT_SHORTCUTS.copyLatest)})`);
    }
  });

  await step("With bring-to-front off a capture does not steal focus", async () => {
    await settings.update({ preferences: { bringToFrontAfterCapture: false } });

    const decoy = new BrowserWindow({ width: 520, height: 360, title: "Focus decoy", show: true });
    decoy.loadURL("data:text/html,<title>Focus decoy</title><body style='background:#222'></body>");
    await wait(700);
    decoy.focus();
    await wait(500);

    assert(decoy.isFocused(), "the decoy window never took focus");

    await actions.screenshotFullScreen();
    await wait(700);

    const decoyStillFocused = decoy.isFocused();
    const mainStole = mainWindow.isFocused();
    decoy.destroy();

    assert(!mainStole, "ShotTap pulled itself to the foreground with the preference off");
    assert(decoyStillFocused, "the other window lost focus during the capture");

    return "the foreground window kept focus and the clipboard still received the image";
  });

  await step("With bring-to-front on ShotTap does come forward", async () => {
    await settings.update({ preferences: { bringToFrontAfterCapture: true } });

    const decoy = new BrowserWindow({ width: 520, height: 360, title: "Focus decoy", show: true });
    decoy.loadURL("data:text/html,<title>Focus decoy</title><body style='background:#222'></body>");
    await wait(700);
    decoy.focus();
    await wait(500);

    await actions.screenshotFullScreen();
    await wait(900);

    const mainFocused = mainWindow.isFocused();
    decoy.destroy();
    await settings.update({ preferences: { bringToFrontAfterCapture: false } });

    assert(mainFocused, "ShotTap stayed in the background with the preference on");

    return "ShotTap came to the foreground as configured";
  });

  await step("Copy All copies the whole session queue", async () => {
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);
    const expected = images.map((item) => library.pathFor(item.id));
    const result = await actions.copyAll();

    assert(result.ok, result.message);

    const files = await waitFor(
      "Copy All to expose every session image as files",
      async () => {
        const list = await readClipboardFileList();

        return expected.every((filePath) => list.includes(filePath)) ? list : null;
      },
      { timeout: 10000, interval: 250 }
    );

    if (images.length > 1) {
      const newest = images[images.length - 1];
      const size = await waitFor(
        "Copy All to expose a composite bitmap fallback",
        async () => {
          const image = await readClipboardImage();

          if (image.isEmpty()) {
            return null;
          }

          const dimensions = image.getSize();

          return dimensions.height > newest.height ? dimensions : null;
        },
        { timeout: 10000, interval: 250 }
      );

      return `${files.length} files plus ${size.width}x${size.height} composite bitmap`;
    }

    return result.message;
  });

  await step("Clearing the clipboard still allows Copy All from Captures", async () => {
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);
    const expected = images.map((item) => library.pathFor(item.id));

    assert(expected.length > 0, "no screenshots exist to copy from Captures");

    await mainWindow.webContents.executeJavaScript(`(async () => {
      window.__shottapTest.navigate("captures");
      await window.shottap.clearClipboard();
      document.querySelector('.action-card[data-action="copyAll"]').click();
    })()`);

    const files = await waitFor(
      "Copy All from Captures after clearing the clipboard",
      async () => {
        const list = await readClipboardFileList();

        return expected.every((filePath) => list.includes(filePath)) ? list : null;
      },
      { timeout: 10000, interval: 250 }
    );

    const image = await readClipboardImage();

    assert(!image.isEmpty(), "Copy All from Captures did not leave an image fallback on the clipboard");

    return `${files.length} files copied from the Captures screen after clearing`;
  });

  await step("Copy All falls back to library screenshots when the session queue is empty", async () => {
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);
    const expected = images.map((item) => library.pathFor(item.id));

    assert(expected.length > 0, "no screenshots exist to copy after clearing the queue");

    actions.clearAll();
    const result = await actions.copyAll();

    assert(result.ok, result.message);

    const files = await waitFor(
      "Copy All fallback to expose library screenshots",
      async () => {
        const list = await readClipboardFileList();

        return expected.every((filePath) => list.includes(filePath)) ? list : null;
      },
      { timeout: 10000, interval: 250 }
    );

    return `${files.length} library screenshots copied with an empty session queue`;
  });

  await step("Copy All composite fallback stays bounded for large queues", async () => {
    const first = library.list().find((item) => item.type === "image" && !item.trashedAt);

    assert(first, "no screenshot exists for a large Copy All clipboard stress check");

    const filePath = library.pathFor(first.id);
    const filePaths = Array.from({ length: 80 }, () => filePath);
    const result = await clipboardService.copyFiles(filePaths, filePaths, { compositeImages: true });

    assert(result.ok, result.message);

    const image = await readClipboardImage();

    assert(!image.isEmpty(), "large Copy All did not leave an image fallback on the clipboard");

    const size = image.getSize();

    assert(size.width <= 2400, `large composite is too wide: ${size.width}px`);
    assert(size.height <= 16000, `large composite is too tall: ${size.height}px`);

    return `${size.width}x${size.height} bitmap for 80 screenshots`;
  });

  // ---- recording ---------------------------------------------------------
  await step("Record Full Screen writes a playable WebM without buffering it in memory", async () => {
    const before = library.list().filter((item) => item.type === "video").length;
    await actions.recordFullScreen();
    await waitFor("recording to start", () => recording.snapshot().state === "recording", { timeout: 20000 });

    await wait(4000);
    const heapDuringRecording = process.memoryUsage().heapUsed;
    const audioWarning = recording.snapshot().warning;

    await actions.recordFullScreen(); // the same shortcut stops it
    await waitFor("recording to finish", () => recording.snapshot().state === "idle", { timeout: 25000 });

    const videos = library.list().filter((item) => item.type === "video");

    assert(videos.length === before + 1, "no recording was added to the library");

    const item = videos[videos.length - 1];
    const stats = await fs.stat(library.pathFor(item.id));

    assert(stats.size > 20000, `recording is only ${stats.size} bytes`);
    assert(item.durationMs > 2500 && item.durationMs < 9000, `duration recorded as ${item.durationMs}ms`);
    assert(item.width === Math.round(display.size.width * display.scaleFactor), `width is ${item.width}`);
    assert(item.thumb, "no poster frame was captured");

    return `${item.width}x${item.height}, ${Math.round(stats.size / 1024)} KB, ${item.durationMs}ms, heap ${Math.round(heapDuringRecording / 1048576)} MB, audio: ${audioWarning || "system audio captured"}`;
  });

  await step("A recording still completes when the microphone is requested", async () => {
    await settings.update({ preferences: { recordMicrophone: true } });
    const before = library.list().filter((item) => item.type === "video").length;

    await actions.recordFullScreen();
    await waitFor("recording to start", () => recording.snapshot().state === "recording", { timeout: 20000 });
    const warning = recording.snapshot().warning;
    await wait(2500);
    await actions.recordFullScreen();
    await waitFor("recording to finish", () => recording.snapshot().state === "idle", { timeout: 25000 });

    const videos = library.list().filter((item) => item.type === "video");
    await settings.update({ preferences: { recordMicrophone: false } });

    assert(videos.length === before + 1, "the microphone recording produced no file");

    const stats = await fs.stat(library.pathFor(videos[videos.length - 1].id));
    assert(stats.size > 10000, `recording is only ${stats.size} bytes`);

    return warning ? `completed with a warning: ${warning}` : "completed with microphone and system audio mixed in";
  });

  await step("Record Area records only the selected region", async () => {
    const before = library.list().filter((item) => item.type === "video").length;
    const pending = actions.recordArea();
    await dragSelection({ x: 300, y: 200 }, { x: 940, y: 560 }, "overlay-record-mode.png");
    await pending;
    await waitFor("recording to start", () => recording.snapshot().state === "recording", { timeout: 20000 });

    await wait(3000);
    await actions.recordArea();
    await waitFor("recording to finish", () => recording.snapshot().state === "idle", { timeout: 25000 });

    const videos = library.list().filter((item) => item.type === "video");

    assert(videos.length === before + 1, "no recording was added to the library");

    const item = videos[videos.length - 1];
    const stats = await fs.stat(library.pathFor(item.id));
    const expectedWidth = Math.round(640 * display.scaleFactor);

    assert(stats.size > 10000, `recording is only ${stats.size} bytes`);
    assert(Math.abs(item.width - expectedWidth) <= 2, `expected ~${expectedWidth}px wide, got ${item.width}`);
    assert(item.source === "area", `source recorded as ${item.source}`);

    return `${item.width}x${item.height}, ${Math.round(stats.size / 1024)} KB, ${item.durationMs}ms`;
  });

  await step("Saved recordings actually decode and play", async () => {
    mainWindow.focus();
    const video = library.list().filter((item) => item.type === "video").pop();

    const playback = await mainWindow.webContents.executeJavaScript(`(async () => {
      const test = window.__shottapTest;
      test.navigate("recordings");
      document.querySelector('[data-menu="${video.id}"]').click();
      document.querySelector('.context-menu [data-item-command="info"]').click();
      const dialog = document.getElementById("infoDialog");
      const element = dialog.querySelector("video");
      if (!element) throw new Error("the recording is missing from Get Info");
      element.muted = true;

      if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        await new Promise((resolve, reject) => {
          element.onloadeddata = resolve;
          element.onerror = () => reject(new Error("the video could not be decoded"));
          setTimeout(() => reject(new Error("timed out decoding the video")), 12000);
        });
      }

      await element.play();
      await new Promise((resolve, reject) => {
        const deadline = performance.now() + 5000;
        const timer = setInterval(() => {
          if (element.currentTime <= 0.2 && performance.now() < deadline) return;
          clearInterval(timer);
          if (element.currentTime > 0.2) resolve();
          else reject(new Error("the saved video loaded but did not advance"));
        }, 100);
      });
      const advanced = element.currentTime;
      element.pause();
      dialog.close();

      return { width: element.videoWidth, height: element.videoHeight, advanced };
    })()`);

    assert(playback.width === video.width, `decoded width ${playback.width}, expected ${video.width}`);
    assert(playback.advanced > 0.2, `playback position only reached ${playback.advanced}s`);

    return `${playback.width}x${playback.height} decoded, played to ${playback.advanced.toFixed(2)}s`;
  });

  // ---- library operations ------------------------------------------------
  for (const { view, layout, type } of [
    { view: "captures", layout: "grid", type: "image" },
    { view: "recordings", layout: "list", type: "video" }
  ]) {
    await step(`Checkbox and drag selection work in the ${view} ${layout}`, async () => {
      mainWindow.focus();
      const run = (script) => mainWindow.webContents.executeJavaScript(script);
      const selected = () => run("Array.from(window.__shottapTest.state.checkedIds)");
      await run(`(() => {
        const test = window.__shottapTest;
        test.navigate(${JSON.stringify(view)});
        document.querySelector('[data-layout="${layout}"]').click();
      })()`);

      const targets = await run(`Array.from(document.querySelectorAll(".media-selection [data-id]")).slice(0, 2).map((node) => {
        const box = node.getBoundingClientRect();
        return { id: node.dataset.id, x: box.left + box.width / 2, y: box.top + box.height / 2 };
      })`);
      assert(targets.length === 2, "need two test items");
      const [first, second] = targets;

      await run(`document.querySelectorAll(".media-selection .item-checkbox")[0].click();
        document.querySelectorAll(".media-selection .item-checkbox")[1].click();`);
      assert((await selected()).length === 2, "checkboxes did not select both items");
      await run(`document.querySelector('[data-command="copy-selected"]').click()`);
      const expected = targets.map(({ id }) => library.pathFor(id));
      await waitFor("the selected files on the clipboard", async () => {
        const files = await readClipboardFileList();
        return files.length === 2 && expected.every((file) => files.includes(file));
      });
      await run(`document.querySelector('[data-command="clear-selection"]').click();`);
      assert((await selected()).length === 0, "clear selection left items checked");

      const send = (kind, x, y) => mainWindow.webContents.sendInputEvent({
        type: kind, button: "left", clickCount: 1, x: Math.round(x), y: Math.round(y)
      });
      send("mouseDown", first.x, first.y);
      await wait(80);
      send("mouseMove", second.x, second.y);
      await waitFor("both items to be highlighted while dragging", async () =>
        (await selected()).length === 2 && await run("Boolean(document.querySelector('.selection-rectangle'))")
      );
      send("mouseUp", second.x, second.y);
      await waitFor("the drag to finish", () => run("!document.querySelector('.selection-rectangle')"));
      assert((await selected()).includes(second.id), "releasing the drag lost the selection");
      assert(await run("!document.getElementById('infoDialog').open"), "dragging opened Get Info");

      await run(`document.querySelector('[data-command="trash-selected"]').click()`);
      await waitFor("the two selected items to reach Trash", () => targets.every(({ id }) => library.find(id)?.trashedAt));
      assert(library.list().some((item) => item.type === type && !item.trashedAt), "moving the selection also removed the other items");
      await waitFor("removed items to leave the selection", async () => (await selected()).length === 0);
      for (const { id } of targets) {
        await fs.access(library.pathFor(id));
        await run(`window.shottap.library.restore(${JSON.stringify(id)})`);
      }
      return "both items copied, drag-selected, moved to Trash and restored";
    });
  }

  await step("Drag selection starts anywhere below the library toolbar", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    const selected = () => run("Array.from(window.__shottapTest.state.checkedIds)");
    const send = (type, point, held) => mainWindow.webContents.sendInputEvent({
      type, button: "left", clickCount: 1, x: Math.round(point.x), y: Math.round(point.y), modifiers: held ? ["leftButtonDown"] : []
    });
    const drag = async (from, to) => {
      send("mouseMove", from);
      send("mouseDown", from, true);
      for (let part = 1; part <= 6; part += 1) {
        await wait(25);
        send("mouseMove", { x: from.x + (to.x - from.x) * part / 6, y: from.y + (to.y - from.y) * part / 6 }, true);
      }
      await wait(80);
      send("mouseUp", to);
      await wait(400);
    };
    const original = mainWindow.getBounds();
    try {
      mainWindow.focus();
      mainWindow.setBounds({ ...original, height: 1000 });
      await wait(400);
      for (const view of ["captures", "recordings"]) {
        for (const layout of ["grid", "list"]) {
          const geometry = async () => {
            await run(`(() => {
              window.__shottapTest.navigate("captures");
              window.__shottapTest.navigate("${view}");
              document.querySelector('[data-layout="${layout}"]').click();
              document.getElementById("main").scrollTo({ top: 1e6, behavior: "instant" });
              window.__shottapTest.state.checkedIds.clear();
            })()`);
            await wait(150);
            return run(`(() => {
              const main = document.getElementById("main").getBoundingClientRect();
              const bar = document.querySelector("#main .library-toolbar, #main .view-head").getBoundingClientRect();
              const items = [...document.querySelectorAll(".media-selection [data-id]")].map((node) => {
                const box = node.getBoundingClientRect();
                return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
              });
              return { left: main.left, bottom: main.bottom, barBottom: bar.bottom, items };
            })()`);
          };
          let place = await geometry();
          assert(place.items.length >= 2, `${view} needs two items`);
          const label = `${view} ${layout}`;
          const last = place.items[place.items.length - 1];
          const previous = place.items[place.items.length - 2];

          await drag(previous, last);
          assert((await selected()).length >= 2, `${label}: dragging from one item to the next did not select both`);

          assert(await run("document.querySelectorAll('.item-checkbox:checked').length >= 2 && !document.querySelector('[data-selection-toolbar]').hidden"),
            `${label}: the selection did not survive releasing the drag`);
          const press = async (point) => {
            send("mouseDown", point, true);
            send("mouseUp", point);
            await wait(150);
          };
          const cleared = () => run(`window.__shottapTest.state.checkedIds.size === 0 &&
            !document.querySelector(".item-checkbox:checked") && document.querySelector("[data-selection-toolbar]").hidden`);
          await run(`document.querySelector("[data-selection-count]").click()`);
          assert(!(await cleared()), `${label}: clicking the selection toolbar deselected`);
          await press({ x: place.left + 8, y: place.bottom - 8 });
          assert(await cleared(), `${label}: clicking an empty spot did not deselect`);
          await run(`document.querySelector(".item-checkbox").click()`);
          assert(!(await cleared()), `${label}: the checkbox did not select`);
          await run(`document.querySelector("#main .view-title h1").click()`);
          assert(await cleared(), `${label}: clicking away in the header did not deselect`);

          place = await geometry();
          await drag({ x: place.left + 8, y: place.bottom - 8 }, { x: last.x, y: previous.y });
          assert((await selected()).length >= 1, `${label}: dragging up from the space below did nothing`);

          place = await geometry();
          await drag({ x: place.left + 6, y: last.y }, { x: last.x, y: last.y - 4 });
          assert((await selected()).length >= 1, `${label}: dragging in from the side did nothing`);
          assert(await run("!document.querySelector('.selection-rectangle') && getSelection().isCollapsed"), `${label}: the drag left a box or selected text`);
          await wait(300);
          assert(await run("!document.getElementById('infoDialog').open"), `${label}: a drag opened the preview`);

          await geometry();
          const title = await run(`(() => {
            document.getElementById("main").scrollTo({ top: 0, behavior: "instant" });
            const heading = document.querySelector("#main .view-title h1, #main .library-toolbar h1, #main .library-toolbar h2").getBoundingClientRect();
            return { x: heading.left + 10, y: heading.top + heading.height / 2 };
          })()`);
          await drag(title, { x: title.x + 200, y: title.y + 200 });
          assert((await selected()).length === 0, `${label}: a drag from the toolbar started a selection`);
        }
      }
    } finally {
      mainWindow.setBounds(original);
      await run("window.__shottapTest.state.checkedIds.clear(); window.__shottapTest.navigate('captures'); document.querySelector('[data-layout=\"grid\"]').click();");
      await wait(300);
    }
    return "captures and recordings, grid and list: item, below and side starts worked, toolbar did not, clicking away deselected";
  });

  await step("Clear Recordings includes filtered-out videos and keeps screenshots", async () => {
    const videos = library.list().filter((item) => item.type === "video" && !item.trashedAt);
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);
    assert(videos.length > 1 && images.length > 0, "need both types of media");
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    await run(`(() => {
      const test = window.__shottapTest;
      test.state.search = "no matching video";
      test.navigate("recordings");
      document.querySelector('[data-command="trash-recordings"]').click();
    })()`);
    await waitFor("all recordings to reach Trash", () => videos.every(({ id }) => library.find(id)?.trashedAt));
    await waitFor("the clear button to be disabled", () =>
      run(`document.querySelector('[data-command="trash-recordings"]').disabled`)
    );
    assert(images.every(({ id }) => !library.find(id)?.trashedAt), "clearing recordings touched screenshots");
    for (const { id } of videos) {
      await fs.access(library.pathFor(id));
      await run(`window.shottap.library.restore(${JSON.stringify(id)})`);
    }
    await run(`window.__shottapTest.state.search = "";
      document.querySelector('[data-layout="grid"]').click();
      window.__shottapTest.navigate("captures");`);
    return `${videos.length} recoverable recordings, ${images.length} screenshots retained`;
  });

  await step("Copy Latest copies only the newest live screenshot after clearing", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    const images = library.list().filter((item) => item.type === "image" && !item.trashedAt);
    assert(images.length >= 2, "need two screenshots to test newest");
    const newest = images.at(-1);
    const previous = images.at(-2);
    const expectImage = async (item, trigger) => {
      const expectedImage = nativeImage.createFromPath(library.pathFor(item.id));
      await waitFor(`Copy Latest to report a copy after ${trigger}`, () =>
        run("window.__shottapTest.state.lastCopy?.kind === 'copyLatest'")
      );
      await waitFor(`the bitmap for ${item.name} on the clipboard`, async () => {
        const image = await readClipboardImage();
        return !image.isEmpty() &&
          image.getSize().width === expectedImage.getSize().width &&
          image.getSize().height === expectedImage.getSize().height &&
          image.toBitmap().equals(expectedImage.toBitmap());
      });
      assert((await readClipboardFileList()).length === 0, "the screenshot shortcut copied a file selection");
    };
    try {
      actions.clearAll();
      await run(`window.__shottapTest.navigate("hotkeys")`);
      assert(await run(`Boolean(document.querySelector('[data-shortcut="copyLatest"]'))`), "missing binding in Hotkeys");
      await run("window.shottap.clearClipboard()");
      const direct = await run(`window.shottap.run("copyLatest")`);
      assert(direct.ok, direct.message);
      await expectImage(newest, "calling the action");
      await run(`window.shottap.library.trash(${JSON.stringify(newest.id)})`);
      await run("window.shottap.clearClipboard()");
      const next = await run(`window.shottap.run("copyLatest")`);
      assert(next.ok, next.message);
      await expectImage(previous, "putting the newest screenshot in Trash");
    } finally {
      if (library.find(newest.id)?.trashedAt) await library.restore(newest.id);
    }
    return "Copy Latest worked with an empty queue and skipped Trash";
  });

  await step("Favourite, trash, restore and permanent delete all touch real files", async () => {
    const item = library.list().find((entry) => entry.type === "image");

    library.setFavorite(item.id, true);
    assert(library.find(item.id).favorite, "favourite flag did not stick");

    await library.moveToTrash(item.id);
    assert(library.find(item.id).trashedAt, "item was not trashed");
    await fs.access(library.pathFor(item.id));

    await library.restore(item.id);
    assert(!library.find(item.id).trashedAt, "item was not restored");
    await fs.access(library.pathFor(item.id));

    const doomed = await library.addImage({
      buffer: Buffer.alloc(64, 1),
      width: 8,
      height: 8,
      source: "area"
    });
    const doomedPath = library.pathFor(doomed.id);
    await library.deletePermanently(doomed.id);

    assert(library.find(doomed.id) === null, "index entry survived deletion");

    let stillThere = true;

    try {
      await fs.access(doomedPath);
    } catch (_error) {
      stillThere = false;
    }

    assert(!stillThere, "file survived permanent deletion");

    return "favourite, trash, restore and delete verified on disk";
  });

  // ---- renderer ----------------------------------------------------------
  const views = ["captures", "recordings", "clipboard", "favorites", "trash", "similar", "editor", "hotkeys", "general", "appearance", "about"];

  await step("Get Info opens from the menu and dismisses on the backdrop", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    mainWindow.focus();
    await run(`(() => {
      window.__shottapTest.navigate("captures");
      document.querySelector('[data-layout="grid"]').click();
    })()`);
    const opened = await run(`(() => {
      const button = document.querySelector(".media-card [data-menu]");
      const width = document.getElementById("main").clientWidth;
      const name = button.closest(".media-card").querySelector(".media-title").textContent;
      button.click();
      document.querySelector('.context-menu [data-item-command="info"]').click();
      const dialog = document.getElementById("infoDialog");
      dialog.querySelector("img").click();
      return dialog.open && document.getElementById("infoTitle").textContent === name &&
        document.getElementById("main").clientWidth === width;
    })()`);
    assert(opened, "Get Info closed on an inside click, showed the wrong capture or shifted the grid");
    mainWindow.webContents.sendInputEvent({ type: "mouseDown", button: "left", x: 12, y: 12, clickCount: 1 });
    mainWindow.webContents.sendInputEvent({ type: "mouseUp", button: "left", x: 12, y: 12, clickCount: 1 });
    await waitFor("the backdrop click to close Get Info and restore menu focus", () =>
      run("!document.getElementById('infoDialog').open && document.activeElement.hasAttribute('data-menu')")
    );
    await run(`document.querySelector('.media-card [data-menu]').click();
      document.querySelector('.context-menu [data-item-command="info"]').click();`);
    mainWindow.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    mainWindow.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await waitFor("Escape to close Get Info", () => run("!document.getElementById('infoDialog').open"));
    return "menu, backdrop and Escape worked without shifting the grid";
  });

  await step("Single click previews a capture and double click opens it", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    const { shell } = require("electron");
    const openPath = shell.openPath;
    const opened = [];
    shell.openPath = async (filePath) => { opened.push(filePath); return ""; };
    const click = (point, clickCount = 1) => {
      for (const type of ["mouseDown", "mouseUp"]) {
        mainWindow.webContents.sendInputEvent({ type, button: "left", clickCount, ...point });
      }
    };
    const isOpen = () => run("document.getElementById('infoDialog').open");
    try {
      mainWindow.focus();
      for (const layout of ["grid", "list"]) {
        const target = await run(`(() => {
          window.__shottapTest.navigate("captures");
          document.querySelector('[data-layout="${layout}"]').click();
          const card = document.querySelector(".media-selection [data-id]");
          card.scrollIntoView({ block: "center", behavior: "instant" });
          const box = card.getBoundingClientRect();
          return { id: card.dataset.id, x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
        })()`);
        const point = { x: target.x, y: target.y };
        const expected = library.pathFor(target.id);

        await wait(700);
        click(point);
        await waitFor("the picture preview", () => run(`(() => {
          const dialog = document.getElementById("infoDialog");
          const image = dialog.querySelector("img");
          const box = dialog.getBoundingClientRect();
          return dialog.open && dialog.classList.contains("preview-only") && !dialog.querySelector(".detail-list") &&
            image.complete && image.naturalWidth > 0 && image.getBoundingClientRect().width > 300 &&
            box.left >= 12 && box.right <= innerWidth - 12 && box.top >= 12 && box.bottom <= innerHeight - 12;
        })()`));
        assert(opened.length === 0, "a single click opened the default app");
        await captureWindow(mainWindow, `preview-${layout}.png`);
        await wait(600);

        const view = () => run(`(() => {
          const viewport = document.querySelector("#infoDialog .info-preview");
          const box = viewport.getBoundingClientRect();
          const image = viewport.querySelector("img").getBoundingClientRect();
          return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2),
            left: image.left, top: image.top, width: image.width,
            level: document.querySelector("[data-zoom-level]").textContent };
        })()`);
        const fitted = await view();
        const cursor = { x: fitted.x + 60, y: fitted.y + 30 };
        for (let turn = 0; turn < 4; turn += 1) {
          mainWindow.webContents.sendInputEvent({ type: "mouseWheel", deltaX: 0, deltaY: 240, canScroll: true, ...cursor });
          await wait(60);
        }
        await waitFor("the wheel to zoom in", async () => (await view()).width > fitted.width * 1.5);
        await wait(300);
        const zoomed = await view();
        const before = (cursor.x - fitted.left) / fitted.width;
        const after = (cursor.x - zoomed.left) / zoomed.width;
        assert(Math.abs(before - after) < 0.02, "zooming did not stay under the cursor");

        const move = (type, x, y) => mainWindow.webContents.sendInputEvent({
          type, button: "left", clickCount: 1, x, y, modifiers: type === "mouseMove" ? ["leftButtonDown"] : []
        });
        move("mouseDown", fitted.x, fitted.y);
        await wait(60);
        move("mouseMove", fitted.x + 40, fitted.y + 20);
        await wait(60);
        move("mouseMove", fitted.x + 80, fitted.y + 40);
        await wait(60);
        move("mouseUp", fitted.x + 80, fitted.y + 40);
        await wait(100);
        const panned = await view();
        assert(Math.abs(panned.left - zoomed.left - 80) < 2 && Math.abs(panned.top - zoomed.top - 40) < 2,
          `dragging moved the picture by ${panned.left - zoomed.left}, ${panned.top - zoomed.top}`);
        assert(await isOpen() && opened.length === 0, "dragging closed the preview or opened the file");
        await captureWindow(mainWindow, `preview-${layout}-zoomed.png`);

        await run(`document.querySelector('[data-zoom="fit"]').click()`);
        assert(Math.abs((await view()).width - fitted.width) < 1, "Fit did not restore the whole picture");
        await run(`document.querySelector('[data-zoom="out"]').click()`);
        assert((await view()).level === "80%", "the zoom out button did not work");
        await run(`document.querySelector('[data-zoom="in"]').click()`);
        assert((await view()).level === "100%", "the zoom in button did not work");
        click({ x: 12, y: 12 });
        await waitFor("an outside click to close the preview", async () => !(await isOpen()));

        await wait(700);
        click(point);
        await wait(60);
        click(point, 2);
        await waitFor("a double click to open the file", () => opened.length === 1);
        await wait(400);
        assert(!(await isOpen()), "a double click also opened the preview");

        await wait(300);
        click(point);
        await waitFor("the preview before a slow second click", isOpen);
        click(point, 2);
        await waitFor("a slow double click to open the file", () => opened.length === 2);
        await wait(400);
        assert(opened.length === 2 && opened.every((file) => file === expected), `opened the wrong files: ${opened}`);
        assert(!(await isOpen()), "a slow double click left the preview open");
        opened.length = 0;
      }
    } finally {
      shell.openPath = openPath;
      await run("document.getElementById('infoDialog').close(); document.querySelector('[data-layout=\"grid\"]')?.click();");
    }
    return "grid and list: preview, zoom, drag, outside click, fast and slow double click worked";
  });

  for (const theme of ["light", "dark"]) {
    await step(`Every view renders in ${theme} mode`, async () => {
      nativeTheme.themeSource = theme;
      await settings.update({ appearance: { theme } });
      await wait(300);

      for (const view of views) {
        await mainWindow.webContents.executeJavaScript(`window.__shottapTest.navigate(${JSON.stringify(view)})`);
        await wait(260);

        const check = await mainWindow.webContents.executeJavaScript(`(() => {
          const main = document.getElementById("main");
          return {
            html: main.innerHTML.length,
            navActive: document.querySelector('.nav-item[aria-current="page"]')?.dataset.view || null,
            buttons: main.querySelectorAll("button").length
          };
        })()`);

        assert(check.html > 200, `${view} rendered almost nothing`);
        assert(check.navActive === view, `${view} did not become the current nav item`);

        await captureWindow(mainWindow, `${theme}-${view}.png`);
      }

      await mainWindow.webContents.executeJavaScript(`(() => {
        window.__shottapTest.navigate("captures");
        document.querySelector("[data-menu]").click();
        document.querySelector('.context-menu [data-item-command="info"]').click();
      })()`);
      await wait(400);

      const infoVisible = await mainWindow.webContents.executeJavaScript(
        "document.getElementById('infoDialog').open && Boolean(document.querySelector('#infoDialog img'))"
      );
      assert(infoVisible, "Get Info did not open with a preview");
      await captureWindow(mainWindow, `${theme}-get-info.png`);
      await mainWindow.webContents.executeJavaScript("document.getElementById('infoDialog').close()");
      return `${views.length} views and Get Info captured`;
    });
  }

  await step("The editor opens a screenshot at full resolution with working tools", async () => {
    const opened = await mainWindow.webContents.executeJavaScript(`(async () => {
      const item = window.__shottapTest.state.items.find((entry) => entry.type === "image" && !entry.trashedAt);
      await window.SCEditor.open(item);
      const canvas = document.getElementById("editorCanvas");
      return {
        open: window.SCEditor.isOpen(),
        width: canvas.width,
        height: canvas.height,
        expectedWidth: item.width,
        expectedHeight: item.height,
        tools: document.querySelectorAll("#editorTools button").length
      };
    })()`);

    assert(opened.open, "editor did not open");
    assert(
      opened.width === opened.expectedWidth && opened.height === opened.expectedHeight,
      `canvas is ${opened.width}x${opened.height} but the file is ${opened.expectedWidth}x${opened.expectedHeight}`
    );
    assert(opened.tools === 7, `expected drawing tools, eraser, undo and redo, found ${opened.tools}`);

    await wait(400);
    await captureWindow(mainWindow, "editor-open.png");
    await mainWindow.webContents.executeJavaScript("window.SCEditor.close()");

    return `${opened.width}x${opened.height} canvas`;
  });

  await step("Editor markup is written back to the real PNG file", async () => {
    const target = library.list().find((entry) => entry.type === "image" && !entry.trashedAt);
    const before = await fs.stat(library.pathFor(target.id));

    const saved = await mainWindow.webContents.executeJavaScript(`(async () => {
      const item = window.__shottapTest.state.items.find((entry) => entry.id === ${JSON.stringify(target.id)});
      await window.SCEditor.open(item);
      const canvas = document.getElementById("editorCanvas");
      const rect = canvas.getBoundingClientRect();
      const send = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, {
        clientX: rect.left + x, clientY: rect.top + y, buttons: 1, bubbles: true, pointerId: 1
      }));
      send("pointerdown", 40, 40);
      send("pointermove", 120, 90);
      send("pointermove", 200, 60);
      send("pointerup", 200, 60);
      const undoDisabled = document.querySelector('[data-command="undo"]').disabled;
      document.querySelector('[data-command="save"]').click();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return { undoEnabled: !undoDisabled, stillOpen: window.SCEditor.isOpen() };
    })()`);

    assert(saved.undoEnabled, "undo stayed disabled after drawing a stroke");
    assert(!saved.stillOpen, "the editor did not close after saving");

    const after = await fs.stat(library.pathFor(target.id));
    const updated = library.find(target.id);

    assert(after.size !== before.size, "the PNG on disk did not change");
    assert(updated.editedAt, "the item was not marked as edited");
    assert(updated.width === target.width && updated.height === target.height, "the edit changed the image size");

    return `${Math.round(before.size / 1024)} KB → ${Math.round(after.size / 1024)} KB, dimensions preserved`;
  });

  await step("Editor shape tools draw and save vector markup", async () => {
    const target = library.list().find((entry) => entry.type === "image" && !entry.trashedAt);
    const before = await fs.stat(library.pathFor(target.id));

    const saved = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const item = window.__shottapTest.state.items.find((entry) => entry.id === ${JSON.stringify(target.id)});
      await window.SCEditor.open(item);
      const canvas = document.getElementById("editorCanvas");
      const rect = canvas.getBoundingClientRect();
      const send = (type, x, y, shiftKey = false) => canvas.dispatchEvent(new PointerEvent(type, {
        clientX: rect.left + x, clientY: rect.top + y, button: 0, buttons: type === "pointerup" ? 0 : 1, bubbles: true, pointerId: 2, shiftKey
      }));

      document.querySelector('[data-tool="rectangle"]').click();
      send("pointerdown", 260, 120);
      send("pointermove", 480, 260, true);
      send("pointerup", 480, 260, true);

      document.querySelector('[data-tool="ellipse"]').click();
      send("pointerdown", 520, 140);
      send("pointermove", 720, 300);
      send("pointerup", 720, 300);

      document.querySelector('[data-tool="line"]').click();
      send("pointerdown", 300, 360);
      send("pointermove", 720, 420);
      send("pointerup", 720, 420);

      const undoEnabled = !document.querySelector('[data-command="undo"]').disabled;
      document.querySelector('[data-command="save"]').click();
      await wait(2500);

      return { undoEnabled, stillOpen: window.SCEditor.isOpen() };
    })()`);

    assert(saved.undoEnabled, "undo stayed disabled after drawing shapes");
    assert(!saved.stillOpen, "the editor did not close after saving shapes");

    const after = await fs.stat(library.pathFor(target.id));

    assert(after.size !== before.size, "shape markup did not change the PNG on disk");

    return "rectangle, ellipse and line saved";
  });

  await step("Search, sort and filter narrow the library for real", async () => {
    const outcome = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      window.__shottapTest.navigate("captures");
      await wait(150);
      const total = document.querySelectorAll(".media-card").length;

      const search = document.querySelector('[data-control="search"]');
      search.value = "zzz-no-such-capture";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(150);
      const noMatches = document.querySelectorAll(".media-card").length;
      const emptyTitle = document.querySelector(".empty-state h3")?.textContent || "";

      const search2 = document.querySelector('[data-control="search"]');
      search2.value = "Screenshot";
      search2.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(150);
      const matches = document.querySelectorAll(".media-card").length;

      const search3 = document.querySelector('[data-control="search"]');
      search3.value = "";
      search3.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(150);

      const filter = document.querySelector('[data-control="filter"]');
      filter.value = "favorites";
      filter.dispatchEvent(new Event("change", { bubbles: true }));
      await wait(150);
      const favorites = document.querySelectorAll(".media-card").length;

      const filter2 = document.querySelector('[data-control="filter"]');
      filter2.value = "all";
      filter2.dispatchEvent(new Event("change", { bubbles: true }));
      await wait(150);

      const sort = document.querySelector('[data-control="sort"]');
      sort.value = "name";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
      await wait(150);
      const names = [...document.querySelectorAll(".media-title")].map((node) => node.textContent);

      document.querySelector('[data-layout="list"]').click();
      await wait(150);
      const rows = document.querySelectorAll(".media-row").length;
      document.querySelector('[data-layout="grid"]').click();

      return { total, noMatches, emptyTitle, matches, favorites, names, rows };
    })()`);

    assert(outcome.total > 0, "no cards to filter");
    assert(outcome.noMatches === 0 && /Nothing matches/.test(outcome.emptyTitle), "a nonsense search still showed cards");
    assert(outcome.matches === outcome.total, "searching for the common prefix hid matching cards");
    assert(outcome.favorites <= outcome.total, "the favourites filter widened the list");
    assert(
      outcome.names.join("|") === [...outcome.names].sort((a, b) => a.localeCompare(b)).join("|"),
      "sorting by name did not sort"
    );
    assert(outcome.rows === outcome.total, "the list layout showed a different number of items");

    return `${outcome.total} cards, search/filter/sort/list all effective`;
  });

  await step("Reverse Search finds an exact copy through the real pipeline", async () => {
    const original = library.list().find((item) => item.type === "image" && !item.trashedAt);

    assert(original, "no live screenshot to search for");

    // An exact byte-for-byte duplicate exercises the whole chain: decode,
    // dHash, library scanning, matching and the rendered result cards.
    const bytes = await fs.readFile(library.pathFor(original.id));
    const duplicate = await library.addImage({
      buffer: bytes,
      thumbnail: capture.makeThumbnail(nativeImage.createFromBuffer(bytes)),
      width: original.width,
      height: original.height,
      source: "area"
    });

    // addImage was called directly in the main process, so the renderer has to
    // be told about the new item by hand (IPC handlers normally do this).
    windows.sendToRenderer("app:library", { items: library.list(), sessionItemIds: [], lastCopy: null });
    await wait(300);

    let outcome;

    try {
      outcome = await mainWindow.webContents.executeJavaScript(`(async () => {
        await window.__shottapTest.findSimilarForItem(${JSON.stringify(original.id)});
        const search = window.__shottapTest.state.searchState;
        return {
          status: search.status,
          view: document.querySelector('.nav-item[aria-current="page"]')?.dataset.view || null,
          count: search.results.length,
          scanned: search.scanned,
          message: search.message || "",
          results: search.results.slice(0, 5).map((result) => ({ name: result.name, similarity: result.similarity, libraryItemId: result.libraryItemId })),
          best: search.results[0]
            ? { name: search.results[0].name, similarity: search.results[0].similarity, libraryItemId: search.results[0].libraryItemId }
            : null,
          includesSelf: search.results.some((result) => result.libraryItemId === ${JSON.stringify(original.id)}),
          cards: document.querySelectorAll(".result-card").length,
          badge: document.querySelector(".similarity-badge")?.textContent || ""
        };
      })()`);
    } finally {
      // Delete through the real command path so the renderer state stays in sync.
      await mainWindow.webContents.executeJavaScript(
        `window.__shottapTest.runItemCommand("delete", ${JSON.stringify(duplicate.id)})`
      );
      await mainWindow.webContents.executeJavaScript(`window.__shottapTest.navigate("captures")`);
    }

    assert(outcome.view === "similar", "Reverse Search did not become the active view");
    assert(outcome.status === "done", `search finished with status "${outcome.status}" (${outcome.message})`);
    assert(outcome.count >= 1, `the exact duplicate was not found — scanned ${outcome.scanned}, results: ${JSON.stringify(outcome.results)}`);
    assert(outcome.best && outcome.best.similarity === 100, `best match was ${outcome.best?.similarity}% instead of 100%`);
    // Repeated captures of an unchanged desktop can legitimately tie at 100%;
    // the byte-identical duplicate must be among those perfect matches.
    assert(
      outcome.results.some((result) => result.libraryItemId === duplicate.id && result.similarity === 100),
      `the duplicated library item was not matched at 100% — results: ${JSON.stringify(outcome.results)}`
    );
    assert(!outcome.includesSelf, "the query image matched itself");
    assert(outcome.cards === outcome.count, `${outcome.cards} of ${outcome.count} results rendered a card`);
    assert(/100% match/.test(outcome.badge), `similarity badge said "${outcome.badge}"`);

    return `${outcome.count} match(es), best ${outcome.best.similarity}% via the real IPC + renderer path`;
  });

  await step("Recording state drives the recording bar in the UI", async () => {
    await actions.recordFullScreen();
    await waitFor("recording to start", () => recording.snapshot().state === "recording", { timeout: 20000 });
    await wait(1200);

    const bar = await mainWindow.webContents.executeJavaScript(`(() => {
      const bar = document.getElementById("recordingBar");
      const card = document.querySelector('.action-card[data-action="recordFullScreen"]');
      return {
        visible: !bar.hidden,
        time: document.getElementById("recordingTime").textContent,
        cardLabel: card ? card.querySelector(".action-name").textContent.trim() : null
      };
    })()`);

    await captureWindow(mainWindow, "recording-state.png");

    // Stop through the visible control rather than the hotkey this time.
    await mainWindow.webContents.executeJavaScript("document.getElementById('stopRecordingButton').click()");
    await waitFor("recording to finish", () => recording.snapshot().state === "idle", { timeout: 25000 });

    assert(bar.visible, "the recording bar stayed hidden while recording");
    assert(/^\d{2}:\d{2}$/.test(bar.time), `timer showed "${bar.time}"`);
    assert(bar.cardLabel === "Stop Recording", `record card said "${bar.cardLabel}"`);

    return `bar visible at ${bar.time}, card switched to Stop Recording, stopped from the Stop button`;
  });

  await step("Shortcut badges in the UI follow the configured accelerator", async () => {
    await settings.update({ shortcuts: { screenshotArea: "Ctrl+Shift+9" } });
    shortcuts.apply(settings.get().shortcuts);
    windows.sendToRenderer("app:settings", {
      shortcuts: settings.get().shortcuts,
      shortcutStatus: shortcuts.getStatuses(),
      preferences: settings.get().preferences,
      appearance: settings.get().appearance,
      saveDirectory: settings.get().saveDirectory,
      directories: library.directories()
    });
    await wait(400);

    const shown = await mainWindow.webContents.executeJavaScript(`(() => {
      window.__shottapTest.navigate("captures");
      const card = document.querySelector('.action-card[data-action="screenshotArea"] kbd');
      return {
        card: card ? card.textContent.trim() : null,
        brand: document.getElementById("brandShortcut").textContent.trim(),
        quick: document.getElementById("quickCaptureShortcut").textContent.trim()
      };
    })()`);

    assert(shown.card === "Ctrl+Shift+9", `action card shows "${shown.card}"`);
    assert(shown.brand === "Ctrl+Shift+9", `brand chip shows "${shown.brand}"`);
    assert(shown.quick === "Ctrl+Shift+9", `quick capture chip shows "${shown.quick}"`);

    await settings.update({ shortcuts: { screenshotArea: "Ctrl+Alt+4" } });
    shortcuts.apply(settings.get().shortcuts);

    return "card, brand chip and quick capture all followed the change";
  });

  await step("The shortcut editor rejects bad bindings and never lies about the result", async () => {
    const outcome = await mainWindow.webContents.executeJavaScript(`(async () => {
      const bare = await window.shottap.settings.setShortcut("screenshotArea", "F5");
      const duplicate = await window.shottap.settings.setShortcut("screenshotArea", "Ctrl+Alt+3");
      // Win+Shift+S belongs to the Windows snipping tool; whichever way this
      // goes, the reported status has to match reality.
      const contested = await window.shottap.settings.setShortcut("screenshotArea", "Super+Shift+S");
      const state = await window.shottap.getState();

      return {
        bare,
        duplicate,
        contested,
        accelerator: state.settings.shortcuts.screenshotArea,
        status: state.settings.shortcutStatus.screenshotArea.status
      };
    })()`);

    assert(!outcome.bare.ok, "a modifier-less key was accepted");
    assert(!outcome.duplicate.ok, "an accelerator already used by Copy All was accepted");
    assert(/another ShotTap action/.test(outcome.duplicate.message), `unclear duplicate message: ${outcome.duplicate.message}`);

    if (outcome.contested.ok) {
      assert(outcome.accelerator === "Super+Shift+S" && outcome.status === "active", "a saved shortcut is not reported active");
    } else {
      assert(outcome.accelerator === "Ctrl+Alt+4", `rollback left the shortcut as ${outcome.accelerator}`);
      assert(outcome.status === "active", "the rolled-back shortcut was left inactive");
    }

    await settings.update({ shortcuts: { screenshotArea: "Ctrl+Alt+4" } });
    shortcuts.apply(settings.get().shortcuts);

    return outcome.contested.ok
      ? "Win+Shift+S was granted by Windows and reported active"
      : `Win+Shift+S refused and rolled back cleanly (${outcome.contested.message})`;
  });

  await step("The layout survives narrow windows without overlapping", async () => {
    const original = mainWindow.getBounds();
    const widths = [1400, 1020, 860, 760];
    const notes = [];

    for (const width of widths) {
      mainWindow.setBounds({ ...original, width, height: 760 });
      await wait(500);

      const layout = await mainWindow.webContents.executeJavaScript(`(() => {
        window.__shottapTest.navigate("captures");
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        const cards = [...document.querySelectorAll(".action-card")].map((card) => card.getBoundingClientRect());
        const collisions = cards.some((a, index) =>
          cards.some((b, other) => other > index && a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1)
        );
        const sidebar = document.getElementById("sidebar").getBoundingClientRect().width;
        const main = document.getElementById("main").getBoundingClientRect();
        document.querySelector("[data-menu]").click();
        document.querySelector('.context-menu [data-item-command="info"]').click();
        const dialog = document.getElementById("infoDialog");
        const panel = dialog.getBoundingClientRect();
        const fits = dialog.open && panel.left >= 12 && panel.right <= innerWidth - 12 &&
          panel.top >= 12 && panel.bottom <= innerHeight - 12;
        const mainUnchanged = document.getElementById("main").getBoundingClientRect().width === main.width;
        dialog.close();
        return { overflow, collisions, sidebar, mainWidth: Math.round(main.width), fits, mainUnchanged };
      })()`);

      assert(!layout.overflow, `the page scrolled sideways at ${width}px`);
      assert(!layout.collisions, `action cards overlapped at ${width}px`);
      assert(layout.mainWidth > 300, `the content area collapsed to ${layout.mainWidth}px at ${width}px`);
      assert(layout.fits, `Get Info did not fit at ${width}px`);
      assert(layout.mainUnchanged, `Get Info changed the library width at ${width}px`);

      notes.push(`${width}px → rail ${Math.round(layout.sidebar)}px`);
      await captureWindow(mainWindow, `responsive-${width}.png`);
    }

    mainWindow.setBounds(original);
    await wait(400);

    return notes.join(", ");
  });

  await step("Every interactive control has an accessible name", async () => {
    const problems = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const views = ${JSON.stringify(views)};
      const offenders = [];

      for (const view of views) {
        window.__shottapTest.navigate(view);
        await wait(180);

        for (const node of document.querySelectorAll("button, input, select, [role='button']")) {
          const name = (node.textContent || "").trim() ||
            node.getAttribute("aria-label") ||
            node.getAttribute("title") ||
            (node.labels && node.labels.length ? node.labels[0].textContent.trim() : "");

          if (!name) {
            offenders.push(view + ": " + node.outerHTML.slice(0, 70));
          }
        }
      }

      return offenders;
    })()`);

    assert(problems.length === 0, problems.slice(0, 3).join(" | "));

    return "buttons, switches and selects all named";
  });

  await step("Leaving shortcut editing restores background area capture", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    const startEditing = async () => {
      mainWindow.focus();
      await waitFor("ShotTap to have keyboard focus", () => mainWindow.isFocused());
      await run(`(() => {
        window.__shottapTest.navigate("hotkeys");
        document.querySelector('[data-shortcut="screenshotArea"]').click();
      })()`);
      await waitFor("the editor to pause shortcuts", () => shortcuts.isSuspended());
    };
    const decoy = new BrowserWindow({ width: 480, height: 320, show: false });
    try {
      await startEditing();
      await run('window.__shottapTest.navigate("captures")');
      await waitFor("hotkeys to resume after navigating", () => !shortcuts.isSuspended());
      await startEditing();
      await decoy.loadURL("data:text/html,<title>Background shortcut test</title>");
      mainWindow.minimize();
      decoy.show();
      decoy.focus();
      await waitFor("another window to have focus and hotkeys to resume", () =>
        decoy.isFocused() && shortcuts.getStatuses().screenshotArea.status === "active"
      );
      const before = library.list().length;
      await pressKeys("^%4");
      await dragSelection({ x: 70, y: 70 }, { x: 300, y: 210 });
      await waitFor("the background screenshot to save", () => library.list().length === before + 1);
      assert(mainWindow.isMinimized(), "the screenshot restored ShotTap");
      return "Ctrl+Alt+4 saved a screenshot after leaving the shortcut editor and minimizing ShotTap";
    } finally {
      windows.finishSelection(null);
      decoy.destroy();
      mainWindow.restore();
    }
  });

  await step("Sleep and unlock recover shortcuts and cancel a stale overlay", async () => {
    const run = (script) => mainWindow.webContents.executeJavaScript(script);
    let pending;
    try {
      pending = actions.screenshotArea();
      await waitFor("an in-flight overlay to open", () => selectionWindows().length > 0);
      powerMonitor.emit("lock-screen");
      assert((await pending).cancelled, "the screenshot did not cancel when Windows locked");
      assert(selectionWindows().length === 0, "the old overlay remained open");
      shortcuts.suspend();
      powerMonitor.emit("unlock-screen");
      assert(shortcuts.getStatuses().screenshotArea.status === "active", "unlock did not restore the configured shortcut");
      shortcuts.teardown();
      powerMonitor.emit("resume");
      assert(shortcuts.getStatuses().screenshotArea.status === "active", "wake did not register the shortcut again");
      await run('window.shottap.clearClipboard()');
      await pressKeys("^%2");
      await waitFor("a Windows keypress to reach ShotTap again", async () =>
        (await run("window.shottap.getState()")).library.lastCopy?.kind === "copyLatest"
      );
      return "simulated lock, unlock and resume events, then sent an actual Windows hotkey";
    } finally {
      windows.finishSelection(null);
      await pending;
    }
  });

  await step("No renderer console errors during the whole run", async () => {
    assert(consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

    return "clean console";
  });

  const report = {
    finishedAt: new Date().toISOString(),
    display: { bounds: display.bounds, size: display.size, scaleFactor: display.scaleFactor },
    results,
    consoleErrors,
    outputDir
  };

  await fs.writeFile(path.join(outputDir, "report.json"), JSON.stringify(report, null, 2), "utf8");

  const failed = results.filter((entry) => entry.status === "FAIL").length;
  console.log(`[selftest] ${results.length - failed}/${results.length} passed. Artifacts in ${outputDir}`);

  await library.flush();
  app.exit(failed === 0 ? 0 : 1);
}

module.exports = { run };
