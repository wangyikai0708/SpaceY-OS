export interface MailShortcutHandlers {
  onCompose?: () => void;
  onFocusSearch?: () => void;
  onNextMail?: () => void;
  onPrevMail?: () => void;
  onOpenMail?: () => void;
  onReply?: () => void;
  onReplyAll?: () => void;
  onForward?: () => void;
  onArchive?: () => void;
  onTrash?: () => void;
  onToggleUnread?: () => void;
  onToggleStar?: () => void;
  onGoUnified?: () => void;
  onGoAdminDomains?: () => void;
  onToggleHelp?: () => void;
  onOpenCommandPalette?: () => void;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };

  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (el.getAttribute?.('contenteditable') === 'true') {
    return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('[contenteditable="true"], .ProseMirror, input, textarea, select')) {
      return true;
    }
  }
  return false;
}

export interface ShortcutDispatcher {
  handleKeyDown: (e: {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    target: EventTarget | null;
    preventDefault: () => void;
  }) => boolean;
  reset: () => void;
}

export function createMailShortcutDispatcher(
  handlers: MailShortcutHandlers,
  options?: { chordTimeoutMs?: number },
): ShortcutDispatcher {
  const chordTimeoutMs = options?.chordTimeoutMs ?? 900;
  let pendingPrefix: string | null = null;
  let prefixTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPrefix = () => {
    pendingPrefix = null;
    if (prefixTimer) {
      clearTimeout(prefixTimer);
      prefixTimer = null;
    }
  };

  return {
    reset: clearPrefix,
    handleKeyDown(e) {
      // Cmd/Ctrl + K always opens command palette
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        clearPrefix();
        if (handlers.onOpenCommandPalette) {
          e.preventDefault();
          handlers.onOpenCommandPalette();
          return true;
        }
        return false;
      }

      // Suppress single-key shortcuts when typing inside inputs or Tiptap editor
      if (isEditableTarget(e.target)) {
        clearPrefix();
        return false;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) {
        clearPrefix();
        return false;
      }

      const key = e.key;
      const lower = key.toLowerCase();

      // Handle second key of "g ..." chord
      if (pendingPrefix === 'g') {
        clearPrefix();
        if (lower === 'u' && handlers.onGoUnified) {
          e.preventDefault();
          handlers.onGoUnified();
          return true;
        }
        if (lower === 'd' && handlers.onGoAdminDomains) {
          e.preventDefault();
          handlers.onGoAdminDomains();
          return true;
        }
        return false;
      }

      if (lower === 'g' && !e.shiftKey) {
        pendingPrefix = 'g';
        prefixTimer = setTimeout(clearPrefix, chordTimeoutMs);
        return true;
      }

      if (key === '?' || (key === '/' && e.shiftKey)) {
        if (handlers.onToggleHelp) {
          e.preventDefault();
          handlers.onToggleHelp();
          return true;
        }
      }

      if (key === '/' && !e.shiftKey) {
        if (handlers.onFocusSearch) {
          e.preventDefault();
          handlers.onFocusSearch();
          return true;
        }
      }

      if (key === '#') {
        if (handlers.onTrash) {
          e.preventDefault();
          handlers.onTrash();
          return true;
        }
      }

      if (e.shiftKey) return false;

      switch (lower) {
        case 'c':
          if (handlers.onCompose) {
            e.preventDefault();
            handlers.onCompose();
            return true;
          }
          break;
        case 'j':
        case 'arrowdown':
          if (handlers.onNextMail) {
            e.preventDefault();
            handlers.onNextMail();
            return true;
          }
          break;
        case 'k':
        case 'arrowup':
          if (handlers.onPrevMail) {
            e.preventDefault();
            handlers.onPrevMail();
            return true;
          }
          break;
        case 'enter':
          if (handlers.onOpenMail) {
            e.preventDefault();
            handlers.onOpenMail();
            return true;
          }
          break;
        case 'r':
          if (handlers.onReply) {
            e.preventDefault();
            handlers.onReply();
            return true;
          }
          break;
        case 'a':
          if (handlers.onReplyAll) {
            e.preventDefault();
            handlers.onReplyAll();
            return true;
          }
          break;
        case 'f':
          if (handlers.onForward) {
            e.preventDefault();
            handlers.onForward();
            return true;
          }
          break;
        case 'e':
          if (handlers.onArchive) {
            e.preventDefault();
            handlers.onArchive();
            return true;
          }
          break;
        case 'u':
          if (handlers.onToggleUnread) {
            e.preventDefault();
            handlers.onToggleUnread();
            return true;
          }
          break;
        case 's':
          if (handlers.onToggleStar) {
            e.preventDefault();
            handlers.onToggleStar();
            return true;
          }
          break;
      }

      return false;
    },
  };
}

export const SHORTCUT_HELP_ITEMS: Array<{ keys: string; description: string; scope: string }> = [
  { keys: 'Cmd/Ctrl + K', description: '打开全局命令面板（切域名、跳转管理台、切主题）', scope: '全局' },
  { keys: 'c', description: '写新邮件', scope: '邮件工作台' },
  { keys: '/', description: '聚焦顶部全文搜索框', scope: '邮件工作台' },
  { keys: 'j / k 或 ↓ / ↑', description: '切换下一封 / 上一封邮件', scope: '邮件列表' },
  { keys: 'Enter', description: '打开 / 聚焦当前邮件正文', scope: '邮件列表' },
  { keys: 'r / a / f', description: '回复 / 回复全部 / 转发', scope: '读信区' },
  { keys: 'e', description: '归档当前邮件', scope: '列表 / 读信' },
  { keys: '#', description: '移至回收站', scope: '列表 / 读信' },
  { keys: 'u', description: '切换已读 / 未读', scope: '列表 / 读信' },
  { keys: 's', description: '星标 / 取消星标', scope: '列表 / 读信' },
  { keys: 'g 然后 u', description: '跳转至全部收件箱（Unified Inbox）', scope: '全局' },
  { keys: 'g 然后 d', description: '跳转至多域名管理台（管理员）', scope: '管理员' },
  { keys: 'Cmd/Ctrl + Enter', description: '发送当前邮件', scope: '写信弹窗' },
  { keys: '?', description: '显示 / 关闭快捷键速查表', scope: '全局' },
];
