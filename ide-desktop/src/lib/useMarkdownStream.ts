import { useEffect, useRef, useState } from 'react';
import { MarkdownStreamBuffer } from './markdownStream';
import { prefersReducedMotion } from './reduceMotion';

export function useMarkdownStream(source: string, streaming: boolean) {
  const buffer = useRef<MarkdownStreamBuffer>();
  if (!buffer.current) { buffer.current = new MarkdownStreamBuffer(); buffer.current.update(source, Date.now()); }
  const [visible, setVisible] = useState(() => streaming ? buffer.current!.drain(Date.now(), true) : source);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const active = useRef(streaming);
  active.current = streaming;
  useEffect(() => {
    const current = buffer.current!;
    current.update(source, Date.now());
    if (!streaming) { clearTimeout(timer.current); timer.current = undefined; setVisible(current.finalize(source)); return; }
    const tick = () => {
      timer.current = undefined;
      if (!active.current) return;
      setVisible(current.drain(Date.now(), prefersReducedMotion()));
      if (current.pendingLines) timer.current = setTimeout(tick, 32);
    };
    if (timer.current === undefined && current.pendingLines) timer.current = setTimeout(tick, 32);
  }, [source, streaming]);
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return streaming ? source.startsWith(visible) ? visible : '' : source;
}
