/**
 * Adapted from MuiseDestiny/zotero-addon-template, bootstrap branch.
 * Original template by windingwind, based on Zotero Make It Red.
 */
declare const ADDON_DISABLE: number;
var chromeHandle: { destruct(): void } | null;
// Zotero can enable the plugin again in this scope while its last shutdown is still running, and disable it while it is starting.
var activation = 0;
var stopping: Promise<void> = Promise.resolve();
function install() {}
async function startup({rootURI, resourceURI}: { rootURI?: string; resourceURI: { spec: string } }, reason: number) {
  const current = ++activation;
  await Promise.allSettled([stopping]);
  await Zotero.initializationPromise;
  rootURI ||= resourceURI.spec;
  const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
  const original = await AddonManager.getAddonByID("zoterostyle@polygon.org");
  if (original?.isActive) throw new Error("Disable official Style before enabling Refolio; both patch the same Zotero UI.");
  if (current !== activation) return;
  const service = Components.classes["@mozilla.org/addons/addon-manager-startup;1"].getService(Components.interfaces.amIAddonManagerStartup);
  chromeHandle = service.registerChrome(Services.io.newURI(rootURI + "manifest.json"), [["content","stylepersonal",rootURI + "chrome/content/"]]);
  const context = {rootURI} as { rootURI: string; _globalThis: unknown }; context._globalThis = context;
  try {
    Services.scriptloader.loadSubScript(rootURI + "chrome/content/scripts/refolio.js", context);
    await Zotero.StylePersonal.hooks.onStartup();
  } catch (error) {
    await stop();
    throw error;
  }
}
async function onMainWindowLoad({window}: { window: _ZoteroTypes.MainWindow }) { await Zotero.StylePersonal?.hooks.onMainWindowLoad(window); }
async function onMainWindowUnload({window}: { window: _ZoteroTypes.MainWindow }) { await Zotero.StylePersonal?.hooks.onMainWindowUnload(window); }
type LibraryEvent = { window: _ZoteroTypes.MainWindow; libraryView: _ZoteroTypes.LibraryView };
async function onLibraryViewLoad({ window, libraryView }: LibraryEvent) {
  await Zotero.StylePersonal?.hooks.onLibraryViewLoad(window, libraryView);
}
async function onLibraryViewUnload({ window, libraryView }: LibraryEvent) {
  await Zotero.StylePersonal?.hooks.onLibraryViewUnload(window, libraryView);
}
async function stop() {
  try { await Zotero.StylePersonal?.hooks.onShutdown(); }
  finally { chromeHandle?.destruct(); chromeHandle = null; }
}
async function shutdown(_data: unknown, reason: number) {
  activation++;
  stopping = Promise.allSettled([stopping]).then(stop);
  // Zotero removes the plugin's translations once this returns, even those it has registered again in the meantime.
  // After a quick disable and enable the next startup waits for the stop instead.
  if (reason !== ADDON_DISABLE) await stopping;
}
function uninstall() {}
