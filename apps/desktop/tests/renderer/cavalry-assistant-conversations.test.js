import { describe, expect, it, vi } from 'vitest';

import {
  COMPANION_IMAGE_ATTACHMENT_MAX_COUNT,
  COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES
} from '../../src/renderer/features/assistant/companion-image-attachments.js';
import {
  getCavalryAssistantConversationActivityStorageKey,
  getCavalryAssistantConversationStorageKey,
  hasCavalryAssistantConversationActivity,
  loadCavalryAssistantConversationState,
  saveCavalryAssistantConversationState,
  selectCavalryAssistantConversation,
  startNewCavalryAssistantConversation,
  updateActiveCavalryAssistantConversation
} from '../../src/renderer/features/assistant/cavalry-assistant-conversations.js';

function createMemoryStorage() {
  const entries = new Map();
  return {
    getItem: vi.fn((key) => entries.get(key) || null),
    setItem: vi.fn((key, value) => entries.set(key, value)),
    entries
  };
}

describe('Cavalry assistant conversations', () => {
  it('stores titled conversations separately for each workbook and restores the active chat', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'workbook-one', name: 'One' };
    let state = loadCavalryAssistantConversationState(workbook, { storage });

    state = updateActiveCavalryAssistantConversation(
      state,
      [
        {
          id: 'message-1',
          role: 'user',
          text: 'Review my unusually large transactions from this month',
          createdAt: '2026-07-12T01:00:00.000Z'
        },
        {
          id: 'message-2',
          role: 'assistant',
          text: 'I found three.',
          createdAt: '2026-07-12T01:00:01.000Z'
        }
      ],
      { createId: () => 'conversation-one', now: () => '2026-07-12T01:00:01.000Z' }
    );
    expect(saveCavalryAssistantConversationState(state, { storage })).toEqual({
      ok: true,
      degraded: false
    });

    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    expect(restored.activeConversationId).toBe('conversation-one');
    expect(restored.conversations[0]).toMatchObject({
      id: 'conversation-one',
      title: 'Review my unusually large transactions from thi…'
    });
    expect(restored.conversations[0].messages.map((message) => message.text)).toEqual([
      'Review my unusually large transactions from this month',
      'I found three.'
    ]);
    expect(storage.entries.get(getCavalryAssistantConversationActivityStorageKey(workbook))).toBe(
      '1'
    );
    expect(hasCavalryAssistantConversationActivity(workbook, { storage })).toBe(true);

    const otherWorkbook = loadCavalryAssistantConversationState(
      { id: 'workbook-two', name: 'Two' },
      { storage }
    );
    expect(otherWorkbook.conversations).toEqual([]);
    expect(getCavalryAssistantConversationStorageKey(workbook)).not.toBe(
      getCavalryAssistantConversationStorageKey({ id: 'workbook-two' })
    );
  });

  it('reads old activity hints without letting them overwrite another workbook’s transcript', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'one' };
    const sibling = { id: 'one.activity.v1' };
    const oldHint = getCavalryAssistantConversationStorageKey(workbook) + '.activity.v1';
    storage.setItem(oldHint, '1');
    expect(hasCavalryAssistantConversationActivity(workbook, { storage })).toBe(true);
    for (const source of [sibling, workbook]) {
      const state = updateActiveCavalryAssistantConversation(
        loadCavalryAssistantConversationState(source, { storage }),
        [{ role: 'user', text: source.id }]
      );
      saveCavalryAssistantConversationState(state, { storage });
    }
    expect(getCavalryAssistantConversationActivityStorageKey(workbook)).not.toBe(
      getCavalryAssistantConversationStorageKey(sibling)
    );
    for (const source of [sibling, workbook]) {
      const restored = loadCavalryAssistantConversationState(source, { storage });
      expect(restored.conversations[0].messages[0].text).toBe(source.id);
    }
  });

  it('starts a blank chat without deleting history and can select an earlier conversation', () => {
    const initial = {
      scopeKey: 'test',
      activeConversationId: 'conversation-one',
      conversations: [{ id: 'conversation-one', messages: [{ role: 'user', text: 'Hello' }] }]
    };
    const blank = startNewCavalryAssistantConversation(initial);
    expect(blank.activeConversationId).toBe('');
    expect(blank.conversations).toEqual(initial.conversations);
    expect(selectCavalryAssistantConversation(blank, 'conversation-one').activeConversationId).toBe(
      'conversation-one'
    );
  });

  it('recovers stale selections without overriding an intentionally blank chat', () => {
    const workbook = { id: 'stale-selection' };
    const storage = createMemoryStorage();
    const key = getCavalryAssistantConversationStorageKey(workbook);
    storage.setItem(
      key,
      JSON.stringify({
        version: 1,
        activeConversationId: 'removed',
        conversations: [
          null,
          { id: 'removed', messages: [null, { role: 'system', text: 'internal' }] },
          { id: 'older', updatedAt: '2026-06-01', messages: [{ role: 'user', content: 'First' }] },
          { id: 'latest', updatedAt: '2026-06-03', messages: [{ role: 'user', text: 'Third' }] },
          { id: 'middle', updatedAt: '2026-06-02', messages: [{ role: 'user', content: 'Second' }] }
        ]
      })
    );
    const recovered = loadCavalryAssistantConversationState(workbook, { storage });
    expect(recovered.activeConversationId).toBe('latest');
    expect(recovered.conversations.map((item) => item.id)).toEqual(['older', 'latest', 'middle']);
    saveCavalryAssistantConversationState(startNewCavalryAssistantConversation(recovered), {
      storage
    });
    expect(loadCavalryAssistantConversationState(workbook, { storage }).activeConversationId).toBe(
      ''
    );
  });

  it('keeps valid messages and independently selectable chats when IDs or records are damaged', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'damaged' };
    const invalid = { toString: null };
    storage.setItem(
      getCavalryAssistantConversationStorageKey(workbook),
      JSON.stringify({
        activeConversationId: 'thread',
        conversations: [
          {
            id: 'thread',
            messages: [
              { id: 'turn', role: 'user', text: 'Question', attachments: [null, {}, true] },
              { role: 'user', text: invalid },
              { role: 'assistant', content: [{ type: invalid, text: 'bad' }] },
              { role: 'assistant', final: false, text: 'draft' },
              { role: 'assistant', recordType: 'transient', text: 'delta' },
              {
                id: 'turn',
                role: 'assistant',
                text: 'Answer',
                references: [{ kind: invalid }],
                receipts: [{ kind: 'action_receipt', amount: invalid }]
              }
            ]
          },
          { id: 'thread', messages: [{ role: 'user', text: 'Keep me too' }] },
          { id: 'thread_2', messages: [{ role: 'user', text: 'Already unique' }] }
        ]
      })
    );
    const loaded = loadCavalryAssistantConversationState(workbook, { storage });
    const [first, second, third] = loaded.conversations;
    expect(first.messages.map(({ id, text }) => [id, text])).toEqual([
      ['turn', 'Question'],
      ['turn_2', 'Answer']
    ]);
    expect(first.messages[0].attachments).toEqual([]);
    expect(first.messages[1].receipts[0].amount).toBeNull();
    expect(third.id).toBe('thread_2');
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    const updated = updateActiveCavalryAssistantConversation(
      selectCavalryAssistantConversation(loaded, second.id),
      [{ role: 'user', text: 'Changed' }]
    );
    saveCavalryAssistantConversationState(updated, { storage });
    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    expect(restored.conversations.map((chat) => chat.messages[0].text)).toEqual([
      'Question',
      'Changed',
      'Already unique'
    ]);
    expect(restored.conversations[0].messages[1].receipts[0].amount).toBeNull();
  });

  it('does not overwrite stored conversations with an empty drawer after a failed read', () => {
    const workbook = { id: 'temporary-failure' };
    const storage = createMemoryStorage();
    const key = getCavalryAssistantConversationStorageKey(workbook);
    storage.setItem(
      key,
      JSON.stringify({
        conversations: [{ id: 'old', messages: [{ role: 'user', text: 'Still here' }] }]
      })
    );
    storage.getItem.mockImplementationOnce(() => {
      throw new Error('temporarily unavailable');
    });
    const empty = loadCavalryAssistantConversationState(workbook, { storage });
    saveCavalryAssistantConversationState(empty, { storage });
    expect(loadCavalryAssistantConversationState(workbook, { storage }).activeConversationId).toBe(
      'old'
    );
  });

  it('imports persisted Advisor threads when no drawer history exists yet', () => {
    const storage = createMemoryStorage();
    const state = loadCavalryAssistantConversationState(
      {
        id: 'legacy-workbook',
        settings: { activeAdvisorThreadId: 'thread-1' },
        advisorThreads: [
          {
            id: 'thread-1',
            title: 'Earlier workbook review',
            messages: [
              {
                id: 'legacy-message',
                role: 'user',
                text: 'Check my budget',
                createdAt: '2026-07-01T01:00:00.000Z'
              }
            ]
          }
        ]
      },
      { storage }
    );

    expect(state.activeConversationId).toBe('thread-1');
    expect(state.conversations[0].title).toBe('Earlier workbook review');
  });

  it('adds workbook Advisor threads to existing local chats without replacing the active chat', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'combined-workbook' };
    let localState = loadCavalryAssistantConversationState(workbook, { storage });
    localState = updateActiveCavalryAssistantConversation(
      localState,
      [{ id: 'local-message', role: 'user', text: 'Current drawer chat' }],
      { createId: () => 'local-conversation', now: () => '2026-07-12T02:00:00.000Z' }
    );
    saveCavalryAssistantConversationState(localState, { storage });

    const combined = loadCavalryAssistantConversationState(
      {
        ...workbook,
        settings: { activeAdvisorThreadId: 'legacy-thread' },
        advisorThreads: [
          {
            id: 'legacy-thread',
            title: 'Legacy workbook chat',
            messages: [{ id: 'legacy-message', role: 'user', text: 'Earlier chat' }]
          }
        ]
      },
      { storage }
    );

    expect(combined.activeConversationId).toBe('local-conversation');
    expect(combined.conversations.map((conversation) => conversation.id)).toEqual([
      'local-conversation',
      'legacy-thread'
    ]);
  });

  it('resolves active chats and interrupted turns after merging workbook and local history', () => {
    const storage = createMemoryStorage();
    const question = { id: 'question', role: 'user', text: 'Review this' };
    const workbook = {
      id: 'mixed-history',
      advisorThreads: [
        {
          id: 'shared',
          messages: [question, { id: 'answer', role: 'assistant', text: 'Reviewed' }]
        },
        { id: 'workbook-only', messages: [{ role: 'user', text: 'Previous chat' }] }
      ]
    };
    storage.setItem(
      getCavalryAssistantConversationStorageKey(workbook),
      JSON.stringify({
        activeConversationId: 'workbook-only',
        conversations: [{ id: 'shared', messages: [question] }]
      })
    );
    const state = loadCavalryAssistantConversationState(workbook, { storage });
    expect(state.activeConversationId).toBe('workbook-only');
    expect(state.conversations[0].messages.map((message) => message.text)).toEqual([
      'Review this',
      'Reviewed'
    ]);
  });

  it('never persists embedded image bytes and retries with tighter limits on quota failure', () => {
    const entries = new Map();
    const storage = {
      getItem: (key) => entries.get(key) || null,
      setItem: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('Quota exceeded');
        })
        .mockImplementation((key, value) => entries.set(key, value))
    };
    const state = {
      scopeKey: 'image-history',
      activeConversationId: 'conversation',
      conversations: [
        {
          id: 'conversation',
          messages: [
            {
              id: 'message',
              role: 'user',
              text: 'Review this',
              attachments: [{ id: 'image', dataUrl: 'data:image/png;base64,AAAA' }]
            }
          ]
        }
      ]
    };

    expect(saveCavalryAssistantConversationState(state, { storage })).toEqual({
      ok: true,
      degraded: true
    });
    expect(
      JSON.parse(entries.get('image-history')).conversations[0].messages[0].attachments[0]
    ).toMatchObject({ dataUrl: '', storageUnavailable: true });
  });

  it('keeps only file metadata in live and restored messages alongside legacy images', () => {
    const workbook = { id: 'mixed-attachments' };
    const storage = createMemoryStorage();
    const files = [
      ['audio', 'sample.mp3', 'audio/mpeg'],
      ['video', 'clip.mov', 'video/quicktime'],
      ['document', 'invoice.pdf', 'application/pdf'],
      ['text', 'notes.txt', 'text/plain'],
      ['file', 'data.xyz', 'application/octet-stream']
    ].map(([kind, name, mimeType]) => ({ id: kind, kind, name, mimeType, sizeBytes: 123 }));
    const attachments = files.map((file) => ({
      ...file,
      path: '/private/file',
      dataUrl: 'data:application/octet-stream;base64,SECRET',
      content: 'private body',
      extractedText: 'private notes',
      bytes: new Uint8Array([1, 2, 3])
    }));
    attachments.push({
      id: 'old-image',
      filename: 'photo.png',
      mime_type: 'image/png',
      size: 42,
      dataUrl: 'data:image/png;base64,AAAA'
    });
    const state = updateActiveCavalryAssistantConversation(
      loadCavalryAssistantConversationState(workbook, { storage }),
      [{ role: 'user', attachments }]
    );
    expect(state.conversations[0].title).toBe('sample.mp3');
    expect(state.conversations[0].messages[0].attachments.slice(0, -1)).toEqual(files);
    saveCavalryAssistantConversationState(state, { storage });
    expect(storage.getItem(state.scopeKey)).not.toMatch(/private|data:|SECRET|extractedText|bytes/);
    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    expect(restored.conversations[0].messages[0].attachments).toEqual([
      ...files,
      {
        id: 'old-image',
        kind: 'image',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 42,
        dataUrl: '',
        storageUnavailable: true
      }
    ]);
  });

  it('keeps recent images within the session budget without mutating older chat snapshots', () => {
    const image = { name: 'sample.png', dataUrl: 'data:image/png;base64,AAAA' };
    const older = updateActiveCavalryAssistantConversation({ scopeKey: 'image-budget' }, [
      { role: 'user', attachments: [image] }
    ]);
    const fresh = updateActiveCavalryAssistantConversation(
      startNewCavalryAssistantConversation(older),
      [{ role: 'user', attachments: Array(COMPANION_IMAGE_ATTACHMENT_MAX_COUNT).fill(image) }]
    );
    expect(older.conversations[0].messages[0].attachments[0].dataUrl).toBe(image.dataUrl);
    expect(fresh.conversations[0].messages[0].attachments[0]).toMatchObject({
      name: image.name,
      dataUrl: '',
      storageUnavailable: true
    });
    expect(fresh.conversations[1].messages[0].attachments.every((item) => item.dataUrl)).toBe(true);
    const huge =
      'data:image/png;base64,' + 'A'.repeat(COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES * 2);
    const latest = updateActiveCavalryAssistantConversation(fresh, (messages) =>
      messages.concat({
        role: 'user',
        text: 'Huge image',
        attachments: [{ ...image, dataUrl: huge }]
      })
    );
    expect(latest.conversations[1].messages.at(-1).attachments[0].dataUrl).toBe('');
    const storage = createMemoryStorage();
    saveCavalryAssistantConversationState(latest, { storage });
    expect(storage.getItem(latest.scopeKey).length).toBeLessThan(20_000);
  });

  it('retains the active turn under a tight quota and leaves the last good write intact when full', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'quota' };
    const key = getCavalryAssistantConversationStorageKey(workbook);
    let limit = 800;
    storage.setItem.mockImplementation((name, value) => {
      if (value.length > limit) throw new DOMException('Storage full', 'QuotaExceededError');
      storage.entries.set(name, value);
    });
    const state = {
      scopeKey: key,
      activeConversationId: 'active',
      conversations: [
        {
          id: 'active',
          updatedAt: '2026-03-01',
          messages: [
            { role: 'user', text: 'Earlier' },
            { role: 'assistant', text: 'Long'.repeat(1_000) },
            { role: 'user', text: 'Latest' },
            { role: 'assistant', text: 'Answer' }
          ]
        },
        {
          id: 'newer',
          updatedAt: '2026-03-02',
          messages: [{ role: 'user', text: 'Large'.repeat(300) }]
        }
      ]
    };
    expect(saveCavalryAssistantConversationState(state, { storage })).toEqual({
      ok: true,
      degraded: true
    });
    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    expect(restored.activeConversationId).toBe('active');
    expect(restored.conversations[0].messages.map((item) => item.text)).toEqual([
      'Latest',
      'Answer'
    ]);
    expect(hasCavalryAssistantConversationActivity(workbook, { storage })).toBe(true);
    expect(state.conversations[0].messages).toHaveLength(4);

    const previous = storage.getItem(key);
    limit = 0;
    state.conversations[0].messages[3].text = 'Changed';
    expect(saveCavalryAssistantConversationState(state, { storage })).toMatchObject({
      ok: false,
      reason: 'write_failed'
    });
    expect(storage.getItem(key)).toBe(previous);
  });

  it('bounds stored conversation and message history while retaining the active chat', () => {
    const storage = createMemoryStorage();
    const conversations = Array.from({ length: 30 }, (_unused, conversationIndex) => ({
      id: `conversation-${conversationIndex}`,
      updatedAt: `2026-07-${String(conversationIndex + 1).padStart(2, '0')}T00:00:00.000Z`,
      messages: Array.from({ length: 170 }, (_message, messageIndex) => ({
        id: `message-${conversationIndex}-${messageIndex}`,
        role: messageIndex % 2 === 0 ? 'user' : 'assistant',
        text: `Message ${messageIndex}`,
        attachments:
          messageIndex === 169 ? [{ id: 'image', dataUrl: 'data:image/png;base64,AAAA' }] : []
      }))
    }));
    const state = {
      scopeKey: 'bounded-history',
      activeConversationId: 'conversation-0',
      conversations
    };

    expect(saveCavalryAssistantConversationState(state, { storage })).toEqual({
      ok: true,
      degraded: true
    });
    const serialized = JSON.parse(storage.entries.get(state.scopeKey));
    expect(serialized.conversations).toHaveLength(24);
    expect(
      serialized.conversations.some((conversation) => conversation.id === 'conversation-0')
    ).toBe(true);
    expect(
      serialized.conversations.every((conversation) => conversation.messages.length <= 160)
    ).toBe(true);
    expect(JSON.stringify(serialized)).not.toContain('data:image/');
  });

  it('persists normalized record references with assistant messages', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'reference-workbook' };
    let state = loadCavalryAssistantConversationState(workbook, { storage });
    state = updateActiveCavalryAssistantConversation(
      state,
      [
        {
          id: 'assistant-reference-message',
          role: 'assistant',
          text: 'Cash has a balance of ₱5,000.',
          references: [
            {
              id: 'account:cash',
              token: 'Cash',
              aliases: ['Cash account', 'Cash'],
              label: 'Cash',
              kind: 'account',
              source_refs: ['account:cash'],
              detail: { balance: 5000, currency: 'PHP' }
            }
          ]
        }
      ],
      { createId: () => 'reference-conversation', now: () => '2026-07-14T01:00:00.000Z' }
    );

    saveCavalryAssistantConversationState(state, { storage });
    const restored = loadCavalryAssistantConversationState(workbook, { storage });

    expect(restored.conversations[0].messages[0].references).toEqual([
      {
        id: 'account:cash',
        token: 'Cash',
        aliases: ['Cash account', 'Cash'],
        label: 'Cash',
        kind: 'account',
        source_refs: ['account:cash'],
        detail: { balance: 5000, currency: 'PHP' }
      }
    ]);
  });

  it('drops malformed record references before writing or restoring conversation state', () => {
    const storage = createMemoryStorage();
    const state = {
      scopeKey: 'malformed-reference-history',
      activeConversationId: 'conversation',
      conversations: [
        {
          id: 'conversation',
          messages: [
            {
              id: 'message',
              role: 'assistant',
              text: 'Review Cash.',
              references: [
                {
                  token: 'Cash',
                  kind: 'account',
                  source_refs: ['account:cash'],
                  aliases: ['Cash']
                },
                { token: '', kind: 'account', source_refs: ['account:cash'] },
                { token: 'Fake', kind: 'unknown', source_refs: ['unknown:fake'] },
                { token: 'Wrong prefix', kind: 'account', source_refs: ['transaction:one'] },
                null
              ]
            }
          ]
        }
      ]
    };

    saveCavalryAssistantConversationState(state, { storage });
    const serialized = JSON.parse(storage.entries.get(state.scopeKey));

    expect(serialized.conversations[0].messages[0].references).toHaveLength(1);
    expect(serialized.conversations[0].messages[0].references[0]).toMatchObject({
      token: 'Cash',
      kind: 'account',
      source_refs: ['account:cash']
    });
  });

  it('persists only allowlisted user and final records without runtime or provider fields', () => {
    const storage = createMemoryStorage();
    const state = {
      scopeKey: 'allowlisted-history',
      activeConversationId: 'conversation',
      conversations: [
        {
          id: 'conversation',
          title: 'Allowlist',
          createdAt: '2026-08-21T00:00:00.000Z',
          updatedAt: '2026-08-21T00:00:02.000Z',
          privateConversationField: 'drop me',
          messages: [
            {
              id: 'user',
              role: 'user',
              text: 'Review this.',
              providerPayload: { secret: 'drop me' },
              activities: [{ message: 'drop me' }]
            },
            {
              id: 'stream',
              role: 'assistant',
              recordType: 'transient',
              text: 'Partial draft'
            },
            {
              id: 'final',
              role: 'assistant',
              recordType: 'final',
              text: 'Here is the review.',
              activities: [{ toolName: 'inspect', raw: 'drop me' }],
              toolResults: [{ raw: 'drop me' }],
              providerPayload: { raw: 'drop me' }
            }
          ]
        }
      ]
    };

    saveCavalryAssistantConversationState(state, { storage });
    const serialized = JSON.parse(storage.entries.get(state.scopeKey));

    expect(serialized.conversations[0]).not.toHaveProperty('privateConversationField');
    expect(serialized.conversations[0].messages.map((message) => message.id)).toEqual([
      'user',
      'final'
    ]);
    expect(JSON.stringify(serialized)).not.toMatch(
      /providerPayload|toolResults|activities|Partial draft|drop me/
    );
  });

  it('round-trips the safe fields of multi-item action receipts and strips private fields', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'receipt-history' };
    let state = loadCavalryAssistantConversationState(workbook, { storage });
    state = updateActiveCavalryAssistantConversation(
      state,
      [
        {
          id: 'receipt-message',
          role: 'assistant',
          text: 'Replaced the transfer.',
          receipts: [
            {
              kind: 'action_receipt',
              access: 'write',
              lifecycle: 'completed',
              commitStatus: 'committed',
              verificationStatus: 'verified',
              changed: true,
              privatePayload: { raw: 'drop me' },
              persistence: {
                status: 'saved',
                durable: true,
                savedAt: '2026-08-21T00:00:00.000Z',
                revision: 'revision-2',
                filePath: '/private/path',
                raw: 'drop me'
              },
              items: [
                {
                  id: 'replacement-1',
                  label: 'Checking side',
                  amount: 1250,
                  currency: 'php',
                  date: '2026-08-20',
                  raw: 'drop me',
                  accounts: [
                    {
                      id: 'checking',
                      name: 'Checking',
                      role: 'source',
                      balance: 99_999
                    }
                  ]
                }
              ]
            }
          ]
        }
      ],
      { createId: () => 'receipt-conversation', now: () => '2026-08-21T00:00:00.000Z' }
    );

    saveCavalryAssistantConversationState(state, { storage });
    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    const [receipt] = restored.conversations[0].messages[0].receipts;

    expect(receipt.items).toEqual([
      {
        id: 'replacement-1',
        label: 'Checking side',
        amount: 1250,
        currency: 'PHP',
        date: '2026-08-20',
        accounts: [{ id: 'checking', name: 'Checking', role: 'source' }]
      }
    ]);
    expect(receipt.persistence).toEqual({
      status: 'saved',
      durable: true,
      savedAt: '2026-08-21T00:00:00.000Z',
      revision: 'revision-2'
    });
    expect(receipt.access).toBe('write');
    expect(JSON.stringify(receipt)).not.toMatch(
      /privatePayload|filePath|raw|balance|drop me|private\/path/
    );
  });

  it('sanitizes contaminated receipt messages while restoring a transcript', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'unsafe-receipt-history' };
    const credential = `${'s'}${'k'}-${'B'.repeat(24)}`;
    const privatePath = ['', 'Users', 'private-user', 'provider.js:17'].join('/');
    storage.setItem(
      getCavalryAssistantConversationStorageKey(workbook),
      JSON.stringify({
        version: 2,
        activeConversationId: 'conversation',
        conversations: [
          {
            id: 'conversation',
            messages: [
              {
                id: 'failed-action',
                role: 'assistant',
                text: 'The action did not complete.',
                receipts: [
                  {
                    kind: 'action_receipt',
                    lifecycle: 'failed',
                    errors: [
                      {
                        code: 'provider_failure',
                        message: `<html>${credential}</html>\n    at ${privatePath}`
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      })
    );

    const loaded = loadCavalryAssistantConversationState(workbook, { storage });
    const restoredError = loaded.conversations[0].messages[0].receipts[0].errors[0];

    expect(restoredError.message).toBe('Cavalry could not complete that action.');
    expect(JSON.stringify(loaded)).not.toContain(credential);
    expect(JSON.stringify(loaded)).not.toContain(privatePath);
    expect(JSON.stringify(loaded)).not.toMatch(/<html|provider\.js/i);
  });

  it('projects known private legacy assistant blocks and quarantines technical records', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'legacy-private-history' };
    storage.setItem(
      getCavalryAssistantConversationStorageKey(workbook),
      JSON.stringify({
        activeConversationId: 'conversation',
        conversations: [
          {
            id: 'conversation',
            messages: [
              {
                id: 'private-tag',
                role: 'assistant',
                text: '<think>Inspect hidden state.</think>\nYour balance is steady.'
              },
              {
                id: 'technical',
                role: 'assistant',
                type: 'stream',
                text: 'raw provider delta'
              },
              {
                id: 'ordinary',
                role: 'assistant',
                text: 'Need a citation for the tax form? Keep the receipt.'
              }
            ]
          }
        ]
      })
    );

    const loaded = loadCavalryAssistantConversationState(workbook, { storage });
    expect(loaded.conversations[0].messages.map((message) => message.text)).toEqual([
      'Your balance is steady.',
      'Need a citation for the tax form? Keep the receipt.'
    ]);
  });

  it('reconciles a persisted trailing user turn without claiming that no write occurred', () => {
    const storage = createMemoryStorage();
    const workbook = { id: 'interrupted-history' };
    storage.setItem(
      getCavalryAssistantConversationStorageKey(workbook),
      JSON.stringify({
        version: 2,
        activeConversationId: 'conversation',
        conversations: [
          {
            id: 'conversation',
            messages: [
              {
                id: 'earlier-result',
                role: 'assistant',
                recordType: 'final',
                text: 'Recorded “Coffee”.',
                receipts: [
                  {
                    kind: 'action_receipt',
                    lifecycle: 'completed',
                    commitStatus: 'committed',
                    verificationStatus: 'verified',
                    changed: true,
                    persistence: { status: 'saved', durable: true },
                    entity: { id: 'coffee', label: 'Coffee', type: 'transaction' }
                  }
                ]
              },
              { id: 'interrupted-user', role: 'user', recordType: 'user', text: 'Add lunch too.' }
            ]
          }
        ]
      })
    );

    const loaded = loadCavalryAssistantConversationState(workbook, { storage });
    expect(loaded.conversations[0].messages.map((message) => message.text)).toEqual([
      'Recorded “Coffee”.',
      'Add lunch too.',
      'This request was interrupted before Cavalry completed it. No completion was confirmed.'
    ]);
    expect(loaded.conversations[0].messages[0].receipts[0].persistence).toMatchObject({
      status: 'saved',
      durable: true
    });
    expect(loaded.conversations[0].messages.at(-1).text).not.toMatch(/no changes/i);
  });
});
