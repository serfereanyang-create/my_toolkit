import { useEffect, useReducer, useState } from 'react';
import { createRoot } from 'react-dom/client';
import JSZip from 'jszip';
import type { ParsedDeck, ParsedWorkbook } from '../src/lib/ipc';
import type { PreviewTab } from '../src/types';
import '../src/styles.css';
import '../src/conversation-shell.css';
import '../src/workspace-shell.css';

type Stage = 'empty' | 'document' | 'spreadsheet' | 'slides' | 'browser' | 'error' | 'grid';
const workspaceRoot = 'C:/workspace/results';
const workbook: ParsedWorkbook = {
  sheets: [{ name: '预算', rows: [[{ text: '月份' }, { text: '收入' }, { text: '净利润' }], [{ text: '一月' }, { text: '12000' }, { text: '5000', formula: '=B2-7000' }]], maxCol: 3 }],
};
const deck: ParsedDeck = {
  slides: [{ index: 1, title: '项目进展', shapes: [{ kind: 'text', type: '', paragraphs: [{ text: '本轮结果与下一步', level: 0 }] }], notes: '核对结果后继续下一阶段。', hasPicture: false, titleShapeIndex: -1 }],
};
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const sleep = (duration: number) => new Promise<void>(resolve => setTimeout(resolve, duration));

function tab(kind: 'docx' | 'xlsx' | 'pptx' | 'browser', name: string): PreviewTab {
  return {
    id: `${kind}-result`, title: name, kind,
    descriptor: { absolutePath: `${workspaceRoot}/${name}`, relativePath: name, name, ext: `.${kind}`, kind, size: 2048, token: `${kind}-token` },
    status: 'ready', zoom: 1, fitWidth: true,
    ...(kind === 'browser' ? { webUrl: 'https://example.com/preview', currentUrl: 'https://example.com/preview', canGoBack: true } : {}),
  };
}

async function mount() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>项目进展</w:t></w:r></w:p><w:p><w:r><w:t>文档已生成，可以在对话旁直接查看。</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>');
  const buffer = await zip.generateAsync({ type: 'arraybuffer' });
  const ok = async () => ({ ok: true });
  Object.assign(window, { zcodeDesktop: { preview: {
    pick: async () => ({ ok: false, canceled: true }),
    readDocx: async () => ({ ok: true, buffer }),
    readXlsx: async () => ({ ok: true, workbook }),
    readPptx: async () => ({ ok: true, deck }),
    onState: () => () => {}, showPane: ok, setPaneBounds: ok, hidePane: ok,
    closePane: ok, stopPreview: ok, backPane: ok, forwardPane: ok, reloadPane: ok, openExternal: ok,
  } } });
  const { PreviewSidebar } = await import('../src/components/Preview/PreviewSidebar');
  const { appReducer, initialState } = await import('../src/lib/state');

  function Preview() {
    const [state, dispatch] = useReducer(appReducer, initialState);
    const [screen, setScreen] = useState({ stage: 'empty' as Stage, width: 420, nonce: 0 });

    useEffect(() => {
      Object.assign(window, { resultsPreview: {
        stage: async (stage: Stage, width = 420) => {
          dispatch({ type: 'workspace/opened', root: workspaceRoot });
          dispatch({ type: 'preview/setWidth', width });
          dispatch({ type: 'preview/setLayout', layout: stage === 'grid' ? 'grid' : 'single' });
          setScreen(previous => ({ stage, width, nonce: previous.nonce + 1 }));
          if (stage === 'empty') dispatch({ type: 'preview/toggle' });
          else {
            const documents = stage === 'grid' ? [tab('xlsx', '预算.xlsx'), tab('pptx', '进展.pptx')]
              : [stage === 'document' ? tab('docx', '项目进展.docx')
                : stage === 'spreadsheet' ? tab('xlsx', '预算.xlsx')
                  : stage === 'slides' ? tab('pptx', '进展.pptx')
                    : stage === 'browser' ? tab('browser', '网页预览')
                      : { ...tab('docx', '项目进展.docx'), status: 'error' as const, error: '文件暂时无法读取，请重新加载。' }];
            for (const entry of documents) dispatch({ type: 'preview/open', tab: entry });
          }
          const selector = stage === 'document' ? 'section.docx-preview-doc'
            : stage === 'spreadsheet' || stage === 'grid' ? '.xlsx-grid td'
              : stage === 'slides' ? '.pptx-slide' : stage === 'error' ? '.preview-error'
                : stage === 'empty' ? '.sidebar-launcher' : '.sidebar-browser-address';
          for (let attempt = 0; attempt < 80; attempt += 1) {
            if (document.querySelector(selector)) return;
            await sleep(50);
          }
          throw new Error(`Missing result surface: ${stage}`);
        },
      } });
      document.documentElement.dataset.previewReady = 'true';
    }, []);

    return <div style={{ display: 'flex', height: '100vh', minWidth: 0, background: 'var(--bg-app)' }}>
      <div style={{ flex: 1, minWidth: 0 }} />
      <PreviewSidebar key={screen.nonce} open width={screen.width} tabs={state.preview.tabs} activeTabId={state.preview.activeTabId} layout={state.preview.layout} dispatch={dispatch} workspaceRoot={workspaceRoot} onPreviewProject={() => {}} />
    </div>;
  }
  createRoot(document.getElementById('root')!).render(<Preview />);
}

void mount();
