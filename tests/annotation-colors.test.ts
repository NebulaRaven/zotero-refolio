import { testGetString } from './localization.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { script } from './source.mts';
import { domFixture } from './dom-fixture.ts';

test('importing colours with no text on the clipboard reports unreadable JSON instead of throwing', async () => {
  const listeners = new Map<string, () => void>(), alerts: string[] = [];
  const element = (selector = '') => ({ style: {}, innerHTML: '', querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (type: string, listener: () => void) => { listeners.set(`${selector} ${type}`, listener); } });
  let load = () => {};
  const dialog = { window: { document: { head: element(), querySelector: element } } };
  const context: vm.Context = {
    getPref: () => '[]', setPref() {}, getString: testGetString, getElements: (nodes: Iterable<unknown>) => [...nodes], modifyAnnotationColors() {},
    ztoolkit: { log() {}, UI: { appendElement: () => element() }, Dialog: class { setDialogData(data: { loadCallback: () => void }) { load = data.loadCallback; return this; } addCell() { return this; } open() { return dialog; } } },
    // Zotero.Utilities.Internal.getClipboard() returns null when the clipboard holds no text.
    Zotero: { Utilities: { Internal: { getClipboard: () => null } } },
    window: { alert: (message: string) => alerts.push(message), prompt: assert.fail, setTimeout() {} }
  };
  vm.runInNewContext(await script(new URL('../src/app/annotationColors.ts', import.meta.url)), context);
  await context.editAnnotationColors();
  load();
  listeners.get('#import-colors click')!();
  assert.deepEqual(alerts, [testGetString('prefs-colors-invalid-json', { args: { content: '' } })]);
});

type Group = [string, string[][]];

/** The colour window over a small DOM built from the same element descriptions the toolkit receives. */
async function colorWindow(prefs: { annotationColors: string[][]; annotationColorsGroups: Group[] }) {
  class Node extends domFixture().Element {
    declare children: Node[];
    innerText = '';
    set innerHTML(_html: string) { this.replaceChildren(); }
    get nextSibling() { return this.nextElementSibling; }
    get previousElementSibling() { const list = this.parentElement!.children; return list[list.indexOf(this) - 1]; }
    before(node: Node) { this.parentElement!.insertBefore(node, this); }
    matches(selector: string) {
      return selector.match(/[.#]?[\w-]+/g)!.every(part => part.startsWith('.') ? this.classList.contains(part.slice(1))
        : part.startsWith('#') ? this.attributes.get('id') === part.slice(1) : this.tagName === part);
    }
    listen(type: string) { this.fire(type, { currentTarget: this, stopPropagation() {} }); }
  }
  const build = (props: any): Node => {
    const node = new Node(props.tag);
    if (props.id) node.setAttribute('id', props.id);
    node.classList.add(...props.classList ?? []);
    Object.assign(node.style, props.styles);
    for (const [key, value] of Object.entries(props.attributes ?? {})) node.setAttribute(key, String(value));
    for (const { type, listener } of props.listeners ?? []) node.addEventListener(type, listener);
    node.append(...(props.children ?? []).map(build));
    return Object.assign(node, props.properties);
  };
  const stored: Record<string, unknown> = { ...prefs, annotationColors: JSON.stringify(prefs.annotationColors), annotationColorsGroups: JSON.stringify(prefs.annotationColorsGroups), annotationColorNameDirection: 'horizontal' };
  let root!: Node, load = () => {};
  const context: vm.Context = {
    getPref: (key: string) => stored[key], setPref: (key: string, value: unknown) => { stored[key] = value; }, getString: testGetString,
    getElements: (nodes: Iterable<unknown>) => [...nodes], modifyAnnotationColors() {},
    ztoolkit: { log() {}, UI: { appendElement: (props: object, parent: Node) => parent.appendChild(build(props)) },
      // Zotero 11 has loaded the blank page before open() returns, so the only signal is the toolkit's own callback.
      Dialog: class { setDialogData(data: { loadCallback: () => void }) { load = data.loadCallback; return this; }
        addCell(_row: number, _column: number, props: object) { root = build({ tag: 'window', children: [{ tag: 'div', id: 'head' }, props] }); return this; }
        open() { return { window: { document: Object.assign(root, { head: root.children[0] }) } }; } } },
    window: { setTimeout() {} }
  };
  vm.runInNewContext(await script(new URL('../src/app/annotationColors.ts', import.meta.url)), context);
  const all = (selector: string) => root.querySelectorAll(selector) as Node[];
  const groupItems = () => (root.querySelector('#groups-container') as Node).children;
  const view = {
    async open() { await context.editAnnotationColors(); load(); },
    get colors() { return JSON.parse(stored.annotationColors as string); },
    get groups(): Group[] { return JSON.parse(stored.annotationColorsGroups as string); },
    get selected() { return groupItems().findIndex(item => item.classList.contains('selected')); },
    get shown() { return (root.querySelector('#colors-container') as Node).children.filter(item => item.style.display === 'flex').map(item => (item.querySelector('input.name') as Node).value); },
    selectGroup: (index: number) => groupItems()[index].listen('click'),
    deleteGroup: (index: number) => (groupItems()[index].querySelectorAll('#more') as Node[])[1].listen('click'),
    click: (id: string) => all(`#${id}`)[0].listen('click'),
    rename(index: number, name: string) {
      const input = (root.querySelector('#colors-container') as Node).children.filter(item => item.style.display === 'flex')[index].querySelector('input.name') as Node;
      input.value = name;
      input.listen('keyup');
    }
  };
  await view.open();
  return view;
}

const warm: Group = ['Warm', [['Key', '#ff0000'], ['Note', '#ffaa00']]], cold: Group = ['Cold', [['Method', '#0000ff']]];

test('opening the colour window writes nothing, even when no group holds the colours in use', async () => {
  const colors = [['Own', '#123456']];
  const view = await colorWindow({ annotationColors: colors, annotationColorsGroups: [warm] });
  assert.deepEqual(view.colors, colors);
  assert.deepEqual(view.groups, [warm]);
  assert.equal(view.selected, -1);
});

test('deleting the group in use switches to the first group left and keeps the colours when none is', async () => {
  const view = await colorWindow({ annotationColors: cold[1], annotationColorsGroups: [warm, cold] });
  assert.equal(view.selected, 1);
  view.deleteGroup(1);
  assert.deepEqual([view.colors, view.groups, view.selected, view.shown], [warm[1], [warm], 0, ['Key', 'Note']]);
  view.deleteGroup(0);
  assert.deepEqual([view.colors, view.groups, view.selected], [warm[1], [], -1]);
  await view.open();
  assert.deepEqual(view.colors, warm[1]);
});

test('the only group can be selected, and a new colour without a selected group starts one', async () => {
  const view = await colorWindow({ annotationColors: [], annotationColorsGroups: [warm] });
  view.selectGroup(0);
  assert.deepEqual([view.colors, view.selected], [warm[1], 0]);
  const other = await colorWindow({ annotationColors: [['Own', '#123456']], annotationColorsGroups: [warm] });
  other.click('new-color');
  assert.equal(other.selected, 1);
  assert.deepEqual(other.groups[1][1], other.colors);
  assert.deepEqual(other.shown, ['Own', testGetString('prefs-color-example')]);
});

test('returning to an edited group brings back the edited colours, also between equal groups', async () => {
  const view = await colorWindow({ annotationColors: warm[1], annotationColorsGroups: [warm, cold, cold] });
  view.rename(0, 'Claim');
  assert.deepEqual(view.colors[0], ['Claim', '#ff0000']);
  view.selectGroup(2);
  assert.equal(view.selected, 2);
  view.deleteGroup(1);
  assert.equal(view.selected, 1);
  view.rename(0, 'Data');
  assert.deepEqual(view.groups[1], ['Cold', [['Data', '#0000ff']]]);
  view.selectGroup(0);
  assert.deepEqual(view.colors, [['Claim', '#ff0000'], ['Note', '#ffaa00']]);
});
