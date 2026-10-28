import { useEffect, useRef } from 'react';
import { Boxes, Check } from 'lucide-react';
import type { ToolScope } from '../types';
import { usePopoverFocus } from '../lib/usePopoverFocus';
import { toolScopeLabel, toolScopeNote, useToolScopeResolution } from '../lib/toolScope';

export { toolScopeLabel };

/*
 * The descriptions used to claim auto "按任务难度自动选择精简/标准/完整工具仓库".
 * That is a third of what the resolver does: a task board or a large task forces
 * full, high/max reasoning forces full, and — the part users were never told —
 * the session keeps the widest scope any earlier turn needed. "自动" after one
 * big task silently means full for the rest of the conversation, with plugin
 * and MCP tools included. The text now says so, and the auto row reports the
 * value the CLI actually resolved for this session.
 */
const OPTIONS: { value: ToolScope; label: string; description: string }[] = [
  { value: 'auto', label: '自动', description: '按任务难度、任务板与推理强度解析，且本会话只增不减' },
  { value: 'compact', label: '精简', description: '优先只读、轻量、低风险工具' },
  { value: 'standard', label: '标准', description: '常规编辑与结构化工具，不开放完整外部能力' },
  { value: 'full', label: '完整', description: '开放当前完整工具仓库，包括插件与 MCP' },
];

export function ToolScopeMenu({ value, sessionId, onPick, onClose }: {
  value: ToolScope;
  /**
   * The conversation on screen. Its resolved scope is shown under the picked
   * option; without it (no session yet) the menu shows the pick alone.
   */
  sessionId?: string | null;
  onPick: (value: ToolScope) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  usePopoverFocus(ref);
  const resolved = useToolScopeResolution(sessionId);

  useEffect(() => {
    function onDown(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // The note describes what is in force NOW, so it belongs on the picked row
  // regardless of which row happens to be under the cursor.
  const pickedLabel = sessionId ? toolScopeNote(value, resolved) : null;

  return (
    <div className="thinking-menu" ref={ref} role="menu" aria-label="工具仓库">
      <div className="thinking-menu-head">
        <Boxes size={16} />
        <span>工具仓库</span>
      </div>
      {OPTIONS.map((option) => {
        const note = option.value === value ? pickedLabel : null;
        return (
          <button
            key={option.value}
            className={`thinking-menu-item ${value === option.value ? 'selected' : ''}`}
            onClick={() => { onPick(option.value); onClose(); }}
          >
            <span className="thinking-menu-copy">
              <span className="thinking-menu-label">{option.label}</span>
              <span className="thinking-menu-desc">{option.description}</span>
              {note && <span className="thinking-menu-desc" data-tool-scope-note="effective">{note}</span>}
            </span>
            {value === option.value && <Check size={15} />}
          </button>
        );
      })}
      <div className="thinking-menu-note">
        自动模式会参考任务难度、任务板与推理强度；本会话只增不减，选具体档位才会重置。
      </div>
    </div>
  );
}
