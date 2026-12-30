  export function installItemTreeRenderPatch(prototype, patches, isEnabled, onError: (error: unknown) => void = () => {}) {
    const originalRenderCell = prototype._renderCell;
    const patchedRenderCell = function (this: _ZoteroTypes.ItemTree, index, data, column, isFirstColumn) {
      // Zotero gives a plugin's renderCell neither the tree nor the row, so the plugin's own columns carry the row's item and selection.
      const cell = originalRenderCell.call(this, index, data, column?.pluginID === "stylepersonal" && isEnabled()
        ? { ...column, item: this.getRow(index)?.ref, selected: this.selection.isSelected(index) } : column, isFirstColumn);
      const patch = patches.find(({
        key
      }) => key === column?.dataKey);
      if (!patch) {
        return cell;
      }
      try {
        if (!isEnabled()) {
          return cell;
        }
        return patch.renderCell(cell, index, this.getRow?.(index)?.ref, this.selection.isSelected(index));
      } catch (error) {
        try {
          onError(error);
        } catch {}
        return cell;
      }
    };
    prototype._renderCell = patchedRenderCell;
    let installed = true;
    return () => {
      if (!installed) {
        return;
      }
      installed = false;
      if (prototype._renderCell === patchedRenderCell) {
        prototype._renderCell = originalRenderCell;
      }
    };
  }

