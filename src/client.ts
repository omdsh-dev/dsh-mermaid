import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { css } from './styles.js';
import { sanitizeSvg, themeConfig } from './theme.js';

export const inject = ['slots'];

type View = 'code' | 'diagram';
type DiagramStatus = 'idle' | 'loading' | 'ok' | 'error';
type DiagramError = null | { readonly kind: 'limit' } | { readonly kind: 'render'; readonly detail: string };
type IconName = 'code' | 'diagram' | 'copy' | 'copied';

export interface MermaidRuntime {
  initialize(config: ReturnType<typeof themeConfig>): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

export interface MermaidFenceProps {
  readonly lang: string;
  readonly code: string;
  readonly streaming: boolean;
  readonly meta?: string | undefined;
  readonly children?: ReactNode;
}

interface SlotsService {
  inject(name: 'conversation.chat.markdown.fence', callback: () => () => void): () => void;
  register(
    options: {
      name: 'conversation.chat.markdown.fence';
      key: 'mermaid' | 'mermaidjs' | 'mmd';
      id: string;
    },
    component: ComponentType<MermaidFenceProps>,
  ): () => void;
}

export interface ClientContext {
  effect(callback: () => (() => void) | undefined, label?: string): unknown;
  slots?: SlotsService | undefined;
}

interface BlockState {
  code: Element;
  pre: HTMLPreElement;
  wrapper: HTMLDivElement;
  controls: HTMLDivElement;
  pane: HTMLDivElement;
  error: HTMLDivElement;
  status: HTMLDivElement;
  buttons: Partial<Record<View, HTMLButtonElement>>;
  copy: HTMLButtonElement;
  copyTimer: number | null;
  /** Observed elements (pre or wrapper) currently near the viewport. */
  near: Set<Element>;
  unobserveViewport: (() => void)[];
  cancelQueued: (() => void) | null;
  timer: number | null;
  generation: number;
  source: string | null;
  revision: number;
  view: View;
  userChoice: View | null;
  host: HTMLElement;
  banners: Element[];
  surfaces: HTMLElement[];
}

interface MermaidController {
  readonly document: Document;
  chinese(): boolean;
  themeRev(): number;
  isDisposed(): boolean;
  setTimer(handler: () => void, ms: number): number;
  clearTimer(id: number): void;
  observeViewport(target: Element, onChange: (intersecting: boolean) => void): () => void;
  subscribeEnv(listener: () => void): () => void;
  enqueue(job: () => Promise<void>): () => void;
  renderSvg(source: string, isCurrent: () => boolean): Promise<Element | null>;
  dispose(): void;
}

class DiagramLimitError extends Error {
  constructor(chinese: boolean) {
    super(chinese ? '图表超过 50,000 字符或 2,000 行限制' : 'Diagram exceeds 50,000 characters or 2,000 lines');
  }
}

const FENCE_SLOT = 'conversation.chat.markdown.fence';
const FENCE_LAYER_ID = '@shellraining/dsh-mermaid/fence/mermaid';
const FENCE_KEYS = ['mermaid', 'mermaidjs', 'mmd'] as const;

const TYPES = new Set([
  'flowchart', 'graph', 'sequenceDiagram', 'classDiagram', 'stateDiagram', 'stateDiagram-v2',
  'erDiagram', 'gantt', 'pie', 'journey', 'timeline', 'mindmap', 'gitGraph', 'quadrantChart',
  'requirementDiagram', 'C4Context', 'C4Container', 'C4Component', 'C4Dynamic', 'C4Deployment',
  'block-beta', 'packet', 'packet-beta', 'architecture', 'architecture-beta',
  'sankey', 'sankey-beta', 'xychart', 'xychart-beta',
  'kanban', 'zenuml', 'radar-beta', 'treemap', 'treemap-beta',
]);

/**
 * Strip leading BOM, blank lines, YAML frontmatter (`---...---`), and Mermaid
 * `%%...` comments / `%%{...}%%` directives before inspecting the diagram keyword.
 */
function stripMermaidPrologue(source: string): string {
  let rest = source.replace(/^\uFEFF/, '').replace(/^(?:[ \t]*\r?\n)+/, '');
  if (/^---[ \t]*\r?\n/.test(rest)) {
    const end = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(rest);
    if (end !== null) {
      rest = rest.slice(end.index + end[0].length);
    }
  }
  while (true) {
    const trimmed = rest.replace(/^[ \t\r\n]+/, '');
    if (trimmed.startsWith('%%{')) {
      const close = trimmed.indexOf('}%%');
      if (close === -1) return '';
      rest = trimmed.slice(close + 3);
      continue;
    }
    if (trimmed.startsWith('%%')) {
      const newline = trimmed.indexOf('\n');
      if (newline === -1) return '';
      rest = trimmed.slice(newline + 1);
      continue;
    }
    return trimmed;
  }
}

const FALLBACK_DOCUMENT = '[data-detail-document], [data-document-markdown], [data-plan-preview]';
const FALLBACK_CODE = `:is(${FALLBACK_DOCUMENT}) pre code`;
const MERMAID_LANG = /^(?:mermaid|mermaidjs|mmd)$/i;

/**
 * Fallback detector strictly scoped to non-chat Markdown preview surfaces
 * (`[data-detail-document]`, `[data-document-markdown]`, `[data-plan-preview]`)
 * that have no `MarkdownDelegateProvider`. Chat flow blocks use the official
 * fence slot and are never guessed from first words.
 */
export function isMermaid(code: Element): boolean {
  if (!code.closest(FALLBACK_DOCUMENT) || code.closest('[data-chat-flow]')) return false;
  const pre = code.closest('pre');
  if (!pre || pre.classList.contains('shiki') || code.closest('[data-dsh-mmd-owned]')) return false;
  const languages = [...code.classList].filter(name => name.startsWith('language-'));
  if (languages.length > 0) return languages.some(name => MERMAID_LANG.test(name.slice('language-'.length)));
  const block = pre.closest('.md-code-block');
  if (block && block.querySelectorAll('pre').length === 1) {
    const infostring = block.querySelector('[data-code-block-banner] > [data-text-interaction-exclude]');
    if (infostring) {
      const label = infostring.textContent?.trim() ?? '';
      if (MERMAID_LANG.test(label)) return true;
      if (label !== '') return false;
    } else {
      const toolbarLang = block.querySelector('[data-code-block-banner] span')?.textContent?.trim() ?? '';
      if (/^[a-z0-9_+#.-]+$/.test(toolbarLang) && !MERMAID_LANG.test(toolbarLang)) return false;
    }
  }
  const body = stripMermaidPrologue(code.textContent ?? '');
  return TYPES.has(body.match(/^([\w-]+)/)?.[1] ?? '');
}

const ICONS: Record<IconName, string> = {
  code: '<path d="m8 5-7 7 7 7m8-14 7 7-7 7m-3-18-2 22"/>',
  diagram: '<rect x="8" y="2" width="8" height="5" rx="1"/><rect x="1" y="17" width="8" height="5" rx="1"/><rect x="15" y="17" width="8" height="5" rx="1"/><path d="M12 7v5M5 17v-5h14v5"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="1"/><path d="M16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4"/>',
  copied: '<path d="M20 6 9 17l-5-5"/>',
};

const iconHtml = (paths: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

function renderIcon(kind: IconName): ReactNode {
  const base = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  };
  switch (kind) {
    case 'code':
      return createElement('svg', base, createElement('path', { d: 'm8 5-7 7 7 7m8-14 7 7-7 7m-3-18-2 22' }));
    case 'diagram':
      return createElement(
        'svg',
        base,
        createElement('rect', { x: 8, y: 2, width: 8, height: 5, rx: 1 }),
        createElement('rect', { x: 1, y: 17, width: 8, height: 5, rx: 1 }),
        createElement('rect', { x: 15, y: 17, width: 8, height: 5, rx: 1 }),
        createElement('path', { d: 'M12 7v5M5 17v-5h14v5' }),
      );
    case 'copy':
      return createElement(
        'svg',
        base,
        createElement('rect', { x: 8, y: 8, width: 13, height: 13, rx: 1 }),
        createElement('path', { d: 'M16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4' }),
      );
    case 'copied':
      return createElement('svg', base, createElement('path', { d: 'M20 6 9 17l-5-5' }));
  }
}

// Start rendering shortly before a block scrolls in. scrollMargin extends the
// clip of the conversation scroller; rootMargin only extends the page viewport.
const NEAR = '300px 0px';
const COPIED_MS = 1000;
const CACHE_LIMIT = 32;
const LOADING_TEXTS = ['正在绘制图表…', 'Rendering diagram…'] as const;
const LIMIT_TEXTS = ['图表超过 50,000 字符或 2,000 行限制', 'Diagram exceeds 50,000 characters or 2,000 lines'] as const;
const ERROR_PREFIXES = ['图表未能渲染，已保留源码：', 'Could not render diagram; source preserved: '] as const;

let unique = 0;
let runtime: Promise<MermaidRuntime> | null = null;

function loadRuntime(): Promise<MermaidRuntime> {
  return runtime ??= import('mermaid').then(m => m.default).catch((error: unknown) => {
    runtime = null;
    throw error;
  });
}

async function copyText(document: Document, text: string): Promise<boolean> {
  const window = document.defaultView;
  if (!window) return false;
  if (window.navigator.clipboard && window.isSecureContext) {
    try {
      await window.navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* Electron may deny the async API without focus; fall back. */
    }
  }
  const active = document.activeElement;
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.dataset.dshMmdOwned = '';
  area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.append(area);
  try {
    area.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    if (active instanceof window.HTMLElement) active.focus({ preventScroll: true });
  }
}

const viewLabel = (zh: boolean, mode: View): string =>
  zh ? (mode === 'code' ? '代码' : '图形') : (mode === 'code' ? 'Code' : 'Diagram');

const copyActionLabel = (zh: boolean, copied: boolean): string =>
  zh ? (copied ? '已复制' : '复制源代码') : (copied ? 'Copied' : 'Copy source');

const loadingLabel = (zh: boolean): string =>
  zh ? '正在绘制图表…' : 'Rendering diagram…';

const formatError = (zh: boolean, error: DiagramError): string => {
  if (error === null) return '';
  const prefix = zh ? '图表未能渲染，已保留源码：' : 'Could not render diagram; source preserved: ';
  const detail = error.kind === 'limit'
    ? (zh ? '图表超过 50,000 字符或 2,000 行限制' : 'Diagram exceeds 50,000 characters or 2,000 lines')
    : error.detail;
  return prefix + detail;
};

function MermaidFenceCard({ code, controller }: {
  readonly code: string;
  readonly controller: MermaidController;
}): ReactNode {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const renderedRef = useRef<{ code: string; revision: number } | null>(null);
  const userChoiceRef = useRef<View | null>(null);

  const [near, setNear] = useState(false);
  const [view, setView] = useState<View>('code');
  const [status, setStatus] = useState<DiagramStatus>('idle');
  const [error, setError] = useState<DiagramError>(null);
  const [copied, setCopied] = useState(false);
  const [envTick, setEnvTick] = useState(0);
  const [retryTick, setRetryTick] = useState(0);

  const zh = controller.chinese();
  const themeRevision = controller.themeRev();

  useEffect(() => {
    const unsubscribe = controller.subscribeEnv(() => {
      setEnvTick(n => n + 1);
    });
    return () => {
      unsubscribe();
      if (copyTimerRef.current !== null) {
        controller.clearTimer(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [controller]);

  useEffect(() => {
    const stage = stageRef.current;
    if (stage === null) return;
    const svg = stage.querySelector('svg');
    if (svg?.getAttribute('aria-label')?.startsWith('Mermaid ') === true) {
      svg.setAttribute('aria-label', `Mermaid ${viewLabel(zh, 'diagram')}`);
    }
    if ((LOADING_TEXTS as readonly string[]).includes(stage.textContent ?? '')) {
      stage.textContent = loadingLabel(zh);
    }
  }, [envTick, zh]);

  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    return controller.observeViewport(card, setNear);
  }, [controller]);

  useEffect(() => {
    const stage = stageRef.current;
    if (renderedRef.current !== null && renderedRef.current.code !== code) {
      stage?.replaceChildren();
      renderedRef.current = null;
      setError(null);
      if (userChoiceRef.current === null) setView('code');
    }
    if (code.trim() === '') {
      setStatus('idle');
      setError(null);
      return;
    }
    if (renderedRef.current?.code === code && renderedRef.current.revision === themeRevision && stage?.querySelector('svg') != null) {
      return;
    }
    if (!near && userChoiceRef.current !== 'diagram') return;

    let cancelled = false;
    setStatus('loading');
    const cancelQueue = controller.enqueue(async () => {
      if (cancelled || controller.isDisposed()) return;
      try {
        const svg = await controller.renderSvg(code, () => !cancelled && themeRevision === controller.themeRev());
        if (svg === null || cancelled || stageRef.current === null) return;
        stageRef.current.replaceChildren(svg);
        renderedRef.current = { code, revision: themeRevision };
        setError(null);
        setStatus('ok');
        setView(userChoiceRef.current ?? 'diagram');
      } catch (err: unknown) {
        if (cancelled || controller.isDisposed()) return;
        stageRef.current?.replaceChildren();
        renderedRef.current = null;
        setError(err instanceof DiagramLimitError
          ? { kind: 'limit' }
          : { kind: 'render', detail: String(err instanceof Error ? err.message : err).slice(0, 1000) });
        setStatus('error');
        setView('code');
      }
    });
    return () => {
      cancelled = true;
      cancelQueue();
    };
  }, [code, controller, near, retryTick, themeRevision]);

  const selectCode = useCallback(() => {
    userChoiceRef.current = 'code';
    setView('code');
  }, []);

  const selectDiagram = useCallback(() => {
    userChoiceRef.current = 'diagram';
    setView('diagram');
    const stage = stageRef.current;
    if (stage !== null && stage.querySelector('svg') === null) {
      stage.textContent = loadingLabel(controller.chinese());
      setRetryTick(n => n + 1);
    }
  }, [controller]);

  const handleCopy = useCallback(() => {
    void copyText(controller.document, code).then((ok) => {
      if (!ok || controller.isDisposed()) return;
      if (copyTimerRef.current !== null) controller.clearTimer(copyTimerRef.current);
      setCopied(true);
      copyTimerRef.current = controller.setTimer(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, COPIED_MS);
    });
  }, [code, controller]);

  const codeTitle = viewLabel(zh, 'code');
  const diagramTitle = viewLabel(zh, 'diagram');
  const copyTitle = copyActionLabel(zh, copied);
  const errorText = formatError(zh, error);
  const statusText = status === 'loading' ? loadingLabel(zh) : errorText;

  return createElement(
    'div',
    {
      ref: cardRef,
      className: 'dsh-mmd-card',
      'data-dsh-mmd-host': '',
      'data-dsh-mmd-owned': '',
      'data-dsh-mmd-view': view,
    },
    createElement(
      'div',
      {
        className: 'dsh-mmd-controls dsh-mmd-bar',
        role: 'group',
        'aria-label': zh ? 'Mermaid 图表操作' : 'Mermaid diagram actions',
        'data-dsh-mmd-owned': '',
        'data-text-interaction-exclude': '',
      },
      createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-mmd-button',
          title: codeTitle,
          'aria-label': codeTitle,
          'aria-pressed': view === 'code',
          onClick: selectCode,
        },
        renderIcon('code'),
      ),
      createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-mmd-button',
          title: diagramTitle,
          'aria-label': diagramTitle,
          'aria-pressed': view === 'diagram',
          onClick: selectDiagram,
        },
        renderIcon('diagram'),
      ),
      createElement('span', { className: 'dsh-mmd-divider', 'aria-hidden': 'true' }),
      createElement(
        'button',
        {
          type: 'button',
          className: 'dsh-mmd-button',
          title: copyTitle,
          'aria-label': copyTitle,
          onClick: handleCopy,
        },
        renderIcon(copied ? 'copied' : 'copy'),
      ),
    ),
    createElement(
      'div',
      {
        className: 'dsh-mmd',
        'data-view': view,
        'data-state': status,
        hidden: view === 'code' && errorText === '',
      },
      createElement('div', {
        ref: stageRef,
        className: 'dsh-mmd-pane dsh-mmd-stage',
        hidden: view === 'code',
        'data-text-interaction-exclude': '',
      }),
      createElement(
        'div',
        {
          className: 'dsh-mmd-error',
          hidden: errorText === '',
          'data-text-interaction-exclude': '',
        },
        errorText,
      ),
      createElement(
        'div',
        {
          className: 'dsh-mmd-status',
          role: 'status',
          'data-text-interaction-exclude': '',
        },
        statusText,
      ),
    ),
    // DSH 0.4 quotes a rendered fence from its Markdown source, but drops one
    // whose <pre> is hidden, so the diagram view mounts no <pre> at all.
    view === 'code'
      ? createElement('pre', { className: 'dsh-mmd-pre' }, createElement('code', null, code))
      : null,
  );
}

function createController(
  document: Document,
  load: () => Promise<MermaidRuntime> = loadRuntime,
  delay = 450,
): MermaidController {
  const view = document.defaultView;
  if (!view) throw new Error('Mermaid requires a browser document');
  const window = view;
  let disposed = false;
  let active = false;
  let themeRevision = 0;

  const states = new Map<Element, BlockState>();
  const tasks = new Set<() => Promise<void>>();
  const viewportHandlers = new Map<Element, (intersecting: boolean) => void>();
  const envListeners = new Set<() => void>();
  const activeTimers = new Set<number>();
  // Rendered SVG by source for the current theme; remounted blocks skip Mermaid.
  const cache = new Map<string, { id: string; svg: string }>();

  const setTimer = (handler: () => void, ms: number): number => {
    const id = window.setTimeout(() => {
      activeTimers.delete(id);
      if (!disposed) handler();
    }, ms);
    activeTimers.add(id);
    return id;
  };

  const clearTimer = (id: number): void => {
    activeTimers.delete(id);
    window.clearTimeout(id);
  };

  const viewport = new window.IntersectionObserver((entries) => {
    for (const entry of entries) {
      viewportHandlers.get(entry.target)?.(entry.isIntersecting);
    }
  }, { rootMargin: NEAR, scrollMargin: NEAR });

  const observeViewport = (target: Element, onChange: (intersecting: boolean) => void): (() => void) => {
    viewportHandlers.set(target, onChange);
    viewport.observe(target);
    return () => {
      viewportHandlers.delete(target);
      viewport.unobserve(target);
    };
  };

  const style = document.createElement('style');
  style.dataset.plugin = 'dsh-mermaid';
  style.textContent = css;
  document.head.append(style);

  const chinese = (): boolean =>
    (document.documentElement.lang || window.navigator.language).toLowerCase().startsWith('zh');

  async function drain(): Promise<void> {
    if (active || disposed) return;
    active = true;
    try {
      while (tasks.size > 0 && !disposed) {
        const job = tasks.values().next().value;
        if (!job) break;
        tasks.delete(job);
        await job();
        await new Promise<void>(resolve => {
          setTimer(resolve, 0);
        });
      }
    } finally {
      active = false;
    }
  }

  function enqueue(job: () => Promise<void>): () => void {
    tasks.add(job);
    void drain();
    return () => {
      tasks.delete(job);
    };
  }

  async function renderSvg(source: string, isCurrent: () => boolean): Promise<Element | null> {
    if (source.length > 50_000 || source.split('\n', 2002).length > 2000) {
      throw new DiagramLimitError(chinese());
    }
    let rendered = cache.get(source);
    if (rendered) {
      cache.delete(source);
      cache.set(source, rendered);
    } else {
      const mermaid = await load();
      if (disposed || !isCurrent()) return null;
      mermaid.initialize(themeConfig(document));
      const id = `dsh-mmd-acrylic-${Date.now()}-${++unique}`;
      const { svg } = await mermaid.render(id, source);
      if (disposed || !isCurrent()) return null;
      rendered = { id, svg };
      cache.set(source, rendered);
      for (const key of cache.keys()) {
        if (cache.size <= CACHE_LIMIT) break;
        cache.delete(key);
      }
    }
    // Every inserted copy gets its own ids for markers and scoped styles.
    const result = sanitizeSvg(document, rendered.svg.replaceAll(rendered.id, `dsh-mmd-acrylic-${Date.now()}-${++unique}`));
    result.setAttribute('role', 'img');
    if (!result.hasAttribute('aria-label') && !result.hasAttribute('aria-labelledby')) {
      result.setAttribute('aria-label', `Mermaid ${viewLabel(chinese(), 'diagram')}`);
    }
    return result;
  }

  function setFallbackView(state: BlockState, nextView: View): void {
    state.view = nextView;
    state.pre.toggleAttribute('data-dsh-mmd-hidden', nextView === 'diagram');
    state.pane.hidden = nextView === 'code';
    state.wrapper.hidden = nextView === 'code' && !state.error.textContent;
    state.host.dataset.dshMmdView = nextView;
    state.wrapper.dataset.view = nextView;
    for (const [mode, button] of Object.entries(state.buttons)) {
      button.setAttribute('aria-pressed', String(nextView === mode));
    }
  }

  function localizeFallback(state: BlockState): void {
    const zh = chinese();
    state.controls.setAttribute('aria-label', zh ? 'Mermaid 图表操作' : 'Mermaid diagram actions');
    for (const [mode, button] of Object.entries(state.buttons) as [View, HTMLButtonElement][]) {
      const text = viewLabel(zh, mode);
      button.title = text;
      button.setAttribute('aria-label', text);
    }
    const copy = copyActionLabel(zh, state.copyTimer !== null);
    state.copy.title = copy;
    state.copy.setAttribute('aria-label', copy);
    const svg = state.pane.querySelector('svg');
    if (svg?.getAttribute('aria-label')?.startsWith('Mermaid ') === true) {
      svg.setAttribute('aria-label', `Mermaid ${viewLabel(zh, 'diagram')}`);
    }
    if (state.wrapper.dataset.state === 'loading') state.status.textContent = loadingLabel(zh);
    if ((LOADING_TEXTS as readonly string[]).includes(state.pane.textContent ?? '')) {
      state.pane.textContent = loadingLabel(zh);
    }
    const error = state.error.textContent ?? '';
    for (const prefix of ERROR_PREFIXES) {
      if (!error.startsWith(prefix)) continue;
      let detail = error.slice(prefix.length);
      if ((LIMIT_TEXTS as readonly string[]).includes(detail)) {
        detail = zh ? '图表超过 50,000 字符或 2,000 行限制' : 'Diagram exceeds 50,000 characters or 2,000 lines';
      }
      state.error.textContent = (zh ? '图表未能渲染，已保留源码：' : 'Could not render diagram; source preserved: ') + detail;
      state.status.textContent = state.error.textContent;
      break;
    }
  }

  function showFallbackCopied(state: BlockState, copied: boolean): void {
    if (state.copyTimer !== null) clearTimer(state.copyTimer);
    state.copyTimer = copied ? setTimer(() => { showFallbackCopied(state, false); }, COPIED_MS) : null;
    state.copy.innerHTML = iconHtml(copied ? ICONS.copied : ICONS.copy);
    localizeFallback(state);
  }

  function validFallback(state: BlockState, generation: number, source: string, revision: number): boolean {
    return !disposed &&
      states.get(state.code) === state &&
      state.code.isConnected &&
      state.wrapper.isConnected &&
      generation === state.generation &&
      source === (state.code.textContent ?? '') &&
      revision === themeRevision;
  }

  async function renderFallback(state: BlockState): Promise<void> {
    const source = state.code.textContent ?? '';
    const generation = state.generation;
    const revision = themeRevision;
    if (!source.trim() || !validFallback(state, generation, source, revision)) return;
    if (state.source === source && state.revision === revision && state.pane.querySelector('svg')) return;
    state.status.textContent = loadingLabel(chinese());
    state.wrapper.dataset.state = 'loading';
    try {
      const result = await renderSvg(source, () => validFallback(state, generation, source, revision));
      if (result === null || !validFallback(state, generation, source, revision)) return;
      state.pane.replaceChildren(result);
      state.source = source;
      state.revision = revision;
      state.error.textContent = '';
      state.error.hidden = true;
      state.wrapper.dataset.state = 'ok';
      state.status.textContent = '';
      setFallbackView(state, state.userChoice ?? 'diagram');
    } catch (error: unknown) {
      if (!validFallback(state, generation, source, revision)) return;
      state.wrapper.dataset.state = 'error';
      state.pane.replaceChildren();
      const prefix = chinese() ? '图表未能渲染，已保留源码：' : 'Could not render diagram; source preserved: ';
      state.error.textContent = prefix + String(error instanceof Error ? error.message : error).slice(0, 1000);
      state.error.hidden = false;
      state.status.textContent = state.error.textContent;
      setFallbackView(state, 'code');
    }
  }

  function dequeueFallback(state: BlockState): void {
    state.cancelQueued?.();
    state.cancelQueued = null;
  }

  function requestFallback(state: BlockState): void {
    if (state.near.size === 0 || states.get(state.code) !== state) return;
    if (state.timer !== null) {
      if (!cache.has(state.code.textContent ?? '')) return;
      clearTimer(state.timer);
      state.timer = null;
    }
    dequeueFallback(state);
    state.cancelQueued = enqueue(async () => {
      state.cancelQueued = null;
      if (states.get(state.code) === state) await renderFallback(state);
    });
  }

  function invalidateFallback(state: BlockState): void {
    if (state.timer !== null) {
      clearTimer(state.timer);
      state.timer = null;
    }
    dequeueFallback(state);
    state.generation++;
    if (state.source !== state.code.textContent) {
      state.pane.replaceChildren();
      state.error.textContent = '';
      setFallbackView(state, 'code');
    }
    state.timer = setTimer(() => {
      state.timer = null;
      requestFallback(state);
    }, delay);
  }

  function cleanupFallback(state: BlockState): void {
    if (state.timer !== null) clearTimer(state.timer);
    if (state.copyTimer !== null) clearTimer(state.copyTimer);
    state.generation++;
    dequeueFallback(state);
    for (const unobserve of state.unobserveViewport) unobserve();
    state.unobserveViewport.length = 0;
    state.pre.removeAttribute('data-dsh-mmd-hidden');
    state.controls.remove();
    state.wrapper.remove();
    for (const element of state.surfaces) element.removeAttribute('data-dsh-mmd-surface');
    for (const banner of state.banners) banner.removeAttribute('data-dsh-mmd-banner');
    state.host.removeAttribute('data-dsh-mmd-host');
    state.host.removeAttribute('data-dsh-mmd-view');
    states.delete(state.code);
  }

  function mountCode(code: Element): void {
    if (states.has(code) || !isMermaid(code)) return;
    const pre = code.closest('pre');
    if (!pre?.parentElement) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'dsh-mmd';
    wrapper.dataset.dshMmdOwned = '';
    const controls = document.createElement('div');
    controls.className = 'dsh-mmd-controls dsh-mmd-bar';
    controls.dataset.dshMmdOwned = '';
    controls.dataset.textInteractionExclude = '';
    controls.setAttribute('role', 'group');
    const pane = document.createElement('div');
    pane.className = 'dsh-mmd-pane dsh-mmd-stage';
    pane.dataset.textInteractionExclude = '';
    const error = document.createElement('div');
    error.className = 'dsh-mmd-error';
    error.dataset.textInteractionExclude = '';
    error.hidden = true;
    const status = document.createElement('div');
    status.className = 'dsh-mmd-status';
    status.dataset.textInteractionExclude = '';
    status.setAttribute('role', 'status');
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'dsh-mmd-button';
    copy.innerHTML = iconHtml(ICONS.copy);
    const state: BlockState = {
      code,
      pre,
      wrapper,
      controls,
      pane,
      error,
      status,
      buttons: {},
      copy,
      copyTimer: null,
      near: new Set(),
      unobserveViewport: [],
      cancelQueued: null,
      timer: null,
      generation: 0,
      source: null,
      revision: -1,
      view: 'code',
      userChoice: null,
      host: pre.parentElement,
      banners: [],
      surfaces: [],
    };
    for (const mode of ['code', 'diagram'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'dsh-mmd-button';
      button.innerHTML = iconHtml(ICONS[mode]);
      button.addEventListener('click', () => {
        state.userChoice = mode;
        setFallbackView(state, mode);
        if (mode === 'diagram' && !state.pane.querySelector('svg')) {
          state.pane.textContent = loadingLabel(chinese());
          invalidateFallback(state);
        }
      });
      state.buttons[mode] = button;
      controls.append(button);
    }
    copy.addEventListener('click', () => {
      void copyText(document, state.code.textContent ?? '').then((ok) => {
        if (ok && states.get(code) === state) showFallbackCopied(state, true);
      });
    });
    const divider = document.createElement('span');
    divider.className = 'dsh-mmd-divider';
    divider.setAttribute('aria-hidden', 'true');
    controls.append(divider, copy);

    let ancestor: HTMLElement | null = pre.parentElement;
    for (let depth = 0; ancestor && depth < 3; depth++, ancestor = ancestor.parentElement) {
      if (ancestor.querySelectorAll('pre').length !== 1) break;
      const banner = ancestor.querySelector('[data-code-block-banner]');
      if (banner) {
        state.host = ancestor;
        state.banners.push(banner);
        if (banner.parentElement && banner.parentElement !== ancestor && !banner.parentElement.querySelector('pre')) {
          state.banners.push(banner.parentElement);
        }
        break;
      }
    }
    state.host.setAttribute('data-dsh-mmd-host', '');
    for (const banner of state.banners) banner.setAttribute('data-dsh-mmd-banner', '');
    for (let element: HTMLElement | null = pre.parentElement; element; element = element.parentElement) {
      element.setAttribute('data-dsh-mmd-surface', '');
      state.surfaces.push(element);
      if (element === state.host) break;
    }
    state.host.append(controls);
    wrapper.append(pane, error, status);
    pre.before(wrapper);
    states.set(code, state);
    localizeFallback(state);
    setFallbackView(state, 'code');
    invalidateFallback(state);
    for (const target of [pre, wrapper]) {
      state.unobserveViewport.push(observeViewport(target, (intersecting) => {
        if (intersecting) state.near.add(target);
        else state.near.delete(target);
        if (state.near.size > 0) requestFallback(state);
        else dequeueFallback(state);
      }));
    }
  }

  function discover(root: Node): void {
    if (!(root instanceof window.Element) || root.closest('[data-dsh-mmd-owned]') || root.closest('[data-chat-flow]')) {
      return;
    }
    if (root.closest(FALLBACK_DOCUMENT)) {
      if (root.matches('pre code')) mountCode(root);
      root.querySelectorAll('pre code').forEach(mountCode);
      return;
    }
    root.querySelectorAll(FALLBACK_CODE).forEach(mountCode);
  }

  const observer = new window.MutationObserver((records) => {
    const changed = new Set<Element>();
    let removed = false;
    for (const record of records) {
      const element = record.target instanceof window.Element ? record.target : record.target.parentElement;
      if (!element || element.closest('[data-dsh-mmd-owned]') || element.closest('[data-chat-flow]')) continue;
      if (element.closest(FALLBACK_DOCUMENT)) {
        const code = element.closest('pre code');
        if (code) changed.add(code);
      }
      for (const node of record.addedNodes) discover(node);
      if (record.removedNodes.length > 0 && states.size > 0) removed = true;
    }
    for (const code of changed) {
      const state = states.get(code);
      if (state && isMermaid(code)) {
        invalidateFallback(state);
      } else {
        if (state) cleanupFallback(state);
        mountCode(code);
      }
    }
    if (removed) {
      for (const state of states.values()) {
        if (!state.code.isConnected || !state.wrapper.isConnected || !state.controls.isConnected) {
          const code = state.code;
          cleanupFallback(state);
          if (code.isConnected) mountCode(code);
        }
      }
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class'],
  });

  let themeFingerprint = JSON.stringify(themeConfig(document));
  const notifyEnv = (): void => {
    for (const state of states.values()) localizeFallback(state);
    for (const listener of envListeners) listener();
  };
  window.addEventListener('languagechange', notifyEnv);
  const themeObserver = new window.MutationObserver(() => {
    const next = JSON.stringify(themeConfig(document));
    if (next !== themeFingerprint) {
      themeFingerprint = next;
      themeRevision++;
      cache.clear();
      for (const state of states.values()) invalidateFallback(state);
    }
    notifyEnv();
  });
  themeObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-ds-dark-theme', 'data-acrylic-wallpaper', 'data-acrylic-fluent', 'style', 'class'],
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['lang', 'style', 'class'],
  });
  document.querySelectorAll(FALLBACK_CODE).forEach(mountCode);

  return {
    document,
    chinese,
    themeRev: () => themeRevision,
    isDisposed: () => disposed,
    setTimer,
    clearTimer,
    observeViewport,
    subscribeEnv: (listener) => {
      envListeners.add(listener);
      return () => {
        envListeners.delete(listener);
      };
    },
    enqueue,
    renderSvg,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      window.removeEventListener('languagechange', notifyEnv);
      observer.disconnect();
      themeObserver.disconnect();
      for (const state of states.values()) cleanupFallback(state);
      for (const id of activeTimers) window.clearTimeout(id);
      activeTimers.clear();
      viewport.disconnect();
      viewportHandlers.clear();
      envListeners.clear();
      tasks.clear();
      cache.clear();
      style.remove();
    },
  };
}

export function mount(
  document: Document,
  load: () => Promise<MermaidRuntime> = loadRuntime,
  delay = 450,
): () => void {
  const controller = createController(document, load, delay);
  return () => {
    controller.dispose();
  };
}

export function apply(ctx: ClientContext): void {
  if (typeof document === 'undefined') return;
  let activeController: MermaidController | null = null;
  ctx.effect(() => {
    const controller = createController(document);
    activeController = controller;
    return () => {
      if (activeController === controller) activeController = null;
      controller.dispose();
    };
  }, 'dsh-mermaid: runtime');

  const slots = ctx.slots;
  if (typeof slots?.inject === 'function' && typeof slots.register === 'function') {
    const MermaidFenceLayer = (props: MermaidFenceProps): ReactNode => {
      if (props.streaming || activeController === null) return props.children ?? null;
      return createElement(MermaidFenceCard, { code: props.code, controller: activeController });
    };
    for (const key of FENCE_KEYS) {
      ctx.effect(
        () => slots.inject(FENCE_SLOT, () => slots.register({
          name: FENCE_SLOT,
          key,
          id: FENCE_LAYER_ID,
        }, MermaidFenceLayer)),
        `dsh-mermaid: fence (${key})`,
      );
    }
  }
}
