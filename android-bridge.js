(() => {
  'use strict';

  const CHUNK_SIZE = 262144; // 256 KB base64 chars (multiple of 4, safely under Android Binder 1 MB limit)
  const hasBridge = () => typeof window.AndroidBridge === 'object' && window.AndroidBridge !== null;

  const MIME_BY_EXT = {
    pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    csv: 'text/csv',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    zip: 'application/zip',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    json: 'application/json',
    html: 'text/html',
    htm: 'text/html',
    txt: 'text/plain'
  };

  function inferMime(filename, fallback) {
    if (fallback && fallback !== 'application/octet-stream') return fallback;
    const ext = String(filename || '').split('.').pop().toLowerCase();
    return MIME_BY_EXT[ext] || fallback || 'application/octet-stream';
  }

  function showToast(msg) {
    const text = String(msg ?? '');
    if (typeof window.toast === 'function') {
      window.toast(text);
      return;
    }
    try {
      if (typeof toast === 'function') {
        toast(text);
        return;
      }
    } catch (_) {}
    const el = document.getElementById('toast');
    if (el) {
      el.textContent = text;
      el.style.display = 'block';
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = '';
      clearTimeout(showToast._timer);
      showToast._timer = setTimeout(() => { el.style.display = 'none'; }, 3500);
    }
  }

  function formatError(err) {
    return (err && err.message) ? err.message : String(err || 'Unknown error');
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const comma = res.indexOf(',');
        resolve(comma >= 0 ? res.slice(comma + 1) : '');
      };
      reader.onerror = () => reject(reader.error || new Error('Failed to read file data.'));
      reader.readAsDataURL(blob);
    });
  }

  async function saveBase64ToAndroid(base64, filename, mimeType) {
    const bridge = window.AndroidBridge;
    const safeName = String(filename || 'export').trim() || 'export';
    const safeMime = inferMime(safeName, mimeType);
    const transferId = bridge.beginFileSave(safeName, safeMime);
    if (!transferId) {
      throw new Error('Could not start native file save.');
    }
    try {
      for (let offset = 0; offset < base64.length; offset += CHUNK_SIZE) {
        const ok = bridge.writeFileChunk(transferId, base64.slice(offset, offset + CHUNK_SIZE));
        if (!ok) {
          throw new Error('Failed writing file chunk.');
        }
      }
      const rawResult = bridge.finishFileSave(transferId);
      let result = {};
      try {
        result = JSON.parse(rawResult || '{}');
      } catch (_) {}
      if (result.error) {
        throw new Error(result.error);
      }
      showToast('Saved ' + (result.displayName || safeName));
      return result;
    } catch (err) {
      try { bridge.cancelFileSave(transferId); } catch (_) {}
      throw err;
    }
  }

  async function androidSaveBlob(blob, filename) {
    const b64 = await blobToBase64(blob);
    return saveBase64ToAndroid(b64, filename, blob?.type || '');
  }

  async function androidSaveDataUrl(dataUrl, filename) {
    const str = String(dataUrl || '');
    const match = str.match(/^data:([^;,]*)(?:;base64)?,(.*)$/s);
    if (!match) {
      throw new Error('Unsupported data URL.');
    }
    const mime = match[1] || '';
    const isBase64 = /^data:[^,]*;base64,/i.test(str);
    if (isBase64) {
      return saveBase64ToAndroid(match[2], filename, mime);
    }
    const decoded = decodeURIComponent(match[2]);
    return androidSaveBlob(new Blob([decoded], { type: mime || 'text/plain' }), filename);
  }

  // Track blob URLs so <a href="blob:..." download="..."> works even before revokeObjectURL
  const blobRegistry = new Map();
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);

  URL.createObjectURL = function (obj) {
    const url = nativeCreateObjectURL(obj);
    if (obj instanceof Blob) {
      blobRegistry.set(url, obj);
    }
    return url;
  };

  URL.revokeObjectURL = function (url) {
    setTimeout(() => blobRegistry.delete(url), 5000);
    return nativeRevokeObjectURL(url);
  };

  const nativeDl = typeof window.dl === 'function' ? window.dl : null;
  window.dl = function (blob, name) {
    if (hasBridge() && blob instanceof Blob) {
      androidSaveBlob(blob, name).catch(err => showToast('Save failed: ' + formatError(err)));
      return;
    }
    if (nativeDl) return nativeDl(blob, name);
  };

  const nativeAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (hasBridge() && this.hasAttribute('download')) {
      const href = this.getAttribute('href') || this.href || '';
      const filename = this.getAttribute('download') || 'export';
      if (href.startsWith('data:')) {
        androidSaveDataUrl(href, filename).catch(err => showToast('Save failed: ' + formatError(err)));
        return;
      }
      if (href.startsWith('blob:')) {
        const cached = blobRegistry.get(href);
        if (cached) {
          androidSaveBlob(cached, filename).catch(err => showToast('Save failed: ' + formatError(err)));
        } else {
          fetch(href)
            .then(r => r.blob())
            .then(blob => androidSaveBlob(blob, filename))
            .catch(err => showToast('Save failed: ' + formatError(err)));
        }
        return;
      }
    }
    return nativeAnchorClick.apply(this, arguments);
  };

  // Native Print Hook
  let pendingPrintMeta = null;
  const wrapPrintCaller = (fnName, kind) => {
    const orig = window[fnName];
    if (typeof orig !== 'function') return;
    window[fnName] = function () {
      pendingPrintMeta = {
        kind,
        jobName: kind === 'tickets' ? 'Tickets' : 'Vouchers',
        orientation: kind === 'tickets'
          ? (typeof TS !== 'undefined' && TS.or ? TS.or : 'portrait')
          : (typeof S !== 'undefined' && S.or ? S.or : 'portrait')
      };
      try {
        const res = orig.apply(this, arguments);
        if (res && typeof res.finally === 'function') {
          return res.finally(() => { pendingPrintMeta = null; });
        }
        pendingPrintMeta = null;
        return res;
      } catch (err) {
        pendingPrintMeta = null;
        throw err;
      }
    };
  };
  wrapPrintCaller('doPrint', 'vouchers');
  wrapPrintCaller('tkPrint', 'tickets');

  const nativePrint = window.print.bind(window);
  window.print = function () {
    const cnicActive = document.getElementById('v-cnic')?.classList.contains('on');
    const lettersActive = document.getElementById('v-letters')?.classList.contains('on');
    let mode = 'pa';
    let orientation = 'portrait';
    let jobName = document.title || 'Voucher Studio';

    if (pendingPrintMeta) {
      const meta = pendingPrintMeta;
      pendingPrintMeta = null;
      mode = 'pa';
      orientation = meta.orientation || 'portrait';
      jobName = meta.jobName;
    } else if (cnicActive) {
      mode = 'cnic';
      orientation = 'portrait';
      jobName = 'CNIC Print Sheets';
      const ps = document.getElementById('ps');
      if (ps) ps.textContent = '@page{size:A4 portrait;margin:0}';
    } else if (lettersActive) {
      mode = 'letters';
      orientation = 'portrait';
      jobName = 'PSBA Letter';
      const ps = document.getElementById('ps');
      if (ps) ps.textContent = '@page{size:A4 portrait;margin:0}';
    } else {
      mode = 'pa';
      orientation = (typeof S !== 'undefined' && S.or) ? S.or : 'portrait';
      jobName = 'Vouchers';
    }

    document.body.dataset.printMode = mode;

    if (hasBridge()) {
      window.AndroidBridge.printPage(jobName, orientation);
      return;
    }
    try {
      return nativePrint();
    } finally {
      setTimeout(() => { delete document.body.dataset.printMode; }, 1000);
    }
  };

  window.__androidPrintDone = function () {
    delete document.body.dataset.printMode;
  };

  // Native Clipboard Hook
  const nativeCopyTxt = typeof window.copyTxt === 'function' ? window.copyTxt : null;
  window.copyTxt = function (t) {
    const txt = String(t ?? '');
    if (hasBridge() && typeof window.AndroidBridge.copyText === 'function') {
      try {
        window.AndroidBridge.copyText(txt);
        showToast('Copied: ' + txt);
        return;
      } catch (_) {}
    }
    if (nativeCopyTxt) return nativeCopyTxt(txt);
  };

  // Native Back Button Handler
  window.__androidHandleBack = function () {
    if (typeof window.__mHandleBack === 'function' && window.__mHandleBack()) {
      return true;
    }

    const chat = document.getElementById('v13-chat');
    if (chat && !chat.hidden) {
      const closeBtn = document.getElementById('v13-chat-close');
      if (closeBtn) closeBtn.click();
      else chat.hidden = true;
      return true;
    }

    const cmd = document.querySelector('.v15-command-backdrop');
    if (cmd && !cmd.hidden) {
      cmd.hidden = true;
      return true;
    }

    const openDialogs = [...document.querySelectorAll('dialog[open]')];
    if (openDialogs.length) {
      openDialogs[openDialogs.length - 1].close();
      return true;
    }

    if (document.body.classList.contains('mo')) {
      document.body.classList.remove('mo');
      document.querySelector('.v16-backdrop')?.classList.remove('on');
      const nav = document.getElementById('nav');
      if (nav) {
        nav.style.removeProperty('left');
        nav.style.removeProperty('transition');
      }
      return true;
    }

    const openPopovers = [...document.querySelectorAll('.v16-popover:not([hidden])')];
    if (openPopovers.length) {
      openPopovers.forEach(p => { p.hidden = true; });
      return true;
    }

    if (typeof S !== 'undefined' && S.view && S.view !== 'dash' && typeof window.show === 'function') {
      window.show('dash');
      return true;
    }

    return false;
  };

  // Dynamic System Bar Sync
  function cssColorToHex(color) {
    if (!color) return '#f4f6f8';
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return '#f4f6f8';
    ctx.fillStyle = '#f4f6f8';
    ctx.fillStyle = color.trim();
    const normalized = ctx.fillStyle;
    if (/^#[0-9a-f]{6}$/i.test(normalized)) return normalized;
    const m = normalized.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (!m) return '#f4f6f8';
    return '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
  }

  function syncSystemBar() {
    if (!hasBridge() || typeof window.AndroidBridge.setSystemBarStyle !== 'function') return;
    try {
      const th = document.body.dataset.th || 'light';
      const map = {
        dark: ['#070709', false],
        light: ['#F4F6FB', true],
        lightning: ['#F5F9FF', true],
        glass: ['#1A1AC0', false],
        earth: ['#10251C', false]
      };
      const [hex, isLight] = map[th] || map.light;
      window.AndroidBridge.setSystemBarStyle(hex, isLight);
    } catch (_) {}
  }

  try {
    new MutationObserver(syncSystemBar).observe(document.body, {
      attributes: true,
      attributeFilter: ['data-th', 'data-ac', 'data-mode']
    });
  } catch (_) {}
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(syncSystemBar, 50));
  } else {
    setTimeout(syncSystemBar, 50);
  }
  window.addEventListener('load', syncSystemBar);

  window.__androidBridgeReady = true;
})();
