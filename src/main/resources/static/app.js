"use strict";

/*
 * Pixel battle client. It uses the same public API as the bots:
 *   GET /api/info, GET /api/canvas, GET /api/stream, POST /api/pixel.
 */
(async function main() {
  const $ = (id) => document.getElementById(id);
  const stage = $("stage");
  const screenCanvas = $("screen"); // what you see: exactly the size of the window
  const board = document.createElement("canvas"); // the whole canvas, 1 pixel = 1 canvas pixel
  const cursorEl = $("cursor");
  const coordsEl = $("coords");
  const statusEl = $("status");
  const onlineEl = $("online");

  // ---------- Status messages ----------

  let statusTimer = 0;
  let statusTag = null;

  function showStatus(text, ms = 0, tag = null) {
    statusEl.textContent = text;
    statusEl.hidden = false;
    statusTag = tag;
    clearTimeout(statusTimer);
    if (ms > 0) statusTimer = setTimeout(() => { statusEl.hidden = true; }, ms);
  }

  function hideStatus(tag) {
    if (tag && statusTag !== tag) return;
    statusEl.hidden = true;
  }

  // ---------- Settings from the server ----------

  const info = await fetchInfo();
  const W = info.width;
  const H = info.height;
  const palette = info.palette;
  const BURST = info.rateLimit.burst;
  const RATE = info.rateLimit.perSecond;

  board.width = W;
  board.height = H;
  const ctx = board.getContext("2d", { alpha: false });
  const sctx = screenCanvas.getContext("2d");
  const image = ctx.createImageData(W, H);
  const rgba = new Uint32Array(image.data.buffer); // one element = one pixel
  const indices = new Uint8Array(W * H);            // color index of every pixel
  const colors32 = new Uint32Array(palette.map(toAbgr));

  async function fetchInfo() {
    for (;;) {
      try {
        const res = await fetch("/api/info", { cache: "no-store" });
        if (res.ok) return res.json();
      } catch (_) { /* server is not up yet */ }
      showStatus("Server unavailable, retrying…");
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  function toAbgr(hex) {
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  }

  // ---------- Drawing ----------

  let dirty = null;
  let drawQueued = false;

  function setPixel(x, y, color) {
    const i = y * W + x;
    indices[i] = color;
    rgba[i] = colors32[color];
    if (!dirty) {
      dirty = { x0: x, y0: y, x1: x, y1: y };
    } else {
      if (x < dirty.x0) dirty.x0 = x;
      if (y < dirty.y0) dirty.y0 = y;
      if (x > dirty.x1) dirty.x1 = x;
      if (y > dirty.y1) dirty.y1 = y;
    }
    if (!drawQueued) {
      drawQueued = true;
      requestAnimationFrame(flushDraw);
    }
  }

  // Once per frame, redraw only the rectangle where something changed.
  function flushDraw() {
    drawQueued = false;
    if (!dirty) return;
    const d = dirty;
    dirty = null;
    ctx.putImageData(image, 0, 0, d.x0, d.y0, d.x1 - d.x0 + 1, d.y1 - d.y0 + 1);
    render();
  }

  // Draws the visible part of the canvas onto the window-sized screen canvas with
  // smoothing off. Scaling the canvas with a CSS transform instead looks blurry in
  // Safari on iPhone, which ignores image-rendering: pixelated for scaled layers.
  let renderQueued = false;
  function requestRender() {
    if (!renderQueued) {
      renderQueued = true;
      requestAnimationFrame(render);
    }
  }

  function resizeScreen() {
    const dpr = window.devicePixelRatio || 1;
    screenCanvas.width = Math.round(innerWidth * dpr);
    screenCanvas.height = Math.round(innerHeight * dpr);
    render();
  }

  function render() {
    renderQueued = false;
    const dpr = window.devicePixelRatio || 1;
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
    // Only the part of the canvas that is on screen, in canvas pixels
    const sx0 = Math.max(0, Math.floor(-view.x / view.s));
    const sy0 = Math.max(0, Math.floor(-view.y / view.s));
    const sx1 = Math.min(W, Math.ceil((innerWidth - view.x) / view.s));
    const sy1 = Math.min(H, Math.ceil((innerHeight - view.y) / view.s));
    if (sx1 <= sx0 || sy1 <= sy0) return;
    sctx.imageSmoothingEnabled = false;
    sctx.drawImage(
      board,
      sx0, sy0, sx1 - sx0, sy1 - sy0,
      Math.round((view.x + sx0 * view.s) * dpr),
      Math.round((view.y + sy0 * view.s) * dpr),
      Math.round((sx1 - sx0) * view.s * dpr),
      Math.round((sy1 - sy0) * view.s * dpr));
  }

  function applyBatch(flat) {
    for (let k = 0; k + 2 < flat.length; k += 3) {
      const x = flat[k], y = flat[k + 1], c = flat[k + 2];
      if (x >= 0 && y >= 0 && x < W && y < H && c < colors32.length) setPixel(x, y, c);
    }
  }

  async function loadCanvas() {
    const res = await fetch("/api/canvas", { cache: "no-store" });
    if (!res.ok) throw new Error("canvas " + res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const n = Math.min(bytes.length, W * H);
    for (let i = 0; i < n; i++) {
      const c = bytes[i] < colors32.length ? bytes[i] : 0;
      indices[i] = c;
      rgba[i] = colors32[c];
    }
    dirty = null;
    ctx.putImageData(image, 0, 0);
    render();
  }

  // ---------- Live updates ----------
  // Subscribe to the stream first, then download the canvas. Changes that arrive
  // during the download are queued and applied on top, so nothing is lost.

  let loading = true;
  let backlog = [];

  function connect() {
    const es = new EventSource("/api/stream");
    es.addEventListener("open", async () => {
      document.body.classList.remove("offline");
      loading = true;
      backlog = [];
      try {
        await loadCanvas();
      } catch (_) {
        showStatus("Could not load the canvas");
      }
      loading = false;
      for (const batch of backlog) applyBatch(batch);
      backlog = [];
      screenCanvas.classList.add("ready");
      hideStatus("connection");
    });
    es.addEventListener("pixels", (e) => {
      const batch = JSON.parse(e.data);
      if (loading) backlog.push(batch);
      else applyBatch(batch);
    });
    es.addEventListener("online", (e) => { onlineEl.textContent = e.data; });
    es.addEventListener("error", () => {
      document.body.classList.add("offline");
      showStatus("Connection lost, reconnecting…", 0, "connection");
      if (es.readyState === EventSource.CLOSED) {
        setTimeout(connect, 3000);
      }
    });
  }

  // ---------- Camera: pan and zoom ----------

  const view = { s: 1, x: 0, y: 0 };
  const MAX_SCALE = 50;
  let minScale = 0.2;

  function fitScale() {
    return Math.min(innerWidth / W, (innerHeight - 140) / H) * 0.92;
  }

  function fitView() {
    view.s = Math.max(fitScale(), 0.05);
    view.x = (innerWidth - W * view.s) / 2;
    view.y = (innerHeight - H * view.s) / 2 - 30;
  }

  function centerOn(px, py, s) {
    view.s = clamp(s, minScale, MAX_SCALE);
    view.x = innerWidth / 2 - (px + 0.5) * view.s;
    view.y = innerHeight / 2 - (py + 0.5) * view.s;
  }

  // Keeps the canvas on screen. A canvas smaller than the screen always stays fully
  // visible. A bigger one may show background past its edge, growing smoothly up to
  // EDGE_MARGIN of the screen, so it can't be dragged away indefinitely.
  const EDGE_MARGIN = 0.5;
  function clampAxis(offset, canvasPx, screenPx) {
    const gap = canvasPx <= screenPx
      ? screenPx - canvasPx
      : Math.min(screenPx * EDGE_MARGIN, canvasPx - screenPx);
    return clamp(offset, screenPx - canvasPx - gap, gap);
  }

  function applyView() {
    view.x = clampAxis(view.x, W * view.s, innerWidth);
    view.y = clampAxis(view.y, H * view.s, innerHeight);
    requestRender();
    drawCursor();
    saveHashSoon();
  }

  function zoomAt(cx, cy, factor) {
    const s = clamp(view.s * factor, minScale, MAX_SCALE);
    const k = s / view.s;
    view.x = cx - (cx - view.x) * k;
    view.y = cy - (cy - view.y) * k;
    view.s = s;
    applyView();
  }

  function toPixel(clientX, clientY) {
    return {
      x: Math.floor((clientX - view.x) / view.s),
      y: Math.floor((clientY - view.y) / view.s),
    };
  }

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const inBounds = (p) => p.x >= 0 && p.y >= 0 && p.x < W && p.y < H;

  // Link to a spot: #x=500&y=500&z=8
  let hashTimer = 0;
  function saveHashSoon() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      const c = toPixel(innerWidth / 2, innerHeight / 2);
      const z = Math.round(view.s * 100) / 100;
      history.replaceState(null, "", `#x=${clamp(c.x, 0, W - 1)}&y=${clamp(c.y, 0, H - 1)}&z=${z}`);
    }, 400);
  }

  function restoreHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const x = Number(p.get("x")), y = Number(p.get("y")), z = Number(p.get("z"));
    if (p.has("x") && p.has("y") && Number.isFinite(x) && Number.isFinite(y)) {
      centerOn(clamp(x, 0, W - 1), clamp(y, 0, H - 1), Number.isFinite(z) && z > 0 ? z : 8);
      return true;
    }
    return false;
  }

  // ---------- Cursor and coordinates ----------

  let hover = null;

  function drawCursor() {
    if (!hover || !inBounds(hover) || view.s < 2) {
      cursorEl.hidden = true;
      return;
    }
    cursorEl.hidden = false;
    cursorEl.style.width = cursorEl.style.height = view.s + "px";
    cursorEl.style.transform = `translate(${view.x + hover.x * view.s}px, ${view.y + hover.y * view.s}px)`;
  }

  function setHover(p) {
    hover = p;
    if (p && inBounds(p)) coordsEl.textContent = `${p.x}, ${p.y}`;
    drawCursor();
  }

  function pulseAt(px, py) {
    const size = Math.max(view.s, 10);
    const el = document.createElement("div");
    el.className = "pulse";
    el.style.width = el.style.height = size + "px";
    el.style.left = view.x + (px + 0.5) * view.s - size / 2 + "px";
    el.style.top = view.y + (py + 0.5) * view.s - size / 2 + "px";
    stage.appendChild(el);
    setTimeout(() => el.remove(), 600);
  }

  // ---------- Mouse, trackpad, touch ----------

  const pointers = new Map();
  let drag = null;
  let pinch = null;

  function startPinch() {
    const [a, b] = [...pointers.values()];
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    pinch = {
      dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      wx: (cx - view.x) / view.s,
      wy: (cy - view.y) / view.s,
      s: view.s,
    };
  }

  stage.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      drag = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
    } else if (pointers.size === 2) {
      if (drag) drag.moved = true;
      startPinch();
    }
  });

  stage.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse") setHover(toPixel(e.clientX, e.clientY));
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const s = clamp(pinch.s * Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist, minScale, MAX_SCALE);
      view.s = s;
      view.x = cx - pinch.wx * s;
      view.y = cy - pinch.wy * s;
      applyView();
      return;
    }
    if (drag) {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        stage.classList.add("dragging");
      }
      if (drag.moved) {
        view.x = drag.vx + dx;
        view.y = drag.vy + dy;
        applyView();
      }
    }
  });

  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const tap = drag && !drag.moved && e.type === "pointerup" && pointers.size === 0;
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) {
      // after a pinch, keep dragging with the remaining finger without a jump
      const p = [...pointers.values()][0];
      drag = { sx: p.x, sy: p.y, vx: view.x, vy: view.y, moved: true };
    } else if (pointers.size === 0) {
      drag = null;
      stage.classList.remove("dragging");
    }
    if (tap) onTap(e.clientX, e.clientY);
  }
  stage.addEventListener("pointerup", endPointer);
  stage.addEventListener("pointercancel", endPointer);
  stage.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") setHover(null); });

  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
    const speed = e.ctrlKey ? 0.01 : 0.0018; // ctrlKey = trackpad pinch
    zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * unit * speed));
    setHover(toPixel(e.clientX, e.clientY));
  }, { passive: false });

  function onTap(clientX, clientY) {
    const p = toPixel(clientX, clientY);
    if (!inBounds(p)) return;
    coordsEl.textContent = `${p.x}, ${p.y}`; // phones have no hover, so show the tapped pixel
    place(p.x, p.y);
  }

  addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("dialog")) return;
    const step = 80;
    const k = e.key;
    if (k === "ArrowLeft") view.x += step;
    else if (k === "ArrowRight") view.x -= step;
    else if (k === "ArrowUp") view.y += step;
    else if (k === "ArrowDown") view.y -= step;
    else if (k === "+" || k === "=") return zoomAt(innerWidth / 2, innerHeight / 2, 1.5);
    else if (k === "-" || k === "_") return zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.5);
    else if (k === "0") { fitView(); return applyView(); }
    else return;
    e.preventDefault();
    applyView();
  });

  addEventListener("resize", () => {
    minScale = Math.min(fitScale() * 0.5, 0.5);
    resizeScreen();
    applyView();
  });

  // ---------- Palette ----------

  let selected = 2;
  try {
    const saved = Number(localStorage.getItem("color"));
    if (Number.isInteger(saved) && saved >= 0 && saved < palette.length && localStorage.getItem("color") !== null) {
      selected = saved;
    }
  } catch (_) { /* storage may be unavailable */ }

  const swatches = palette.map((hex, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swatch";
    b.style.background = hex;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-label", `Color ${i} (${hex})`);
    b.title = `${i}: ${hex}`;
    b.addEventListener("click", () => selectColor(i));
    $("palette").appendChild(b);
    return b;
  });

  function selectColor(i) {
    selected = i;
    swatches.forEach((b, k) => b.setAttribute("aria-checked", String(k === i)));
    const hex = palette[i];
    const n = parseInt(hex.slice(1), 16);
    const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    const root = document.documentElement.style;
    // A very dark color disappears on the dark UI, so the interface uses a lighter tint of it.
    root.setProperty("--accent", lum < 0.18 ? `color-mix(in srgb, ${hex} 55%, white)` : hex);
    root.setProperty("--accent-text", lum > 0.6 ? "#1f2336" : "#ffffff");
    cursorEl.style.background = hex;
    try { localStorage.setItem("color", String(i)); } catch (_) { /* ignore */ }
  }

  // ---------- Pixel supply ----------
  // The server has the final say; here we only predict the refill
  // so the meter moves smoothly.

  const energy = {
    tokens: BURST,
    at: performance.now(),
    current() {
      return Math.min(BURST, this.tokens + ((performance.now() - this.at) / 1000) * RATE);
    },
    spend() {
      this.tokens = this.current() - 1;
      this.at = performance.now();
    },
    sync(whole, nextMs) {
      const frac = whole < BURST && nextMs > 0 ? Math.max(0, 1 - (nextMs / 1000) * RATE) : 0;
      this.tokens = Math.min(BURST, whole + frac);
      this.at = performance.now();
    },
    msUntilNext() {
      const c = this.current();
      return c >= 1 ? 0 : ((1 - c) / RATE) * 1000;
    },
  };

  const CELLS = Math.min(BURST, 20);
  const perCell = BURST / CELLS;
  const cellsEl = $("cells");
  cellsEl.style.setProperty("--burst", CELLS);
  const cells = Array.from({ length: CELLS }, () => {
    const c = document.createElement("i");
    c.className = "cell";
    cellsEl.appendChild(c);
    return c;
  });
  const energyText = $("energyText");

  function renderEnergy() {
    const cur = energy.current();
    const full = cur / perCell;
    cells.forEach((c, i) => c.style.setProperty("--fill", clamp(full - i, 0, 1).toFixed(3)));
    energyText.textContent = `${Math.floor(cur)} / ${BURST}`;
  }
  setInterval(renderEnergy, 100);

  // The supply belongs to the IP address, not to this tab: other tabs and any bot
  // running on the same computer or network spend from it too. Requests still in
  // flight are subtracted so out-of-order replies don't make the meter jump, and
  // when the server reports less than we expected, we say why.
  let inFlight = 0;
  let sharedHintAt = -Infinity;
  let supplyKnown = false; // the first sync after loading only sets the meter

  function syncFromServer(tokens, nextTokenMs) {
    const expected = energy.current();
    energy.sync(Math.max(0, tokens - inFlight), nextTokenMs);
    const missing = expected - energy.current();
    if (supplyKnown && missing >= 1.5 && performance.now() - sharedHintAt > 30000) {
      sharedHintAt = performance.now();
      const n = Math.round(missing);
      showStatus(`${n} ${n === 1 ? "pixel was" : "pixels were"} used by someone else on your IP address, like a bot on this computer`, 4000);
    }
    supplyKnown = true;
    renderEnergy();
  }

  async function refreshSupply() {
    if (inFlight > 0 || document.hidden) return;
    try {
      const m = await (await fetch("/api/me", { cache: "no-store" })).json();
      if (inFlight === 0) syncFromServer(m.tokens, m.nextTokenMs);
    } catch (_) { /* try again next time */ }
  }
  setInterval(refreshSupply, 2000);

  // ---------- Placing a pixel ----------

  async function place(x, y) {
    if (indices[y * W + x] === selected) {
      showStatus("This pixel already has that color", 1500);
      return;
    }
    if (energy.current() < 1) {
      showStatus(`Out of pixels. Next one in ${seconds(energy.msUntilNext())} s`, 1800);
      return;
    }
    const color = selected;
    const i = y * W + x;
    const previous = indices[i];
    setPixel(x, y, color); // show it right away, without waiting for the server
    pulseAt(x, y);
    energy.spend();
    renderEnergy();

    const refund = () => {
      energy.tokens = Math.min(BURST, energy.current() + 1);
      energy.at = performance.now();
    };

    inFlight++;
    let res, body;
    try {
      res = await fetch("/api/pixel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x, y, color }),
      });
      body = await res.json();
    } catch (_) {
      inFlight--;
      if (indices[i] === color) setPixel(x, y, previous);
      refund();
      showStatus("Pixel not placed: no connection to the server", 2500);
      return;
    }
    inFlight--;

    if (res.ok) {
      syncFromServer(body.tokens, body.nextTokenMs);
      return;
    }
    if (res.status === 409) {
      // Someone painted it this color a moment earlier. Our pixel matches the
      // server, so keep it; the token was not spent.
      refund();
      showStatus("This pixel already has that color", 1500);
      return;
    }
    if (indices[i] === color) setPixel(x, y, previous);
    if (res.status === 429) {
      energy.sync(0, body.retryAfterMs);
      showStatus(`Out of pixels. Next one in ${seconds(body.retryAfterMs)} s`, 1800);
    } else {
      refund();
      showStatus(`The server refused the pixel: ${body.message || res.status}`, 2500);
    }
  }

  const seconds = (ms) => (Math.max(ms, 0) / 1000).toFixed(1);

  // ---------- Bots dialog ----------

  const dialog = $("botsDialog");
  $("botsBtn").addEventListener("click", () => dialog.showModal());
  dialog.querySelectorAll(".origin").forEach((el) => { el.textContent = location.origin; });
  $("dlgBurst").textContent = BURST;
  $("dlgRate").textContent = RATE >= 1
    ? `${RATE} per second`
    : `one every ${Number((1 / RATE).toFixed(2))} seconds`;

  // ---------- Start ----------

  selectColor(selected);
  minScale = Math.min(fitScale() * 0.5, 0.5);
  if (!restoreHash()) fitView();
  resizeScreen();
  applyView();
  renderEnergy();
  refreshSupply();
  showStatus("Connecting…", 0, "connection");
  connect();
})();
