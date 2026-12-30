  /** Timers for work that belongs to no window. Those of a window never fire once the user closes it. */
  export function getTimers() {
    return ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  }
