import React from 'react';
import { webcrypto } from 'node:crypto';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { NotesRoute } from '../../src/renderer/features/notes/NotesRoute.jsx';
import {
  readChatNotes,
  changeChatNotes
} from '../../src/renderer/features/assistant/cavalry-chat-notes.js';

afterEach(() => vi.unstubAllGlobals());

it('synchronizes ChatGPT with an open Notes window, protecting an active manual edit', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const w = makeBasicSpendingWorkbook();
  const today = '2026-09-10';
  const user = userEvent.setup();
  render(<NotesRoute workbook={w} services={{ today: () => today }} />);
  const text = screen.getByLabelText('Transaction notes');
  const send = async (operation, options = {}) => {
    const read = await readChatNotes(w);
    expect(read.error).toBeUndefined();
    let response;
    await act(async () => {
      response = await changeChatNotes(
        w,
        { notesRevision: read.result.notesRevision, operation, ...options },
        { today, requestId: crypto.randomUUID() }
      );
    });
    return response;
  };
  await user.type(text, today);
  const appended = await send('append', { text: '₱180 food cash' });
  expect(appended.error).toBeUndefined();
  expect(text.value).toEqual(today + '\n₱180 food cash');
  expect((await send('review')).result.ready).toBe(1);
  await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
  expect((await send('clear')).error.code).toBe('notes_busy');
  expect(text.value).toContain('food cash');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  const cleared = await send('clear');
  expect(text.value).toBe('');
  const undo = await send('undo', { recoveryId: cleared.result.recoveryId });
  expect(undo.error).toBeUndefined();
  expect(text.value).toContain('food cash');
  expect(screen.getByRole('button', { name: /Edit transaction 1/ })).toBeDefined();
});
