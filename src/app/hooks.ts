import { restoreMissingDefaultPreferences } from "../upstream/features/preferences/defaultPreferences.ts";
import { initLocale } from "../upstream/utils/locale.ts";
import { registerPrefs,registerPrefsScripts } from "./preferences.ts";
import { FeatureRuntime } from "../upstream/app/lifecycle.ts";
import { spRegisterSettingsMenu } from "./manualRanks.ts";
import { getPref,setPref } from "../upstream/utils/prefs.ts";
import { createFinalFeatures,createImmediateFeatures,createStandardFeatures } from "../upstream/app/mainWindowFeatures.ts";
import { spShutdownCitations } from "./citations.ts";
import { spRegisterCitationUpdates } from "./citationPrompts.ts";
import { config } from "../upstream/config.ts";
import { spRetiredPreferences } from "../core/features.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Lifecycle follows MuiseDestiny/zotero-addon-template (bootstrap branch).
interface WindowState {
  runtime: FeatureRuntime;
  ready: Promise<void>;
  views: Map<object, FeatureRuntime>;
}
export const windowRuntimes = new Map<object, WindowState>();
let session: FeatureRuntime | undefined;
let sessionReady: Promise<void> | undefined;

function features(runtime: FeatureRuntime) {
  return [...createImmediateFeatures(), ...createStandardFeatures(), ...createFinalFeatures(runtime.shutdownSignal)];
}
// Menu labels registered through Zotero.MenuManager are Fluent messages from this file.
const mainWindowFTL = () => `${config.addonRef}-mainWindow.ftl`;
const removeMainWindowFTL = win => win.document?.querySelector(`link[href="${mainWindowFTL()}"]`)?.remove();
let stopCitationUpdates: (() => void) | undefined;
export async function onStartup() {
  await waitForZotero();
  if (!addon.data.alive) return;
  await restoreMissingDefaultPreferences();
  clearRetiredPreferences();
  if (["default", "related"].includes(getPref("graphView.mode"))) setPref("graphView.mode", "citations");
  initLocale();
  await registerPrefs();
  // A window that is still loading gets its own hook.
  for (const win of Zotero.getMainWindows()) if (win.ZoteroPane?.loaded) await onMainWindowLoad(win);
  if (!addon.data.alive) return;
  if (getPref("enable") !== false && getPref("function.citationGraph.enable") !== false) stopCitationUpdates ??= spRegisterCitationUpdates();
}
export function clearRetiredPreferences() {
  for (const key of spRetiredPreferences) Zotero.Prefs.clear(`${config.prefsPrefix}.${key}`, true);
}
export async function onMainWindowLoad(win) {
  // Features read preferences and labels as they start; onStartup prepares both and then adds every window loaded by then.
  if (!addon.data.alive || !addon.data.locale) return;
  const existing = windowRuntimes.get(win);
  if (existing) return existing.ready;
  const runtime = new FeatureRuntime({ addon, window: win }, reportFeatureFailure);
  const state: WindowState = { runtime, views: new Map(), ready: Promise.resolve() };
  windowRuntimes.set(win, state);
  win.MozXULElement?.insertFTLIfNeeded(mainWindowFTL());
  state.ready = (async () => {
    await runtime.start({ id: "settings-panel", start: () => spRegisterSettingsMenu() });
    if (getPref("enable") === false || runtime.stopped) return;
    // Notifiers, storage and Zotero plugin APIs have a single owner across windows.
    if (!session) {
      session = new FeatureRuntime({ addon, get window() { return Zotero.getMainWindow(); } }, reportFeatureFailure);
      sessionReady = session.startAll(features(session).filter(f => !f.scope)).then(() => {});
    }
    await sessionReady;
    if (!runtime.stopped) await runtime.startAll(features(runtime).filter(f => f.scope === "window"));
  })();
  await state.ready;
  if (runtime.stopped || !session) return;
  // On Zotero 10 a main window owns exactly one library. In 11 the window may
  // have no library tabs yet, or already have several when enabling the plugin.
  for (const view of win.ZoteroPane?.libraryViews ?? [undefined]) await onLibraryViewLoad(win, view);
}
export async function onLibraryViewLoad(win, libraryView?: _ZoteroTypes.LibraryView) {
  const state = windowRuntimes.get(win);
  if (!state) return;
  await state.ready;
  const key = libraryView ?? win;
  if (!session || !addon.data.alive || windowRuntimes.get(win) !== state || state.views.has(key)
    || (libraryView && !libraryView.loaded)) return;
  const runtime = new FeatureRuntime({ addon, window: win, libraryView }, reportFeatureFailure);
  state.views.set(key, runtime);
  const all = features(runtime);
  await runtime.startAll(all.filter(f => f.id === "zotero-patches"));
  if (runtime.stopped) return;
  const shared = session;
  await shared.startAll(all.filter(f => f.scope === "columns"));
  if (runtime.stopped || shared.stopped) return;
  runtime.context.itemTree = shared.context.itemTree;
  await runtime.startAll(all.filter(f => f.scope === "library" && f.id !== "zotero-patches"));
}
export async function onLibraryViewUnload(win, libraryView: _ZoteroTypes.LibraryView) {
  const views = windowRuntimes.get(win)?.views;
  const runtime = views?.get(libraryView);
  views?.delete(libraryView);
  await runtime?.stopAll();
}
export async function onMainWindowUnload(win) {
  const state = windowRuntimes.get(win);
  if (!state) return;
  windowRuntimes.delete(win);
  await Promise.all([...state.views.values()].map(runtime => runtime.stopAll()));
  await state.runtime.stopAll();
  if (!windowRuntimes.size && session) {
    const previous = session;
    session = undefined;
    sessionReady = undefined;
    await previous.stopAll();
  }
  removeMainWindowFTL(win);
}
export async function onShutdown() {
  addon.data.alive = false;
  stopCitationUpdates?.();
  stopCitationUpdates = undefined;
  try { await spShutdownCitations(); }
  catch (error) { reportFeatureFailure({ featureID: "citation-updates", phase: "stop", error }); }
  for (const win of [...windowRuntimes.keys()].reverse()) await onMainWindowUnload(win);
  addon.data.prefs?.release?.();
  Zotero.PreferencePanes.unregister?.("stylepersonal-preferences");
  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
  delete Zotero[config.addonInstance];
}
export async function onPrefsEvent(type, data) {
  if (type === "load") await registerPrefsScripts(data.window);
}
export async function onCollectionSelect(tags = addon.api.tagsUI) {
  if (!tags) return;
  const panel = tags.nestedTagsContainer;
  // The user may have switched to the native tag list, but not once Zotero has redrawn the selector without the panel.
  if (panel?.style.display !== "none" || !panel.isConnected) await tags.init(true);
}
export function reportFeatureFailure(failure) {
  (addon.api.featureFailures ??= []).push({ feature: failure.featureID, phase: failure.phase, message: String(failure.error) });
  Zotero.logError(failure.error);
}
export async function waitForZotero() {
  await Promise.all([Zotero.initializationPromise, Zotero.unlockPromise, Zotero.uiReadyPromise]);
}
export var hooks_default = { onStartup, onShutdown, onMainWindowLoad, onMainWindowUnload, onLibraryViewLoad, onLibraryViewUnload, onPrefsEvent, onCollectionSelect };
