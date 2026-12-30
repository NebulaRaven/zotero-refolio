  export class ItemBoxPatchRegistry {
    declare onCleanupError: (error: unknown) => void;
    declare cleanups: Map<any, any>;

    constructor(onCleanupError: (error: unknown) => void = () => {}) {
      this.onCleanupError = onCleanupError;
      this.cleanups = new Map();
    }
    has(itemBox) {
      return this.cleanups.has(itemBox);
    }
    add(itemBox, cleanup) {
      this.cleanups.set(itemBox, cleanup);
    }
    pruneDisconnected() {
      for (const itemBox of this.cleanups.keys()) {
        let connected = false;
        try {
          connected = itemBox.isConnected;
        } catch {}
        if (!connected) {
          this.release(itemBox);
        }
      }
    }
    clear() {
      for (const itemBox of this.cleanups.keys()) {
        this.release(itemBox);
      }
    }
    release(itemBox) {
      const cleanup = this.cleanups.get(itemBox);
      if (!this.cleanups.delete(itemBox)) {
        return;
      }
      try {
        cleanup();
      } catch (error) {
        this.onCleanupError(error);
      }
    }
  };

