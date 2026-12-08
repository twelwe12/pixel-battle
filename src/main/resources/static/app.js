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
  let timelapseOn = false; // while the timelapse plays, live changes are kept but not drawn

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
    if (timelapseOn) { dirty = null; return; }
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
    if (!timelapseOn) {
      ctx.putImageData(image, 0, 0);
      render();
    }
  }

  // ---------- Live updates ----------
  // Subscribe to the stream first, then download the canvas. Changes that arrive
  // during the download are queued and applied on top, so nothing is lost.

  let loading = true;
  let backlog = [];
  // Waits longer after each failed attempt (3 s, 6 s, … up to a minute), so a full or
  // restarting server is not flooded with reconnects from every open tab.
  let retryDelay = 3000;

  function connect() {
    const es = new EventSource("/api/stream");
    es.addEventListener("open", async () => {
      retryDelay = 3000;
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
    es.addEventListener("leaderboard", (e) => renderLeaderboard(JSON.parse(e.data)));
    es.addEventListener("error", () => {
      document.body.classList.add("offline");
      showStatus("Connection lost, reconnecting…", 0, "connection");
      if (es.readyState === EventSource.CLOSED) {
        setTimeout(connect, retryDelay * (0.75 + Math.random() / 2));
        retryDelay = Math.min(retryDelay * 2, 60000);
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
    if (!hover || !inBounds(hover) || view.s < 2 || timelapseOn) {
      cursorEl.hidden = true;
      return;
    }
    cursorEl.hidden = false;
    // While picking, the square previews the color you would take
    cursorEl.style.background = palette[picking ? indices[hover.y * W + hover.x] : selected];
    cursorEl.style.width = cursorEl.style.height = view.s + "px";
    cursorEl.style.transform = `translate(${view.x + hover.x * view.s}px, ${view.y + hover.y * view.s}px)`;
  }

  function setHover(p) {
    hover = p;
    if (p && inBounds(p)) showCoords(p);
    drawCursor();
  }

  // Coordinates of the pixel under the cursor, plus the bot that painted it. The
  // owner is looked up only once the cursor rests on a pixel for a moment.
  let ownerTimer = 0;
  let coordsKey = "";
  function showCoords(p, force = false) {
    const key = `${p.x},${p.y}`;
    if (key === coordsKey && !force) return;
    coordsKey = key;
    coordsEl.textContent = `${p.x}, ${p.y}`;
    clearTimeout(ownerTimer);
    ownerTimer = setTimeout(async () => {
      try {
        const r = await (await fetch(`/api/pixel?x=${p.x}&y=${p.y}`, { cache: "no-store" })).json();
        const who = r.bot || r.player;
        if (coordsKey === key && who) coordsEl.textContent = `${p.x}, ${p.y} by ${who}`;
      } catch (_) { /* coordinates alone are fine */ }
    }, 250);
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
    if (tap) onTap(e.clientX, e.clientY, e.altKey);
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

  function onTap(clientX, clientY, altKey = false) {
    if (timelapseOn) return; // the history is only for watching
    const p = toPixel(clientX, clientY);
    if (!inBounds(p)) return;
    showCoords(p, true); // phones have no hover, so show the tapped pixel
    if (picking || altKey) pickAt(p);
    else place(p.x, p.y);
  }

  // ---------- Eyedropper ----------
  // Takes the color of a pixel on the canvas. The button or I turns it on for one
  // pick; Alt+click (Option+click on a Mac) picks at once; Esc cancels.

  let picking = false;
  const pickBtn = $("pickBtn");

  function setPicking(on) {
    picking = on;
    pickBtn.setAttribute("aria-pressed", String(on));
    stage.classList.toggle("picking", on);
    const touch = matchMedia("(pointer: coarse)").matches;
    if (on) showStatus(touch ? "Tap a pixel to take its color." : "Click a pixel to take its color. Esc cancels.", 0, "picking");
    else hideStatus("picking");
    drawCursor();
  }

  function pickAt(p) {
    const color = indices[p.y * W + p.x];
    selectColor(color);
    setPicking(false);
    showStatus(`Picked color ${color} (${palette[color]})`, 1400);
  }

  pickBtn.addEventListener("click", () => setPicking(!picking));

  addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("dialog")) return;
    const step = 80;
    const k = e.key;
    if ((k === "m" || k === "M") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      sound.toggle();
      return;
    }
    if ((k === "t" || k === "T") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      timelapse.toggle();
      return;
    }
    if (timelapseOn && k === " ") {
      e.preventDefault();
      timelapse.togglePlay();
      return;
    }
    if (timelapseOn && k === "Escape") {
      timelapse.close();
      return;
    }
    if ((k === "i" || k === "I") && !e.metaKey && !e.ctrlKey && !e.altKey && !timelapseOn) {
      setPicking(!picking);
      return;
    }
    if (k === "Escape" && picking) {
      setPicking(false);
      return;
    }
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
    drawCursor();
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

  let wasBelowFull = false;
  function renderEnergy() {
    const cur = energy.current();
    // A chime when the supply is full again after being spent
    if (cur < BURST - 0.001) wasBelowFull = true;
    else if (wasBelowFull) {
      wasBelowFull = false;
      sound.refilled();
    }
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
      if ((m.nick || null) !== myNick) setMyNick(m.nick || null);
    } catch (_) { /* try again next time */ }
  }
  setInterval(refreshSupply, 2000);

  // ---------- Placing a pixel ----------

  async function place(x, y) {
    // The first time someone places a pixel, offer them a nickname for the leaderboard
    if (!myNick && !nickAsked()) {
      pendingPixel = { x, y };
      openNickDialog(false);
      return;
    }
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
    sound.placed();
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

  // ---------- Leaderboard ----------

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* storage may be off */ } },
  };

  const lbList = $("lbList");
  const meLine = $("meLine");
  const tabs = { bots: $("tabBots"), people: $("tabPeople") };
  let lbData = null;
  let lbTab = store.get("lbTab") === "people" ? "people" : "bots";
  let myNick = null;

  for (const [name, el] of Object.entries(tabs)) {
    el.addEventListener("click", () => {
      lbTab = name;
      store.set("lbTab", name);
      renderLeaderboard(lbData);
    });
  }

  function renderLeaderboard(data) {
    lbData = data;
    for (const [name, el] of Object.entries(tabs)) el.setAttribute("aria-selected", String(name === lbTab));
    const list = (data && data[lbTab]) || [];
    const rows = [];
    if (!list.length) {
      const li = document.createElement("li");
      li.className = "lb-empty";
      li.textContent = lbTab === "bots"
        ? "No bots yet. Give your bot a name with the X-Bot-Name header to get on this list."
        : "Nobody yet. Pick a nickname and place a pixel to get on this list.";
      rows.push(li);
    }
    const leader = list.length ? list[0].pixels : 1;
    for (const b of list) {
      const li = document.createElement("li");
      if (lbTab === "people" && b.name === myNick) li.classList.add("me");
      li.style.setProperty("--share", (b.pixels / leader).toFixed(3));
      li.title = `${b.name}: holds ${b.pixels.toLocaleString("en-US")} pixels, placed ${b.placed.toLocaleString("en-US")} in total`;
      const rank = document.createElement("span");
      rank.className = "lb-rank";
      rank.textContent = b.rank;
      const name = document.createElement("span");
      name.className = "lb-name";
      name.textContent = b.name; // textContent: names come from players, never insert them as HTML
      const px = document.createElement("span");
      px.className = "lb-px";
      px.textContent = b.pixels.toLocaleString("en-US");
      li.append(rank, name, px);
      rows.push(li);
    }
    lbList.replaceChildren(...rows);
    renderMeLine();
  }

  // Under the People tab: who you play as, or an invitation to pick a nickname
  function renderMeLine() {
    meLine.hidden = lbTab !== "people";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "link";
    button.addEventListener("click", () => openNickDialog(true));
    if (myNick) {
      const b = document.createElement("b");
      b.textContent = myNick;
      button.textContent = "Change";
      meLine.replaceChildren("You play as ", b, ". ", button);
    } else {
      button.textContent = "Pick a nickname";
      meLine.replaceChildren(button, " to get on this list.");
    }
  }

  function setMyNick(nick) {
    myNick = nick;
    if (nick) store.set("nick", nick);
    renderLeaderboard(lbData);
  }

  fetch("/api/leaderboard", { cache: "no-store" })
    .then((r) => r.json())
    .then(renderLeaderboard)
    .catch(() => renderLeaderboard(null));

  // ---------- Sounds ----------
  // Synthesized with Web Audio, no sound files. Browsers only allow audio after the
  // person has interacted with the page, so the audio engine starts on the first tap.

  const sound = (() => {
    const PIXEL_NOTE = 587.33; // D5: the same soft note for every pixel
    let ctx = null;
    let master = null;
    let muted = store.get("muted") === "1";
    const button = $("soundBtn");
    const ICON_ON = button.innerHTML;
    const ICON_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l5 6M22 9l-5 6"/></svg>';

    function unlock() {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!ctx) {
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = 0.5;
        master.connect(ctx.destination);
      }
      if (ctx.state === "suspended") ctx.resume();
    }

    // One soft note: a quick rise, then an exponential fade
    function tone(freq, start, length, volume, type = "sine") {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, start);
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(volume, start + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, start + length);
      o.connect(g).connect(master);
      o.start(start);
      o.stop(start + length + 0.02);
      return o;
    }

    const ready = () => !muted && ctx && ctx.state === "running" && !document.hidden;

    function render() {
      button.innerHTML = muted ? ICON_OFF : ICON_ON;
      button.setAttribute("aria-label", muted ? "Turn sounds on" : "Mute sounds");
      button.title = muted ? "Sounds are off (M)" : "Sounds are on (M)";
    }

    function toggle() {
      muted = !muted;
      store.set("muted", muted ? "1" : "0");
      unlock();
      render();
      if (!muted) placed(); // a short sample, so you hear that sound is back
    }

    // Placing a pixel: a soft "pop" that slides down onto one note
    function placed() {
      if (!ready()) return;
      const t = ctx.currentTime;
      const f = PIXEL_NOTE;
      const o = tone(f, t, 0.16, 0.22, "triangle");
      o.frequency.setValueAtTime(f * 1.5, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.045);
      tone(f * 2, t, 0.08, 0.05); // a quiet octave on top makes it brighter
    }

    // Supply full again: three rising notes, like a small chime
    function refilled() {
      if (!ready()) return;
      const t = ctx.currentTime;
      [1046.5, 1318.51, 1567.98].forEach((f, i) => {
        tone(f, t + i * 0.085, 0.55, 0.12);
        tone(f * 2.01, t + i * 0.085, 0.25, 0.025); // a slightly detuned overtone for shimmer
      });
    }

    button.addEventListener("click", toggle);
    addEventListener("pointerdown", unlock, { capture: true });
    addEventListener("keydown", unlock, { capture: true });
    render();
    return { placed, refilled, toggle };
  })();

  // ---------- Nickname ----------
  // The nickname is tied to this IP on the server. A random token kept in this browser
  // proves it is ours, so it can follow us to a new IP (phones change IPs often).

  const nickDialog = $("nickDialog");
  const nickInput = $("nickInput");
  const nickError = $("nickError");
  const nickSkip = $("nickSkip");
  let pendingPixel = null;
  let askedThisVisit = false;

  function nickToken() {
    let t = store.get("nickToken");
    if (!t) {
      const bytes = new Uint8Array(16); // getRandomValues works on plain http too, unlike randomUUID
      crypto.getRandomValues(bytes);
      t = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      store.set("nickToken", t);
    }
    return t;
  }

  const nickAsked = () => askedThisVisit || store.get("nickAsked") === "1";

  function openNickDialog(changing) {
    nickInput.value = myNick || store.get("nick") || "";
    nickError.hidden = true;
    nickSkip.textContent = changing ? "Cancel" : "Play without a name";
    nickDialog.showModal();
    nickInput.focus();
  }

  function closeNickDialog() {
    askedThisVisit = true;
    store.set("nickAsked", "1");
    nickDialog.close();
    if (pendingPixel) {
      const p = pendingPixel;
      pendingPixel = null;
      place(p.x, p.y);
    }
  }

  function nickFailed(text) {
    nickError.textContent = text;
    nickError.hidden = false;
  }

  async function sendNick(nick) {
    const res = await fetch("/api/nick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nick, token: nickToken() }),
    });
    return { res, body: await res.json() };
  }

  nickDialog.addEventListener("cancel", (e) => { // the Escape key
    e.preventDefault();
    closeNickDialog();
  });

  nickDialog.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (e.submitter === nickSkip) {
      closeNickDialog();
      return;
    }
    const nick = nickInput.value.trim().replace(/\s+/g, " ");
    if (!/^[\p{L}\p{N} _.-]{1,24}$/u.test(nick)) {
      nickFailed("Use 1 to 24 letters, digits, spaces, _, - or .");
      return;
    }
    try {
      const { res, body } = await sendNick(nick);
      if (res.ok) {
        setMyNick(body.nick);
        closeNickDialog();
      } else if (res.status === 409) {
        nickFailed("That nickname belongs to someone else. Pick another one.");
      } else if (res.status === 429) {
        nickFailed(`Too fast. Try again in ${seconds(body.retryAfterMs)} s.`);
      } else {
        nickFailed(body.message || `The server refused the nickname (${res.status}).`);
      }
    } catch (_) {
      nickFailed("No connection to the server. Try again.");
    }
  });

  // On load: if this IP has no nickname yet but this browser had one, move it here
  async function restoreNick() {
    try {
      const me = await (await fetch("/api/me", { cache: "no-store" })).json();
      if (me.nick) {
        setMyNick(me.nick);
        return;
      }
      const saved = store.get("nick");
      if (saved && store.get("nickToken")) {
        const { res, body } = await sendNick(saved);
        if (res.ok) setMyNick(body.nick);
      }
    } catch (_) { /* the leaderboard still works without it */ }
  }

  // ---------- Timelapse ----------
  // Plays back the canvas history that the server saves every few minutes, ending
  // with the canvas as it is now. Live changes keep arriving meanwhile and are on
  // screen again as soon as you go back to live.

  const timelapse = (() => {
    const btn = $("timelapseBtn");
    const player = $("player");
    const slider = $("tlSlider");
    const playBtn = $("tlPlay");
    const speedBtn = $("tlSpeed");
    const timeEl = $("tlTime");
    const NOW = -1;                 // the last stop: the live canvas
    const SPEEDS = [1, 2, 4, 8];    // frames skipped per step
    const STEP_MS = 1000 / 12;      // up to 12 steps a second
    const frameImage = ctx.createImageData(W, H);
    const frameRgba = new Uint32Array(frameImage.data.buffer);
    const cache = new Map();        // time -> Promise of the frame's bytes
    const ICON_PLAY = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z" fill="currentColor"/></svg>';
    const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="6" y="4.5" width="4" height="15" rx="1" fill="currentColor"/><rect x="14" y="4.5" width="4" height="15" rx="1" fill="currentColor"/></svg>';
    const dateFormat = new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    let frames = [NOW];
    let index = 0;
    let speed = 0;
    let playing = false;
    let run = 0;   // bumps on every start/stop, so only one playback loop runs
    let shown = 0; // bumps on every frame request, so a slow download can't overwrite a newer one

    playBtn.innerHTML = ICON_PLAY;

    function load(time) {
      if (!cache.has(time)) {
        const p = fetch(`/api/timelapse/${time}`)
          .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.arrayBuffer(); })
          .then((b) => new Uint8Array(b));
        p.catch(() => cache.delete(time));
        cache.set(time, p);
        if (cache.size > 24) cache.delete(cache.keys().next().value); // about 1 MB each
      }
      return cache.get(time);
    }

    function label(i) {
      const t = frames[i];
      return t === NOW ? "<b>Now</b>" : `<b>${dateFormat.format(new Date(t * 1000))}</b>`;
    }

    // Draws frame i. Resolves once it is on screen (or was overtaken by a newer request).
    async function show(i) {
      index = Math.max(0, Math.min(frames.length - 1, i));
      slider.value = String(index);
      timeEl.innerHTML = label(index);
      const token = ++shown;
      const t = frames[index];
      if (t === NOW) {
        ctx.putImageData(image, 0, 0);
      } else {
        const bytes = await load(t);
        if (token !== shown || !timelapseOn) return;
        const n = Math.min(bytes.length, W * H);
        for (let k = 0; k < n; k++) frameRgba[k] = colors32[bytes[k] < colors32.length ? bytes[k] : 0];
        ctx.putImageData(frameImage, 0, 0);
      }
      render();
      const step = SPEEDS[speed];
      for (let k = 1; k <= 4; k++) { // fetch the next few while this one is watched
        const next = frames[index + k * step];
        if (next !== undefined && next !== NOW) load(next).catch(() => {});
      }
    }

    function setPlaying(on) {
      playing = on;
      run++;
      playBtn.innerHTML = on ? ICON_PAUSE : ICON_PLAY;
      playBtn.setAttribute("aria-label", on ? "Pause" : "Play");
      if (on) loop(run);
    }

    async function loop(id) {
      if (index >= frames.length - 1) await show(0).catch(() => {}); // play again from the start
      while (playing && id === run && timelapseOn) {
        const started = performance.now();
        const next = Math.min(index + SPEEDS[speed], frames.length - 1);
        try {
          await show(next);
        } catch (_) {
          index = next; // a frame that could not load (thinned out meanwhile): skip it
        }
        if (id !== run) return;
        if (index >= frames.length - 1) { setPlaying(false); return; }
        const wait = STEP_MS - (performance.now() - started);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
    }

    async function open() {
      if (picking) setPicking(false);
      timelapseOn = true;
      document.body.classList.add("timelapse");
      btn.setAttribute("aria-pressed", "true");
      player.hidden = false;
      timeEl.textContent = "Loading the history…";
      let list = [];
      try {
        list = (await (await fetch("/api/timelapse", { cache: "no-store" })).json()).frames || [];
      } catch (_) { /* shown below as an empty history */ }
      if (!timelapseOn) return;
      frames = list.concat(NOW);
      slider.max = String(frames.length - 1);
      if (frames.length < 2) {
        slider.disabled = playBtn.disabled = true;
        timeEl.textContent = "No history yet. The canvas is saved every few minutes.";
        return;
      }
      slider.disabled = playBtn.disabled = false;
      await show(0).catch(() => {});
      setPlaying(true);
    }

    function close() {
      setPlaying(false);
      timelapseOn = false;
      shown++;
      document.body.classList.remove("timelapse");
      btn.setAttribute("aria-pressed", "false");
      player.hidden = true;
      ctx.putImageData(image, 0, 0); // everything that changed meanwhile
      render();
    }

    btn.addEventListener("click", () => (timelapseOn ? close() : open()));
    $("tlClose").addEventListener("click", close);
    playBtn.addEventListener("click", () => setPlaying(!playing));
    slider.addEventListener("input", () => {
      setPlaying(false);
      show(Number(slider.value)).catch(() => {});
    });
    speedBtn.addEventListener("click", () => {
      speed = (speed + 1) % SPEEDS.length;
      speedBtn.textContent = `${SPEEDS[speed]}×`;
    });

    return {
      toggle: () => (timelapseOn ? close() : open()),
      togglePlay: () => { if (!playBtn.disabled) setPlaying(!playing); },
      close,
    };
  })();

  // ---------- Start ----------

  restoreNick();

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
