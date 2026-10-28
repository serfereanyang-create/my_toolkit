import React, { useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { appReducer, initialState } from '../src/lib/state';
import type { PreviewGuestState } from '../src/lib/ipc';
import type { PreviewLayout, PreviewTab, ProjectDescriptor } from '../src/types';
import '../src/styles.css';
import '../src/workspace-shell.css';

type Result = { ok?: boolean; port?: number; exitCode?: number; canceled?: boolean; error?: string; reject?: string; pending?: boolean };
type Scenario = { script?: boolean; needsInstall?: boolean; layout?: PreviewLayout; outcomes?: Record<string, Result[]> };
type Call = { method: string; args: unknown[] };
const listeners = new Set<(state: PreviewGuestState) => void>();
let scenario: Scenario = {};
let pending: (() => void) | undefined;
let nonce = 0;
const review = {
  calls: [] as Call[],
  state: initialState.preview,
  reset: (_next: Scenario) => {},
  emit: (state: PreviewGuestState) => listeners.forEach((handler) => handler(state)),
  resolve: () => { pending?.(); pending = undefined; },
};
(window as unknown as { runtimeReview: typeof review }).runtimeReview = review;

async function invoke(method: string, ...args: unknown[]) {
  review.calls.push({ method, args });
  const result = scenario.outcomes?.[method]?.shift();
  if (result?.pending) await new Promise<void>((resolve) => { pending = resolve; });
  if (result?.reject) throw new Error(result.reject);
  if (result && !result.pending) return result;
  return method === 'static' || method === 'dev' ? { ok: true, port: 41111 } : { ok: true };
}

(window as unknown as { zcodeDesktop: unknown }).zcodeDesktop = {
  preview: {
    onState: (handler: (state: PreviewGuestState) => void) => { listeners.add(handler); return () => listeners.delete(handler); },
    onLog: () => () => {},
    startStatic: (...args: unknown[]) => invoke('static', ...args),
    startDevServer: (...args: unknown[]) => invoke('dev', ...args),
    installDeps: (...args: unknown[]) => invoke('install', ...args),
    show: async (...args: unknown[]) => {
      const result = await invoke('show', ...args);
      if (result.ok) setTimeout(() => review.emit({ loading: false }), 0);
      return result;
    },
    hide: (...args: unknown[]) => invoke('hide', ...args),
    setBounds: (...args: unknown[]) => invoke('bounds', ...args),
    stopPreview: (...args: unknown[]) => invoke('stop', ...args),
    reload: (...args: unknown[]) => invoke('reload', ...args),
    back: async () => ({ ok: true }),
    forward: async () => ({ ok: true }),
    openExternal: async () => ({ ok: true }),
  },
};

async function mount() {
  const { PreviewSidebar } = await import('../src/components/Preview/PreviewSidebar');
  const root = createRoot(document.getElementById('root')!);
  function Harness({ setup }: { setup: Scenario }) {
    const descriptor: ProjectDescriptor = {
      absolutePath: 'C:/review/site', relativePath: 'site', name: '恢复验证项目', framework: setup.script ? 'vite' : 'static',
      pkgManager: 'npm', lockfile: null, hasNodeModules: !setup.needsInstall, needsInstall: Boolean(setup.needsInstall),
      scripts: setup.script ? { dev: 'vite' } : {}, recommendedScript: setup.script ? 'dev' : null,
      staticEntry: 'C:/review/site/index.html', token: 'runtime-review',
    };
    const tab: PreviewTab = { id: 'runtime-site', title: descriptor.name, descriptor, kind: 'web', status: 'ready', zoom: 1, fitWidth: true };
    const [state, dispatch] = useReducer(appReducer, { ...initialState, workspaceRoot: 'C:/review', preview: { ...initialState.preview, open: true, width: 440, tabs: [tab], activeTabId: tab.id, layout: setup.layout ?? 'single' } });
    review.state = state.preview;
    return <main style={{ display: 'flex', justifyContent: 'flex-end', height: '100vh' }}>
      <PreviewSidebar {...state.preview} dispatch={dispatch} workspaceRoot={state.workspaceRoot} />
    </main>;
  }
  review.reset = (next) => {
    scenario = structuredClone(next);
    review.calls = [];
    root.render(<Harness key={++nonce} setup={next} />);
  };
  review.reset({});
  document.documentElement.dataset.runtimeReady = 'true';
}
void mount();
