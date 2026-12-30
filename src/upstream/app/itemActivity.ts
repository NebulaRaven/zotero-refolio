import { getCurrentUTCTime,isEnabel } from "../utils/base.ts";
  export async function handleItemActivity(event, type, ids, extraData) {
    if (type !== "tab" || !isEnabel("updateItemDateModified")) {
      return;
    }
    const itemID = getNotifiedTabItemID(event, ids, extraData);
    if (!itemID) {
      return;
    }
    const item = Zotero.Items.get(itemID);
    if (!item || !item.isEditable()) {
      return;
    }
    const timestamp = getCurrentUTCTime();
    const itemsToSave = item.topLevelItem === item ? [item] : [item, item.topLevelItem];
    for (const itemToSave of itemsToSave) {
      itemToSave.dateModified = timestamp;
      await itemToSave.saveTx({
        skipDateModifiedUpdate: true
      });
    }
  }
  /** The item of a tab the user opened or selected; restoring a session and unloading unused tabs add tabs that stay unloaded. */
  export function getNotifiedTabItemID(event, ids, extraData) {
    const tab = extraData?.[ids[0]];
    if (event === "close" || tab?.type?.endsWith("-unloaded")) {
      return;
    }
    return tab?.itemID ?? tab?.data?.itemID ?? Zotero.Reader.getByTabID(ids[0])?._item?.id;
  }

