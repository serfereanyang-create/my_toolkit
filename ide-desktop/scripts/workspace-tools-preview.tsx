import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { WorkspaceAgentStatus } from '../src/components/WorkspaceToolsPanel';
import type { GitFileStat, GitStatus, SubagentRun } from '../src/lib/ipc';
import type { ChatItem, SupervisorSnapshot } from '../src/types';
import '../src/styles.css';
import '../src/conversation-shell.css';
import '../src/workspace-shell.css';

const CASES = [
  'overview/ready', 'overview/running', 'overview/offline', 'quality',
  'changes/pending', 'changes/empty', 'preview/open', 'preview/closed',
  'review/data', 'review/expanded', 'skills/data', 'skills/expanded',
  'reflections/data', 'audit/data', 'subagents/data', 'subagents/expanded',
] as const;
type ToolCase = typeof CASES[number];
type Screen = { name: ToolCase; nonce: number; width: number; open: boolean; action: string; reviewRunning: boolean };

const ROOT = 'C:/workspace/YOYcode';
const SESSION = 'workspace-tools-preview-session';
const NOW = Date.now();
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const drawerWidth = () => window.innerWidth < 1200 ? 320 : 420;

const FILES: GitFileStat[] = [
  { path: 'src/auth/session.ts', added: 18, removed: 5, status: 'unstaged' },
  { path: 'src/components/SessionRecoveryPanel.tsx', added: 26, removed: 8, status: 'staged' },
  { path: 'src/lib/sessionEvents.ts', added: 12, removed: 0, status: 'untracked' },
];
const STATUS: GitStatus = {
  ok: true, branch: 'feat/workspace-tools', upstream: 'origin/feat/workspace-tools', ahead: 1, behind: 0,
  staged: [{ path: FILES[1].path, index: 'M', working: ' ' }],
  unstaged: [{ path: FILES[0].path, index: ' ', working: 'M' }],
  untracked: [FILES[2].path],
};
const CHAT: ChatItem[] = [{
  id: 'tools-preview-review', kind: 'review', label: '工作区变更', ok: true,
  outcome: 'incorrect', explanation: '发现两项需要核对的问题。', durationMs: 4200,
  findings: [
    { title: '恢复前检查会话有效期', body: '过期令牌应进入重新登录流程。', priority: 1, confidenceScore: 0.94, filePath: FILES[0].path, lineStart: 24 },
    { title: '为恢复结果提供状态说明', body: '恢复失败时应保留可读的反馈。', priority: 2, confidenceScore: 0.88, filePath: FILES[1].path, lineStart: 38 },
  ],
}];
const RUNNING: SubagentRun[] = [{
  id: 'tools-reviewer', goal: '复审认证边界', expert: 'reviewer', status: 'running',
  startedAt: new Date(NOW - 40000).toISOString(), steps: 6,
}];
const FINISHED: SubagentRun[] = [{
  id: 'tools-explorer', goal: '梳理模块依赖', expert: 'explorer', status: 'done',
  startedAt: new Date(NOW - 300000).toISOString(), finishedAt: new Date(NOW - 180000).toISOString(),
  durationMs: 120000, steps: 12, answer: '已核对模块依赖，建议将会话状态与界面通知分离。',
  subSessionId: 'tools-preview-explorer-session',
}];
const SUPERVISOR: SupervisorSnapshot = {
  running: 1, done: 1, failed: 0, steps: 18, longestRunningMs: 40000,
  delegated: 2, delegatedExperts: ['reviewer', 'explorer'],
  units: [
    { id: RUNNING[0].id, kind: 'subagent', label: RUNNING[0].goal, status: 'running', steps: 6, startedAt: NOW - 40000, updatedAt: NOW, expert: 'reviewer' },
    { id: FINISHED[0].id, kind: 'subagent', label: FINISHED[0].goal, status: 'done', steps: 12, startedAt: NOW - 300000, updatedAt: NOW - 180000, finishedAt: NOW - 180000, expert: 'explorer' },
  ],
};

const QUALITY_DATA: Record<string, unknown> = {
  skill_list: {
    skills: [
      { name: 'review-workspace', description: '检查当前工作区的变更与验收证据。', triggers: ['审查', '变更'], instructions: '先确认变更范围。\n逐项核对问题、位置和验证证据。' },
      { name: 'trace-session', description: '追踪会话恢复路径。', triggers: ['恢复'], instructions: '从会话入口追踪到状态更新。' },
    ], errors: [],
  },
  reflection_list: {
    entries: [{ id: 'tools-reflection', topic: '恢复会话', failure: '恢复完成后界面没有更新连接状态。', lesson: '等待状态更新后再确认恢复结果。', kind: 'tool_failure', at: '2026-11-04T08:30:00Z', hits: 3 }],
  },
  structure_audit: {
    scannedFiles: 128, scannedDirs: 24,
    issues: [
      { kind: 'huge-file', path: 'src/components/SessionRecoveryPanel.tsx', detail: '文件较大，建议拆分状态与展示逻辑。', severity: 2 },
      { kind: 'orphan-test', path: 'src/lib/sessionEvents.ts', detail: '缺少对应测试文件。', severity: 1 },
    ], byKind: { 'huge-file': 1, 'orphan-test': 1 },
  },
};

Object.assign(window, { zcodeDesktop: {
  git: {
    fileStats: async () => ({ ok: true, files: FILES }),
    status: async () => STATUS,
  },
  quality: {
    revision: async () => ({ available: true, branch: STATUS.branch, head: '0123456789abcdef0123456789abcdef01234567', dirtyCount: FILES.length, label: 'workspace-tools-preview-v1' }),
    invoke: async (toolName: string) => {
      if (!Object.hasOwn(QUALITY_DATA, toolName)) throw new Error(`Unstubbed workspace tools request: ${toolName}`);
      return { ok: true, data: QUALITY_DATA[toolName] };
    },
  },
  subagents: {
    list: async (sessionId?: string) => {
      if (sessionId !== SESSION) throw new Error(`Unexpected workspace tools session: ${sessionId}`);
      return { running: RUNNING, finished: FINISHED };
    },
  },
} });

async function mount() {
  const { WorkspaceToolsPanel } = await import('../src/components/WorkspaceToolsPanel');

  function Preview() {
    const [screen, setScreen] = useState<Screen>({ name: 'overview/ready', nonce: 0, width: drawerWidth(), open: true, action: '', reviewRunning: false });

    useEffect(() => {
      Object.assign(window, { workspaceToolsPreview: {
        reset: async (name: ToolCase) => {
          if (!CASES.includes(name)) throw new Error(`Unknown workspace tools case: ${name}`);
          flushSync(() => setScreen(previous => ({ name, nonce: previous.nonce + 1, width: drawerWidth(), open: true, action: '', reviewRunning: false })));
          await frame();
          const panel = document.querySelector<HTMLElement>('.workspace-tools-panel');
          if (!panel || !panel.querySelector('.workspace-tools-metrics') || Math.abs(panel.getBoundingClientRect().width - drawerWidth()) > 1) {
            throw new Error(`Workspace tools drawer did not mount at ${drawerWidth()}px: ${name}`);
          }
        },
      } });
      if (!document.querySelector('.workspace-tools-panel .workspace-tools-metrics')) throw new Error('Workspace tools preview mounted without its product content');
      document.documentElement.dataset.previewReady = 'true';
    }, []);

    const offline = screen.name === 'overview/offline';
    const agentStatus: WorkspaceAgentStatus = offline ? 'offline'
      : screen.name === 'overview/running' || screen.name.startsWith('subagents/') ? 'running' : 'ready';
    const recordAction = (action: string) => setScreen(previous => ({ ...previous, action }));

    return (
      <div data-tools-case={screen.name} data-tools-action={screen.action} style={{ display: 'flex', height: '100vh', minWidth: 0, background: 'var(--bg-app)' }}>
        <main style={{ flex: 1, minWidth: 0 }} />
        <WorkspaceToolsPanel
          key={screen.nonce}
          open={screen.open}
          width={screen.width}
          workspaceRoot={ROOT}
          openFilesCount={offline ? 0 : 4}
          agentStatus={agentStatus}
          pendingDiffCount={offline || screen.name === 'changes/empty' ? 0 : 3}
          sessionId={SESSION}
          runningSubagentCount={offline ? 0 : RUNNING.length}
          supervisor={offline ? null : SUPERVISOR}
          chat={CHAT}
          reviewRunning={screen.reviewRunning}
          onClose={() => setScreen(previous => ({ ...previous, open: false }))}
          onWidthChange={width => setScreen(previous => ({ ...previous, width }))}
          onOpenQuality={() => recordAction('quality')}
          onOpenGit={() => recordAction('git')}
          onOpenFile={path => recordAction(`file:${path}`)}
          onRunReview={() => setScreen(previous => ({ ...previous, action: 'review', reviewRunning: true }))}
        />
      </div>
    );
  }

  createRoot(document.getElementById('root')!).render(<Preview />);
}

void mount();
