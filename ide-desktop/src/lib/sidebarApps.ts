import type { PreviewFileDescriptor, PreviewKind, PreviewTab } from '../types';

export function normalizeSidebarUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new Error('请输入网页或应用地址');
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value);
  const target = /^[a-z][a-z\d+.-]*:/i.test(value) && !/^localhost:\d/i.test(value) ? value : `${loopback ? 'http' : 'https'}://${value}`;
  let url: URL;
  try { url = new URL(target); } catch { throw new Error('地址格式不正确'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('请输入不含账号密码的 HTTP 或 HTTPS 地址');
  return url.href;
}

export function browserPreviewTab(input: string, id: string): PreviewTab {
  const url = normalizeSidebarUrl(input);
  const title = new URL(url).host;
  return { id, title, kind: 'browser', descriptor: { absolutePath: url, relativePath: '', name: title, ext: '', kind: 'browser', size: 0, token: '' }, webUrl: url, status: 'loading', zoom: 1, fitWidth: true };
}

export function filePreviewTab(descriptor: PreviewFileDescriptor): PreviewTab {
  return { id: `file-${descriptor.token}`, title: descriptor.name, kind: descriptor.kind, descriptor, status: ['html', 'pdf', 'audio', 'video'].includes(descriptor.kind) ? 'loading' : 'ready', zoom: 1, fitWidth: true };
}

export function sidebarStrategy(kind: PreviewKind): string {
  if (kind === 'browser') return '独立网页小窗';
  if (kind === 'web') return '工作区 Web 应用';
  if (kind === 'audio') return '音频播放器';
  if (kind === 'video') return '视频播放器';
  if (['docx', 'xlsx', 'pptx'].includes(kind)) return '只读预览 · 可用本机应用编辑';
  return '文件预览';
}

export function sidebarOpenTarget(tab: PreviewTab): string {
  return tab.kind === 'browser' || tab.kind === 'web'
    ? tab.currentUrl || tab.webUrl || tab.descriptor.absolutePath
    : tab.descriptor.absolutePath;
}

export function retiredPreviewTabs(previous: PreviewTab[], current: PreviewTab[]): PreviewTab[] {
  return previous.filter(tab => {
    const replacement = current.find(candidate => candidate.id === tab.id);
    return !replacement || replacement.kind !== tab.kind || replacement.descriptor.token !== tab.descriptor.token;
  });
}
