/**
 * The status control: a small pill in a corner of the page, with a panel that
 * says where the data is and offers the one action that makes sense.
 * It lives in a shadow root attached to <html>, so page styles and scripts
 * that rewrite <body> leave it alone.
 */
import type { Api } from './main.ts';

// Written as joined strings so the built runtime is a single line, whatever line endings the host file uses.
const STYLE =
  ':host{all:initial;position:fixed;z-index:2147483000;font:500 12px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#14161a;--paper:#fbfaf7;--ink:#14161a;--line:#d9d5cc;--muted:#6b6a66;--ok:#1f8f6b;--warn:#c9821b;--bad:#c2412d}' +
  ':host([data-position$=right]){right:12px}:host([data-position$=left]){left:12px}' +
  ':host([data-position^=bottom]){bottom:12px}:host([data-position^=top]){top:12px}' +
  '@media(prefers-color-scheme:dark){:host{--paper:#1b1c1f;--ink:#ecebe6;--line:#3a3b40;--muted:#9c9a94;--ok:#4cc79d;--warn:#e8a33d;--bad:#f0705c;color:var(--ink)}}' +
  '*{box-sizing:border-box}' +
  'button{font:inherit;color:inherit;cursor:pointer}' +
  '.pill{display:flex;align-items:center;gap:7px;margin-left:auto;padding:6px 9px;background:var(--paper);border:1px solid var(--line);border-radius:3px;box-shadow:2px 2px 0 var(--line)}' +
  '.pill:focus-visible,.act:focus-visible{outline:2px solid var(--ink);outline-offset:2px}' +
  '.dot{width:8px;height:8px;border:1.5px solid var(--ink);background:var(--muted)}' +
  '[data-tone=ok] .dot{background:var(--ok)}[data-tone=warn] .dot{background:var(--warn)}[data-tone=bad] .dot{background:var(--bad)}' +
  '[data-busy] .dot{animation:b .9s steps(2) infinite}@keyframes b{50%{background:transparent}}' +
  '@media(prefers-reduced-motion:reduce){[data-busy] .dot{animation:none}}' +
  '.pill[data-compact] .label{display:none}.pill[data-compact]:hover .label,.pill[data-compact]:focus-visible .label{display:inline}' +
  '.panel{position:absolute;right:0;width:290px;max-width:calc(100vw - 24px);padding:12px;background:var(--paper);border:1px solid var(--ink);border-radius:3px;box-shadow:3px 3px 0 var(--ink)}' +
  ':host([data-position$=left]) .panel{right:auto;left:0}' +
  ':host([data-position^=bottom]) .panel{bottom:calc(100% + 8px)}:host([data-position^=top]) .panel{top:calc(100% + 8px)}' +
  '.name{font-weight:700;overflow-wrap:anywhere}.text{margin:6px 0 0;color:var(--muted)}.error{margin:8px 0 0;color:var(--bad)}' +
  '.row{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}' +
  '.act{padding:5px 8px;background:transparent;border:1px solid var(--ink);border-radius:2px}' +
  '.act.main{background:var(--ink);color:var(--paper)}' +
  '.item{margin-top:10px;padding-top:8px;border-top:1px dashed var(--line)}' +
  '.foot{margin-top:10px;font-size:10px;color:var(--muted)}';

type Child = Node | string | null | false;

function h(tag: string, attributes: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}

function button(label: string, action: () => unknown, main = false): HTMLElement {
  const element = h('button', { type: 'button', class: main ? 'act main' : 'act' }, label);
  element.addEventListener('click', () => {
    // Failures are shown in the panel through the API's `error`.
    void Promise.resolve()
      .then(action)
      .catch(() => undefined);
  });
  return element;
}

/** Attach the control and return a function that redraws it. */
export function mountUi(api: Api, position: string): () => void {
  const host = document.createElement('filekept-status');
  host.setAttribute('data-position', position);
  const root = host.attachShadow({ mode: 'open' });
  const dot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const label = h('span', { class: 'label', 'aria-live': 'polite' });
  const pill = h('button', { type: 'button', class: 'pill', 'aria-expanded': 'false' }, dot, label);
  const panel = h('div', { class: 'panel', role: 'dialog', 'aria-label': 'Where this page keeps its data', hidden: '' });
  root.append(h('style', {}, STYLE), panel, pill);

  let open = false;
  const toggle = (next: boolean): void => {
    open = next;
    panel.hidden = !open;
    pill.setAttribute('aria-expanded', String(open));
    draw();
  };

  const draw = (): void => {
    if (!host.isConnected) document.documentElement.append(host);
    const { state, dirty, saving, fileName, error, conflicts, localKeys } = api;
    const file = fileName || 'this file';
    let tone = 'idle';
    let text = 'Not linked to file';
    if (state === 'error') [tone, text] = ['bad', 'Cannot save'];
    else if (state === 'linked') [tone, text] = ['ok', saving || dirty ? 'Saving' : 'Saved in file'];
    else if (state === 'needs-permission') [tone, text] = ['warn', 'Resume saving'];
    else if (state === 'browser-only') [tone, text] = dirty ? ['warn', 'In this browser only'] : ['idle', 'In this browser only'];
    else if (dirty) [tone, text] = ['warn', 'Save into this file'];
    if (error !== null && state !== 'error') tone = 'bad';
    if (conflicts.length > 0) text += ` (${conflicts.length} to review)`;
    label.textContent = text;
    pill.setAttribute('data-tone', tone);
    pill.toggleAttribute('data-busy', saving);
    pill.toggleAttribute('data-compact', !open && !dirty && error === null && conflicts.length === 0 && state !== 'needs-permission');
    pill.title = text;
    if (!open) return;

    const lines: Child[] = [h('div', { class: 'name' }, file)];
    const say = (words: string): void => void lines.push(h('p', { class: 'text' }, words));
    const actions: Child[] = [];
    if (state === 'linked') {
      say(dirty ? 'Changes are being written into this file.' : 'Everything is saved inside this file. Move it, copy it or send it: the data goes with it.');
      if (dirty) actions.push(button('Save now', () => api.save(), true));
      actions.push(button('Download a copy', () => api.download()), button('Unlink', () => api.unlink()));
    } else if (state === 'needs-permission') {
      say('The browser needs your permission again to write into this file.');
      actions.push(button('Resume saving', () => api.link(), true), button('Download a copy', () => api.download()));
    } else if (state === 'unlinked') {
      say('Changes are kept in this browser for now. Choose this file once and they are saved inside it from then on.');
      actions.push(button(`Choose ${file}`, () => api.link(), true), button('Download a copy', () => api.download()));
    } else if (state === 'browser-only') {
      say(
        typeof window.showOpenFilePicker === 'function'
          ? 'This page comes from a website, so it cannot save into a file on your disk. Changes are kept in this browser; download a copy and open that copy to keep them in a file.'
          : 'This browser cannot write into files. Changes are kept in this browser; download an updated copy to carry them in the file.',
      );
      actions.push(button('Download updated file', () => api.download(), true));
    }
    if (error !== null) lines.push(h('p', { class: 'error', role: 'alert' }, error));
    lines.push(h('div', { class: 'row' }, ...actions));
    for (const conflict of conflicts) {
      lines.push(
        h(
          'div',
          { class: 'item' },
          h('div', {}, `"${conflict.key}" was also changed somewhere else.`),
          h('div', { class: 'row' }, button('Keep mine', () => api.resolve(conflict.key, 'mine')), button('Use the other', () => api.resolve(conflict.key, 'theirs'))),
        ),
      );
    }
    if (localKeys.length > 0) {
      lines.push(h('div', { class: 'item' }, h('div', {}, 'Kept on this device only, never in the file:'), h('p', { class: 'text' }, localKeys.join(', '))));
    }
    lines.push(h('div', { class: 'foot' }, `filekept ${api.version}`));
    panel.replaceChildren(...lines.filter((line): line is Node => line instanceof Node));
  };

  pill.addEventListener('click', () => {
    if (api.state === 'needs-permission' && !open) void api.link().catch(() => toggle(true));
    else toggle(!open);
  });
  root.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape' && open) {
      toggle(false);
      pill.focus();
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (open && !event.composedPath().includes(host)) toggle(false);
  });

  // Dropping the page's file on the control links it without a picker.
  host.addEventListener('dragover', (event) => event.preventDefault());
  host.addEventListener('drop', (event) => {
    event.preventDefault();
    const item = event.dataTransfer?.items[0];
    if (item === undefined || item.getAsFileSystemHandle === undefined) return;
    void item
      .getAsFileSystemHandle()
      .then((handle) => (handle instanceof FileSystemFileHandle ? api.link(handle) : undefined))
      .catch(() => toggle(true));
  });

  // Ctrl+S or Cmd+S does what the person means, unless the page handles it itself.
  window.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 's' || event.defaultPrevented) return;
    event.preventDefault();
    const { state } = api;
    const act = state === 'linked' ? api.save() : state === 'browser-only' ? api.download() : state === 'error' ? Promise.resolve() : api.link();
    void act.catch(() => toggle(true));
  });

  draw();
  return draw;
}
