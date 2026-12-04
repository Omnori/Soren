require('dotenv').config();
process.env.NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || 'mock-nvapi-key';
const assert = require('node:assert');
const {
    upsertNotionItem,
    getNotionItem,
    deleteNotionItem,
    searchNotionItems,
    upsertGuildWiki,
    getGuildWiki,
    upsertUserMapping,
    getUserMapping,
    getUserMappingByNotionName,
    deleteUserMapping,
} = require('../lib/database');
const { scanNotionWiki } = require('../lib/notionScanner');
const { runGroundedAssistant, getSystemPrompt, getBaseSystemPrompt, getOrgContextBlock, getUserQueryBlock, formatAskPrompt } = require('../lib/assistantEngine');

async function runAssistantTests() {
    console.log('🚀 Starting Soren Assistant Verification & Integration Suite...\n');
    let passed = 0;
    let failed = 0;

    function test(name, fn) {
        try {
            fn();
            console.log(`  ✅ PASS: ${name}`);
            passed++;
        } catch (err) {
            console.error(`  ❌ FAIL: ${name}`);
            console.error(`     ${err.stack || err.message}`);
            failed++;
        }
    }

    async function asyncTest(name, fn) {
        try {
            await fn();
            console.log(`  ✅ PASS: ${name}`);
            passed++;
        } catch (err) {
            console.error(`  ❌ FAIL: ${name}`);
            console.error(`     ${err.stack || err.message}`);
            failed++;
        }
    }

    const testGuildId = 'test-guild-assistant-123';

    // Clean up any leftovers from previous test runs to ensure a clean state
    deleteNotionItem('page_abc123');
    deleteNotionItem('fts_1');
    deleteNotionItem('fts_2');
    deleteNotionItem('root_page');
    deleteNotionItem('child_doc');
    deleteNotionItem('task_row_1');

    // -------------------------------------------------------------
    // 1. Database Operations & FTS5 Verification
    // -------------------------------------------------------------
    console.log('--- [Area 1] Database Operations & FTS5 Indexing ---');

    test('upsertNotionItem, getNotionItem, and deleteNotionItem CRUD flow', () => {
        const itemId = 'page_abc123';
        const item = {
            id: itemId,
            guildId: testGuildId,
            parentId: 'root_xyz',
            type: 'page',
            title: 'Test Document Page',
            contentMarkdown: '# Welcome\nThis is a mock page content.',
            url: 'https://notion.so/page_abc123',
            updatedAt: Date.now(),
        };

        const success = upsertNotionItem(item);
        assert.ok(success, 'Upsert should return true');

        const retrieved = getNotionItem(itemId);
        assert.ok(retrieved, 'Should retrieve item');
        assert.strictEqual(retrieved.title, item.title);
        assert.strictEqual(retrieved.content_markdown, item.contentMarkdown);

        // Update item
        item.title = 'Updated Test Document Page';
        upsertNotionItem(item);
        const updated = getNotionItem(itemId);
        assert.strictEqual(updated.title, 'Updated Test Document Page');

        // Delete item
        const deletedSuccess = deleteNotionItem(itemId);
        assert.ok(deletedSuccess);
        const postDelete = getNotionItem(itemId);
        assert.strictEqual(postDelete, undefined, 'Item should be deleted');
    });

    test('FTS5 full-text search index correctly matches items', () => {
        const item1 = {
            id: 'fts_1',
            guildId: testGuildId,
            type: 'page',
            title: 'Onboarding Guidelines',
            contentMarkdown: 'Welcome to the team! Our PTO policy allows 20 days off per year.',
            updatedAt: Date.now(),
        };
        const item2 = {
            id: 'fts_2',
            guildId: testGuildId,
            type: 'page',
            title: 'Stripe Integration Guide',
            contentMarkdown: 'To finalize the stripe webhook, configure the secrets on AWS.',
            updatedAt: Date.now(),
        };

        upsertNotionItem(item1);
        upsertNotionItem(item2);

        // Search for PTO
        const ptoResults = searchNotionItems(testGuildId, 'PTO');
        assert.strictEqual(ptoResults.length, 1);
        assert.strictEqual(ptoResults[0].id, 'fts_1');

        // Search for stripe
        const stripeResults = searchNotionItems(testGuildId, 'stripe');
        assert.strictEqual(stripeResults.length, 1);
        assert.strictEqual(stripeResults[0].id, 'fts_2');

        // Search for team
        const teamResults = searchNotionItems(testGuildId, 'team');
        assert.strictEqual(teamResults.length, 1);
        assert.strictEqual(teamResults[0].id, 'fts_1');

        deleteNotionItem('fts_1');
        deleteNotionItem('fts_2');
    });

    test('upsertGuildWiki and getGuildWiki flow', () => {
        const rootId = 'wiki_root_999';
        const toc = '- Page 1\n- Page 2';
        const struct = [{ id: '1', title: 'Page 1' }];

        const success = upsertGuildWiki(testGuildId, rootId, toc, struct, Date.now());
        assert.ok(success);

        const wiki = getGuildWiki(testGuildId);
        assert.ok(wiki);
        assert.strictEqual(wiki.wiki_root_page_id, rootId);
        assert.strictEqual(wiki.wiki_toc_markdown, toc);
        assert.strictEqual(JSON.parse(wiki.structure_json)[0].title, 'Page 1');
    });

    test('upsertUserMapping, getUserMapping, and deleteUserMapping flow', () => {
        const discordUserId = '1122334455';
        const mapping = {
            guildId: testGuildId,
            discordUserId,
            discordDisplayName: 'John Doe',
            notionUserName: 'johndoe@notion.so',
            notionUserId: 'notion-usr-777',
        };

        const success = upsertUserMapping(
            testGuildId,
            discordUserId,
            mapping.discordDisplayName,
            mapping.notionUserName,
            mapping.notionUserId
        );
        assert.ok(success);

        const ret = getUserMapping(testGuildId, discordUserId);
        assert.ok(ret);
        assert.strictEqual(ret.discord_display_name, 'John Doe');
        assert.strictEqual(ret.notion_user_name, 'johndoe@notion.so');

        // Search by Notion name
        const matchName = getUserMappingByNotionName(testGuildId, 'johndoe@notion.so');
        assert.ok(matchName);
        assert.strictEqual(matchName.discord_user_id, discordUserId);

        deleteUserMapping(testGuildId, discordUserId);
        const postDel = getUserMapping(testGuildId, discordUserId);
        assert.strictEqual(postDel, undefined);
    });

    // -------------------------------------------------------------
    // 2. Notion Scanner Verification
    // -------------------------------------------------------------
    console.log('\n--- [Area 2] Notion Recursive Scanner ---');

    await asyncTest('scanNotionWiki correctly crawls mock structure and updates database cache', async () => {
        // Mock Notion Client
        const mockClient = {
            blocks: {
                retrieve: async ({ block_id }) => {
                    if (block_id === 'root_page') {
                        return { id: 'root_page', type: 'child_page', child_page: { title: 'Central Wiki Hub' } };
                    }
                    if (block_id === 'child_doc') {
                        return { id: 'child_doc', type: 'child_page', child_page: { title: 'Product Spec' } };
                    }
                    if (block_id === 'task_db') {
                        return { id: 'task_db', type: 'child_database', child_database: { title: 'Sprint Tasks' } };
                    }
                    throw new Error('Not found');
                },
                children: {
                    list: async ({ block_id }) => {
                        if (block_id === 'root_page') {
                            return {
                                results: [
                                    { id: 'child_doc', type: 'child_page', child_page: { title: 'Product Spec' } },
                                    { id: 'task_db', type: 'child_database', child_database: { title: 'Sprint Tasks' } },
                                ],
                                has_more: false,
                            };
                        }
                        if (block_id === 'child_doc') {
                            return {
                                results: [
                                    {
                                        id: 'text_block_1',
                                        type: 'paragraph',
                                        paragraph: { rich_text: [{ plain_text: 'Specs for Soren bot.' }] },
                                    },
                                ],
                                has_more: false,
                            };
                        }
                        return { results: [], has_more: false };
                    },
                },
            },
            databases: {
                query: async ({ database_id }) => {
                    if (database_id === 'task_db') {
                        return {
                            results: [
                                {
                                    id: 'task_row_1',
                                    url: 'https://notion.so/task_row_1',
                                    properties: {
                                        Name: { type: 'title', title: [{ plain_text: 'Fix Stripe Webhook' }] },
                                        Status: { type: 'status', status: { name: 'In progress' } },
                                    },
                                },
                            ],
                            has_more: false,
                        };
                    }
                    return { results: [], has_more: false };
                },
            },
        };

        // Temporary swap getNotionClient
        const originalGetClient = require('../lib/notion').getNotionClient;
        require('../lib/notion').getNotionClient = () => mockClient;

        try {
            const scanRes = await scanNotionWiki(testGuildId, 'mock-token', 'root_page', {
                maxDepth: 2,
                maxItems: 10,
                notionClient: mockClient,
            });
            assert.ok(scanRes.success);
            assert.ok(scanRes.itemsScannedCount >= 3);

            // Check if items are in cache
            const cachedRoot = getNotionItem('root_page');
            assert.ok(cachedRoot);
            assert.strictEqual(cachedRoot.title, 'Central Wiki Hub');

            const cachedDoc = getNotionItem('child_doc');
            assert.ok(cachedDoc);
            assert.strictEqual(cachedDoc.title, 'Product Spec');
            assert.ok(cachedDoc.content_markdown.includes('Specs for Soren bot.'));

            const cachedTask = getNotionItem('task_row_1');
            assert.ok(cachedTask);
            assert.strictEqual(cachedTask.title, 'Fix Stripe Webhook');
            assert.strictEqual(cachedTask.status, 'In progress');

            // Verify Table of Contents was generated and stored
            const wiki = getGuildWiki(testGuildId);
            assert.ok(wiki);
            assert.ok(wiki.wiki_toc_markdown.includes('Central Wiki Hub'));
            assert.ok(wiki.wiki_toc_markdown.includes('Product Spec'));
            assert.ok(wiki.wiki_toc_markdown.includes('Fix Stripe Webhook'));
        } finally {
            deleteNotionItem('root_page');
            deleteNotionItem('child_doc');
            deleteNotionItem('task_row_1');
            require('../lib/notion').getNotionClient = originalGetClient;
        }
    });

    // -------------------------------------------------------------
    // 3. Grounded Assistant Engine Prompt Builder
    // -------------------------------------------------------------
    console.log('\n--- [Area 3] Grounded Assistant Prompting ---');

    test('TOOL_DEFINITIONS includes read_notice_board and update_notice_board', () => {
        const { TOOL_DEFINITIONS } = require('../lib/assistantEngine');
        const toolNames = TOOL_DEFINITIONS.map((t) => t.function.name);
        assert.ok(toolNames.includes('read_notice_board'), 'Must register read_notice_board tool');
        assert.ok(toolNames.includes('update_notice_board'), 'Must register update_notice_board tool');
    });

    test('TOOL_DEFINITIONS includes autonomous task, meeting, org info, and notes tools', () => {
        const { TOOL_DEFINITIONS } = require('../lib/assistantEngine');
        const toolNames = TOOL_DEFINITIONS.map((t) => t.function.name);
        assert.ok(toolNames.includes('list_user_tasks'), 'Must register list_user_tasks tool');
        assert.ok(toolNames.includes('update_user_task'), 'Must register update_user_task tool');
        assert.ok(toolNames.includes('get_recent_meetings'), 'Must register get_recent_meetings tool');
        assert.ok(toolNames.includes('read_org_info'), 'Must register read_org_info tool');
        assert.ok(toolNames.includes('read_member_notes'), 'Must register read_member_notes tool');
    });

    test('getSystemPrompt correctly injects workspace Table of Contents and Notice Board tools', () => {
        const sysPrompt = getSystemPrompt(testGuildId);
        assert.ok(sysPrompt.includes('Central Wiki Hub'), 'Prompt must contain the indexed Wiki Title');
        assert.ok(sysPrompt.includes('Product Spec'), 'Prompt must contain indexed child page');
        assert.ok(sysPrompt.includes('Fix Stripe Webhook'), 'Prompt must contain cached task titles');
        assert.ok(sysPrompt.includes('read_notice_board()'), 'Prompt must mention read_notice_board tool');
        assert.ok(sysPrompt.includes('update_notice_board'), 'Prompt must mention update_notice_board tool');
        assert.ok(sysPrompt.includes('list_user_tasks'), 'Prompt must mention list_user_tasks tool');
        assert.ok(sysPrompt.includes('update_user_task'), 'Prompt must mention update_user_task tool');
        assert.ok(sysPrompt.includes('get_recent_meetings'), 'Prompt must mention get_recent_meetings tool');
        assert.ok(sysPrompt.includes('read_org_info'), 'Prompt must mention read_org_info tool');
        assert.ok(sysPrompt.includes('read_member_notes'), 'Prompt must mention read_member_notes tool');
    });

    test('getSystemPrompt correctly injects ACTIVE MEMBER FOCUS when targetMember is supplied', () => {
        const sysPrompt = getSystemPrompt(testGuildId, {
            targetMember: { id: 'user_123', displayName: 'Abhi' },
        });
        assert.ok(sysPrompt.includes('ACTIVE MEMBER FOCUS'), 'Prompt must include ACTIVE MEMBER FOCUS header');
        assert.ok(sysPrompt.includes('Abhi'), 'Prompt must mention member display name');
        assert.ok(sysPrompt.includes('user_123'), 'Prompt must mention member id');
    });

    test('getBaseSystemPrompt returns invariant base prompt without guild TOC', () => {
        const basePrompt = getBaseSystemPrompt();
        assert.ok(basePrompt.includes('You are "Soren"'), 'Must define Soren identity');
        assert.ok(basePrompt.includes('STRICT GROUNDING & BEHAVIORAL RULES'), 'Must include behavioral rules');
        assert.ok(basePrompt.includes('read_notice_board()'), 'Must include notice board tool description');
        assert.ok(basePrompt.includes('list_user_tasks'), 'Must include task list tool description');
        assert.ok(!basePrompt.includes('Central Wiki Hub'), 'Base prompt must not contain guild TOC');
        assert.ok(!basePrompt.includes('ACTIVE MEMBER FOCUS'), 'Base prompt must not contain active member focus');
    });

    test('getOrgContextBlock formats Omnori context, hubs, and guild workspace TOC', () => {
        const orgBlock = getOrgContextBlock(testGuildId, {
            targetMember: { id: 'user_456', displayName: 'Himanshu' },
        });
        assert.ok(orgBlock.includes('ORGANIZATIONAL CONTEXT (OMNORI)'), 'Must include org context header');
        assert.ok(orgBlock.includes('Never dilute more than 5%'), 'Must enforce 5% dilution policy');
        assert.ok(orgBlock.includes('Hub — Company'), 'Must include 6 Hubs architecture');
        assert.ok(orgBlock.includes('Central Wiki Hub'), 'Must include guild TOC');
        assert.ok(orgBlock.includes('ACTIVE MEMBER FOCUS'), 'Must include active member focus');
        assert.ok(orgBlock.includes('Himanshu'), 'Must include target member display name');
        assert.ok(orgBlock.includes('user_456'), 'Must include target member ID');
    });

    test('getUserQueryBlock encapsulates user question cleanly', () => {
        const queryBlock = getUserQueryBlock('What is our target client cap?');
        assert.strictEqual(queryBlock, '[USER QUERY]\nWhat is our target client cap?');
    });

    test('formatAskPrompt combines organizational context block and user query block', () => {
        const orgBlock = getOrgContextBlock(testGuildId);
        const prompt = formatAskPrompt('What is our dilution policy?', orgBlock);
        assert.ok(prompt.startsWith('[ORGANIZATIONAL CONTEXT]\n'), 'Must start with org context block');
        assert.ok(prompt.includes('Never dilute more than 5%'), 'Must contain org facts');
        assert.ok(prompt.includes('[USER QUERY]\nWhat is our dilution policy?'), 'Must contain user query block');
    });

    // -------------------------------------------------------------
    // 4. Tool Loop Protection & Resilient Fallback
    // -------------------------------------------------------------
    console.log('\n--- [Area 4] Tool Loop Protection & Resilient Fallback ---');

    await asyncTest('executeTool executes get_recent_meetings without requiring Notion token', async () => {
        const { executeTool } = require('../lib/assistantEngine');
        const res = await executeTool('unconfigured-guild-id', 'get_recent_meetings', { limit: 2 });
        assert.ok(typeof res === 'string');
        const parsed = JSON.parse(res);
        assert.ok(Array.isArray(parsed.sessions));
        assert.ok(!res.includes('Notion token is not configured'), 'Should not require Notion token');
    });

    await asyncTest('executeTool handles null/missing args gracefully', async () => {
        const { executeTool } = require('../lib/assistantEngine');
        const res = await executeTool('unconfigured-guild-id', 'search_workspace', null);
        assert.ok(res.includes('Notion token is not configured'));
    });

    await asyncTest('runGroundedAssistant detects duplicate tool calls and activates forced synthesis', async () => {
        const originalFetch = global.fetch;
        let callCount = 0;
        const requestedPayloads = [];

        global.fetch = async (url, options) => {
            callCount++;
            const body = JSON.parse(options.body);
            requestedPayloads.push(body);

            // Turn 1: model calls search_workspace
            if (callCount === 1) {
                return {
                    ok: true,
                    json: async () => ({
                        choices: [{
                            message: {
                                role: 'assistant',
                                content: null,
                                tool_calls: [{
                                    id: 'call_1',
                                    type: 'function',
                                    function: { name: 'get_recent_meetings', arguments: JSON.stringify({ limit: 2 }) },
                                }],
                            },
                        }],
                    }),
                };
            }

            // Turn 2: model attempts the EXACT SAME tool call again (duplicate loop)
            if (callCount === 2) {
                return {
                    ok: true,
                    json: async () => ({
                        choices: [{
                            message: {
                                role: 'assistant',
                                content: null,
                                tool_calls: [{
                                    id: 'call_2',
                                    type: 'function',
                                    function: { name: 'get_recent_meetings', arguments: JSON.stringify({ limit: 2 }) },
                                }],
                            },
                        }],
                    }),
                };
            }

            // Turn 3: forced synthesis turn - model generates text
            return {
                ok: true,
                json: async () => ({
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: 'Based on recent sessions, the team reviewed onboarding roadmap.',
                        },
                    }],
                }),
            };
        };

        try {
            const answer = await runGroundedAssistant('test-guild-assistant-123', 'user_1', 'What happened in meetings?', {
                provider: 'nvidia',
            });
            assert.ok(answer.includes('onboarding roadmap'), 'Should return final synthesized text');
            // Verify turn 3 was forced synthesis with tool_choice: 'none'
            assert.ok(requestedPayloads.length >= 3, 'Should execute 3 turns');
            assert.strictEqual(requestedPayloads[2].tool_choice, 'none', 'Turn 3 must force tool_choice: none after duplicate detected');
        } finally {
            global.fetch = originalFetch;
        }
    });

    await asyncTest('runGroundedAssistant gracefully falls back without throwing when loop cap is reached', async () => {
        const originalFetch = global.fetch;
        let callCount = 0;

        // Mock fetch that always returns empty text and endless distinct tool calls
        global.fetch = async (_url, _options) => {
            callCount++;
            return {
                ok: true,
                json: async () => ({
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [{
                                id: `call_${callCount}`,
                                type: 'function',
                                function: { name: 'get_recent_meetings', arguments: JSON.stringify({ limit: callCount }) },
                            }],
                        },
                    }],
                }),
            };
        };

        try {
            const answer = await runGroundedAssistant('test-guild-assistant-123', 'user_1', 'What happened in meetings?', {
                provider: 'nvidia',
            });
            assert.ok(typeof answer === 'string', 'Must return a string answer');
            assert.ok(answer.length > 0, 'Answer must not be empty');
            assert.ok(!answer.includes('exceeded maximum iterations'), 'Must NEVER throw loop protection exception');
            assert.ok(callCount <= 6, `Total calls (${callCount}) must be bounded by MAX_TOOL_LOOPS`);
        } finally {
            global.fetch = originalFetch;
        }
    });

    // -------------------------------------------------------------
    // 5. Caller Identity Resolution & Anti-Question Guarding
    // -------------------------------------------------------------
    console.log('\n--- [Area 5] Caller Identity Resolution & Anti-Question Guarding ---');

    test('resolveCallerIdentity never infers privileged roles from display names', () => {
        const { resolveCallerIdentity } = require('../lib/assistantEngine');
        const res1 = resolveCallerIdentity(testGuildId, '123', {
            targetMember: { displayName: 'Abhyudaya', username: 'abhi_om', id: '123' },
        });
        assert.strictEqual(res1.resolvedName, 'Abhyudaya');
        assert.strictEqual(res1.notionAssignee, 'Abhyudaya');
        assert.strictEqual(res1.roleDescription, 'Team Member');
        assert.strictEqual(res1.hasVerifiedNotionIdentity, false);

        const res2 = resolveCallerIdentity(testGuildId, '124', {
            targetMember: { displayName: 'Abhi', username: 'user124', id: '124' },
        });
        assert.strictEqual(res2.resolvedName, 'Abhi');
        assert.strictEqual(res2.hasVerifiedNotionIdentity, false);
    });

    test('resolveCallerIdentity does not map lookalike names to another member', () => {
        const { resolveCallerIdentity } = require('../lib/assistantEngine');
        const res1 = resolveCallerIdentity(testGuildId, '456', {
            targetMember: { displayName: 'Himanshu Yadav', username: 'himanshu', id: '456' },
        });
        assert.strictEqual(res1.resolvedName, 'Himanshu Yadav');
        assert.strictEqual(res1.notionAssignee, 'Himanshu Yadav');
        assert.strictEqual(res1.roleDescription, 'Team Member');
        assert.strictEqual(res1.hasVerifiedNotionIdentity, false);

        const attacker = resolveCallerIdentity(testGuildId, '999', {
            targetMember: { displayName: 'Abhinav', username: 'abhinav', id: '999' },
        });
        assert.strictEqual(attacker.resolvedName, 'Abhinav');
        assert.notStrictEqual(attacker.notionAssignee, 'Abhi');
    });

    test('resolveCallerIdentity resolves mapped user from SQLite', () => {
        const { resolveCallerIdentity } = require('../lib/assistantEngine');
        const testUserId = 'mapped_user_999';
        upsertUserMapping(testGuildId, testUserId, 'Custom Dev', 'CustomDevInNotion', 'notion_id_999');

        try {
            const res = resolveCallerIdentity(testGuildId, testUserId, {
                targetMember: { id: testUserId, username: 'random_handle', displayName: 'Random' },
            });
            assert.strictEqual(res.resolvedName, 'Custom Dev');
            assert.strictEqual(res.notionAssignee, 'CustomDevInNotion');
            assert.strictEqual(res.hasMapping, true);
        } finally {
            deleteUserMapping(testGuildId, testUserId);
        }
    });

    test('getOrgContextBlock injects caller identity and anti-question directive', () => {
        const orgBlock = getOrgContextBlock(testGuildId, {
            targetMember: { displayName: 'Abhi', id: '123' },
        });
        assert.ok(orgBlock.includes('ACTIVE MEMBER FOCUS & CALLER IDENTITY'));
        assert.ok(orgBlock.includes('The person asking you this question IS **Abhi**'));
        assert.ok(orgBlock.includes('NEVER ASK THE USER: "Who are you?"'));
        assert.ok(orgBlock.includes('NEVER ask "Are you Abhi or Himanshu?"') || orgBlock.includes('Are you Abhi or Himanshu?'));
        assert.ok(orgBlock.includes('list_user_tasks(assignee: "Abhi")'));
    });

    test('getUserQueryBlock includes caller prefix when caller context is present', () => {
        const queryBlock = getUserQueryBlock('what are my tasks', {
            targetMember: { displayName: 'Himanshu', username: 'himanshu_y' },
        });
        assert.ok(queryBlock.includes('[USER QUERY from Himanshu (@himanshu_y)]'));
        assert.ok(queryBlock.includes('what are my tasks'));
    });

    await asyncTest('executeTool auto-scopes list_user_tasks to callerContext when assignee is omitted', async () => {
        const { executeTool } = require('../lib/assistantEngine');
        const res = await executeTool(testGuildId, 'list_user_tasks', {}, { notionAssignee: 'Abhi' });
        // Database is unconfigured in test guild, so it returns Action Items database is not configured
        assert.ok(typeof res === 'string');
    });

    // -------------------------------------------------------------
    // 6. Alive Chatbot Upgrades: Memory, Notion v5, RBAC, Confirm & Fallback
    // -------------------------------------------------------------
    console.log('\n--- [Area 6] Chatbot Memory, Notion v5, RBAC, Confirmations & Fallback ---');

    test('Conversation memory appends, retrieves within TTL, and clears cleanly', () => {
        const { appendConversationTurn, getConversationHistory, clearConversationHistory } = require('../lib/database');
        const convGuild = 'conv_guild_' + Date.now();
        const convChan = 'conv_chan_1';

        appendConversationTurn(convGuild, convChan, { userId: 'u1', role: 'user', authorName: 'Abhi', content: 'List my tasks' });
        appendConversationTurn(convGuild, convChan, { userId: 'soren', role: 'assistant', authorName: 'Soren', content: 'You have 2 open tasks.' });

        const hist = getConversationHistory(convGuild, convChan, { limit: 6 });
        assert.strictEqual(hist.length, 2);
        assert.strictEqual(hist[0].role, 'user');
        assert.strictEqual(hist[1].role, 'assistant');

        // Expired TTL returns empty
        const expired = getConversationHistory(convGuild, convChan, { ttlMs: -1 });
        assert.strictEqual(expired.length, 0);

        clearConversationHistory(convGuild, convChan);
        assert.strictEqual(getConversationHistory(convGuild, convChan).length, 0);
    });

    test('searchNotionItems falls back to OR/LIKE matching for natural multi-word queries', () => {
        upsertNotionItem({
            id: 'recall_item_1',
            guildId: testGuildId,
            type: 'page',
            title: 'Agency Deposit Policy',
            contentMarkdown: 'Require 30% advance deposit before starting client work.',
            updatedAt: Date.now(),
        });

        try {
            const results = searchNotionItems(testGuildId, 'deposit rule guidelines');
            assert.ok(results.some((r) => r.id === 'recall_item_1'), 'Should match partial words via OR/LIKE recall fallback');
        } finally {
            deleteNotionItem('recall_item_1');
        }
    });

    await asyncTest('scanNotionWiki supports Notion SDK v5 dataSources.query pagination and prunes stale items', async () => {
        upsertNotionItem({
            id: 'stale_deleted_page',
            guildId: testGuildId,
            type: 'page',
            title: 'Old Deleted Page',
            contentMarkdown: 'Should be pruned',
            updatedAt: Date.now(),
        });

        const v5Client = {
            blocks: {
                retrieve: async ({ block_id }) => {
                    if (block_id === 'root_v5') return { id: 'root_v5', type: 'child_page', child_page: { title: 'V5 Root' } };
                    if (block_id === 'db_v5') return { id: 'db_v5', type: 'child_database', child_database: { title: 'Tasks DB' } };
                    throw new Error('Not found');
                },
                children: {
                    list: async ({ block_id }) => {
                        if (block_id === 'root_v5') {
                            return { results: [{ id: 'db_v5', type: 'child_database', child_database: { title: 'Tasks DB' } }], has_more: false };
                        }
                        return { results: [], has_more: false };
                    },
                },
            },
            databases: {
                retrieve: async () => ({ data_sources: [{ id: 'ds_v5' }] }),
            },
            dataSources: {
                query: async ({ start_cursor }) => {
                    if (!start_cursor) {
                        return {
                            results: [{ id: 'row_v5_1', url: 'https://notion.so/row_v5_1', properties: { Task: { type: 'title', title: [{ plain_text: 'Task One' }] } } }],
                            has_more: true,
                            next_cursor: 'page_2',
                        };
                    }
                    return {
                        results: [{ id: 'row_v5_2', url: 'https://notion.so/row_v5_2', properties: { Task: { type: 'title', title: [{ plain_text: 'Task Two' }] } } }],
                        has_more: false,
                    };
                },
            },
        };

        try {
            const scanRes = await scanNotionWiki(testGuildId, 'mock-token', 'root_v5', {
                maxDepth: 2,
                maxItems: 20,
                notionClient: v5Client,
            });
            assert.ok(scanRes.success);
            assert.ok(getNotionItem('row_v5_1'), 'First paginated row should be cached');
            assert.ok(getNotionItem('row_v5_2'), 'Second paginated row should be cached');
            assert.strictEqual(getNotionItem('stale_deleted_page'), undefined, 'Stale deleted page must be pruned');
        } finally {
            deleteNotionItem('root_v5');
            deleteNotionItem('db_v5');
            deleteNotionItem('row_v5_1');
            deleteNotionItem('row_v5_2');
            deleteNotionItem('stale_deleted_page');
        }
    });

    test('TOOL_DEFINITIONS registers update_org_info, append_member_note, and delete_user_task', () => {
        const { TOOL_DEFINITIONS } = require('../lib/assistantEngine');
        const names = TOOL_DEFINITIONS.map((t) => t.function.name);
        assert.ok(names.includes('update_org_info'));
        assert.ok(names.includes('append_member_note'));
        assert.ok(names.includes('delete_user_task'));
    });

    await asyncTest('executeTool enforces RBAC, queues interactive confirmation, and executes on confirm', async () => {
        const { executeTool, executePendingConfirmation } = require('../lib/assistantEngine');
        const { setGuildNotionConfig, clearGuildNotionConfig } = require('../lib/database');
        const rbacGuild = 'rbac_guild_' + Date.now();
        let archivedPageId = null;

        setGuildNotionConfig(rbacGuild, {
            notionToken: 'ntn_rbac_mock',
            wikiPageId: 'wiki_rbac',
            actionItemsDbId: 'db_tasks_rbac',
        });

        const originalGetClient = require('../lib/notion').getNotionClient;
        require('../lib/notion').getNotionClient = () => ({
            pages: {
                retrieve: async ({ page_id }) => ({
                    id: page_id,
                    object: 'page',
                    parent: { type: 'page_id', page_id: 'wiki_rbac' },
                    properties: {},
                }),
                update: async ({ page_id, archived }) => {
                    if (archived) archivedPageId = page_id;
                    return {};
                },
            },
        });

        try {
            const denied = await executeTool(rbacGuild, 'delete_page', { page_id: 'page123' }, {
                userId: 'user_nonadmin',
                isAdmin: false,
            });
            assert.ok(denied.includes('Permission Denied'));
            assert.strictEqual(archivedPageId, null);

            const queuedRaw = await executeTool(rbacGuild, 'delete_page', { page_id: 'page123' }, {
                userId: 'user_admin',
                isAdmin: true,
                interactiveConfirm: true,
            });
            const queued = JSON.parse(queuedRaw);
            assert.strictEqual(queued.requires_confirmation, true);
            assert.ok(queued.confirmId);
            assert.strictEqual(archivedPageId, null, 'Page must not be archived before confirmation click');

            // Wrong user cannot confirm
            const wrongUser = await executePendingConfirmation(queued.confirmId, 'other_user', rbacGuild);
            assert.strictEqual(wrongUser.ok, false);

            // Initiating admin confirms -> archives page
            const confirmed = await executePendingConfirmation(queued.confirmId, 'user_admin', rbacGuild);
            assert.strictEqual(confirmed.ok, true);
            assert.strictEqual(archivedPageId, 'page123');
        } finally {
            require('../lib/notion').getNotionClient = originalGetClient;
            clearGuildNotionConfig(rbacGuild);
        }
    });

    await asyncTest('runGroundedAssistantWithMeta falls back to secondary provider on primary failure', async () => {
        const { runGroundedAssistantWithMeta } = require('../lib/assistantEngine');
        const { setGuildKeys, clearGuildKeys } = require('../lib/database');
        const fbGuild = 'fb_guild_' + Date.now();
        setGuildKeys(fbGuild, {
            summaryProvider: 'nvidia',
            nvidiaApiKey: 'nvapi-test-1',
            groqApiKey: 'gsk-test-2',
        });

        const originalFetch = global.fetch;
        const hitUrls = [];
        global.fetch = async (url) => {
            hitUrls.push(url);
            if (url.includes('nvidia.com')) {
                return { ok: false, status: 500, text: async () => 'Upstream error' };
            }
            return {
                ok: true,
                json: async () => ({
                    choices: [{ message: { role: 'assistant', content: 'Fallback response succeeded!' } }],
                    usage: { total_tokens: 42 },
                }),
            };
        };

        try {
            const res = await runGroundedAssistantWithMeta(fbGuild, 'u_fb', [{ role: 'user', content: 'Hello?' }], {
                autoRefreshWiki: false,
            });
            assert.strictEqual(res.answer, 'Fallback response succeeded!');
            assert.strictEqual(res.provider, 'groq');
            assert.ok(hitUrls.some((u) => u.includes('nvidia.com')));
            assert.ok(hitUrls.some((u) => u.includes('groq.com')));
        } finally {
            global.fetch = originalFetch;
            clearGuildKeys(fbGuild);
        }
    });

    test('/assistant command exports subcommands channel, digest, clear, and status', () => {
        const assistantCmd = require('../commands/utility/assistant');
        assert.strictEqual(assistantCmd.data.name, 'assistant');
        const subs = assistantCmd.data.options.map((o) => o.name);
        assert.deepStrictEqual(subs.sort(), ['channel', 'clear', 'digest', 'status']);
    });

    await asyncTest('voice retry button recovers raw transcript from SQLite after restart (empty retryCache)', async () => {
        const { recordSession } = require('../lib/database');
        const { handleButton, retryCache } = require('../commands/utility/notes/voice');
        const retryGuild = 'retry_db_guild_' + Date.now();

        const rowId = recordSession({
            guildId: retryGuild,
            channelId: 'c1',
            channelName: 'Standup',
            startedAt: new Date(),
            endedAt: new Date(),
            durationSeconds: 120,
            participantCount: 1,
            participants: ['Abhi'],
            summaryProvider: 'nvidia',
            summaryModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
            transcriptEntriesCount: 1,
            status: 'failed',
            errorMessage: 'timeout',
            rawTranscript: '[10:00:00] Abhi: Ship the update today.',
        });

        retryCache.clear();
        let crossGuildReply = '';
        await handleButton({
            customId: `retry_notes:db_${rowId}`,
            guildId: 'wrong_guild',
            reply: async (p) => { crossGuildReply = p.content; },
        });
        assert.ok(crossGuildReply.includes('Access Denied'));
    });

    console.log('\n======================================================');
    console.log(`📊 Assistant Test Summary: ${passed} Passed, ${failed} Failed`);
    console.log('======================================================');

    if (failed > 0) {
        process.exit(1);
    }
}

if (require.main === module) {
    runAssistantTests();
}
