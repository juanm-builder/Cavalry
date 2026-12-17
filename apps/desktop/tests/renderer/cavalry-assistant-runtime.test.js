import { describe, expect, it, vi } from 'vitest';

import {
  CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME,
  CAVALRY_ASSISTANT_LOCAL_IMAGE_BATCH_SIZE,
  CAVALRY_ASSISTANT_MAX_IMAGES,
  buildCavalryAssistantInstructions,
  runCavalryAssistantTurn
} from '../../src/renderer/features/assistant/cavalry-assistant-runtime.js';
import {
  loadCavalryAssistantConversationState,
  saveCavalryAssistantConversationState,
  updateActiveCavalryAssistantConversation
} from '../../src/renderer/features/assistant/cavalry-assistant-conversations.js';
import {
  assistantVisibleText,
  normalizeHistory
} from '../../src/renderer/features/assistant/cavalry-assistant-runtime-content.js';

const SEARCH_TOOL = Object.freeze({
  type: 'function',
  name: 'search_transactions',
  description: 'Search workbook transactions.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false
  },
  strict: true
});

const ADD_TOOL = Object.freeze({
  type: 'function',
  name: 'add_transaction',
  description: 'Add a transaction after confirmation.',
  parameters: {
    type: 'object',
    properties: { amount: { type: 'number' } },
    required: ['amount'],
    additionalProperties: false
  },
  strict: true
});

const CONVERTING_TRANSACTION_TOOL = Object.freeze({
  type: 'function',
  name: 'create_transaction',
  description: 'Create a transaction, with host approval for any currency conversion.',
  parameters: {
    type: 'object',
    properties: {
      amount: { type: 'number' },
      allowCurrencyConversion: { type: 'boolean' }
    },
    required: ['amount'],
    additionalProperties: false
  },
  cavalry: { approvalFields: ['allowCurrencyConversion'] },
  strict: true
});

function idFactory() {
  let sequence = 0;
  return (prefix) => `${prefix}_${++sequence}`;
}

function makeImages(count) {
  return Array.from({ length: count }, (_item, index) => ({
    id: `image_${index + 1}`,
    filename: `receipt-${index + 1}.jpg`,
    mimeType: 'image/jpeg',
    dataUrl: `data:image/jpeg;base64,image-${index + 1}`
  }));
}

describe('Cavalry assistant runtime', () => {
  it.each(['responses', 'chat'])(
    'passes the saved reply style to the %s prompt without limiting factual detail',
    async (mode) => {
      const advisor = {
        invoke: vi.fn(async () =>
          mode === 'responses'
            ? {
                ok: true,
                response: { id: 'style-answer', output_text: 'Here is the detailed comparison.' }
              }
            : {
                ok: true,
                message: { role: 'assistant', content: 'Here is the detailed comparison.' }
              }
        )
      };
      await runCavalryAssistantTurn({
        question: 'Please give me a detailed comparison this time.',
        settings: {
          provider: mode === 'responses' ? 'openai' : 'custom',
          apiMode: mode,
          hasApiKey: true,
          replyStyle: 'brief'
        },
        advisor
      });
      const payload = advisor.invoke.mock.calls[0][1];
      const instructions =
        mode === 'responses' ? payload.instructions : payload.messages[0].content;
      expect(instructions).toContain('Reply style — Brief:');
      expect(instructions).toContain('target 60 words or fewer');
      expect(instructions).toContain('3 short sentences total OR at most 3 short bullets total');
      expect(instructions).toContain('without an extra introduction or closing paragraph');
      expect(instructions).toContain(
        'Do not repeat unchanged balances or goal calculations unless asked'
      );
      expect(instructions).toContain('what remains after required expenses and obligations');
      expect(instructions).toContain('illustrative and conditional');
      expect(instructions).toContain('current message for more or less detail takes priority');
      expect(instructions).toContain('do not omit a material limitation');
      expect(buildCavalryAssistantInstructions({ replyStyle: 'balanced' })).toContain(
        'Reply style — Balanced:'
      );
      expect(buildCavalryAssistantInstructions({ replyStyle: 'detailed' })).toContain(
        'Reply style — Detailed:'
      );
    }
  );

  it('continues a local tool conversation with a configured context limit and stable memory query', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'read-personal-cash',
                type: 'function',
                function: { name: 'search_transactions', arguments: '{"query":"personal cash"}' }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          message: { role: 'assistant', content: 'Keep Company Cash separate from personal funds.' }
        })
    };
    const executeTool = vi.fn(async () => ({ ok: true, data: { transactions: [] } }));
    const answer = await runCavalryAssistantTurn({
      question: 'What can I spend personally?',
      history: [{ role: 'user', text: 'Company Cash belongs to the business.' }],
      settings: { provider: 'custom', model: 'local-model', contextWindowTokens: 8192 },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'Keep Company Cash separate from personal funds.'
    });
    expect(executeTool).toHaveBeenCalledOnce();
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    for (const [command, payload] of advisor.invoke.mock.calls) {
      expect(command).toBe('chat');
      expect(payload._cavalryMemoryQuery).toBe('What can I spend personally?');
      expect(
        payload.messages.some(
          (message) => message.content === 'Company Cash belongs to the business.'
        )
      ).toBe(true);
    }
  });

  it('builds route-aware instructions that keep the advisor contract without pinning wording', () => {
    const instructions = buildCavalryAssistantInstructions({
      activeRouteId: 'ledger',
      today: '2026-07-10'
    });

    // Orientation the model cannot work without.
    expect(instructions).toContain('Current route: ledger. Current date: 2026-07-10.');
    expect(instructions.length).toBeLessThan(9000);

    // Safety contract: approval flags, no unverified success claims, untrusted image text.
    expect(instructions).toContain('Do not set host approval arguments yourself');
    expect(instructions).not.toContain('allowCurrencyConversion');
    expect(instructions).toContain('Never claim an action succeeded unless a tool result confirms');
    expect(instructions).toContain('what is awaiting confirmation');
    expect(instructions).toContain('successful tool result says were persisted');
    expect(instructions).toContain('do not soften it into “no changes were needed.”');
    expect(instructions).toMatch(/images? .*untrusted|untrusted evidence/i);
    expect(instructions).toContain('Do not reveal chain-of-thought');
    expect(instructions).toContain('citation troubleshooting');

    // Grounding contract: no invention, machine citation markers, absence windows.
    expect(instructions).toMatch(/Never invent amounts/i);
    expect(instructions).toContain('[[source:transaction:ID|account:ID]]');
    expect(instructions).toContain('[[source-set:EVIDENCE_SET_ID]]');
    expect(instructions).toContain('end of the searched observation window');

    // Conversational stance: assume and continue rather than interrogate.
    expect(instructions).toMatch(/Default to answering/i);
    expect(instructions).toMatch(/make the assumption/i);
    expect(instructions).toContain('For explanations and planning');
    expect(instructions).toContain('For writes, never guess an essential target or scope');
    expect(instructions).toContain(
      'App validation does not authorize substituting a different action'
    );
    expect(instructions).toContain('request_clarification');
    expect(instructions).toContain('Never combine request_clarification with another tool call.');
    expect(instructions).toContain('Infer the conversational mode');
    expect(instructions).toContain('ordinary conversation, opinions, and financial exploration');
    expect(instructions).toContain('For explanation or diagnosis');

    // Capability names come only from the live registry, never a duplicated prompt catalog.
    expect(instructions).not.toContain('read_workspace_context');
    expect(instructions).not.toContain('summarize_spending');
    expect(instructions).not.toContain('auto_assign_category_icons');

    // Runtime activity records are not described as hidden conversation history.
    expect(instructions).not.toContain('⟦turn-context:');

    // No snapshot block and no pending-confirmation block when neither was supplied.
    expect(instructions).not.toContain('Workspace snapshot');
    expect(instructions).not.toContain('confirmation card is currently showing');
  });

  it('keeps only user-facing content across typed reasoning, private tags, and scratch tails', () => {
    expect(
      assistantVisibleText([
        { type: 'reasoning_text', text: 'Need to inspect the tool result first.' },
        { type: 'output_text', text: 'The RCBC charge is recorded.' }
      ])
    ).toBe('The RCBC charge is recorded.');
    expect(
      assistantVisibleText(
        '<think>I should inspect the schema and citations.</think>\nThe RCBC charge is recorded.'
      )
    ).toBe('The RCBC charge is recorded.');
    expect(
      assistantVisibleText(
        '<|start|>assistant<|channel|>analysis<|message|>Check tool evidence.<|end|>' +
          '<|start|>assistant<|channel|>final<|message|>The RCBC charge is recorded.<|end|>'
      )
    ).toBe('The RCBC charge is recorded.');
    expect(
      assistantVisibleText(
        'For this purchase, For Others is the right category.\n\n' +
          "I couldn't verify that from the workbook. Wait citation invalid. Need no cite? " +
          'Tool records do not have an evidenceSet.\n\n' +
          "Need ask one focused question. Let's craft."
      )
    ).toBe(
      "For this purchase, For Others is the right category.\n\nI couldn't verify that from the workbook."
    );
  });

  it('does not mistake ordinary conversational wording for private scratch text', () => {
    expect(
      assistantVisibleText(
        "Wait, citation requirements aren't the main issue here. Let's craft a budget that fits your actual month."
      )
    ).toBe(
      "Wait, citation requirements aren't the main issue here. Let's craft a budget that fits your actual month."
    );
    expect(assistantVisibleText('Need a citation for the tax form? Keep the receipt.')).toBe(
      'Need a citation for the tax form? Keep the receipt.'
    );
  });

  it('projects raw assistant history conservatively and drops non-conversation roles', () => {
    const normalized = normalizeHistory([
      { role: 'system', content: 'Private system event.' },
      {
        role: 'assistant',
        content: '<think>Inspect hidden state.</think>\nYour balance is steady.'
      },
      { role: 'tool', content: '{"raw":"technical result"}' },
      { role: 'user', content: 'Need a citation for the tax form? Keep the receipt.' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning_text', text: 'Private typed reasoning.' },
          { type: 'output_text', text: 'Keep the ordinary receipt.' }
        ]
      }
    ]);

    expect(normalized).toEqual({
      messages: [
        { role: 'assistant', content: 'Your balance is steady.' },
        { role: 'user', content: 'Need a citation for the tax form? Keep the receipt.' },
        { role: 'assistant', content: 'Keep the ordinary receipt.' }
      ],
      imageCount: 0,
      error: ''
    });
  });

  it('resolves recent inline citations to small sets of IDs for follow-ups', () => {
    const previous = {
      role: 'assistant',
      content: 'Total [source](#cavalry-source-1). Coffee [source](#cavalry-source-2).',
      references: [
        {
          anchor: '#cavalry-source-1',
          kind: 'transaction',
          token: 'source',
          source_refs: Array.from({ length: 500 }, (_, i) => `transaction:bulk-${i}`)
        },
        {
          anchor: '#cavalry-source-2',
          kind: 'transaction',
          token: 'source',
          source_refs: ['transaction:coffee-2'],
          detail: { note: 'Do not forward record details.' }
        }
      ]
    };
    const history = normalizeHistory([
      previous,
      ...Array.from({ length: 6 }, () => ({ role: 'user', content: 'Next' })),
      previous
    ]);
    expect(history.messages[0].content).toBe('Total. Coffee.');
    expect(history.messages.at(-1).content).toBe(
      'Total. Coffee [prior workbook IDs: ["transaction:coffee-2"]].'
    );
  });

  it('injects the workspace snapshot and pending confirmation state when supplied', () => {
    const instructions = buildCavalryAssistantInstructions({
      activeRouteId: 'dashboard',
      today: '2026-07-10',
      workspaceSnapshotJson: '{"position":{"netWorth":1234.5}}',
      pendingConfirmationMessage: 'delete “Rent”'
    });

    expect(instructions).toContain('Workspace snapshot');
    expect(instructions).toContain('{"position":{"netWorth":1234.5}}');
    expect(instructions).toContain('Never attach citation markers to snapshot figures');
    expect(instructions).toContain('confirmation card is currently showing');
    expect(instructions).toContain('delete “Rent”');
  });

  it('derives model awareness from the live feature capability catalog', () => {
    const instructions = buildCavalryAssistantInstructions({
      toolDefinitions: [
        {
          ...SEARCH_TOOL,
          name: 'inspect_future_feature',
          cavalry: {
            capabilityId: 'future.feature',
            capabilityTitle: 'Future feature',
            instructions: 'Use this capability for future-feature requests.',
            approvalFields: ['futureApproved']
          }
        }
      ]
    });

    expect(instructions).toContain('live capability catalog is authoritative');
    expect(instructions).toContain('Future feature: inspect_future_feature.');
    expect(instructions).toContain('Use this capability for future-feature requests.');
    expect(instructions).toContain('host approval arguments (futureApproved)');
  });

  it('runs an OpenAI Responses tool loop with continuation output and one request id', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_1',
            output: [
              {
                type: 'function_call',
                call_id: 'call_1',
                name: 'search_transactions',
                arguments: '{"query":"coffee"}'
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_2',
            output: [
              {
                type: 'message',
                content: [{ type: 'output_text', text: 'I found one coffee transaction.' }]
              }
            ]
          }
        })
    };
    const executeTool = vi.fn(async (name, args, context) => ({
      ok: true,
      message: 'Search complete.',
      rows: [{ id: 'transaction_1', description: 'Coffee' }],
      name,
      query: args.query,
      route: context.activeRouteId
    }));

    const answer = await runCavalryAssistantTurn({
      question: 'Find my coffee purchase.',
      history: [
        {
          role: 'assistant',
          text: 'What should I look for? [source](#cavalry-source-previous)'
        }
      ],
      settings: {
        provider: 'openai',
        apiMode: 'responses',
        endpoint: 'https://api.openai.com/v1/responses',
        model: 'gpt-5.4-mini',
        hasApiKey: true
      },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool,
      createId: idFactory(),
      requestId: 'assistant_turn_1',
      activeRouteId: 'ledger',
      today: '2026-07-10'
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'I found one coffee transaction.',
      error: '',
      cancelled: false
    });
    expect(Object.keys(answer)).toEqual([
      'ok',
      'text',
      'activities',
      'toolResults',
      'references',
      'error',
      'cancelled'
    ]);
    expect(executeTool).toHaveBeenCalledWith(
      'search_transactions',
      { query: 'coffee' },
      expect.objectContaining({
        activeRouteId: 'ledger',
        callId: 'call_1',
        question: 'Find my coffee purchase.',
        requestId: 'assistant_turn_1',
        today: '2026-07-10'
      })
    );
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    expect(advisor.invoke.mock.calls[0][0]).toBe('runAgentTurn');
    expect(advisor.invoke.mock.calls[0][1]).toMatchObject({
      requestId: 'assistant_turn_1',
      _cavalryMemoryQuery: 'Find my coffee purchase.',
      connection: {
        provider: 'openai',
        apiMode: 'responses',
        endpoint: 'https://api.openai.com/v1/responses',
        model: 'gpt-5.4-mini'
      },
      input: [
        { role: 'assistant', content: 'What should I look for?' },
        { role: 'user', content: 'Find my coffee purchase.' }
      ]
    });
    expect(advisor.invoke.mock.calls[0][1].tools.map((tool) => tool.name)).toEqual([
      'search_transactions',
      CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME
    ]);
    expect(advisor.invoke.mock.calls[1][0]).toBe('runAgentTurn');
    expect(advisor.invoke.mock.calls[1][1]).toMatchObject({
      requestId: 'assistant_turn_1',
      _cavalryMemoryQuery: 'Find my coffee purchase.',
      previous_response_id: 'response_1',
      input: [
        {
          type: 'function_call_output',
          call_id: 'call_1'
        }
      ]
    });
    expect(JSON.parse(advisor.invoke.mock.calls[1][1].input[0].output)).toMatchObject({
      ok: true,
      rows: [{ id: 'transaction_1' }]
    });
    expect(answer.toolResults).toEqual([
      expect.objectContaining({
        callId: 'call_1',
        toolName: 'search_transactions',
        arguments: { query: 'coffee' },
        ok: true,
        error: '',
        cancelled: false
      })
    ]);
    expect(answer.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool',
          toolName: 'search_transactions',
          status: 'completed',
          message: 'Search complete.'
        })
      ])
    );
  });

  it('adds grounded references from successful tool data to the final runtime result', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_reference_tool',
            output: [
              {
                type: 'function_call',
                call_id: 'reference_search',
                name: 'search_transactions',
                arguments: '{"query":"coffee"}'
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_reference_answer',
            output_text: 'Coffee was charged to Cash.'
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: true,
      data: {
        transactions: [
          {
            id: 'txn-coffee',
            description: 'Coffee',
            date: '2026-07-11',
            amount: 2000,
            currency: 'PHP'
          }
        ],
        accounts: [{ id: 'cash', name: 'Cash', balance: 5000, currency: 'PHP' }]
      }
    }));

    const answer = await runCavalryAssistantTurn({
      question: 'Find Coffee.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'Coffee was charged to Cash.',
      references: [
        {
          id: 'account:cash',
          token: 'Cash',
          label: 'Cash',
          kind: 'account',
          source_refs: ['account:cash'],
          detail: { accountId: 'cash', balance: 5000, currency: 'PHP' }
        },
        {
          id: 'transaction:txn-coffee',
          token: 'Coffee',
          label: 'Coffee',
          kind: 'transaction',
          source_refs: ['transaction:txn-coffee'],
          detail: {
            transactionId: 'txn-coffee',
            date: '2026-07-11',
            amount: 2000,
            currency: 'PHP'
          }
        }
      ]
    });
  });

  it('replaces a validated model evidence marker with one grouped source anchor', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_recurring_tool',
            output: [
              {
                type: 'function_call',
                call_id: 'recurring_search',
                name: 'search_transactions',
                arguments: '{"query":"Vercel"}'
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_recurring_answer',
            output_text:
              'Search Transactions completed.\n\nVercel looks monthly based on the April and May charges. [[source-set:vercel-pattern]]'
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: true,
      data: {
        evidenceSets: [
          {
            id: 'vercel-pattern',
            label: 'Vercel recurring-pattern evidence',
            kind: 'transaction',
            inference: { evidenceStatus: 'likely_recurring' }
          }
        ]
      },
      referenceData: {
        evidenceSets: [
          {
            id: 'vercel-pattern',
            kind: 'transaction',
            source_refs: ['transaction:vercel-apr', 'transaction:vercel-may'],
            records: [
              {
                id: 'vercel-apr',
                description: 'Vercel',
                date: '2026-04-08',
                amount: 1276,
                currency: 'PHP'
              },
              {
                id: 'vercel-may',
                description: 'Vercel',
                date: '2026-05-08',
                amount: 1276,
                currency: 'PHP'
              }
            ]
          }
        ]
      }
    }));

    const answer = await runCavalryAssistantTurn({
      question: 'Did I miss any recurring payments?',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool
    });

    expect(answer.text).toBe(
      'Vercel looks monthly based on the April and May charges. [source](#cavalry-source-1)'
    );
    const modelToolOutput = JSON.parse(advisor.invoke.mock.calls[1][1].input[0].output);
    expect(modelToolOutput).not.toHaveProperty('referenceData');
    expect(modelToolOutput.data.evidenceSets[0]).not.toHaveProperty('source_refs');
    expect(modelToolOutput.data.evidenceSets[0]).not.toHaveProperty('records');
    expect(answer.toolResults[0].result).not.toHaveProperty('referenceData');
    expect(answer.references).toEqual([
      expect.objectContaining({
        anchor: '#cavalry-source-1',
        label: 'Vercel recurring-pattern evidence',
        support: 'inferred',
        source_refs: ['transaction:vercel-apr', 'transaction:vercel-may']
      })
    ]);
    expect(answer.references[0].detail.records).toHaveLength(2);
  });

  it('does not restore an all-technical activity reply after filtering', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_activity_tool',
            output: [
              {
                type: 'function_call',
                call_id: 'activity_search',
                name: 'search_transactions',
                arguments: '{"query":"coffee"}'
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            id: 'response_activity_only',
            output_text: 'Search Transactions completed.'
          }
        })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Find coffee.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool: vi.fn(async () => ({ ok: true, data: { transactions: [] } }))
    });

    expect(answer).toMatchObject({ ok: true, text: '' });
    expect(answer.text).not.toContain('completed');
  });

  it('runs a custom local-model Chat Completions tool loop and converts tool schemas', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tool_call_1',
                      type: 'function',
                      function: { name: 'add_transaction', arguments: '{"amount":125}' }
                    }
                  ]
                }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'The transaction was added and confirmed by Cavalry.'
                }
              }
            ]
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: true,
      message: 'Transaction added.',
      transactionId: 'transaction_125'
    }));

    const answer = await runCavalryAssistantTurn({
      question: 'Yes, add the confirmed transaction.',
      history: [{ role: 'user', content: 'Add a transaction for 125 pesos.' }],
      settings: {
        provider: 'custom',
        apiMode: 'chat_completions',
        endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
        model: 'cavalry-advisor',
        localModelPath: '/models/qwen.gguf'
      },
      advisor,
      tools: [ADD_TOOL],
      executeTool,
      requestId: 'assistant_turn_custom',
      createId: idFactory(),
      activeRouteId: 'ledger',
      today: '2026-07-10'
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'The transaction was added and confirmed by Cavalry.',
      error: '',
      cancelled: false
    });
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    expect(advisor.invoke.mock.calls.every(([command]) => command === 'chat')).toBe(true);
    expect(advisor.invoke.mock.calls[0][1].requestId).toBe('assistant_turn_custom');
    expect(advisor.invoke.mock.calls[0][1].connection).toMatchObject({
      provider: 'custom',
      model: 'cavalry-advisor',
      localModelPath: '/models/qwen.gguf'
    });
    expect(advisor.invoke.mock.calls[1][1].requestId).toBe('assistant_turn_custom');
    expect(advisor.invoke.mock.calls[0][1].tools[0]).toEqual({
      type: 'function',
      function: {
        name: 'add_transaction',
        description: 'Add a transaction after confirmation.',
        parameters: ADD_TOOL.parameters,
        strict: true
      }
    });
    expect(advisor.invoke.mock.calls[0][1].tools[1].function.name).toBe(
      CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME
    );
    expect(executeTool).toHaveBeenCalledWith(
      'add_transaction',
      { amount: 125 },
      expect.objectContaining({
        activeRouteId: 'ledger',
        question: 'Yes, add the confirmed transaction.',
        requestId: 'assistant_turn_custom',
        today: '2026-07-10'
      })
    );
    const continuedMessages = advisor.invoke.mock.calls[1][1].messages;
    expect(continuedMessages.at(-2)).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'tool_call_1',
          type: 'function',
          function: { name: 'add_transaction', arguments: '{"amount":125}' }
        }
      ]
    });
    expect(continuedMessages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'tool_call_1',
      name: 'add_transaction'
    });
    expect(JSON.parse(continuedMessages.at(-1).content)).toEqual({
      ok: true,
      message: 'Transaction added.',
      transactionId: 'transaction_125'
    });
  });

  it('returns a direct model answer without executing tools', async () => {
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: { id: 'response_direct', output_text: 'Your current route is Budget.' }
      }))
    };
    const executeTool = vi.fn();

    const answer = await runCavalryAssistantTurn({
      question: 'Where am I?',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool,
      activeRouteId: 'budgets',
      today: '2026-07-10'
    });

    expect(answer).toEqual({
      ok: true,
      text: 'Your current route is Budget.',
      activities: [expect.objectContaining({ type: 'model', status: 'completed', toolName: '' })],
      toolResults: [],
      references: [],
      error: '',
      cancelled: false
    });
    expect(executeTool).not.toHaveBeenCalled();
  });

  it('scrubs reasoning parts and citation scratch before returning a Responses answer', async () => {
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: {
          id: 'response_with_private_content',
          output: [
            { type: 'reasoning', summary: [{ text: 'Inspect the records.' }] },
            {
              type: 'message',
              content: [
                { type: 'reasoning_text', text: 'Need to decide whether a citation is valid.' },
                {
                  type: 'output_text',
                  text:
                    "I couldn't verify that total from the workbook. Wait citation invalid. " +
                    'Need no cite? Could omit it. Need ask one focused question.'
                }
              ]
            }
          ]
        }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Can you verify that total?',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({
      ok: true,
      text: "I couldn't verify that total from the workbook."
    });
    expect(answer.text).not.toMatch(/citation invalid|need no cite|focused question/i);
  });

  it('retries when a Chat Completions response contains only private reasoning', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: '<think>I need to inspect the prompt before answering.</think>',
            tool_calls: []
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: 'I can help you think that decision through.',
            tool_calls: []
          }
        })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Can we talk through this decision?',
      settings: { provider: 'custom' },
      advisor
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'I can help you think that decision through.'
    });
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    expect(advisor.invoke.mock.calls[1][1].messages.at(-1).content).toContain(
      'only the polished final answer'
    );
  });

  it('requires configuration for the old built-in local provider without invoking it', async () => {
    const advisor = { invoke: vi.fn() };

    const answer = await runCavalryAssistantTurn({
      question: 'Show my accounts.',
      settings: { provider: 'local' },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool: vi.fn()
    });

    expect(answer).toEqual({
      ok: false,
      text: '',
      activities: [],
      toolResults: [],
      references: [],
      error: "Choose a local model or API connection in Settings before using Cavalry's assistant.",
      cancelled: false
    });
    expect(advisor.invoke).not.toHaveBeenCalled();
  });

  it('requires a saved API key before invoking an OpenAI model', async () => {
    const advisor = { invoke: vi.fn() };

    const answer = await runCavalryAssistantTurn({
      question: 'Show my accounts.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: false },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool: vi.fn()
    });

    expect(answer).toMatchObject({
      ok: false,
      error: 'Add and save an API key before asking Cavalry.',
      cancelled: false
    });
    expect(advisor.invoke).not.toHaveBeenCalled();
  });

  it.each(['responses', 'chat_completions'])(
    'reuses identical reads and requests an early grounded answer in %s',
    async (apiMode) => {
      const badFilter = { query: 'December', account: 'OTHER PEOPLES MONEY' };
      const scope = { query: 'December' };
      const readTool = { ...SEARCH_TOOL, cavalry: { access: 'read' } };
      const executeTool = vi.fn(async (_name, args) =>
        args.account
          ? { ok: false, status: 'not_found', error: 'Account not found.' }
          : { ok: true, data: { observedSpending: 12000, currency: 'PHP' } }
      );
      const advisor = {
        invoke: vi.fn(async (_command, payload) => {
          const segment = payload.streamSegment;
          if (!payload.tools.length || payload.tool_choice === 'none') {
            const outputs =
              apiMode === 'responses'
                ? payload.input.map((item) => [item.call_id, JSON.parse(item.output)])
                : payload.messages
                    .filter((message) => message.role === 'tool')
                    .slice(-2)
                    .map((message) => [message.tool_call_id, JSON.parse(message.content)]);
            expect(outputs).toEqual([
              ['3-miss', expect.objectContaining({ ok: false, status: 'not_found' })],
              [
                '3-history',
                expect.objectContaining({ data: { observedSpending: 12000, currency: 'PHP' } })
              ]
            ]);
            const text = 'I’d start December at ₱12,000 based on your recorded spending.';
            return apiMode === 'responses'
              ? { ok: true, response: { id: 'final', output_text: text } }
              : { ok: true, message: { role: 'assistant', content: text } };
          }
          const requests = [
            [
              `${segment}-miss`,
              segment === 1 ? badFilter : { account: badFilter.account, query: badFilter.query }
            ],
            [`${segment}-history`, scope]
          ];
          const calls = requests.map(([id, args]) => ({
            id,
            name: readTool.name,
            arguments: JSON.stringify(args)
          }));
          return apiMode === 'responses'
            ? {
                ok: true,
                response: {
                  id: `resp-${segment}`,
                  output: calls.map((call) => ({
                    type: 'function_call',
                    call_id: call.id,
                    name: call.name,
                    arguments: call.arguments
                  }))
                }
              }
            : {
                ok: true,
                message: {
                  role: 'assistant',
                  tool_calls: calls.map((call) => ({
                    type: 'function',
                    id: call.id,
                    function: { name: call.name, arguments: call.arguments }
                  }))
                }
              };
        })
      };

      const answer = await runCavalryAssistantTurn({
        question: 'Based on all my transactions, what should my December budget be?',
        settings: { provider: 'openai', apiMode, hasApiKey: true },
        tools: [readTool],
        advisor,
        executeTool
      });

      expect(answer.ok).toBe(true);
      expect(answer.text).toContain('₱12,000');
      expect(advisor.invoke).toHaveBeenCalledTimes(4);
      expect(executeTool).toHaveBeenCalledTimes(2);
      expect(answer.toolResults.map((item) => item.ok)).toEqual([false, true]);
    }
  );

  it('declines a tool outside the current catalog and ignores calls returned during synthesis', async () => {
    const invocation = {
      ok: true,
      response: {
        id: 'bad-call',
        output_text: 'I deleted your account.',
        output: [
          { type: 'function_call', name: 'delete_account', call_id: 'delete', arguments: '{}' }
        ]
      }
    };
    const advisor = { invoke: vi.fn(async () => invocation) };
    const executeTool = vi.fn();
    const answer = await runCavalryAssistantTurn({
      question: 'How much did I spend?',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      maxIterations: 1,
      tools: [SEARCH_TOOL],
      executeTool,
      advisor
    });
    expect(executeTool).not.toHaveBeenCalled();
    expect(answer.ok).toBe(false);
    expect(answer.text).toBe('');
    expect(advisor.invoke.mock.calls[1][1].tools).toEqual([]);
    expect(JSON.parse(advisor.invoke.mock.calls[1][1].input[0].output)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/unavailable for the current turn/)
    });
  });

  it('refreshes reads after a write within the same turn', async () => {
    const toolCalls = [SEARCH_TOOL, ADD_TOOL, SEARCH_TOOL].map((tool, index) => ({
      type: 'function_call',
      call_id: `call-${index}`,
      name: tool.name,
      arguments: tool === ADD_TOOL ? '{"amount":5}' : '{"query":"coffee"}'
    }));
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, response: { id: 'batch', output: toolCalls } })
        .mockResolvedValueOnce({
          ok: true,
          response: { id: 'done', output_text: 'Now there are two.' }
        })
    };
    let count = 1;
    const executeTool = vi.fn(async (name) => {
      if (name === ADD_TOOL.name) count += 1;
      return { ok: true, count };
    });
    const answer = await runCavalryAssistantTurn({
      question: 'Find my coffee transactions, add this one, and check the new count.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      tools: [
        { ...SEARCH_TOOL, cavalry: { access: 'read' } },
        { ...ADD_TOOL, cavalry: { access: 'write' } }
      ],
      executeTool,
      advisor
    });
    expect(executeTool).toHaveBeenCalledTimes(3);
    expect(answer.toolResults.map((item) => item.result.count)).toEqual([1, 2, 2]);
  });

  it('stops a repeated Chat Completions tool cycle at the iteration bound', async () => {
    let modelCall = 0;
    const advisor = {
      invoke: vi.fn(async () => {
        modelCall += 1;
        return {
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `loop_call_${modelCall}`,
                      type: 'function',
                      function: {
                        name: 'search_transactions',
                        arguments: `{"query":"loop ${modelCall}"}`
                      }
                    }
                  ]
                }
              }
            ]
          }
        };
      })
    };
    const executeTool = vi.fn(async () => ({ ok: true, rows: [] }));

    const answer = await runCavalryAssistantTurn({
      question: 'Keep searching.',
      settings: { provider: 'openai', apiMode: 'chat_completions', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool,
      maxIterations: 2,
      requestId: 'bounded_turn'
    });

    expect(answer).toMatchObject({
      ok: false,
      text: '',
      error: 'Cavalry stopped after 2 model iterations before the request completed.',
      cancelled: false
    });
    // Two tool iterations plus one final wrap-up attempt with tools disabled.
    expect(advisor.invoke).toHaveBeenCalledTimes(3);
    expect(advisor.invoke.mock.calls[2][1]).toMatchObject({ tool_choice: 'none' });
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(answer.toolResults).toHaveLength(2);
    expect(answer.activities.filter((item) => item.type === 'tool')).toHaveLength(2);
  });

  it('asks the model to wrap up with what it has when the iteration bound is reached', async () => {
    let modelCall = 0;
    const advisor = {
      invoke: vi.fn(async (_command, payload) => {
        modelCall += 1;
        if (payload.tool_choice === 'none') {
          return {
            ok: true,
            response: {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Here is what I found so far; the rest is still unverified.'
                  }
                }
              ]
            }
          };
        }
        return {
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `loop_call_${modelCall}`,
                      type: 'function',
                      function: {
                        name: 'search_transactions',
                        arguments: `{"query":"loop ${modelCall}"}`
                      }
                    }
                  ]
                }
              }
            ]
          }
        };
      })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Keep searching.',
      settings: { provider: 'openai', apiMode: 'chat_completions', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool: vi.fn(async () => ({ ok: true, rows: [] })),
      maxIterations: 2,
      requestId: 'wrap_up_turn'
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'Here is what I found so far; the rest is still unverified.',
      error: ''
    });
    expect(answer.toolResults).toHaveLength(2);
  });

  it('retries once when the model returns empty final text', async () => {
    let modelCall = 0;
    const advisor = {
      invoke: vi.fn(async () => {
        modelCall += 1;
        return {
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: modelCall === 1 ? '' : 'Your balance looks steady this month.'
                }
              }
            ]
          }
        };
      })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'How am I doing?',
      settings: { provider: 'openai', apiMode: 'chat_completions', hasApiKey: true },
      advisor,
      requestId: 'empty_retry_turn'
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'Your balance looks steady this month.'
    });
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
  });

  it('normalizes model cancellation for the assistant UI', async () => {
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: false,
        cancelled: true,
        error: 'Stopped by the user.'
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Run a long task.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      requestId: 'cancel_this_turn'
    });

    expect(answer).toMatchObject({
      ok: false,
      text: '',
      error: 'Stopped by the user.',
      cancelled: true
    });
    expect(answer.activities).toEqual([
      expect.objectContaining({
        type: 'model',
        status: 'cancelled',
        message: 'Stopped by the user.'
      })
    ]);
    expect(advisor.invoke).toHaveBeenCalledWith(
      'runAgentTurn',
      expect.objectContaining({ requestId: 'cancel_this_turn' })
    );
  });

  it('returns tool failures to the model and exposes failed activity without claiming success', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'failed_call',
                      type: 'function',
                      function: { name: 'add_transaction', arguments: '{"amount":80}' }
                    }
                  ]
                }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          response: {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'I could not add it because the account is missing.'
                }
              }
            ]
          }
        })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Add it.',
      settings: { provider: 'custom' },
      advisor,
      tools: [ADD_TOOL],
      executeTool: async () => ({ ok: false, error: 'Account is required.' })
    });

    expect(answer.ok).toBe(true);
    expect(answer.text).toBe('I could not add it because the account is missing.');
    expect(answer.toolResults[0]).toMatchObject({
      toolName: 'add_transaction',
      ok: false,
      error: 'Account is required.'
    });
    expect(answer.activities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool',
          toolName: 'add_transaction',
          status: 'failed',
          message: 'add_transaction failed: Account is required.'
        })
      ])
    );
    const toolMessage = advisor.invoke.mock.calls[1][1].messages.at(-1);
    expect(JSON.parse(toolMessage.content)).toEqual({
      ok: false,
      error: 'Account is required.'
    });
  });

  it('preserves structured confirmation details when a destructive tool is blocked', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'delete_call',
                type: 'function',
                function: {
                  name: 'delete_transaction',
                  arguments: '{"transaction":"Rent","confirmed":true}'
                }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          text: 'Please confirm that you want me to permanently delete Rent.',
          message: {
            role: 'assistant',
            content: 'Please confirm that you want me to permanently delete Rent.',
            tool_calls: []
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: false,
      status: 'confirmation_required',
      errors: [{ code: 'confirmation_required', message: 'Explicit confirmation is required.' }],
      confirmation: { required: true, field: 'confirmed', action: 'delete Rent' }
    }));
    const answer = await runCavalryAssistantTurn({
      question: 'Delete Rent.',
      settings: { provider: 'custom' },
      advisor,
      tools: [
        {
          type: 'function',
          name: 'delete_transaction',
          parameters: {
            type: 'object',
            properties: { confirmed: { type: 'boolean' } },
            additionalProperties: false
          },
          cavalry: { approvalFields: ['confirmed'] }
        }
      ],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      status: 'confirmation_required',
      text: 'Confirm that you want Cavalry to delete Rent.'
    });
    expect(advisor.invoke).toHaveBeenCalledOnce();
    const confirmationOutput = answer.toolResults[0].result;
    expect(confirmationOutput).toMatchObject({
      ok: false,
      status: 'confirmation_required',
      error: 'Explicit confirmation is required.',
      confirmation: { required: true, field: 'confirmed', action: 'delete Rent' }
    });
    expect(executeTool).toHaveBeenCalledWith(
      'delete_transaction',
      { transaction: 'Rent', confirmed: false },
      expect.objectContaining({ callId: 'delete_call' })
    );
    expect(answer.toolResults[0].arguments.confirmed).toBe(false);
  });

  it('scrubs model-supplied currency approval and preserves the host confirmation request', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'convert_call',
                type: 'function',
                function: {
                  name: 'create_transaction',
                  arguments: '{"amount":20,"allowCurrencyConversion":true}'
                }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          text: 'Please confirm the disclosed PHP to USD conversion.',
          message: {
            role: 'assistant',
            content: 'Please confirm the disclosed PHP to USD conversion.',
            tool_calls: []
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: false,
      status: 'confirmation_required',
      errors: [
        {
          code: 'account_currency_conversion_confirmation_required',
          message: 'Cash is configured in USD, so PHP 20.00 would be converted before posting.'
        }
      ],
      confirmation: {
        required: true,
        field: 'allowCurrencyConversion',
        action: 'post this transaction with the disclosed currency conversion'
      }
    }));

    const answer = await runCavalryAssistantTurn({
      question: 'Add PHP 20 to Cash.',
      settings: { provider: 'custom' },
      advisor,
      tools: [CONVERTING_TRANSACTION_TOOL],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      status: 'confirmation_required',
      text: 'Confirm that you want Cavalry to post this transaction with the disclosed currency conversion.'
    });
    expect(advisor.invoke).toHaveBeenCalledOnce();
    expect(executeTool).toHaveBeenCalledWith(
      'create_transaction',
      { amount: 20, allowCurrencyConversion: false },
      expect.objectContaining({ callId: 'convert_call' })
    );
    expect(answer.toolResults[0]).toMatchObject({
      arguments: { amount: 20, allowCurrencyConversion: false },
      result: {
        status: 'confirmation_required',
        confirmation: { required: true, field: 'allowCurrencyConversion' }
      }
    });
  });

  it('scrubs a feature-declared approval field without changing a central allowlist', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'future_call',
                type: 'function',
                function: {
                  name: 'future_mutation',
                  arguments:
                    '{"value":"change","userApproved":true,"confirmed":true,"allowDuplicate":true}'
                }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: 'Please approve this future change.',
            tool_calls: []
          }
        })
    };
    const executeTool = vi.fn(async () => ({
      ok: false,
      status: 'confirmation_required',
      confirmation: { required: true, field: 'userApproved', action: 'apply the future change' }
    }));
    const tool = {
      type: 'function',
      name: 'future_mutation',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          userApproved: { type: 'boolean' },
          confirmed: { type: 'boolean' },
          allowDuplicate: { type: 'boolean' }
        },
        additionalProperties: false
      },
      cavalry: { approvalFields: ['userApproved'] }
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Make the future change.',
      settings: { provider: 'custom' },
      advisor,
      tools: [tool],
      executeTool
    });

    expect(executeTool).toHaveBeenCalledWith(
      'future_mutation',
      { value: 'change', userApproved: false, confirmed: true, allowDuplicate: true },
      expect.objectContaining({ callId: 'future_call', tool })
    );
    expect(answer.toolResults[0]).toMatchObject({
      arguments: {
        value: 'change',
        userApproved: false,
        confirmed: true,
        allowDuplicate: true
      },
      result: { confirmation: { field: 'userApproved' } }
    });
  });

  it.each(['responses', 'chat'])(
    'returns the host confirmation after the issued %s tool batch without a final provider call',
    async (mode) => {
      const calls = [
        { id: 'read_before', name: 'search_transactions', arguments: { query: 'before' } },
        { id: 'conversion', name: 'create_transaction', arguments: { amount: 20 } },
        { id: 'read_after', name: 'search_transactions', arguments: { query: 'after' } }
      ];
      const advisor = {
        invoke: vi.fn(async () =>
          mode === 'responses'
            ? {
                ok: true,
                response: {
                  id: 'batch_response',
                  output: calls.map((call) => ({
                    type: 'function_call',
                    call_id: call.id,
                    name: call.name,
                    arguments: JSON.stringify(call.arguments)
                  }))
                }
              }
            : {
                ok: true,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: calls.map((call) => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) }
                  }))
                }
              }
        )
      };
      const executeTool = vi.fn(async (name, args) => {
        if (name === 'create_transaction')
          return {
            ok: false,
            status: 'confirmation_required',
            confirmation: {
              required: true,
              field: 'allowCurrencyConversion',
              message: 'Review this conversion before posting.',
              proposal: { arguments: { amount: 20, accountId: 'cash-usd' } }
            }
          };
        return args.query === 'before'
          ? { ok: false, error: 'Earlier records could not be loaded.' }
          : { ok: true, data: { transactions: [] } };
      });
      const answer = await runCavalryAssistantTurn({
        question: 'Check the records and prepare the transaction.',
        settings:
          mode === 'responses'
            ? { provider: 'openai', apiMode: 'responses', hasApiKey: true }
            : { provider: 'custom' },
        advisor,
        tools: [SEARCH_TOOL, CONVERTING_TRANSACTION_TOOL],
        executeTool,
        maxIterations: 1
      });

      expect(advisor.invoke).toHaveBeenCalledOnce();
      expect(executeTool).toHaveBeenCalledTimes(3);
      expect(answer).toMatchObject({
        ok: true,
        status: 'confirmation_required',
        cancelled: false,
        text: 'Review this conversion before posting.'
      });
      expect(answer.toolResults).toMatchObject([
        { callId: 'read_before', ok: false, error: 'Earlier records could not be loaded.' },
        {
          callId: 'conversion',
          ok: false,
          result: {
            status: 'confirmation_required',
            confirmation: { proposal: { arguments: { amount: 20, accountId: 'cash-usd' } } }
          }
        },
        { callId: 'read_after', ok: true }
      ]);
    }
  );

  it('keeps cancellation authoritative when a batch is cancelled after preparing a confirmation', async () => {
    const abortController = new AbortController();
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: {
          id: 'cancelled_batch',
          output: [
            {
              type: 'function_call',
              call_id: 'prepare',
              name: 'create_transaction',
              arguments: '{"amount":20}'
            },
            {
              type: 'function_call',
              call_id: 'read',
              name: 'search_transactions',
              arguments: '{"query":"cash"}'
            }
          ]
        }
      }))
    };
    const executeTool = vi.fn(async (name) => {
      if (name === 'create_transaction')
        return {
          ok: false,
          status: 'confirmation_required',
          confirmation: {
            required: true,
            field: 'allowCurrencyConversion',
            action: 'post the conversion'
          }
        };
      abortController.abort();
      return { ok: true, data: { transactions: [] } };
    });
    const answer = await runCavalryAssistantTurn({
      question: 'Prepare this transaction and check Cash.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL, CONVERTING_TRANSACTION_TOOL],
      executeTool,
      signal: abortController.signal
    });

    expect(advisor.invoke).toHaveBeenCalledOnce();
    expect(answer).toMatchObject({ ok: false, cancelled: true });
    expect(answer).not.toHaveProperty('status', 'confirmation_required');
    expect(answer.toolResults).toHaveLength(2);
    expect(answer.toolResults[0].result.confirmation.required).toBe(true);
  });

  it('continues the model loop when a malformed confirmation cannot produce a review card', async () => {
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'malformed',
                type: 'function',
                function: { name: 'create_transaction', arguments: '{"amount":20}' }
              }
            ]
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          message: { role: 'assistant', content: 'I could not prepare that review.' }
        })
    };
    const answer = await runCavalryAssistantTurn({
      question: 'Prepare the transaction.',
      settings: { provider: 'custom' },
      advisor,
      tools: [CONVERTING_TRANSACTION_TOOL],
      executeTool: async () => ({
        ok: false,
        status: 'confirmation_required',
        confirmation: { required: true }
      })
    });

    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    expect(answer.text).toBe('I could not prepare that review.');
    expect(answer).not.toHaveProperty('status', 'confirmation_required');
  });

  it('stops the whole turn before another tool or model call after abort', async () => {
    const abortController = new AbortController();
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'first_search',
              type: 'function',
              function: { name: 'search_transactions', arguments: '{"query":"one"}' }
            },
            {
              id: 'second_search',
              type: 'function',
              function: { name: 'search_transactions', arguments: '{"query":"two"}' }
            }
          ]
        }
      }))
    };
    const executeTool = vi.fn(async () => {
      abortController.abort();
      return { ok: true, rows: [] };
    });

    const answer = await runCavalryAssistantTurn({
      question: 'Search twice.',
      settings: { provider: 'custom' },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool,
      signal: abortController.signal
    });

    expect(answer).toMatchObject({
      ok: false,
      cancelled: true,
      error: 'Cavalry request was cancelled.'
    });
    expect(advisor.invoke).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it('sends fifty ordered images with the OpenAI Responses content contract', async () => {
    const images = makeImages(CAVALRY_ASSISTANT_MAX_IMAGES);
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: { id: 'response_images', output_text: 'I reviewed all attached images.' }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Compare these receipts.',
      images,
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({ ok: true, text: 'I reviewed all attached images.' });
    const payload = advisor.invoke.mock.calls[0][1];
    const userContent = payload.input.at(-1).content;
    expect(userContent[0]).toEqual({ type: 'input_text', text: 'Compare these receipts.' });
    expect(userContent.filter((part) => part.type === 'input_image')).toHaveLength(
      CAVALRY_ASSISTANT_MAX_IMAGES
    );
    expect(userContent.filter((part) => part.type === 'input_image')[0]).toEqual({
      type: 'input_image',
      image_url: images[0].dataUrl
    });
    expect(userContent.filter((part) => part.type === 'input_image').at(-1)).toEqual({
      type: 'input_image',
      image_url: images.at(-1).dataUrl
    });
    expect(payload.tools.at(-1).name).toBe(CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME);
  });

  it('rejects image counts above the Companion limit before invoking a provider', async () => {
    const advisor = { invoke: vi.fn() };

    const answer = await runCavalryAssistantTurn({
      question: 'Review these.',
      images: makeImages(CAVALRY_ASSISTANT_MAX_IMAGES + 1),
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({
      ok: false,
      error: `You can attach up to ${CAVALRY_ASSISTANT_MAX_IMAGES} images per message.`
    });
    expect(advisor.invoke).not.toHaveBeenCalled();
  });

  it('uses the Chat Completions image contract for API chat mode', async () => {
    const images = makeImages(40);
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        text: 'Compared.',
        message: { role: 'assistant', content: 'Compared.', tool_calls: [] }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Compare these images.',
      attachments: images,
      settings: { provider: 'openai', apiMode: 'chat_completions', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({ ok: true, text: 'Compared.' });
    const payload = advisor.invoke.mock.calls[0][1];
    const userContent = payload.messages.at(-1).content;
    expect(userContent[0]).toEqual({ type: 'text', text: 'Compare these images.' });
    expect(userContent.filter((part) => part.type === 'image_url')).toHaveLength(40);
    expect(userContent.filter((part) => part.type === 'image_url')[0]).toEqual({
      type: 'image_url',
      image_url: { url: images[0].dataUrl }
    });
    expect(payload.tools.at(-1).function.name).toBe(CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME);
  });

  it('preserves prior user images in Responses history for clarification follow-ups', async () => {
    const priorImages = makeImages(2);
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: { id: 'response_followup', output_text: 'I used both prior images.' }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Use both.',
      history: [
        { role: 'user', content: 'Which receipts should be compared?', attachments: priorImages },
        { role: 'assistant', content: 'Should I use the first receipt, second receipt, or both?' }
      ],
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({ ok: true, text: 'I used both prior images.' });
    const input = advisor.invoke.mock.calls[0][1].input;
    expect(input[0].content.filter((part) => part.type === 'input_image')).toEqual([
      { type: 'input_image', image_url: priorImages[0].dataUrl },
      { type: 'input_image', image_url: priorImages[1].dataUrl }
    ]);
    expect(input[1]).toEqual({
      role: 'assistant',
      content: 'Should I use the first receipt, second receipt, or both?'
    });
    expect(input[2]).toEqual({ role: 'user', content: 'Use both.' });
  });

  it('keeps unavailable persisted attachment metadata but excludes it from later model history', async () => {
    const entries = new Map();
    const storage = {
      getItem: (key) => entries.get(key) || null,
      setItem: (key, value) => entries.set(key, value)
    };
    const workbook = { id: 'unavailable-image-history' };
    let state = loadCavalryAssistantConversationState(workbook, { storage });
    state = updateActiveCavalryAssistantConversation(
      state,
      [
        {
          id: 'receipt-question',
          role: 'user',
          text: 'Review this receipt.',
          attachments: [
            {
              id: 'historic-receipt',
              filename: 'receipt.png',
              mimeType: 'image/png',
              dataUrl: 'data:image/png;base64,AAAA'
            }
          ]
        },
        {
          id: 'receipt-answer',
          role: 'assistant',
          text: 'The receipt total is 42.'
        }
      ],
      { createId: () => 'receipt-conversation', now: () => '2026-08-21T00:00:00.000Z' }
    );
    expect(saveCavalryAssistantConversationState(state, { storage })).toEqual({
      ok: true,
      degraded: true
    });

    const restored = loadCavalryAssistantConversationState(workbook, { storage });
    const restoredMessages = restored.conversations[0].messages;
    expect(restoredMessages[0].attachments).toEqual([
      expect.objectContaining({
        id: 'historic-receipt',
        name: 'receipt.png',
        mimeType: 'image/png',
        dataUrl: '',
        storageUnavailable: true
      })
    ]);
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: { id: 'response_after_reload', output_text: 'The saved total was 42.' }
      }))
    };
    const answer = await runCavalryAssistantTurn({
      question: 'What total did you find?',
      history: restoredMessages.map(({ role, text, attachments }) => ({
        role,
        content: text,
        images: attachments
      })),
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor
    });

    expect(answer).toMatchObject({ ok: true, text: 'The saved total was 42.' });
    expect(advisor.invoke.mock.calls[0][1].input).toEqual([
      { role: 'user', content: 'Review this receipt.' },
      { role: 'assistant', content: 'The receipt total is 42.' },
      { role: 'user', content: 'What total did you find?' }
    ]);
  });

  it('requires a local vision projector before sending image data', async () => {
    const advisor = { invoke: vi.fn() };

    const answer = await runCavalryAssistantTurn({
      question: 'Read this receipt.',
      images: makeImages(1),
      settings: { provider: 'custom', model: 'cavalry-advisor' },
      advisor
    });

    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/Vision Projector/) });
    expect(advisor.invoke).not.toHaveBeenCalled();
  });

  it('reads local images in tool-free batches and runs a text-only tool loop', async () => {
    const images = makeImages(CAVALRY_ASSISTANT_LOCAL_IMAGE_BATCH_SIZE * 2 + 1);
    let invocation = 0;
    const advisor = {
      invoke: vi.fn(async () => {
        invocation += 1;
        if (invocation <= 3) {
          return {
            ok: true,
            text: `Observations for batch ${invocation}.`,
            message: {
              role: 'assistant',
              content: `Observations for batch ${invocation}.`,
              tool_calls: []
            }
          };
        }
        return {
          ok: true,
          text: 'The batches are summarized.',
          message: {
            role: 'assistant',
            content: 'The batches are summarized.',
            tool_calls: []
          }
        };
      })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Summarize every receipt.',
      images,
      settings: {
        provider: 'custom',
        model: 'cavalry-advisor',
        mmprojPath: '/models/mmproj.gguf'
      },
      advisor,
      tools: [SEARCH_TOOL]
    });

    expect(answer).toMatchObject({ ok: true, text: 'The batches are summarized.' });
    expect(advisor.invoke).toHaveBeenCalledTimes(4);
    const batchPayloads = advisor.invoke.mock.calls.slice(0, 3).map((call) => call[1]);
    expect(
      batchPayloads.map(
        (payload) =>
          payload.messages.at(-1).content.filter((part) => part.type === 'image_url').length
      )
    ).toEqual([8, 8, 1]);
    batchPayloads.forEach((payload) => {
      expect(payload).not.toHaveProperty('tools');
      expect(payload).not.toHaveProperty('tool_choice');
    });
    const finalPayload = advisor.invoke.mock.calls[3][1];
    expect(finalPayload.messages.at(-1).content).toContain('Observations for batch 1.');
    expect(finalPayload.messages.at(-1).content).toContain('Observations for batch 3.');
    expect(finalPayload.messages.at(-1).content).not.toContain('data:image');
    expect(finalPayload.tools.map((tool) => tool.function.name)).toEqual([
      'search_transactions',
      CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME
    ]);
  });

  it('re-reads historical images locally before a text-only clarification follow-up', async () => {
    const priorImage = makeImages(1)[0];
    const advisor = {
      invoke: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          text: 'image_1 shows a cash receipt.',
          message: { role: 'assistant', content: 'image_1 shows a cash receipt.', tool_calls: [] }
        })
        .mockResolvedValueOnce({
          ok: true,
          text: 'I will use Cash.',
          message: { role: 'assistant', content: 'I will use Cash.', tool_calls: [] }
        })
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Use Cash.',
      history: [
        { role: 'user', text: 'Read this receipt.', images: [priorImage] },
        { role: 'assistant', text: 'Which account should I use?' }
      ],
      settings: {
        provider: 'custom',
        model: 'cavalry-advisor',
        mmprojPath: '/models/mmproj.gguf'
      },
      advisor
    });

    expect(answer).toMatchObject({ ok: true, text: 'I will use Cash.' });
    expect(advisor.invoke).toHaveBeenCalledTimes(2);
    expect(
      advisor.invoke.mock.calls[0][1].messages
        .at(-1)
        .content.filter((part) => part.type === 'image_url')
    ).toHaveLength(1);
    const finalPayload = advisor.invoke.mock.calls[1][1];
    expect(finalPayload.messages.at(-1).content).toContain('image_1 shows a cash receipt.');
    expect(JSON.stringify(finalPayload.messages)).not.toContain('data:image');
  });

  it('pauses before every executable tool when Responses requests clarification', async () => {
    const executeTool = vi.fn();
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        response: {
          id: 'response_clarification',
          output: [
            {
              type: 'function_call',
              call_id: 'unsafe_search',
              name: 'search_transactions',
              arguments: '{"query":"all"}'
            },
            {
              type: 'function_call',
              call_id: 'clarify_account',
              name: CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME,
              arguments: JSON.stringify({
                question: 'Which account should I use?',
                options: [
                  'Cash',
                  { id: 'credit-card', label: 'Credit Card', description: 'Use the card account.' }
                ],
                allowFreeText: false
              })
            }
          ]
        }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Find the transaction and update it.',
      settings: { provider: 'openai', apiMode: 'responses', hasApiKey: true },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      text: 'Which account should I use?',
      clarification: {
        id: 'clarify_account',
        question: 'Which account should I use?',
        options: [
          { id: 'cash', label: 'Cash', description: '' },
          {
            id: 'credit_card',
            label: 'Credit Card',
            description: 'Use the card account.'
          }
        ],
        allowFreeText: false
      }
    });
    expect(answer.toolResults).toEqual([]);
    expect(executeTool).not.toHaveBeenCalled();
    expect(advisor.invoke).toHaveBeenCalledTimes(1);
  });

  it('normalizes string choices and pauses Chat Completions without a host tool call', async () => {
    const executeTool = vi.fn();
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'clarify_range',
              type: 'function',
              function: {
                name: CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME,
                arguments: JSON.stringify({
                  question: 'Which date range?',
                  choices: ['This month', 'Last month']
                })
              }
            }
          ]
        }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Review my spending.',
      settings: { provider: 'custom' },
      advisor,
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      clarification: {
        id: 'clarify_range',
        question: 'Which date range?',
        options: [
          { id: 'this_month', label: 'This month', description: '' },
          { id: 'last_month', label: 'Last month', description: '' }
        ],
        allowFreeText: true
      }
    });
    expect(executeTool).not.toHaveBeenCalled();
  });

  it('bounds and deduplicates clarification copy from the model', async () => {
    const longQuestion = 'Question '.repeat(100);
    const longLabel = 'Very long option '.repeat(20);
    const longDescription = 'Description '.repeat(40);
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'bounded_clarification',
              type: 'function',
              function: {
                name: CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME,
                arguments: JSON.stringify({
                  question: longQuestion,
                  options: [
                    { label: longLabel, description: longDescription },
                    { label: longLabel.toUpperCase(), description: 'Duplicate.' },
                    'Two',
                    'Three',
                    'Four',
                    'Five',
                    'Six'
                  ]
                })
              }
            }
          ]
        }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Continue safely.',
      settings: { provider: 'custom' },
      advisor
    });

    expect(answer.clarification.question.length).toBe(500);
    expect(answer.clarification.options).toHaveLength(5);
    expect(answer.clarification.options[0].label.length).toBe(80);
    expect(answer.clarification.options[0].description.length).toBe(160);
    expect(answer.clarification.options.filter((option) => option.label === 'Two')).toHaveLength(1);
  });

  it('turns malformed clarification arguments into a safe pause without sibling execution', async () => {
    const executeTool = vi.fn();
    const advisor = {
      invoke: vi.fn(async () => ({
        ok: true,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'unsafe_search_chat',
              type: 'function',
              function: { name: 'search_transactions', arguments: '{"query":"all"}' }
            },
            {
              id: 'malformed_clarification',
              type: 'function',
              function: {
                name: CAVALRY_ASSISTANT_CLARIFICATION_TOOL_NAME,
                arguments: '{not-json'
              }
            }
          ]
        }
      }))
    };

    const answer = await runCavalryAssistantTurn({
      question: 'Update something.',
      settings: { provider: 'custom' },
      advisor,
      tools: [SEARCH_TOOL],
      executeTool
    });

    expect(answer).toMatchObject({
      ok: true,
      clarification: {
        id: 'malformed_clarification',
        question: 'I need a little more information before I can continue. What should I use?',
        options: [],
        allowFreeText: true
      }
    });
    expect(executeTool).not.toHaveBeenCalled();
  });
});
