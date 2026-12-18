"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Download, WifiOff, X } from "lucide-react";

type InstallChoice = { outcome: "accepted" | "dismissed"; platform: string };
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<InstallChoice>;
};

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches ||
    ("standalone" in navigator && Boolean((navigator as Navigator & { standalone?: boolean }).standalone));
}

function isIosSafari() {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return ios && !("MSStream" in window);
}

function subscribeOnline(callback: () => void) {
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}
const getOnlineSnapshot = () => navigator.onLine;
const getOnlineServerSnapshot = () => true;

function subscribeInstalled(callback: () => void) {
  const displayMode = window.matchMedia("(display-mode: standalone)");
  displayMode.addEventListener?.("change", callback);
  displayMode.addListener?.(callback);
  window.addEventListener("appinstalled", callback);
  return () => {
    displayMode.removeEventListener?.("change", callback);
    displayMode.removeListener?.(callback);
    window.removeEventListener("appinstalled", callback);
  };
}
const getInstalledSnapshot = () => isStandalone();
const getInstalledServerSnapshot = () => false;
const subscribeHydration = () => () => {};
const getHydratedSnapshot = () => true;
const getServerHydratedSnapshot = () => false;

const INSTALL_DISMISSED_KEY = "lastrivon:install-dismissed";
const installDismissedListeners = new Set<() => void>();
function subscribeInstallDismissed(callback: () => void) {
  installDismissedListeners.add(callback);
  return () => installDismissedListeners.delete(callback);
}
function getInstallDismissedSnapshot() {
  try {
    return localStorage.getItem(INSTALL_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}
const getInstallDismissedServerSnapshot = () => false;
function dismissInstall() {
  try {
    localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
  } catch {
    /* storage blocked: hide for this page view only */
  }
  installDismissedListeners.forEach((l) => l());
}

export function PwaRuntime() {
  const online = useSyncExternalStore(subscribeOnline, getOnlineSnapshot, getOnlineServerSnapshot);
  const installed = useSyncExternalStore(subscribeInstalled, getInstalledSnapshot, getInstalledServerSnapshot);
  const hydrated = useSyncExternalStore(subscribeHydration, getHydratedSnapshot, getServerHydratedSnapshot);
  const [canPrompt, setCanPrompt] = useState(false);
  const manualInstall = hydrated && isIosSafari();
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [hasUnsavedWork, setHasUnsavedWork] = useState(false);
  // The floating install button sits over page content; let users hide it for good.
  const installDismissed = useSyncExternalStore(subscribeInstallDismissed, getInstallDismissedSnapshot, getInstallDismissedServerSnapshot);
  const deferredPrompt = useRef<InstallPromptEvent | null>(null);
  const updateWorker = useRef<ServiceWorker | null>(null);
  const reloadForUpdate = useRef(false);

  useEffect(() => {
    const onBeforeInstall = (event: Event) => {
      event.preventDefault();
      deferredPrompt.current = event as InstallPromptEvent;
      setCanPrompt(true);
    };
    const onInstalled = () => {
      setCanPrompt(false);
      deferredPrompt.current = null;
      setInstructionsOpen(false);
    };

    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    const markFormDirty = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("form")) setHasUnsavedWork(true);
    };
    document.addEventListener("input", markFormDirty, true);
    document.addEventListener("change", markFormDirty, true);

    let disposed = false;
    const onControllerChange = () => {
      if (reloadForUpdate.current) {
        reloadForUpdate.current = false;
        window.location.reload();
      }
    };
    navigator.serviceWorker?.addEventListener("controllerchange", onControllerChange);

    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("/api/pwa/sw", { scope: "/", updateViaCache: "none" }).then((reg) => {
        if (disposed) return;
        if (reg.waiting && navigator.serviceWorker.controller) {
          updateWorker.current = reg.waiting;
          setUpdateReady(true);
        }
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          installing?.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller && reg.waiting) {
              updateWorker.current = reg.waiting;
              setUpdateReady(true);
            }
          });
        });
        // Ask the server for the current worker version on each app visit.
        reg.update().catch(() => {});
      }).catch(() => {
        // PWA enhancement is optional; the authenticated web app remains usable.
      });
    }

    return () => {
      disposed = true;
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
      document.removeEventListener("input", markFormDirty, true);
      document.removeEventListener("change", markFormDirty, true);
      navigator.serviceWorker?.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  async function install() {
    const prompt = deferredPrompt.current;
    if (!prompt) {
      setInstructionsOpen(true);
      return;
    }
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } catch {
      setInstructionsOpen(true);
    } finally {
      // Explicit user action only; never re-open a dismissed browser prompt automatically.
      deferredPrompt.current = null;
      setCanPrompt(false);
    }
  }

  function applyUpdate() {
    if (!updateWorker.current) return;
    if (hasUnsavedWork && !window.confirm("This form has unsaved edits. Update and reload anyway? Choose Cancel to keep working; the update will wait.")) return;
    reloadForUpdate.current = true;
    updateWorker.current.postMessage({ type: "SKIP_WAITING" });
    setUpdateReady(false);
  }

  const showInstall = hydrated && !installed && !installDismissed;

  return (
    <>
      <div className="pwa-floating fixed bottom-[calc(5.25rem+env(safe-area-inset-bottom))] right-3 z-[60] flex max-w-[calc(100vw-1.5rem)] flex-col items-end gap-2 sm:right-5 md:bottom-5">
        {!online ? (
          <div role="status" aria-live="polite" className="flex max-w-sm items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-950 shadow-lg">
            <WifiOff className="mt-0.5 h-4 w-4 shrink-0" />
            <span><strong>Offline.</strong> Read-only shell only; ERP records and transactions require a connection.</span>
          </div>
        ) : null /* online needs no badge: a permanent pill covered table cells and buttons */}
        {updateReady && (
          <div role="status" className="flex items-center gap-2 rounded-xl border border-indigo-100 bg-white p-2.5 text-xs shadow-lg">
            <span className="text-slate-700">A new app version is ready.</span>
            <button onClick={applyUpdate} className="min-h-10 rounded-lg bg-indigo-700 px-3 font-semibold text-white hover:bg-indigo-800">Update now</button>
          </div>
        )}
        {showInstall && (
          <button onClick={install} className="inline-flex min-h-11 items-center gap-2 rounded-full bg-indigo-700 px-4 text-sm font-semibold text-white shadow-lg shadow-indigo-950/20 hover:bg-indigo-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700" aria-label="Install Lastrivon ERP">
            <Download className="h-4 w-4" /> {canPrompt ? "Install app" : "Install help"}
          </button>
        )}
        {showInstall && (
          <button onClick={dismissInstall} className="rounded-full bg-white/95 px-2.5 py-1 text-[11px] font-medium text-slate-500 shadow-sm ring-1 ring-slate-200 hover:text-slate-800" aria-label="Hide the install button">
            Hide
          </button>
        )}
      </div>

      {instructionsOpen && (
        <div className="fixed inset-0 z-[80] flex items-end justify-center bg-slate-950/50 p-3 sm:items-center" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setInstructionsOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="install-title" className="w-full max-w-md rounded-2xl bg-white p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="install-title" className="text-lg font-bold text-slate-900">Add Lastrivon ERP to your device</h2>
                <p className="mt-1 text-sm text-slate-600">Open this app in a supported browser while online, then use its browser menu:</p>
              </div>
              <button onClick={() => setInstructionsOpen(false)} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Close install instructions"><X className="h-5 w-5" /></button>
            </div>
            <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm text-slate-700">
              {manualInstall ? <>
                <li>In Safari, tap <strong>Share</strong>.</li>
                <li>Choose <strong>Add to Home Screen</strong>, then confirm.</li>
              </> : <>
                <li>In Chrome or Edge, open the browser menu.</li>
                <li>Choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
              </>}
            </ol>
            <p className="mt-4 rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-500">Installation is available only over HTTPS (or localhost) and depends on browser support. This app does not store ERP records for offline use.</p>
            <button onClick={() => setInstructionsOpen(false)} className="mt-4 min-h-11 w-full rounded-lg bg-indigo-700 px-4 text-sm font-semibold text-white hover:bg-indigo-800">Got it</button>
          </section>
        </div>
      )}
      <span className="sr-only" aria-live="polite">{installed ? "Lastrivon ERP is installed" : online ? "Online" : "Offline"}</span>
    </>
  );
}
