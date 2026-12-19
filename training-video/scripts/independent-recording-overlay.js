/* Minimal overlay for the new independent local-only candidate.
   No captions, zoom, storage writes, cookie access, or credential logging.
   Session identity is covered by separate fixed elements. React-owned DOM
   nodes are never given attributes, classes, inline styles or replacement text,
   so the overlay cannot cause a React hydration mismatch. */
(() => {
  const overlayAttribute = "data-independent-training-overlay";
  const overlaySelector = `[${overlayAttribute}]`;
  let cursor;
  let highlight;
  let masks = [];
  let maskFrame = 0;

  // Installed by addInitScript before application code or first paint. The
  // original identity nodes stay laid out for measurement but can never paint
  // their real text, including during client-side navigation. Separate opaque
  // masks below provide the approved fictional labels.
  function installPrivacyCss() {
    if (document.getElementById("independent-privacy-css") || !document.documentElement) return Boolean(document.getElementById("independent-privacy-css"));
    const privacyStyle = document.createElement("style");
    privacyStyle.id = "independent-privacy-css";
    privacyStyle.setAttribute(overlayAttribute, "privacy-css");
    privacyStyle.textContent = `
      div.text-right > div.text-xs.font-semibold.leading-4.text-slate-800,
      aside .shrink-0.border-t > div.font-medium.text-slate-200,
      aside .shrink-0.border-t > div.truncate.text-slate-500 { visibility:hidden !important; }
    `;
    (document.head || document.documentElement).appendChild(privacyStyle);
    return true;
  }
  installPrivacyCss();
  // Head reconciliation can replace style nodes during client-side navigation.
  // Keep watching for the document lifetime so the document-start protection is
  // restored before the next paint rather than only during initial setup.
  const privacyObserver = new MutationObserver(() => {
    installPrivacyCss();
  });
  privacyObserver.observe(document, { subtree: true, childList: true });

  function targets() {
    const divisions = [...document.querySelectorAll("div")];
    const topBarName = divisions.find((element) =>
      element.classList.contains("text-xs") &&
      element.classList.contains("font-semibold") &&
      element.classList.contains("leading-4") &&
      element.classList.contains("text-slate-800") &&
      element.parentElement?.classList.contains("text-right")
    );
    const sidebarFooter = document.querySelector("aside .shrink-0.border-t");
    return [
      ["topbar-name", topBarName, "Training Admin"],
      ["sidebar-name", sidebarFooter?.querySelector(":scope > div.font-medium.text-slate-200"), "Training Admin"],
      ["sidebar-email", sidebarFooter?.querySelector(":scope > div.truncate.text-slate-500"), "Credential hidden"],
    ];
  }

  function colorAlpha(color) {
    const slash = String(color).match(/\/\s*([\d.]+)(%)?\s*\)?\s*$/);
    if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
    const rgba = String(color).match(/^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([\d.]+)\s*\)$/);
    return rgba ? Number(rgba[1]) : 1;
  }

  function effectiveBackground(element) {
    let current = element;
    while (current) {
      const color = getComputedStyle(current).backgroundColor;
      // Never put a translucent layer over the real identity text: even 5%
      // show-through can be recovered from a recording. Use the nearest fully
      // opaque ancestor instead (the topbar's white/95 therefore becomes the
      // opaque page background rather than a translucent mask).
      if (color && !["rgba(0, 0, 0, 0)", "transparent"].includes(color) && colorAlpha(color) >= 0.999) return color;
      current = current.parentElement;
    }
    return "rgb(255, 255, 255)";
  }

  function updateMasks() {
    maskFrame = 0;
    const found = targets();
    const nextMasks = found.map(([key, element, label]) => {
      let mask = document.querySelector(`[data-independent-mask-target="${key}"]`);
      if (!mask) {
        mask = document.createElement("div");
        mask.setAttribute(overlayAttribute, "true");
        mask.setAttribute("aria-hidden", "true");
        mask.dataset.independentSessionMask = label;
        mask.dataset.independentMaskTarget = key;
        mask.style.display = "none";
        document.body.appendChild(mask);
      }
      // React can temporarily unmount identity nodes during client-side
      // navigation. Retain the last valid opaque mask and geometry instead of
      // blanking the approved fictional label. The original node remains hidden
      // by document-start CSS whenever React reinserts it; the next update moves
      // this separate mask to the new target rectangle.
      if (!element) return mask;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) {
        mask.style.display = "none";
        return mask;
      }
      const style = getComputedStyle(element);
      Object.assign(mask.style, {
        position: "fixed",
        zIndex: "2147483644",
        pointerEvents: "none",
        boxSizing: "border-box",
        overflow: "hidden",
        whiteSpace: "nowrap",
        display: "block",
        left: `${rect.left - 1}px`,
        top: `${rect.top - 1}px`,
        width: `${rect.width + 2}px`,
        height: `${rect.height + 2}px`,
        padding: style.padding,
        color: style.color,
        backgroundColor: effectiveBackground(element),
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        lineHeight: style.lineHeight,
        letterSpacing: style.letterSpacing,
        textTransform: style.textTransform,
      });
      if (mask.textContent !== label) mask.textContent = label;
      return mask;
    });
    masks = nextMasks;
  }

  function scheduleMasks() {
    if (!maskFrame) maskFrame = requestAnimationFrame(updateMasks);
  }

  function setup() {
    if (document.getElementById("independent-training-cursor")) return;
    const style = document.createElement("style");
    style.setAttribute(overlayAttribute, "true");
    style.textContent = `
      [data-independent-session-mask] { position:fixed; z-index:2147483644; pointer-events:none; overflow:hidden; white-space:nowrap; }
      #independent-training-cursor { position:fixed; z-index:2147483646; width:22px; height:22px; border:3px solid #22d3ee; border-radius:50%; background:rgba(34,211,238,.16); box-shadow:0 0 0 2px rgba(255,255,255,.88),0 0 14px rgba(34,211,238,.60); pointer-events:none; transform:translate(-50%,-50%); display:none; }
      #independent-training-cursor.independent-active { background:rgba(251,113,133,.40); border-color:#fb7185; }
      #independent-training-highlight { position:fixed; z-index:2147483645; border:2px solid #22d3ee; border-radius:8px; box-shadow:0 0 0 3px rgba(34,211,238,.13); pointer-events:none; display:none; }
    `;
    document.body.appendChild(style);
    const make = (id) => {
      const element = document.createElement("div");
      element.id = id;
      element.setAttribute(overlayAttribute, "true");
      element.setAttribute("aria-hidden", "true");
      document.body.appendChild(element);
      return element;
    };
    cursor = make("independent-training-cursor");
    highlight = make("independent-training-highlight");
    updateMasks();
    new MutationObserver(scheduleMasks).observe(document.body, { subtree: true, childList: true, characterData: true });
    document.addEventListener("scroll", scheduleMasks, true);
    window.addEventListener("resize", scheduleMasks);
  }

  function move(event) {
    if (!cursor || !highlight || event.target?.closest?.(overlaySelector)) return;
    // Suppress Chromium's synthetic origin event so no partial arc appears in frame one.
    if (event.clientX <= 0 && event.clientY <= 0) {
      cursor.style.display = "none";
      highlight.style.display = "none";
      return;
    }
    cursor.style.display = "block";
    cursor.style.left = `${event.clientX}px`;
    cursor.style.top = `${event.clientY}px`;
    const target = event.target?.closest?.("button, a, input, select, textarea, summary, [role='button'], [role='link']");
    if (!target) {
      highlight.style.display = "none";
      return;
    }
    const rect = target.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > innerHeight || rect.width < 2 || rect.height < 2) {
      highlight.style.display = "none";
      return;
    }
    highlight.style.display = "block";
    highlight.style.left = `${Math.max(0, rect.left - 3)}px`;
    highlight.style.top = `${Math.max(0, rect.top - 3)}px`;
    highlight.style.width = `${Math.min(innerWidth, rect.width + 6)}px`;
    highlight.style.height = `${Math.min(innerHeight, rect.height + 6)}px`;
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setup, { once: true });
  else setup();
  document.addEventListener("mousemove", move, true);
  document.addEventListener("mouseover", move, true);
  document.addEventListener("mousedown", (event) => { move(event); cursor?.classList.add("independent-active"); }, true);
  document.addEventListener("mouseup", () => cursor?.classList.remove("independent-active"), true);
})();
