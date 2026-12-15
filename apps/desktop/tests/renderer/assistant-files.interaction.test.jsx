import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { CavalryAssistant } from '../../src/renderer/features/assistant/CavalryAssistant.jsx';
import { ActionMenu } from '../../src/renderer/shared/ActionMenu.jsx';
import {
  fitAttachmentHistory,
  processCompanionAttachments,
  prepareCompanionTurn,
  attachmentSharingLabel
} from '../../src/renderer/features/assistant/companion-file-attachments.js';

const settings = { provider: 'openai', hasApiKey: true, apiMode: 'responses' };
function setup(
  invoke = vi.fn(async (command) =>
    command === 'transcribeAudio'
      ? { ok: true, text: 'Private transcript' }
      : { ok: true, response: { id: 'test', output_text: 'Reviewed your files.', output: [] } }
  )
) {
  const storage = { getItem: () => null, setItem: vi.fn() };
  render(
    <CavalryAssistant
      isOpen
      advisor={{ invoke, subscribe: () => () => {} }}
      activeRouteId="ledger"
      settings={settings}
      conversationStorage={storage}
      workbook={{ id: 'test', name: 'Test workbook' }}
      executeTool={vi.fn()}
    />
  );
  const user = userEvent.setup();
  return {
    user,
    invoke,
    storage,
    panel: screen.getByRole('dialog', { name: 'Cavalry assistant' }),
    input: screen.getByLabelText('Message Cavalry'),
    send: () => user.click(screen.getByRole('button', { name: 'Send message' }))
  };
}

describe('Assistant attachments', () => {
  it('prepares a mixed drop on send and keeps file payloads out of saved chats and follow-ups', async () => {
    const { user, panel, send, invoke, storage, input } = setup();
    const files = [
      new File(['amount,category\n123,fruit'], 'list.csv', { type: 'text/csv' }),
      new File(['voice'], 'clip.mp3', { type: 'audio/mpeg' }),
      new File(['%PDF-document'], 'records.pdf', { type: 'application/pdf' }),
      new File(['do not include binary contents'], 'archive.zip', { type: 'application/zip' })
    ];
    expect(screen.getByLabelText('Choose files').hasAttribute('accept')).toBe(false);
    fireEvent.drop(panel, { dataTransfer: { types: ['Files'], files } });
    expect((await screen.findByLabelText('Files ready to send')).children).toHaveLength(4);
    expect(screen.getByText(/transcribe with OpenAI/i)).toBeTruthy();
    expect(screen.getByText(/File details only/)).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
    await user.type(input, 'Review this');
    await send();
    await screen.findByText('Reviewed your files.');
    expect(invoke.mock.calls[0]).toMatchObject([
      'transcribeAudio',
      { audioBase64: 'dm9pY2U=', mimeType: 'audio/mpeg' }
    ]);
    const payload = invoke.mock.calls[1][1];
    const content = payload.input.at(-1).content;
    expect(content[0].text).toContain('123,fruit');
    expect(content[0].text).toContain('Private transcript');
    expect(content[0].text).not.toContain('do not include binary contents');
    expect(content[1]).toEqual({
      type: 'input_file',
      filename: 'records.pdf',
      file_data: expect.stringMatching(/^data:application\/pdf;base64,/)
    });
    expect(screen.getByLabelText('Attached files').children).toHaveLength(4);
    await waitFor(() =>
      expect(JSON.stringify(storage.setItem.mock.calls)).toContain('records.pdf')
    );
    expect(JSON.stringify(storage.setItem.mock.calls)).not.toMatch(
      /fruit|transcript|;base64,|dm9pY2U=/
    );
    await user.type(input, 'What else?');
    await send();
    await waitFor(() => expect(invoke.mock.calls.length).toBe(3));
    expect(JSON.stringify(invoke.mock.calls[2][1].input)).not.toMatch(/fruit|transcript|;base64,/);
  });

  it('keeps the draft on transcription failure and permits removal after paste', async () => {
    const { user, input, send, invoke } = setup(vi.fn(async () => ({ ok: false })));
    await user.type(input, 'Keep this');
    fireEvent.paste(input, {
      clipboardData: { items: [{ kind: 'file', getAsFile: () => new File(['audio'], 'memo.mp3') }] }
    });
    await screen.findByText('memo.mp3');
    await send();
    expect((await screen.findByRole('alert')).textContent).toContain('Could not transcribe');
    expect(input.value).toBe('Keep this');
    expect(invoke).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Remove memo.mp3' }));
    expect(screen.queryByText('memo.mp3')).toBeNull();
  });

  it('does not send a cancelled transcription, even if it succeeds later', async () => {
    let resolve;
    const invoke = vi.fn(async (command) =>
      command === 'transcribeAudio'
        ? new Promise((done) => {
            resolve = done;
          })
        : { ok: true }
    );
    const { user, panel, send } = setup(invoke);
    fireEvent.drop(panel, { dataTransfer: { files: [new File(['audio'], 'voice.mp3')] } });
    await screen.findByText('voice.mp3');
    await send();
    await waitFor(() => expect(resolve).toBeDefined());
    await user.click(screen.getByRole('button', { name: 'Stop Cavalry' }));
    resolve({ ok: true, text: 'cancelled' });
    await screen.findByRole('button', { name: 'Send message' });
    expect(invoke.mock.calls.map((call) => call[0])).toEqual(['transcribeAudio', 'cancel']);
    expect(screen.getByText('voice.mp3')).toBeTruthy();
  });

  it('keeps audio and unsupported documents local with a custom model and enforces budgets', async () => {
    const advisor = { invoke: vi.fn() };
    const signal = new AbortController().signal;
    const local = { provider: 'custom' };
    const files = [
      new File(['secret'], 'audio.mp3'),
      new File(['private'], 'report.pdf'),
      new File(['x'.repeat(40000)], 'report.txt'),
      new File(['movie'], 'movie.mp4')
    ];
    const { attachments } = await processCompanionAttachments(files, {
      existingAttachments: [],
      createId: vi.fn()
    });
    expect(attachmentSharingLabel(attachments[0], local)).toBe('File details only');
    const prepared = await prepareCompanionTurn(attachments, { settings: local, signal, advisor });
    expect(prepared.evidence[2].text.length).toBe(32768);
    expect(prepared.evidence[2].truncated).toBe(true);
    expect(prepared.documents).toEqual([]);
    expect(prepared.images).toEqual([]);
    expect(JSON.stringify(prepared)).not.toMatch(/private|secret/);
    expect(advisor.invoke).not.toHaveBeenCalled();
    const item = { kind: 'image', dataUrl: 'data:image/png;base64,YWJj' };
    const older = { content: 'history', images: [item] };
    const newer = {
      content: 'later',
      images: [{ kind: 'file' }, item, { kind: 'image', dataUrl: '' }]
    };
    expect(fitAttachmentHistory([older, newer], Array(49).fill(item))).toEqual([
      { ...older, images: [] },
      { ...newer, images: [item] }
    ]);
    const excess = await processCompanionAttachments(files, {
      existingAttachments: Array(49).fill(item),
      createId: vi.fn()
    });
    expect(excess.attachments).toHaveLength(1);
    expect(excess.errors).toHaveLength(1);
  });

  it('validates the whole batch before calling transcription', async () => {
    const advisor = { invoke: vi.fn() };
    const signal = new AbortController().signal;
    const { attachments } = await processCompanionAttachments(
      [new File(['sound'], 'memo.mp3'), new File(['a\0b'], 'binary.txt')],
      { createId: vi.fn(), existingAttachments: [] }
    );
    await expect(prepareCompanionTurn(attachments, { settings, advisor, signal })).rejects.toThrow(
      /binary/
    );
    const big = { ...attachments[0], sizeBytes: 10 * 1024 * 1024 };
    await expect(prepareCompanionTurn([big, big], { settings, advisor, signal })).rejects.toThrow(
      /limit/
    );
    expect(advisor.invoke).not.toHaveBeenCalled();
  });

  it('prevents file navigation outside the assistant without capturing normal text', () => {
    setup();
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ['Files'] } })).toBe(false);
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ['text/plain'] } })).toBe(true);
  });
});

it('preserves focus until WebKit dispatches the click in a row menu', async () => {
  const edit = vi.fn();
  render(
    <main tabIndex={-1}>
      <ActionMenu>
        <summary>Actions</summary>
        <div className="action-menu-popover">
          <button onClick={edit}>Edit</button>
        </div>
      </ActionMenu>
    </main>
  );
  await userEvent.setup().click(screen.getByText('Actions'));
  const button = screen.getByRole('button', { name: 'Edit' });
  expect(fireEvent.mouseDown(button, { button: 0 })).toBe(false);
  expect(fireEvent.mouseDown(button, { button: 2 })).toBe(true);
  fireEvent.click(button);
  expect(edit).toHaveBeenCalledOnce();
  expect(screen.getByText('Actions').closest('details').open).toBe(false);
});
