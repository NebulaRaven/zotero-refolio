import { KeyModifier } from "zotero-plugin-toolkit";
import { RateLimitedRequestScheduler } from "./rateLimitedRequestScheduler.ts";
import { getString, getErrorMessage } from "./locale.ts";
import { getPref } from "./prefs.ts";
import { getPublicationTagNotificationPolicy, PublicationTagUpdateBackoff } from "./publicationTagUpdatePolicy.ts";
import { spMergeRanks, spValidJournalResponse } from "../../core/journals.ts";
import { spGetJournalQuery,spGetAutomaticJournalRanks,spJournalPreferences,spJournalStorageOpen,spStoreJournalLookup } from "../../app/journalLookup.ts";
import { registerNotify } from "../platform/zotero/notifier.ts";
import { findAnnotationColorName } from "../features/annotations/annotationColorNames.ts";
  /** Call this from the dialog's load callback, once its rows are in place. */
  export function adjustDialogLayout(dialog) {
    const maxWidth = [...dialog.window.document.querySelectorAll("label")].map(e => Number(e.getBoundingClientRect().width)).sort((a, b) => b - a)[0];
    ztoolkit.UI.appendElement({
      tag: "style",
      namespace: "html",
      properties: {
        innerHTML: `
        [type="range"] {
          -webkit-appearance: none;
          appearance: none;
          margin: 0;
          outline: 0;
          background-color: transparent;
          width: 500px;
          border-radius: 10px;
        }
        input[type=range]::-moz-range-track {
          height: 4px;
          background: rgb(229, 229, 229);
          border-radius: 10px;
        }
        input[type=range]::-moz-range-progress {
          background: #767676;
          height: 4px;
          border-radius: 10px;
        }

        /* \u5B9A\u4E49range\u63A7\u4EF6\u8F68\u9053\u7684\u6837\u5F0F */
        [type="range"]::-webkit-slider-runnable-track {
          height: 4px;
          background: rgb(229, 229, 229);
          border-radius: 10px;
        }

        /* \u5B9A\u4E49range\u63A7\u4EF6\u5BB9\u5668\u7684\u6837\u5F0F */
        [type="range" i]::-webkit-slider-container {
          height: 20px;
          overflow: hidden;
        }

        /* \u5B9A\u4E49range\u63A7\u4EF6\u62C7\u6307\u7684\u6837\u5F0F */
        [type="range"]::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 20px;
          height: 20px;
          border-radius: 50%;
          background-color: #767676 !important;
          border: 1px solid transparent;
          margin-top: -8px;
          border-image: linear-gradient(#767676, #767676) 0 fill / 8 20 8 0 / 0px 0px 0 2000px;
        }
        input[type=text], input[type=password]{
          width: 100% !important;
          border-radius: 2px !important;
          border: 1px solid var(--color-border) !important;
          padding: 0px .5em !important;
          height: 2em !important;
          background-image: none !important;
        }
        input[type=text]:focus, input[type=password]:focus {
          border: 1px solid var(--accent-blue) !important;
        }
        select {
          border: 1px solid var(--color-border);
          border-radius: 4px;
          height: 2.2em;
          padding: 0 1em;
        }
        .dropdown-content {
          background-color: var(--material-background);
          color: currentColor;
        }

        `
      }
    }, dialog.window.document.head);
    dialog.window.document.querySelectorAll("select").forEach(e => {
      e.parentElement?.parentElement?.setAttribute("style", `
            width: 100%;
          `);
    });
    dialog.window.document.querySelectorAll("label").forEach(e => {
      e.setAttribute("style", `width: ${maxWidth}px;text-align: right;`);
      e.parentElement?.setAttribute("style", `
            width: calc(${maxWidth}px + 1em);
            display: flex;
            align-items: center;
            padding-right: 1em;
            justify-content: center;
          `);
      e.parentElement?.parentElement?.setAttribute("style", `
            display: flex;
            align-items: center;
            justify-content: center;
          `);
    });
    dialog.window.document.querySelectorAll("input").forEach(e => {
      e.setAttribute("style", "width: 100%;");
      e.parentElement?.setAttribute("style", `
                    display: flex;
                    align-items: center;
                    flex-grow: 1;
                    justify-content: center;
                  `);
      e.parentElement?.parentElement?.setAttribute("style", "display: flex;");
    });
  }
  // Zotero.HTTP logs the URL and only masks a lowercase "key" parameter.
  // EasyScholar requires "secretKey" in the query string.
  export var easyScholar = {
    async get(url: string): Promise<unknown> {
      const response = await window.fetch(url, {
        cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", signal: AbortSignal.timeout(30_000)
      });
      if (response.status !== 200) {
        throw Object.assign(new Error("EasyScholar request failed"), { status: response.status });
      }
      const body = await response.json() as { code?: number; msg?: string } | null;
      // Errors arrive as HTTP 200 with their own code: 40002 for a wrong key and 40005 for a missing one.
      const code = Number(body?.code ?? 200);
      if (code !== 200) {
        throw Object.assign(new Error("EasyScholar request failed"), {
          status: code === 40002 || code === 40005 ? 401 : 0, serviceMessage: String(body!.msg || code)
        });
      }
      return body;
    }
  };
  export var PUBLICATION_REQUEST_INTERVAL_MS = 600;
  export var publicationRequestScheduler = new RateLimitedRequestScheduler(PUBLICATION_REQUEST_INTERVAL_MS, {
    now: () => Date.now(),
    delay: milliseconds => Zotero.Promise.delay(milliseconds)
  });
  export var PUBLICATION_RETRY_DELAY_MS = 10 * 60 * 1000;
  export var PUBLICATION_PROVIDER_PAUSE_MS = 30 * 60 * 1000;
  export var publicationTagUpdateBackoff = new PublicationTagUpdateBackoff(PUBLICATION_RETRY_DELAY_MS, PUBLICATION_PROVIDER_PAUSE_MS, {
    now: () => Date.now()
  });
  export var lastPublicationTagsErrorNotice = 0;
  export function getHTTPStatus(error) {
    if (!error || typeof error !== "object") {
      return 0;
    }
    const value = error;
    return Number(value.status || value.statusCode || 0) || 0;
  }
  export function showPublicationTagsError(error, provider) {
    const now = Date.now();
    if (now - lastPublicationTagsErrorNotice < 5000) {
      return;
    }
    lastPublicationTagsErrorNotice = now;
    const status = getHTTPStatus(error);
    let text;
    if (status === 401) text = getString("publication-tags-key-rejected", { args: { provider } });
    else if (status === 403) text = getString("publication-tags-rate-limited");
    else if (error.serviceMessage) text = getString("publication-tags-service-error", { args: { provider, message: error.serviceMessage } });
    else text = getString("publication-tags-fetch-failed", {
      args: {
        status: status > 0 ? status : "network"
      }
    });
    new ztoolkit.ProgressWindow(getString("ui-feature-publicationTagsColumn"), {
      closeTime: 6000,
      closeOtherProgressWindows: true
    }).createLine({
      text,
      type: "fail"
    }).show();
  }
  export function getPublicationTitle(item) {
    let fields = getPref(`publicationColumn.fields`);
    if (!fields.includes("publicationTitle")) {
      fields = "publicationTitle, conferenceName, university, publisher";
    }
    return fields.split(/,\s*/).map(field => {
      return item.getField(field);
    }).find(i => i && i.length > 0) || "";
  }
  export async function updatePublicationTags(localStorage, publicationTitle, trigger = "automatic") {
    if (!publicationTitle?.trim()) return 0;
    const automatic = trigger === "automatic";
    const enabled = () => !automatic || getPref("publicationTagsColumn.automaticUpdates") !== false;
    if (!enabled()) return 0;
    if (!spJournalStorageOpen(localStorage)) return;
    const notificationPolicy = getPublicationTagNotificationPolicy(trigger);
    let query;
    try { query = spGetJournalQuery(publicationTitle); }
    catch (error) { if (notificationPolicy.showError) window.alert(getErrorMessage(error)); return; }
    const garden = query.provider === "garden";
    const currentKey = () => String(getPref(garden ? "garden.apiKey" : "easyscholar.secretKey") || "").trim();
    const apiKey = currentKey();
    if (!apiKey && !garden) {
      if (notificationPolicy.showError || trigger === "settings") window.alert(getString("ui-enter-api-key", { args: { provider: "EasyScholar" } }));
      return;
    }
    if (!apiKey && garden && !notificationPolicy.showResult) return;
    const account = spJournalPreferences().account ?? query.provider;
    // An explicit refresh can write a newer report while an automatic request is waiting.
    const initialReport = automatic && localStorage.get({ key: publicationTitle }, "rankLookup");
    const isCurrent = () => spJournalStorageOpen(localStorage) && enabled() && currentKey() === apiKey
      && query.identity === spGetJournalQuery(publicationTitle).identity
      && (!automatic || initialReport === localStorage.get({ key: publicationTitle }, "rankLookup"));
    const canStart = () => isCurrent() && (!automatic || publicationTagUpdateBackoff.allows(query, account));
    const skipped = PublicationTagUpdateBackoff.skipped;
    // Zotero retries a 429 for up to an hour unless told not to; the backoff below handles throttling instead.
    const requestOptions = { noRetryOnThrottle: true };
    const responses: Parameters<typeof spMergeRanks>[0] = [];
    let lastError, paused = false;
    for (const name of query.names) {
      if (!isCurrent()) return;
      // A pause leaves the remaining names unasked; the answers received before it still count.
      if (!canStart()) { paused = true; break; }
      try {
        // Manual requests get their own queue entries so they never share a dropped automatic one.
        const response = await publicationRequestScheduler.run(JSON.stringify([account, automatic, name]), () => {
          if (!canStart()) return skipped;
          if (garden) return getGardenJournalRank(name, apiKey, requestOptions);
          return easyScholar.get(`https://www.easyscholar.cc/open/getPublicationRank?secretKey=${encodeURIComponent(apiKey)}&publicationName=${encodeURIComponent(name)}`);
        }, skipped);
        if (!isCurrent()) return;
        if (response === skipped) { paused = true; break; }
        if (!spValidJournalResponse(response)) throw new Error("Journal service returned an invalid response.");
        responses.push({ name, response });
      } catch (error) {
        if (!isCurrent()) return;
        lastError = error;
        if (publicationTagUpdateBackoff.recordProviderStatus(account, getHTTPStatus(error))) paused = true;
      }
    }
    const failedNames = query.names.filter(name => !responses.some(answer => answer.name === name));
    const result = spMergeRanks(responses);
    if (!responses.length || !Object.keys(result.rank).length && failedNames.length) {
      if (!lastError) return;
      if (automatic) publicationTagUpdateBackoff.recordFailure(query);
      if (notificationPolicy.showError || trigger === "settings") showPublicationTagsError(lastError, garden ? "Garden" : "EasyScholar");
      return;
    }
    publicationTagUpdateBackoff.recordSuccess(query);
    // An answer from the provider without a refusal shows that the account works again.
    if (!paused) publicationTagUpdateBackoff.resumeProvider(account);
    if (failedNames.length) {
      const previous = spGetAutomaticJournalRanks(localStorage, publicationTitle);
      if (previous && typeof previous === "object") result.rank = { ...previous, ...result.rank };
    }
    if (!await spStoreJournalLookup(localStorage, publicationTitle, query, result, failedNames, trigger, responses, isCurrent)) return;
    if (notificationPolicy.showResult && !result.conflicts.length) {
      const popup = new ztoolkit.ProgressWindow(getString("ui-feature-publicationTagsColumn"), { closeTime: 5000 }).show();
      popup.createLine({ text: publicationTitle, type: "default" });
      for (const [key, value] of Object.entries(result.rank)) popup.createLine({ text: `${key}: ${value}`, type: "success" });
      if (!Object.keys(result.rank).length) popup.createLine({ text: getString("ui-not-found"), type: "fail" });
      if (failedNames.length) popup.createLine({ text: getString("ui-failed-journal-queries", { args: { count: failedNames.length } }), type: "fail" });
    }
    return Object.keys(result.rank).length ? 1 : 0;
  }
  export async function getGardenJournalRank(name, apiKey, options = {}) {
    const res = await Zotero.HTTP.request("POST", "https://soil.magiczotero.top/v1/journal-labels/query", {
      ...options,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ items: [{ query: name }], include_paid: true }),
      responseType: "json"
    });
    if (res.status !== 200) throw Object.assign(new Error("Garden request failed"), { status: res.status });
    const result = res.response?.results?.[0];
    if (typeof result?.matched !== "boolean" || (result.matched && !Array.isArray(result.labels))) {
      throw new Error("Garden returned an invalid response.");
    }
    const labels = (result.matched ? result.labels : []).filter(label =>
      typeof label?.name === "string" && label.name.trim() && (typeof label.value === "string" || typeof label.value === "number"));
    if (result.matched && result.labels.length && !labels.length) throw new Error("Garden returned invalid labels.");
    const all = Object.fromEntries(labels.map(label => [label.name, label.value]));
    const metricYears = Object.fromEntries(labels.map(label => [label.name, label.metricYear ?? label.year]));
    return { data: { officialRank: { all, metricYears } } };
  }
  export function addColorNameTag() {
    let active = true;
    const unregisterNotify = registerNotify(["item"], async (event, type, ids, extraData) => {
      // Sync sets this flag on the annotations it downloads; tagging those would upload each of them again.
      if (event !== "add" || extraData?.skipAutoSync) {
        return;
      }
      await Zotero.Promise.delay(0);
      if (!active || !getPref(`function.addColorNameTag.enable`)) {
        return;
      }
      const configuredColors = getPref(`annotationColors`);
      for (const id of ids) {
        const item = Zotero.Items.get(id);
        if (!item || !item.isAnnotation() || !item.isEditable()) {
          continue;
        }
        const configuredName = findAnnotationColorName(configuredColors, item.annotationColor);
        if (!configuredName) {
          continue;
        }
        let name = configuredName;
        try {
          name = Zotero.getString(configuredName);
        } catch {}
        try {
          item.addTag(name);
          await item.saveTx();
        } catch (error) {
          ztoolkit.log("Could not tag an annotation with its colour name", error);
        }
      }
    });
    return () => {
      active = false;
      unregisterNotify();
    };
  }
  export function isEnabel(key) {
    return getPref(`function.${key}.enable`);
  }
  export function getCurrentUTCTime() {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, "0");
    const date = String(now.getUTCDate()).padStart(2, "0");
    const hours = String(now.getUTCHours()).padStart(2, "0");
    const minutes = String(now.getUTCMinutes()).padStart(2, "0");
    const seconds = String(now.getUTCSeconds()).padStart(2, "0");
    const utcTimeString = `${year}-${month}-${date} ${hours}:${minutes}:${seconds}`;
    return utcTimeString;
  }
  export function lineProgress(value, maxValue, color = "#62B6B7", opacity = "1", type = "1") {
    if (type == "1") {
      const [red, green, blue] = getRGB(color);
      const percent = value / maxValue * 100;
      const heightPct = 0.28;
      const span = ztoolkit.UI.createElement(document, "span", {
        styles: {
          position: "relative",
          height: "20px",
          width: "100%",
          margin: "auto 0",
          display: "inline-block",
          opacity
        },
        classList: ["progress"],
        subElementOptions: [{
          tag: "span",
          styles: {
            position: "absolute",
            left: "0",
            height: `${heightPct * 100}%`,
            top: `calc(50% - ${heightPct * 100}%/2)`,
            width: "100%",
            display: "inline-block",
            backgroundColor: `rgba(${red}, ${green}, ${blue}, .23)`,
            borderRadius: "1em"
          }
        }, {
          tag: "span",
          id: "progress",
          styles: {
            position: "absolute",
            left: "0",
            height: `${heightPct * 100}%`,
            top: `calc(50% - ${heightPct * 100}%/2)`,
            width: `${percent > 100 ? 100 : percent}%`,
            transition: "width 1s linear",
            display: "inline-block",
            backgroundColor: `rgba(${red}, ${green}, ${blue}, 1)`,
            borderRadius: "1em"
          }
        }]
      });
      return span;
    } else if (type == "2") {
      const [red, green, blue] = getRGB(color);
      const percent = value / maxValue * 100;
      const heightPct = 0.1;
      const radius = 3;
      const borderWidth = 2;
      const span = ztoolkit.UI.createElement(document, "span", {
        styles: {
          position: "relative",
          height: "20px",
          width: "100%",
          margin: "auto 0",
          display: "inline-block",
          opacity
        },
        classList: ["progress"],
        children: [{
          tag: "span",
          styles: {
            position: "absolute",
            left: "0",
            height: `${heightPct * 100}%`,
            top: `calc(50% - ${heightPct * 100}%/2)`,
            width: "100%",
            display: "inline-block",
            backgroundColor: color,
            borderRadius: "1em"
          }
        }, {
          tag: "span",
          id: "circle",
          styles: {
            position: "absolute",
            left: `calc(${percent > 100 ? 100 : percent}% - ${radius}px - ${borderWidth}px)`,
            width: `${radius * 2}px`,
            height: `${radius * 2}px`,
            top: `calc(50% - ${radius}px - ${borderWidth}px)`,
            display: "inline-block",
            backgroundColor: "var(--material-stripe)",
            borderRadius: "50%",
            border: `${borderWidth}px solid ${color}`
          }
        }]
      });
      return span;
    } else {
      return ztoolkit.UI.createElement(document, "span");
    }
  }
  export function getRGB(color) {
    let sColor = color.toLowerCase();
    const reg = /^#([0-9a-fA-f]{3}|[0-9a-fA-f]{6})$/;
    if (sColor && reg.test(sColor)) {
      if (sColor.length === 4) {
        let sColorNew = "#";
        for (let i = 1; i < 4; i += 1) {
          sColorNew += sColor.slice(i, i + 1).concat(sColor.slice(i, i + 1));
        }
        sColor = sColorNew;
      }
      const sColorChange: number[] = [];
      for (let i = 1; i < 7; i += 2) {
        sColorChange.push(parseInt("0x" + sColor.slice(i, i + 2)));
      }
      return sColorChange;
    }
    return sColor;
  }
  export function escapeExceptAllowedTags(text) {
    if (!text) {
      return "";
    }
    let escapedText = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const tagsToRestore = [/&lt;(b|i|sub|sup)&gt;(.*?)&lt;\/\1&gt;/g];
    tagsToRestore.forEach(regex => {
      escapedText = escapedText.replace(regex, (match, p1, p2) => `<${p1}>${p2}</${p1}>`);
    });
    return escapedText;
  }
  export function registerShortcut(value, callback, type = "prefKey") {
    const configured = String((type == "prefKey" ? getPref(`${value}`) : value) ?? "");
    // A plus sign with nothing after it is the key itself, as in "Ctrl + +".
    const shortcutString = configured.replace(/\s*\+\s?(?=.)/g, ",").toLowerCase().replace("ctrl", "control");
    // Clearing a shortcut in the settings turns it off. One without a key would fire whenever its modifiers are released.
    if (!new KeyModifier(shortcutString).key) {
      return () => {};
    }
    const keyboardCallback = async (ev, options) => {
      if (options.keyboard && options.keyboard.equals(shortcutString)) {
        ztoolkit.log(shortcutString);
        await callback(ev);
      }
    };
    ztoolkit.Keyboard.register(keyboardCallback);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      ztoolkit.Keyboard.unregister(keyboardCallback);
    };
  }
  export function listenShortcut(inputNode, callback) {
    inputNode.addEventListener("keydown", e => {
      e.preventDefault();
      e.stopPropagation();
      const shortcut: {control: boolean; meta: boolean; shift: boolean; alt: boolean; key?: string} = {
        control: e.ctrlKey,
        meta: e.metaKey,
        shift: e.shiftKey,
        alt: e.altKey
      };
      if (!["Shift", "Meta", "Ctrl", "Alt", "Control"].includes(e.key)) {
        shortcut.key = e.key.toUpperCase();
      }
      // The toolkit has no key to match for a modifier alone or the space bar.
      if (!shortcut.key?.trim()) {
        return;
      }
      const keys: string[] = [];
      if (shortcut.control) {
        keys.push("Ctrl");
      }
      if (shortcut.meta) {
        keys.push("Meta");
      }
      if (shortcut.shift) {
        keys.push("Shift");
      }
      if (shortcut.alt) {
        keys.push("Alt");
      }
      window.setTimeout(() => {
        inputNode.value = [...keys, ...[shortcut.key]].filter(Boolean).join(" + ");
        ztoolkit.log(keys, shortcut, inputNode.value);
        callback(inputNode.value);
      });
    });
  }
  export function getColoredTags(item) {
    return item.getTags().map(tag => {
      const colorPos = Zotero.Tags.getColor(item.libraryID, tag.tag);
      if (colorPos) {
        tag.color = colorPos.color;
        tag.position = colorPos.position;
        return tag;
      }
      return false;
    }).filter(Boolean);
  }
  export function isOnlyEmoji(str) {
    const re = new RegExp("\\p{Extended_Pictographic}|\\u200D|\\uFE0F", "gu");
    return !str.replace(re, "");
  }
  export function getDefaultPaperMatrixCoreFields() {
    const nameColors = JSON.parse(getPref(`annotationColors`));
    const coreFields: Array<{ name: string; condition: { attribute: string; operator: string; value: string } }> = [];
    for (const nc of nameColors) {
      coreFields.push({
        name: nc[0],
        condition: {
          attribute: "color",
          operator: "is",
          value: nc[1]
        }
      });
    }
    return coreFields;
  }
