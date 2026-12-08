import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatView } from './components.tsx';
import {
  CHAT_INPUT_ID, WORKSPACE_TABS, consumeChatFocusSignal, createShortcutHandler,
  cycleWorkspaceTab, isChatSendShortcut, matchShortcut, nextChatFocusSignal, takeChatFocus,
  type KeyLike,
} from './shortcuts.ts';

function key(value: string, extra: Partial<KeyLike> = {}): KeyLike {
  return { key: value, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...extra };
}

function shortcutEvent(value: string, extra: Partial<KeyLike> = {}) {
  let prevented = 0;
  const event = { ...key(value, extra), preventDefault: () => { prevented++; } };
  return { event, prevented: () => prevented };
}

test('Ctrl+Tab and Ctrl+Shift+Tab cycle the six workspace tabs in order', () => {
  assert.deepEqual([...WORKSPACE_TABS], ['tasks', 'sessions', 'premerge', 'audit', 'agents', 'mail']);
  assert.deepEqual(matchShortcut(key('Tab', { ctrlKey: true })), { type: 'nextTab' });
  assert.deepEqual(matchShortcut(key('Tab', { ctrlKey: true, shiftKey: true })), { type: 'previousTab' });
  assert.equal(matchShortcut(key('Tab')), null);
  assert.equal(matchShortcut(key('Tab', { ctrlKey: true, altKey: true })), null);
  assert.equal(matchShortcut(key('Tab', { metaKey: true })), null);

  assert.equal(cycleWorkspaceTab('tasks', 1), 'sessions');
  assert.equal(cycleWorkspaceTab('sessions', 1), 'premerge');
  assert.equal(cycleWorkspaceTab('premerge', 1), 'audit');
  assert.equal(cycleWorkspaceTab('audit', 1), 'agents');
  assert.equal(cycleWorkspaceTab('agents', 1), 'mail');
  assert.equal(cycleWorkspaceTab('mail', 1), 'tasks');
  assert.equal(cycleWorkspaceTab('tasks', -1), 'mail');
});

test('Ctrl+1 through Ctrl+9 map to tab positions and Ctrl+0 is unbound', () => {
  for (let digit = 1; digit <= 9; digit++) {
    assert.deepEqual(matchShortcut(key(String(digit), { ctrlKey: true })), {
      type: 'tab', index: digit - 1,
    }, `Ctrl+${digit} maps to position ${digit}`);
  }
  assert.equal(matchShortcut(key('0', { ctrlKey: true })), null);
  assert.equal(matchShortcut(key('1')), null);
  assert.equal(matchShortcut(key('1', { ctrlKey: true, shiftKey: true })), null);
});

test('Ctrl+K focuses Chat and Ctrl+N starts a new session', () => {
  assert.deepEqual(matchShortcut(key('K', { ctrlKey: true })), { type: 'focusChat' });
  assert.deepEqual(matchShortcut(key('k', { ctrlKey: true })), { type: 'focusChat' });
  assert.equal(matchShortcut(key('K', { ctrlKey: true, shiftKey: true })), null);
  assert.deepEqual(matchShortcut(key('N', { ctrlKey: true })), { type: 'newSession' });
  assert.deepEqual(matchShortcut(key('n', { ctrlKey: true })), { type: 'newSession' });
  assert.equal(matchShortcut(key('N', { ctrlKey: true, shiftKey: true })), null);
  assert.equal(matchShortcut(key('Enter', { ctrlKey: true })), null, 'Chat send is bound on the input');
});

test('Ctrl+Shift+U, Ctrl+Shift+E and Ctrl+Shift+Backspace resolve mail actions', () => {
  assert.deepEqual(matchShortcut(key('U', { ctrlKey: true, shiftKey: true })), { type: 'toggleRead' });
  assert.deepEqual(matchShortcut(key('u', { ctrlKey: true, shiftKey: true })), { type: 'toggleRead' });
  assert.deepEqual(matchShortcut(key('E', { ctrlKey: true, shiftKey: true })), { type: 'editMail' });
  assert.deepEqual(matchShortcut(key('e', { ctrlKey: true, shiftKey: true })), { type: 'editMail' });
  assert.deepEqual(matchShortcut(key('Backspace', { ctrlKey: true, shiftKey: true })), { type: 'deleteMail' });
  assert.equal(matchShortcut(key('U', { ctrlKey: true })), null);
  assert.equal(matchShortcut(key('E', { ctrlKey: true })), null);
  assert.equal(matchShortcut(key('Backspace', { ctrlKey: true })), null);
});

test('a dialog blocks every shortcut except Ctrl+Shift+R', () => {
  assert.deepEqual(matchShortcut(key('R', { ctrlKey: true, shiftKey: true }), true), { type: 'reconnect' });
  for (const event of [
    key('Tab', { ctrlKey: true }),
    key('Tab', { ctrlKey: true, shiftKey: true }),
    key('1', { ctrlKey: true }),
    key('K', { ctrlKey: true }),
    key('R', { ctrlKey: true }),
    key('N', { ctrlKey: true }),
    key('U', { ctrlKey: true, shiftKey: true }),
    key('E', { ctrlKey: true, shiftKey: true }),
    key('Backspace', { ctrlKey: true, shiftKey: true }),
  ]) {
    assert.equal(matchShortcut(event, true), null, `${event.key} is ignored with a dialog open`);
  }
});

test('Ctrl+Enter sends only from the Chat input; plain Enter keeps its form submit', () => {
  assert.equal(isChatSendShortcut(key('Enter', { ctrlKey: true }), CHAT_INPUT_ID), true);
  assert.equal(isChatSendShortcut(key('Enter'), CHAT_INPUT_ID), false);
  assert.equal(isChatSendShortcut(key('Enter', { ctrlKey: true }), 'chat-persona'), false);
  assert.equal(isChatSendShortcut(key('Enter', { ctrlKey: true }), CHAT_INPUT_ID, true), false);
  assert.equal(isChatSendShortcut(key('Enter', { ctrlKey: true, shiftKey: true }), CHAT_INPUT_ID), false);
});

test('the window handler acts once per shortcut and prevents each handled default', () => {
  const calls: string[] = [];
  let modal = false;
  const handler = createShortcutHandler({
    nextTab: () => calls.push('next'),
    previousTab: () => calls.push('previous'),
    selectTab: (index) => calls.push(`tab:${index}`),
    focusChat: () => calls.push('focus'),
    reconnect: () => calls.push('reconnect'),
    newSession: () => calls.push('newSession'),
    toggleRead: () => calls.push('toggleRead'),
    editMail: () => calls.push('editMail'),
    deleteMail: () => calls.push('deleteMail'),
  }, () => modal);

  const presses: Array<[string, Partial<KeyLike>]> = [
    ['Tab', { ctrlKey: true }],
    ['Tab', { ctrlKey: true, shiftKey: true }],
    ['5', { ctrlKey: true }],
    ['K', { ctrlKey: true }],
    ['N', { ctrlKey: true }],
    ['U', { ctrlKey: true, shiftKey: true }],
    ['E', { ctrlKey: true, shiftKey: true }],
    ['Backspace', { ctrlKey: true, shiftKey: true }],
    ['R', { ctrlKey: true, shiftKey: true }],
    ['0', { ctrlKey: true }],
    ['Enter', {}],
  ];
  let prevented = 0;
  for (const [value, extra] of presses) {
    const press = shortcutEvent(value, extra);
    handler(press.event);
    prevented += press.prevented();
  }
  assert.deepEqual(calls, ['next', 'previous', 'tab:4', 'focus', 'newSession', 'toggleRead', 'editMail', 'deleteMail', 'reconnect']);
  assert.equal(prevented, calls.length, 'unbound keys never have their default prevented');

  modal = true;
  const blocked = shortcutEvent('K', { ctrlKey: true });
  handler(blocked.event);
  const allowed = shortcutEvent('R', { ctrlKey: true, shiftKey: true });
  handler(allowed.event);
  assert.deepEqual(calls.slice(9), ['reconnect'], 'reconnect still runs while a dialog is open');
  assert.equal(blocked.prevented(), 0);
  assert.equal(allowed.prevented(), 1);
});

test('the window handler ignores repeated keydowns', () => {
  const calls: string[] = [];
  const handler = createShortcutHandler({
    nextTab: () => calls.push('next'),
    previousTab: () => calls.push('previous'),
    selectTab: (index) => calls.push(`tab:${index}`),
    focusChat: () => calls.push('focus'),
    reconnect: () => calls.push('reconnect'),
    newSession: () => calls.push('newSession'),
    toggleRead: () => calls.push('toggleRead'),
    editMail: () => calls.push('editMail'),
    deleteMail: () => calls.push('deleteMail'),
  }, () => false);

  const repeat = shortcutEvent('K', { ctrlKey: true, repeat: true });
  handler(repeat.event);
  assert.deepEqual(calls, []);
  assert.equal(repeat.prevented(), 0, 'an ignored repeat keeps its default');

  const first = shortcutEvent('K', { ctrlKey: true });
  handler(first.event);
  assert.deepEqual(calls, ['focus']);
});

test('a Chat focus request is one-shot so sidebar re-entry does not refocus', () => {
  let signal = 0;
  const focused: string[] = [];
  const request = () => { signal = nextChatFocusSignal(signal); };
  const deliver = () => takeChatFocus(
    signal,
    () => { focused.push('focus'); },
    () => { signal = consumeChatFocusSignal(); },
  );

  request();
  deliver();
  deliver();
  assert.deepEqual(focused, ['focus'], 'the second render after focus does not refocus');

  request();
  deliver();
  assert.deepEqual(focused, ['focus', 'focus'], 'a later shortcut can request focus again');
  assert.equal(signal, 0);
});

test('the Chat composer exposes the input used by the focus and send bindings', () => {
  const html = renderToStaticMarkup(createElement(ChatView, {
    replies: [], personas: [{ id: 'agent-0', label: 'senior-dev' }], selectedPersonaId: 'agent-0',
    onSelectPersona: () => {}, onSend: async () => true, busy: false,
  }));
  assert.ok(html.includes(`id="${CHAT_INPUT_ID}"`), 'the bound id belongs to the Chat message field');
  assert.match(html, /<form class="chat-composer"/);
  assert.match(html, /type="submit"[^>]*><span>Send<\/span><\/button>/);
  assert.equal(html.match(/<input\b/g)?.length, 1, 'the message stays a single-line input');
});
