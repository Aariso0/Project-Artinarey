/** Window and Chat keyboard bindings, kept as plain functions so they can be tested alone. */

export const CHAT_INPUT_ID = 'chat-message';

export const WORKSPACE_TABS = ['tasks', 'sessions', 'premerge', 'audit', 'agents', 'mail'] as const;

export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

export type Shortcut =
  | { type: 'nextTab' }
  | { type: 'previousTab' }
  | { type: 'tab'; index: number }
  | { type: 'focusChat' }
  | { type: 'reconnect' }
  | { type: 'newSession' }
  | { type: 'toggleRead' }
  | { type: 'editMail' }
  | { type: 'deleteMail' };

/** Only the fields the key matchers read; a real KeyboardEvent satisfies it. */
export type KeyLike = {
  key: string;
  ctrlKey: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
};

function plainCtrl(event: KeyLike): boolean {
  return event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey;
}

/** Reconnect is the only binding that still runs while a dialog is open. */
export function matchShortcut(event: KeyLike, modalOpen = false): Shortcut | null {
  if (!event.ctrlKey || event.altKey || event.metaKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'r' && event.shiftKey) return { type: 'reconnect' };
  if (modalOpen) return null;
  if (key === 'tab') return event.shiftKey ? { type: 'previousTab' } : { type: 'nextTab' };
  if (plainCtrl(event) && /^[1-9]$/.test(key)) return { type: 'tab', index: Number(key) - 1 };
  if (plainCtrl(event) && key === 'k') return { type: 'focusChat' };
  if (plainCtrl(event) && key === 'n') return { type: 'newSession' };
  if (event.shiftKey) {
    if (key === 'u') return { type: 'toggleRead' };
    if (key === 'e') return { type: 'editMail' };
    if (key === 'backspace') return { type: 'deleteMail' };
  }
  return null;
}

/** The focus request is a state machine: one shortcut, one focus, then consumed. */
export function nextChatFocusSignal(signal: number): number {
  return signal + 1;
}

export function consumeChatFocusSignal(): number {
  return 0;
}

export function takeChatFocus(signal: number, focus: () => void, consumed: () => void): void {
  if (signal <= 0) return;
  focus();
  consumed();
}

/** Ctrl+Enter is bound only to the Chat input; Enter keeps its normal form submit. */
export function isChatSendShortcut(event: KeyLike, targetId?: string, modalOpen = false): boolean {
  return !modalOpen && plainCtrl(event) && event.key === 'Enter' && targetId === CHAT_INPUT_ID;
}

export function cycleWorkspaceTab(current: string, direction: 1 | -1): WorkspaceTab {
  const index = WORKSPACE_TABS.indexOf(current as WorkspaceTab);
  const from = index < 0 ? 0 : index;
  return WORKSPACE_TABS[(from + direction + WORKSPACE_TABS.length) % WORKSPACE_TABS.length]!;
}

export type ShortcutActions = {
  nextTab: () => void;
  previousTab: () => void;
  selectTab: (index: number) => void;
  focusChat: () => void;
  reconnect: () => void;
  newSession: () => void;
  toggleRead: () => void;
  editMail: () => void;
  deleteMail: () => void;
};

/** Window handler: preventDefault only for a binding that is actually acted on. */
export function createShortcutHandler(
  actions: ShortcutActions,
  isModalOpen: () => boolean,
): (event: KeyLike & { preventDefault: () => void }) => void {
  return (event) => {
    if (event.repeat) return;
    const shortcut = matchShortcut(event, isModalOpen());
    if (!shortcut) return;
    event.preventDefault();
    switch (shortcut.type) {
      case 'nextTab': actions.nextTab(); break;
      case 'previousTab': actions.previousTab(); break;
      case 'tab': actions.selectTab(shortcut.index); break;
      case 'focusChat': actions.focusChat(); break;
      case 'reconnect': actions.reconnect(); break;
      case 'newSession': actions.newSession(); break;
      case 'toggleRead': actions.toggleRead(); break;
      case 'editMail': actions.editMail(); break;
      case 'deleteMail': actions.deleteMail(); break;
    }
  };
}
