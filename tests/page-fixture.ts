import { domFixture } from './dom-fixture.ts';

/** Element options the plugin hands to ztoolkit.UI and buildMenuPopup. */
export interface RenderedProps { tag?: string; id?: string; classList?: string[]; styles?: Record<string, string>;
  attributes?: Record<string, unknown>; properties?: Record<string, unknown>; children?: RenderedProps[];
  listeners?: Array<{ type: string; listener(event?: object): unknown }> }

/** The DOM fixture with ids, descendant selectors and the parts of ztoolkit.UI that build elements. */
export function pageFixture() {
  const { document, Element } = domFixture();
  const page = new Element('body');
  type Node = InstanceType<typeof Element> & { id?: string };
  const simple = (node: Node, selector: string) => [...selector.matchAll(/([#.[]?)([\w-]+)(?:=(\w+)\])?/g)].every(([, kind, name, value]) =>
    kind === '#' ? node.id === name : kind === '.' ? node.className.split(' ').includes(name) : kind === '[' ? node.getAttribute(name) === value : node.tagName === name);
  const classes = Object.getOwnPropertyDescriptor(Element.prototype, 'classList')!.get!;
  Object.defineProperties(Element.prototype, {
    isConnected: { get(this: Node) { return page.contains(this); } },
    classList: { get(this: Node) { const list = classes.call(this); return { ...list, toggle: (name: string, on = !list.contains(name)) => list[on ? 'add' : 'remove'](name) }; } },
    matches: { value(this: Node, selector: string) {
      const parts = selector.split(' '); if (!simple(this, parts.pop()!)) return false;
      for (let node = this.parentElement; parts.length && node; node = node.parentElement) if (simple(node, parts.at(-1)!)) parts.pop();
      return !parts.length;
    } }
  });
  const create = (options: RenderedProps): Node => {
    const node: Node = new Element(options.tag);
    if (options.id) node.id = options.id;
    node.className = (options.classList ?? []).join(' ');
    Object.assign(node.style, options.styles); Object.assign(node, options.properties);
    for (const [key, value] of Object.entries(options.attributes ?? {})) if (value !== undefined) node.setAttribute(key, String(value));
    for (const { type, listener } of options.listeners ?? []) node.addEventListener(type, listener);
    node.append(...(options.children ?? []).map(create)); return node;
  };
  Object.assign(document, { documentElement: page, querySelector: page.querySelector.bind(page) });
  const observers = new Set<() => void>();
  document.defaultView.MutationObserver = class { callback: () => void; constructor(callback: () => void) { this.callback = callback; }
    observe() { observers.add(this.callback); } disconnect() { observers.delete(this.callback); } };
  const UI = { createElement: (_doc: object, tag: string, options: object) => create({ ...options, tag }),
    appendElement: (options: RenderedProps, parent: Node) => parent.appendChild(create(options)),
    insertElementBefore: (options: RenderedProps, before: Node) => before.parentElement!.insertBefore(create(options), before) };
  return { document, page, UI, create, mutate: () => observers.forEach(callback => callback()) };
}
