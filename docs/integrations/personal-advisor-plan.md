# @Cavalry in ChatGPT Desktop

Cavalry for Mac connects a local chat in ChatGPT Desktop to one open Cavalry workbook. ChatGPT can search your ledger, analyze the year, and add, edit or remove transactions. Attach a receipt or statement to import it. Cavalry checks the proposed rows, records recovery points and saves them in the open app. The local chat requires no public server, tunnel or separate model key.

## Start here

1. Open **Cavalry for Mac**. Install the [local plugin](#build-and-verify) for local chats or use an already configured private ChatGPT connection. For a practice run, use a copy of the [fictional workbook](../../examples/workbooks/chat-demo.md).
2. To switch workbooks, open **Settings → Files & Data → Open File**. Use a copy for testing. Cavalry writes changes to the file you open. Keep it open in only one app at a time.
3. Under **Settings → Assistant → ChatGPT Desktop**, check the workbook name and choose **Connect ChatGPT**. The separate Model connection card is for the built-in assistant. It can stay disconnected.
4. On the same card, select **Ask in ChatGPT**. This opens a local Codex chat in ChatGPT Desktop with `@Cavalry` selected. It sends nothing until you ask a question. In another local chat, select `@Cavalry` yourself. [Starting a local chat with a plugin](https://learn.chatgpt.com/docs/app/commands#start-a-chat-with-a-plugin)
5. Check the result under **Transactions**. To revoke access, choose **Disconnect ChatGPT** in the same settings card. Quitting Cavalry also stops access until you reopen the paired workbook. Closing the window on Mac can leave the app running.

## What to ask

> @Cavalry How did I do financially this year?

The review covers January 1 through today. For a past calendar year, specify the year. Compare the ending balance with the dated current position. Check the coverage before relying on the totals. An empty month can mean missing records.

> @Cavalry What did I spend on groceries last month? Show the three largest purchases.

> @Cavalry Add these receipts to GCash. If you can’t tell which account I paid from, ask me.

> @Cavalry Import this statement, skip purchases already in the workbook and tell me whether the closing balance matches.

> @Cavalry Change the coffee on December 3 to ₱190. Leave everything else alone.

> @Cavalry Remove that coffee transaction.

> @Cavalry Use the last three complete months and what you know about me. Suggest one realistic way to spend less and estimate the monthly savings.

> @Cavalry Show your recent edits. Undo only the market purchase from the statement.

Spending questions use the finance reports. They do not require edits. ChatGPT can use relevant preferences available in that conversation. The plugin instructs ChatGPT to stop if the live read fails and keep historical figures out of the answer. Cavalry has no interface to fetch ChatGPT memories. [ChatGPT memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt)

## Verify a live answer

The **ChatGPT Desktop** card in **Settings → Assistant** shows the last successful lookup, its time and a short code. Match the code in the answer to that card. It changes with each read, including additional queries in the same chat. It resets on reconnect. The connected badge by itself shows that Cavalry is available on the Mac. It cannot tell you whether a particular chat has access.

For an Accounts comparison, check the same cutoff date. Assets, liabilities and net worth use the same calculations as Cavalry’s Accounts screen. The totals can include converted currency and archived accounts. Transaction search totals span every matching page. Category spending counts only that category’s share of a split.

## If a chat cannot connect

- **Workbook disconnected.** Keep Cavalry for Mac running and check the workbook under **Settings → Assistant → ChatGPT Desktop**. Local chats on the same Mac share the pairing.
- **Older chat.** After a local plugin update, quit and reopen ChatGPT Desktop once. Then choose **Ask in ChatGPT** in Cavalry. A chat with the current skill and local execution permissions can use the read-only helper if the read tools are missing. Edits require the MCP tools. [Local plugin updates](https://developers.openai.com/plugins/build/plugins)
- **Regular or cloud chat.** Seeing a mention does not prove that the chat can reach this Mac. A remote session needs a separate connection. Ignore any figures taken from old messages when you ask for a live balance. [Desktop-only plugin requirements](https://developers.openai.com/plugins/deploy/desktop-only)
- **Optional remote connection.** OpenAI’s [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) requires a separate Platform tunnel, a restricted runtime key, a compatible ChatGPT workspace, and a custom MCP server connection. A local plugin installation alone does not activate it. This personal server trusts the connection to the signed-in Mac user. Keep any tunnel private to the intended owner and never publish it to a shared workspace.

With the private connection active, try “In Cavalry, add ₱120 for lunch today, paid in Cash, under Food.” Then try “Actually, that lunch was ₱135.” You can search by description or payee. If ChatGPT doesn't select the connector, choose **@Cavalry** in the composer. After reopening the Mac app, allow time for reconnection. Check the live read code or the saved row before relying on a reply.

## Scope and privacy

- **Access** is off until you connect. The pairing follows the internal workbook ID, including copies with that same ID. Choosing a new workbook ID pauses the previous connection. Connecting a different ID replaces the grant. Other software running as your Mac user can potentially access the local session.
- **Information shared** includes files supplied to ChatGPT and the requested tool results. The initial context includes balances and active account and category labels. The plugin exposes selected transaction fields, spending summaries, tracker names and edit receipts. A connected client can request Notes text, draft fields and device preferences. It cannot retrieve the workbook file or connection token. Remove sensitive identifiers from documents before uploading. [Apps in ChatGPT](https://help.openai.com/en/articles/11487775-connectors-in-chatgpt)
- **Transaction edits** include split purchases, transfers, income, refunds, opening balances and linked payments. Correct a linked purchase in place. When changing a split total, give each category’s new share. For example, “Change yesterday’s market purchase to ₱550, with ₱400 for groceries and ₱150 for household supplies.” Replacing an unlinked purchase with multiple separate transactions is one reversible action. Existing references, duplicate checks, exchange rates and bill allocations must remain valid.
- **Planning** includes accounts, category rules and icons, counterparties, monthly budgets, exchange rates, recurring trackers, matching and unlinking payments, workbook names and dashboard layouts. Recording a bill payment updates the ledger only. Cavalry cannot send money or cancel a subscription with a merchant.
- **Memos** stay out of ordinary transaction searches and account lists. You can ask ChatGPT for a single transaction, account, bill, counterparty or budget memo. Cavalry masks long digit strings and flags shortened memos.
- **CSV imports** start with the Mac file picker. After you select the file, ChatGPT can review the preview and request an import of up to 100 ready rows. Confirm it in Cavalry. A changed workbook or a replaced preview requires a fresh review.
- **Drafts and desktop tools** can review draft changes and checkpoints, edit and post Notes, open records, change appearance, save, or start a file operation. File selection, sign-in, pairing, cloud conflict resolution and device access stay on the Mac. If a file chooser opens, finish it there. Notes and appearance edits use separate local recovery IDs. ChatGPT may still ask you to approve an action.
- **Statement checks** compare the supplied opening and closing figures against the unique rows, including existing matches. The closing date also enables a separate comparison with the ledger. A mismatch with the ledger can reflect other records. Review it before treating the statement as reconciled. Missing pages and unreadable text can affect what ChatGPT extracts.
- **Batch limits** are 100 transaction rows or 20 planning actions per save. A document spanning multiple calls has separate saves and recovery IDs. Invalid rows, uncertain duplicates and inconsistent statement arithmetic stop the affected batch. Earlier saved batches remain in place.

## Recovery

Before applying a batch, Cavalry saves a financial baseline and a reversible change for each edit. Saved Advisor conversations, their citations and attachments stay in the workbook and are excluded from new chat recovery files. Undo preserves even later conversations. The plugin can undo a single revision or an entire run, including an undo itself. Later conflicting changes block automatic reversal. If a save is reported as uncertain, inspect recent change history and Transactions before retrying. A crash between preparation and confirmation can leave an unconfirmed recovery record. Automatic retry and undo of that record are blocked.

Cavalry for Mac retains recovery data in `~/Library/Application Support/Cavalry for Mac/Chat Recovery`. These private local files contain compressed financial records, with no separate encryption or expiration. Disconnecting the plugin keeps that history. The ordinary [workbook recovery](../features/workbook-recovery.md) feature remains available.

## Build and verify

For local ChatGPT Desktop chats, run these commands in a checkout of the matching release with the Codex CLI installed.

```sh
codex plugin marketplace add "$PWD"
codex plugin add cavalry@cavalry-local
codex plugin list --marketplace cavalry-local --json
```

Developers can use `npm run tauri:build:chat --workspace @cavalry/desktop` to make an isolated local preview with iCloud and updates disabled. Once the original app has paired, disconnecting it never falls back to the preview. The preview is built at `apps/desktop/src-tauri/target/release/bundle/macos/Cavalry Chat.app`. The [plugin](../../plugins/cavalry/plugin.json) starts a local [MCP server](../../plugins/cavalry/bin/server.cjs) over standard input and output. It uses the ChatGPT Desktop Node runtime if available, otherwise Node on the executable search path. The [tool definitions](../../plugins/cavalry/bin/tools.cjs) and [chat instructions](../../plugins/cavalry/skills/cavalry/SKILL.md) describe its contract.

The [host](../../apps/desktop/src/host/cavalry-chat-controller.cjs) serializes requests over a per-user Unix socket. The [renderer](../../apps/desktop/src/renderer/app/use-cavalry-chat.js) checks the current revision, stages the request and uses Cavalry’s normal save path. A retry with the same request ID and payload returns the prior verified receipt. The [journal](../../apps/desktop/src/host/cavalry-chat-journal.cjs) stays separate from the existing [Companion API](companion-api-overview.md). That API’s draft workflow is unchanged.

Run `npm run licenses:runtime` before the first `npm run check` on a fresh checkout. Run `npm run test:integration` and `npm run test:e2e` for the host and packaged asset checks. For a manual verification, follow the [demo walkthrough](../../examples/workbooks/chat-demo.md), reopen the app, undo one change and repeat the statement. The first import should leave 39 transactions and a ₱11,700 GCash balance.

ChatGPT Desktop is the tested client. Claude, Unsloth and Rakazo have not been configured or validated.
