// Injected first into every extension webview (served by webview.rs).
// Gives the page what VS Code's webview host provides: acquireVsCodeApi(),
// messages from the extension as `message` events, theme CSS variables and
// body classes, default styles, and external links opened by the editor.
//
// Webviews run in a sandboxed iframe with an opaque origin, so they can't use
// Taara's IPC (Tauri rejects requests whose Origin isn't a URL). Storage that
// an opaque origin lacks (localStorage / sessionStorage) is emulated here.
(function () {
  "use strict";
  // Never leave Tauri's IPC bridge reachable from webview content.
  ["__TAURI_INTERNALS__", "__TAURI__", "__TAURI_IPC__", "__TAURI_METADATA__", "ipc"].forEach(function (k) {
    try {
      delete window[k];
    } catch (e) {}
    try {
      if (window[k]) Object.defineProperty(window, k, { value: undefined, configurable: false, writable: false });
    } catch (e) {}
  });
  var meta = document.querySelector('meta[name="taara-webview"]');
  var config = {};
  try {
    config = JSON.parse(meta ? meta.getAttribute("content") : "{}");
  } catch (e) {}
  var handle = config.handle;
  var state = config.state === undefined ? undefined : config.state;
  var parentWin = window.parent;

  // ---------------------------------------------------------------- storage
  function makeStorage(initial, onChange) {
    var data = {};
    for (var k in initial || {}) data[k] = String(initial[k]);
    var store = {
      key: function (i) {
        var keys = Object.keys(data);
        return i >= 0 && i < keys.length ? keys[i] : null;
      },
      getItem: function (k) {
        k = String(k);
        return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
      },
      setItem: function (k, v) {
        data[String(k)] = String(v);
        if (onChange) onChange(data);
      },
      removeItem: function (k) {
        delete data[String(k)];
        if (onChange) onChange(data);
      },
      clear: function () {
        data = {};
        if (onChange) onChange(data);
      },
    };
    Object.defineProperty(store, "length", {
      get: function () {
        return Object.keys(data).length;
      },
    });
    return store;
  }
  function needsShim(name) {
    try {
      return !window[name];
    } catch (e) {
      return true;
    }
  }
  if (needsShim("localStorage")) {
    var saveTimer = null;
    var local = makeStorage(config.storage, function (data) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(function () {
        toParent("storage", { data: data });
      }, 100);
    });
    try {
      Object.defineProperty(window, "localStorage", { value: local, configurable: true });
    } catch (e) {}
  }
  if (needsShim("sessionStorage")) {
    try {
      Object.defineProperty(window, "sessionStorage", { value: makeStorage({}, null), configurable: true });
    } catch (e) {}
  }

  function toParent(type, payload) {
    var msg = { __taara: 1, type: type, handle: handle };
    for (var k in payload) msg[k] = payload[k];
    parentWin.postMessage(msg, "*");
  }

  // ---------------------------------------------------------------- theme
  var themeClasses = ["vscode-light", "vscode-dark", "vscode-high-contrast", "vscode-high-contrast-light"];
  function applyTheme(theme) {
    if (!theme) return;
    var root = document.documentElement.style;
    for (var name in theme.vars) root.setProperty(name, theme.vars[name]);
    var apply = function () {
      var b = document.body;
      if (!b) return;
      themeClasses.forEach(function (c) {
        b.classList.remove(c);
      });
      theme.kind.split(" ").forEach(function (c) {
        if (c) b.classList.add(c);
      });
      b.setAttribute("data-vscode-theme-kind", theme.kind.split(" ").pop());
      b.setAttribute("data-vscode-theme-id", theme.id || "");
    };
    if (document.body) apply();
    else document.addEventListener("DOMContentLoaded", apply, { once: true });
  }
  applyTheme(config.theme);
  if (config.css && "adoptedStyleSheets" in document) {
    try {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(config.css);
      // Before the page's own sheets, so they win.
      document.adoptedStyleSheets = [sheet].concat(document.adoptedStyleSheets);
    } catch (e) {}
  }

  // ---------------------------------------------------------------- vscode api
  var acquired = false;
  var api = Object.freeze({
    postMessage: function (message) {
      toParent("message", { message: message });
    },
    getState: function () {
      return state;
    },
    setState: function (s) {
      state = s;
      toParent("setState", { state: s });
      return s;
    },
  });
  window.acquireVsCodeApi = function () {
    if (acquired) throw new Error("An instance of the VS Code API has already been acquired");
    acquired = true;
    return api;
  };

  // Messages from the extension arrive wrapped; re-dispatch them unwrapped.
  window.addEventListener(
    "message",
    function (e) {
      var d = e.data;
      if (e.source !== parentWin || !d || d.__taara !== 1) return;
      e.stopImmediatePropagation();
      // Like VS Code, the event comes from the webview's own origin (pages check event.origin).
      if (d.type === "message") window.dispatchEvent(new MessageEvent("message", { data: d.message, origin: window.origin, source: window }));
      else if (d.type === "theme") applyTheme(d.theme);
      else if (d.type === "focus") window.focus();
    },
    true,
  );

  // ---------------------------------------------------------------- links & keys
  document.addEventListener(
    "click",
    function (e) {
      var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!a || e.defaultPrevented) return;
      var href = a.getAttribute("href") || "";
      if (/^(https?:|mailto:|command:)/i.test(href)) {
        e.preventDefault();
        toParent("link", { href: href });
      }
    },
    false,
  );

  // Editor shortcuts (Ctrl+P, Ctrl+Shift+P, Ctrl+B...) keep working while the webview has focus.
  window.addEventListener("keydown", function (e) {
    if (e.defaultPrevented || !(e.ctrlKey || e.altKey || e.metaKey) || e.key.length === 1 && !e.ctrlKey && !e.metaKey) return;
    var k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && "acvxyz".indexOf(k) >= 0) return; // clipboard / undo stay local
    toParent("keydown", { key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey });
  });

  window.addEventListener("focus", function () {
    toParent("focus", {});
  });

  // A cross-origin frame can't take the focus from the editor by itself: when the
  // page focuses one of its elements while unfocused, ask Taara to focus the frame
  // (the element stays this frame's focused element, so it gets the keyboard).
  var nativeFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function () {
    var r = nativeFocus.apply(this, arguments);
    if (!document.hasFocus()) toParent("requestFocus", {});
    return r;
  };

  toParent("ready", {});
})();
