/* Local recording overlay: visible pointer, control highlight/zoom and private-data redaction.
   This file is injected only by the explicit disposable recording runner. */
(() => {
  const overlaySelector = "[data-training-overlay]";
  let cursor;
  let highlight;
  let zoom;
  let zoomImage;
  let caption;
  let lastZoomAt = 0;
  let lastZoomKey = "";
  let zoomPending = false;
  let zoomHideTimer;

  const clean = (value) => String(value ?? "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[demo email hidden]")
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/gi, "[local training server]");

  function redactVisuals(root = document.body) {
    if (!root) return;
    // Never replace React-owned text nodes: doing so causes hydration mismatches.
    // Leaf elements get a visual-only CSS mask; their underlying text remains unchanged.
    for (const element of root.querySelectorAll?.("*") ?? []) {
      if (element.closest(overlaySelector) || element.children.length) continue;
      if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(element.textContent ?? "")) {
        element.setAttribute("data-training-redacted", clean(element.textContent));
        element.classList.add("training-redacted");
      }
    }
    for (const input of root.querySelectorAll?.("input") ?? []) {
      if (/@/.test(input.value)) input.classList.add("training-private-input");
    }
  }

  function makeOverlay(tag, id, css) {
    const element = document.createElement(tag);
    element.id = id;
    element.setAttribute("data-training-overlay", "true");
    element.setAttribute("aria-hidden", "true");
    Object.assign(element.style, css);
    document.body.appendChild(element);
    return element;
  }

  function setup() {
    if (document.getElementById("training-cursor")) return;
    const style = document.createElement("style");
    style.setAttribute("data-training-overlay", "true");
    const fontCss = window.__trainingDevanagariFont
      ? `@font-face{font-family:"Training Devanagari";src:url(${JSON.stringify(window.__trainingDevanagariFont)}) format("woff2");font-style:normal;font-weight:100 900;font-display:block;}`
      : "";
    style.textContent = `${fontCss}
      input.training-private-input, input[type="email"], input[autocomplete="username"] {
        -webkit-text-security: disc !important;
      }
      .training-redacted { position:relative !important; color:transparent !important; text-shadow:none !important; }
      .training-redacted::after { content:attr(data-training-redacted); position:absolute; inset:0; overflow:hidden; pointer-events:none; color:#64748b; background:inherit; font:inherit; line-height:inherit; letter-spacing:inherit; white-space:pre-wrap; }
      aside .training-redacted::after { color:#94a3b8; }
      #training-cursor { position:fixed; z-index:2147483646; width:24px; height:24px; border:3px solid #22d3ee; border-radius:50%; background:rgba(34,211,238,.20); box-shadow:0 0 0 3px rgba(255,255,255,.88),0 0 20px rgba(34,211,238,.72); pointer-events:none; transform:translate(-50%,-50%); display:none; }
      #training-cursor.training-active { background:rgba(251,113,133,.48); border-color:#fb7185; box-shadow:0 0 0 3px rgba(255,255,255,.9),0 0 24px rgba(251,113,133,.8); width:30px; height:30px; }
      #training-highlight { position:fixed; z-index:2147483645; border:3px solid #22d3ee; border-radius:10px; box-shadow:0 0 0 4px rgba(34,211,238,.16),0 0 22px rgba(34,211,238,.42); pointer-events:none; display:none; }
      #training-zoom { position:fixed; z-index:2147483644; width:320px; max-width:30vw; max-height:180px; overflow:hidden; padding:8px; border:1px solid rgba(103,232,249,.58); border-radius:12px; background:linear-gradient(135deg,rgba(2,6,23,.97),rgba(15,23,42,.94)); color:white; box-shadow:0 14px 38px rgba(2,6,23,.42),0 0 20px rgba(34,211,238,.16); pointer-events:none; display:none; }
      #training-zoom img { display:block; width:100%; max-height:135px; object-fit:contain; border-radius:7px; background:white; }
      #training-zoom .training-zoom-label { font:600 12px/1.4 Arial,sans-serif; margin-bottom:6px; color:#a5f3fc; letter-spacing:.04em; }
      #training-caption { position:fixed; z-index:2147483643; left:50%; bottom:20px; transform:translateX(-50%); width:max-content; max-width:min(1100px,90vw); padding:23px 24px 14px; border:1px solid rgba(103,232,249,.52); border-radius:14px; background:linear-gradient(135deg,rgba(2,6,23,.97),rgba(15,23,42,.94)); box-shadow:0 14px 42px rgba(2,6,23,.42),0 0 24px rgba(34,211,238,.14); backdrop-filter:blur(14px); color:#f8fafc; font:600 18px/1.5 "Training Devanagari",Arial,sans-serif; text-align:center; text-shadow:0 1px 2px rgba(0,0,0,.5); pointer-events:none; display:none; isolation:isolate; }
      #training-caption::before { content:"AETHER ERP  /  HINDI PRACTICAL"; display:block; margin-bottom:7px; color:#67e8f9; font:700 10px/1.2 Arial,sans-serif; letter-spacing:.18em; text-shadow:none; }
      #training-caption::after { content:""; position:absolute; z-index:-1; top:0; left:12%; right:12%; height:2px; background:linear-gradient(90deg,transparent,#22d3ee,#a78bfa,transparent); box-shadow:0 0 12px rgba(34,211,238,.65); }
    `;
    document.head.appendChild(style);
    if (window.__trainingDevanagariFont) void document.fonts?.load?.('600 18px "Training Devanagari"', "हिन्दी क्षमता ज्ञान");
    cursor = makeOverlay("div", "training-cursor", {});
    highlight = makeOverlay("div", "training-highlight", {});
    zoom = makeOverlay("div", "training-zoom", {});
    const label = document.createElement("div");
    label.className = "training-zoom-label";
    label.textContent = "कंट्रोल ज़ूम";
    zoomImage = document.createElement("img");
    zoomImage.alt = "";
    zoom.append(label, zoomImage);
    caption = makeOverlay("div", "training-caption", {});
    redactVisuals();
    new MutationObserver(() => redactVisuals()).observe(document.body, { subtree: true, childList: true, characterData: true });
    // A navigation creates a fresh document and a fresh hidden caption element.
    // Restore the current tab's caption before the first painted course frame.
    try {
      const pendingCaption = sessionStorage.getItem("__trainingCaptionText");
      if (pendingCaption) window.__trainingSetCaption(pendingCaption);
    } catch { /* Storage can be unavailable on about:blank; the runner reapplies. */ }
  }

  function interactiveTarget(target) {
    return target?.closest?.("button, a, input, select, textarea, summary, [role='button'], [role='link']");
  }

  async function captureZoom(target) {
    if (zoomPending || typeof window.__trainingCaptureZoom !== "function") return;
    const now = performance.now();
    const rect = target.getBoundingClientRect();
    const key = `${target.tagName}:${target.id}:${target.getAttribute("aria-label")}:${target.textContent?.trim().slice(0, 60)}:${Math.round(rect.x)}:${Math.round(rect.y)}`;
    if (now - lastZoomAt < 450 && key === lastZoomKey) return;
    lastZoomAt = now;
    lastZoomKey = key;
    if (rect.width < 12 || rect.height < 8 || rect.bottom < 0 || rect.top > innerHeight) return;
    zoomPending = true;
    try {
      const data = await window.__trainingCaptureZoom({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      if (!data || !zoomImage) return;
      zoomImage.src = data;
      const placeTop = rect.bottom > innerHeight * 0.62;
      zoom.style.top = placeTop ? "14px" : "auto";
      zoom.style.bottom = placeTop ? "auto" : "14px";
      zoom.style.right = rect.right > innerWidth * 0.62 ? "auto" : "14px";
      zoom.style.left = rect.right > innerWidth * 0.62 ? "14px" : "auto";
      zoom.style.display = "block";
      clearTimeout(zoomHideTimer);
      zoomHideTimer = setTimeout(() => { if (zoom) zoom.style.display = "none"; }, 1600);
    } catch { /* A zoom failure must never block the actual user action. */ }
    finally { zoomPending = false; }
  }

  function move(event) {
    if (!cursor || event.target?.closest?.(overlaySelector)) return;
    clearTimeout(zoomHideTimer);
    // Chromium can dispatch a synthetic origin mouse event during navigation.
    // Do not paint a partial cursor ring in the first recorded frame.
    if (event.clientX <= 0 && event.clientY <= 0) {
      cursor.style.display = "none";
      highlight.style.display = "none";
      zoom.style.display = "none";
      return;
    }
    cursor.style.display = "block";
    cursor.style.left = `${event.clientX}px`;
    cursor.style.top = `${event.clientY}px`;
    const target = interactiveTarget(event.target);
    if (!target) {
      highlight.style.display = "none";
      zoom.style.display = "none";
      return;
    }
    const rect = target.getBoundingClientRect();
    highlight.style.display = "block";
    highlight.style.left = `${Math.max(0, rect.left - 4)}px`;
    highlight.style.top = `${Math.max(0, rect.top - 4)}px`;
    highlight.style.width = `${Math.min(innerWidth, rect.width + 8)}px`;
    highlight.style.height = `${Math.min(innerHeight, rect.height + 8)}px`;
    void captureZoom(target);
  }

  window.__trainingSetCaption = (text) => {
    if (!caption) return;
    const value = String(text ?? "");
    try {
      if (value) sessionStorage.setItem("__trainingCaptionText", value);
      else sessionStorage.removeItem("__trainingCaptionText");
    } catch { /* The visible caption still works when storage is unavailable. */ }
    caption.textContent = clean(value);
    caption.style.display = value ? "block" : "none";
  };
  window.__trainingClearCaption = () => window.__trainingSetCaption("");

  document.addEventListener("DOMContentLoaded", setup, { once: true });
  document.addEventListener("mousemove", move, true);
  document.addEventListener("mouseover", move, true);
  document.addEventListener("mousedown", (event) => { move(event); cursor?.classList.add("training-active"); }, true);
  document.addEventListener("mouseup", () => cursor?.classList.remove("training-active"), true);
  document.addEventListener("input", (event) => {
    if (event.target?.tagName === "INPUT" && /@/.test(event.target.value)) event.target.classList.add("training-private-input");
  }, true);
})();
