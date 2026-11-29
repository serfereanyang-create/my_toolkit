import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyText } from '../lib/clipboard';
import { tryParseJson } from '../lib/jsonTree';
import { previewToolOutput } from '../lib/toolOutput';
import { JsonViewer } from './JsonViewer';
import './tool-output.css';

export function ToolOutput({ text, compact = false }: { text: string; compact?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [structured, setStructured] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyRequest = useRef(0);
  const contentId = useId();
  const preview = useMemo(() => previewToolOutput(text), [text]);
  const isJson = useMemo(() => tryParseJson(text).ok, [text]);
  useEffect(() => {
    setCopyStatus('idle');
    // Retire pending feedback when this source changes or the output unmounts.
    return () => { copyRequest.current += 1; };
  }, [text]);

  if (text === '') return null;

  return (
    <div className={`tool-output${compact ? ' tool-output--compact' : ''}`}>
      <div className="tool-output-body" id={contentId}>
        {structured && isJson ? <JsonViewer text={text} height={280} /> : (
          <pre className="tool-output-text" tabIndex={expanded ? 0 : undefined} aria-label={expanded ? '完整工具输出' : '工具输出预览'}>{expanded ? text : preview.text}</pre>
        )}
      </div>
      <div className="tool-output-actions">
        {(preview.isTruncated || expanded || structured) && (
          <button type="button" aria-expanded={expanded} aria-controls={contentId}
            onClick={() => { setExpanded(!expanded || structured); setStructured(false); }}>
            {expanded && !structured ? '收起原文' : '查看完整原文'}
          </button>
        )}
        {isJson && (
          <button type="button" aria-pressed={structured}
            onClick={() => { setStructured(!structured); setExpanded(false); }}>
            {structured ? '原文预览' : 'JSON 视图'}
          </button>
        )}
        <button type="button" title="复制完整原文" aria-label="复制完整原文"
          onClick={() => {
            const request = ++copyRequest.current;
            setCopyStatus('idle');
            void copyText(text).then((ok) => {
              if (request === copyRequest.current) setCopyStatus(ok ? 'copied' : 'failed');
            });
          }}>
          {copyStatus === 'copied' ? <Check size={12} /> : <Copy size={12} />}
        </button>
        {copyStatus !== 'idle' && <span role="status">{copyStatus === 'copied' ? '已复制' : '复制失败'}</span>}
      </div>
    </div>
  );
}
