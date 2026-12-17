import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { CavalryAssistant } from '../../src/renderer/features/assistant/CavalryAssistant.jsx';
import { getCavalryAssistantConversationStorageKey } from '../../src/renderer/features/assistant/cavalry-assistant-conversations.js';

const workbook = { id: 'sample', name: 'Sample' };
const chats = ['Rent', 'Groceries', 'Savings'].map((title, index) => ({
  id: title,
  title,
  updatedAt: `2026-05-0${index + 1}T10:00:00Z`,
  messages: [
    { id: 'question', role: 'user', text: `Review ${title}` },
    { id: 'answer', role: 'assistant', text: `${title} reviewed.` }
  ]
}));

function renderAssistant({ conversations = chats, invoke = vi.fn() } = {}) {
  const user = userEvent.setup();
  const save = vi.fn();
  const onClose = vi.fn();
  const storageKey = getCavalryAssistantConversationStorageKey(workbook);
  const storage = {
    getItem: (key) =>
      key === storageKey
        ? JSON.stringify({ activeConversationId: 'Savings', conversations })
        : null,
    setItem: vi.fn()
  };
  render(
    <main tabIndex={-1}>
      <CavalryAssistant
        activeRouteId="ledger"
        advisor={{ invoke, subscribe: () => () => {} }}
        conversationStorage={storage}
        downloads={{ save }}
        executeTool={vi.fn()}
        isOpen
        onClose={onClose}
        settings={{ provider: 'custom', model: 'Qwen' }}
        workbook={workbook}
      />
    </main>
  );
  return { user, save, onClose };
}

const button = (name) => screen.getByRole('button', { name });
const composer = () => screen.getByRole('textbox', { name: 'Message Cavalry' });
const history = () => screen.getByRole('region', { name: 'Conversation history' });

describe('Ask Cavalry chat history', () => {
  it('opens directly, moves through saved chats by keyboard and resumes the selected chat', async () => {
    const { user } = renderAssistant();
    const trigger = button('Chat history');
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger.getAttribute('aria-controls')).toBe(history().id);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('textbox', { name: 'Message Cavalry' })).toBeNull();
    expect(document.activeElement).toBe(button('Resume Savings'));
    expect(button('Resume Savings').getAttribute('aria-current')).toBe('true');
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(button('Resume Rent'));
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(button('Resume Groceries'));
    await user.keyboard('{Home}{ArrowDown}{Enter}');
    expect(screen.getByText('Groceries reviewed.')).not.toBeNull();
    expect(screen.queryByText('Savings reviewed.')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(document.activeElement).toBe(composer()));
  });

  it('preserves the draft when returning by Escape, Back or the current row', async () => {
    const { user, onClose } = renderAssistant();
    await user.type(composer(), 'An unfinished thought');
    await user.click(button('Chat history'));
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('Chat history'));
    await user.click(button('Chat history'));
    await user.click(button('Back to chat'));
    expect(document.activeElement).toBe(composer());
    await user.click(button('Chat history'));
    await user.click(button('Resume Savings'));
    expect(composer().value).toBe('An unfinished thought');
    expect(document.activeElement).toBe(composer());
  });

  it('makes empty history reachable from preferences and keeps a way back to chat', async () => {
    const { user } = renderAssistant({ conversations: [] });
    await user.click(button('Preferences'));
    await user.click(button('Chat history'));
    expect(screen.queryByText('Personalization')).toBeNull();
    expect(screen.getByText('No saved chats yet')).not.toBeNull();
    expect(document.activeElement).toBe(history());
    await user.click(button('Back to chat'));
    expect(document.activeElement).toBe(composer());
  });

  it('allows browsing during a reply and enables switching when it completes', async () => {
    let finish;
    const invoke = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { user } = renderAssistant({ invoke });
    await user.type(composer(), 'Summarize my plan{Enter}');
    await waitFor(() => expect(invoke).toHaveBeenCalled());
    await user.click(button('Chat history'));
    expect(button('Resume Rent').disabled).toBe(true);
    expect(screen.getByText(/when Cavalry finishes replying/)).not.toBeNull();
    await act(async () => {
      finish({
        ok: true,
        text: 'Summary ready.',
        message: { role: 'assistant', content: 'Summary ready.' }
      });
    });
    await waitFor(() => expect(button('Resume Rent').disabled).toBe(false));
    await user.click(button('Resume Rent'));
    expect(screen.getByText('Rent reviewed.')).not.toBeNull();
  });

  it.each(['Chat history', 'Export chat', 'Assistant settings'])(
    'keeps %s mounted across WebKit mouse focus changes until click',
    async (name) => {
      const { user, save } = renderAssistant();
      await user.click(button('More options'));
      const item = screen.getByRole('menuitem', { name });
      // WebKit focuses the nearest focusable ancestor on an uncancelled mouse press.
      if (fireEvent.mouseDown(item, { button: 0 })) screen.getByRole('main').focus();
      expect(item.isConnected).toBe(true);
      fireEvent.mouseUp(item);
      fireEvent.click(item);
      expect(screen.queryByRole('menu')).toBeNull();
      if (name === 'Chat history') expect(history()).not.toBeNull();
      if (name === 'Export chat') expect(save).toHaveBeenCalledOnce();
      if (name === 'Assistant settings') expect(screen.getByText('Personalization')).not.toBeNull();
    }
  );
});
