const {
    getNotionClient,
    getBlockText,
    extractPageTitle,
    normalizeNotionId,
    withRetry,
    listAllBlockChildren,
} = require('./notion');
const {
    commitNotionScan,
    upsertGuildWiki,
    getGuildWiki,
    getGuildConfig,
    logAudit,
} = require('./database');

const inFlightScans = new Set();

/**
 * Queries a Notion database supporting both @notionhq/client v5 (dataSources.query)
 * and legacy/mocked databases.query, with pagination up to remainingBudget.
 */
async function queryDatabasePaginated(client, databaseId, maxRows = 100) {
    const results = [];
    let truncated = false;
    const useDataSources = !!(client.dataSources && typeof client.dataSources.query === 'function');
    let dataSourceIds = [databaseId];

    if (useDataSources && client.databases && typeof client.databases.retrieve === 'function') {
        try {
            const dbInfo = await withRetry(() => client.databases.retrieve({ database_id: databaseId }));
            if (dbInfo?.data_sources?.length > 0) {
                dataSourceIds = dbInfo.data_sources.map((source) => source.id).filter(Boolean);
            }
        } catch {
            // Fall back to using databaseId directly.
        }
    }

    for (let sourceIndex = 0; sourceIndex < dataSourceIds.length; sourceIndex++) {
        const dataSourceId = dataSourceIds[sourceIndex];
        let cursor;
        do {
            const pageSize = Math.min(100, Math.max(1, maxRows - results.length));
            let res;
            if (useDataSources) {
                res = await withRetry(() => client.dataSources.query({
                    data_source_id: dataSourceId,
                    start_cursor: cursor,
                    page_size: pageSize,
                }));
            } else if (client.databases && typeof client.databases.query === 'function') {
                res = await withRetry(() => client.databases.query({
                    database_id: databaseId,
                    start_cursor: cursor,
                    page_size: pageSize,
                }));
            } else {
                break;
            }

            const batch = res?.results || [];
            results.push(...batch);
            if (results.length >= maxRows) {
                truncated = Boolean(res?.has_more) || sourceIndex < dataSourceIds.length - 1;
                cursor = undefined;
                break;
            }
            cursor = res?.has_more ? res.next_cursor : undefined;
        } while (cursor);
        if (results.length >= maxRows) break;
    }

    results.truncated = truncated;
    return results;
}

/**
 * Extracts plain text from a rich text property or title property.
 */
function getRichTextPlain(richTextArray) {
    if (!richTextArray || !Array.isArray(richTextArray)) return '';
    return richTextArray.map((t) => t.plain_text || t.text?.content || '').join('');
}

/**
 * Parses page properties from a database page.
 */
function parseDatabaseProperties(properties) {
    const parsed = {};
    if (!properties || typeof properties !== 'object') return parsed;

    for (const [key, value] of Object.entries(properties)) {
        const type = value.type;
        if (!type) continue;

        if (type === 'title') {
            parsed[key] = getRichTextPlain(value.title);
        } else if (type === 'rich_text') {
            parsed[key] = getRichTextPlain(value.rich_text);
        } else if (type === 'status') {
            parsed[key] = value.status?.name || null;
        } else if (type === 'select') {
            parsed[key] = value.select?.name || null;
        } else if (type === 'multi_select') {
            parsed[key] = (value.multi_select || []).map((s) => s.name);
        } else if (type === 'people') {
            parsed[key] = (value.people || []).map((p) => ({
                id: p.id,
                name: p.name || null,
                email: p.person?.email || null,
            }));
        } else if (type === 'date') {
            parsed[key] = value.date ? { start: value.date.start, end: value.date.end } : null;
        } else if (type === 'checkbox') {
            parsed[key] = !!value.checkbox;
        } else if (type === 'number') {
            parsed[key] = value.number;
        } else if (type === 'url') {
            parsed[key] = value.url;
        } else if (type === 'email') {
            parsed[key] = value.email;
        } else if (type === 'phone_number') {
            parsed[key] = value.phone_number;
        }
    }
    return parsed;
}

/**
 * Helper to identify Title, Status, Assignee, and Due Date properties from database schema properties.
 */
function extractStandardProperties(parsedProperties, rawProperties = null) {
    let title = '';
    let status = null;
    let assignee = null;
    let dueDate = null;

    // Prefer the actual Notion title property type over hard-coded names like
    // "Name" or "title". Real workspaces often call it Task, Project, etc.
    if (rawProperties && typeof rawProperties === 'object') {
        for (const [key, value] of Object.entries(rawProperties)) {
            if (value?.type === 'title') {
                title = String(parsedProperties[key] || '');
                break;
            }
        }
    }

    for (const [key, val] of Object.entries(parsedProperties)) {
        const lowerKey = key.toLowerCase();
        if ((lowerKey === 'title' || lowerKey === 'name') && !title) {
            title = String(val);
        } else if (lowerKey === 'status' || lowerKey === 'state' || lowerKey === 'stage') {
            status = Array.isArray(val) ? val.join(', ') : String(val);
        } else if (lowerKey === 'assignee' || lowerKey === 'owner' || lowerKey === 'assigned to') {
            if (Array.isArray(val)) {
                assignee = val.map((p) => p.name || p.id || String(p)).join(', ');
            } else if (val && typeof val === 'object') {
                assignee = val.name || val.id || JSON.stringify(val);
            } else {
                assignee = val ? String(val) : null;
            }
        } else if (lowerKey === 'due' || lowerKey === 'due date' || lowerKey === 'deadline' || lowerKey === 'date') {
            if (val && typeof val === 'object') {
                dueDate = val.start || JSON.stringify(val);
            } else {
                dueDate = val ? String(val) : null;
            }
        }
    }

    return { title, status, assignee, dueDate };
}

/**
 * Converts a set of Notion blocks to Markdown content recursively.
 */
async function fetchBlocksToMarkdown(client, blockId, maxRecurseDepth = 3, currentRecurseDepth = 0, strict = false) {
    if (currentRecurseDepth > maxRecurseDepth) return '';
    const markdownLines = [];
    let cursor = undefined;

    try {
        do {
            const res = await withRetry(() => client.blocks.children.list({
                block_id: blockId,
                start_cursor: cursor,
                page_size: 100,
            }));

            for (const b of (res.results || [])) {
                const text = getBlockText(b).trim();
                const type = b.type;

                if (type === 'heading_1') {
                    markdownLines.push(`\n# ${text}\n`);
                } else if (type === 'heading_2') {
                    markdownLines.push(`\n## ${text}\n`);
                } else if (type === 'heading_3') {
                    markdownLines.push(`\n### ${text}\n`);
                } else if (type === 'bulleted_list_item') {
                    markdownLines.push(`* ${text}`);
                } else if (type === 'numbered_list_item') {
                    markdownLines.push(`1. ${text}`);
                } else if (type === 'to_do') {
                    const checked = b.to_do?.checked ? '[x]' : '[ ]';
                    markdownLines.push(`* ${checked} ${text}`);
                } else if (type === 'paragraph') {
                    if (text) markdownLines.push(text);
                } else if (type === 'quote') {
                    markdownLines.push(`> ${text}`);
                } else if (type === 'callout') {
                    markdownLines.push(`> [Notice] ${text}`);
                } else if (type === 'code') {
                    const language = b.code?.language || 'text';
                    const codeText = getRichTextPlain(b.code?.rich_text) || '';
                    markdownLines.push(`\`\`\`${language}\n${codeText}\n\`\`\``);
                } else if (type === 'child_page') {
                    markdownLines.push(`\n🔗 *Child Page: [${b.child_page?.title || 'Untitled'}](${b.id})*\n`);
                } else if (type === 'child_database') {
                    markdownLines.push(`\n🔗 *Child Database: [${b.child_database?.title || 'Untitled'}](${b.id})*\n`);
                }

                // If block has children and is container type (and NOT page/database which we crawl separately), recurse content
                if (b.has_children && type !== 'child_page' && type !== 'child_database') {
                    const childMd = await fetchBlocksToMarkdown(client, b.id, maxRecurseDepth, currentRecurseDepth + 1, strict);
                    if (childMd.trim()) {
                        const indent = '  ';
                        const indented = childMd.split('\n').map((line) => line ? indent + line : line).join('\n');
                        markdownLines.push(indented);
                    }
                }
            }

            cursor = res.has_more ? res.next_cursor : undefined;
        } while (cursor);
    } catch (err) {
        if (strict) throw err;
        console.warn(`[notionScanner] Error converting blocks to markdown for ${blockId}:`, err.message);
    }

    return markdownLines.join('\n');
}

/**
 * Performs a deep, recursive scan of the Notion Wiki and caches all pages and databases in SQLite.
 * Builds and stores a structural table of contents.
 */
async function scanNotionWiki(guildId, token, rootPageId, options = {}) {
    const maxDepth = Math.max(0, Number.isInteger(options.maxDepth) ? options.maxDepth : 3);
    const maxItems = Math.min(1000, Math.max(1, Number.isInteger(options.maxItems) ? options.maxItems : 100));
    const rootId = normalizeNotionId(rootPageId);

    if (!guildId || !rootId) {
        return { success: false, error: 'guildId and a valid root page ID are required.' };
    }
    if (inFlightScans.has(guildId)) {
        return {
            success: false,
            code: 'SCAN_IN_PROGRESS',
            error: 'A Notion scan is already running for this server.',
        };
    }

    inFlightScans.add(guildId);
    const client = options.notionClient || getNotionClient(token);
    const scannedIds = new Set();
    const stagedItems = [];
    const errors = [];
    const tocLines = [];
    const structure = [];
    let itemsScannedCount = 0;
    let truncated = false;
    const startTime = Date.now();

    async function findChildObjects(parentId, depth = 0) {
        if (depth > maxDepth) {
            truncated = true;
            return [];
        }
        const blocks = await listAllBlockChildren(client, parentId);
        const found = [];
        for (const block of blocks) {
            if (block.in_trash || block.archived) continue;
            if (block.type === 'child_page' || block.type === 'child_database') {
                found.push(block);
            } else if (block.has_children) {
                found.push(...await findChildObjects(block.id, depth + 1));
            }
        }
        return found;
    }

    async function scanNode(rawNodeId, parentId = null, databaseId = null, depth = 0) {
        const nodeId = normalizeNotionId(rawNodeId);
        if (!nodeId || scannedIds.has(nodeId)) return;
        if (depth > maxDepth) {
            truncated = true;
            return;
        }
        if (itemsScannedCount >= maxItems) {
            truncated = true;
            return;
        }

        scannedIds.add(nodeId);
        itemsScannedCount++;

        const indent = '  '.repeat(depth);
        let nodeTitle = 'Untitled';
        let nodeType = 'page';
        let url = `https://notion.so/${nodeId}`;
        let contentMarkdown = '';
        let updatedAt = Date.now();

        try {
            let blockInfo;
            try {
                blockInfo = await withRetry(() => client.blocks.retrieve({ block_id: nodeId }));
            } catch {
                const pageInfo = await withRetry(() => client.pages.retrieve({ page_id: nodeId }));
                nodeType = 'page';
                nodeTitle = extractPageTitle(pageInfo);
                if (pageInfo.url) url = pageInfo.url;
                if (pageInfo.last_edited_time) updatedAt = Date.parse(pageInfo.last_edited_time) || updatedAt;
            }

            if (blockInfo) {
                if (blockInfo.type === 'child_page') {
                    nodeType = 'page';
                    nodeTitle = blockInfo.child_page?.title || 'Untitled Page';
                } else if (blockInfo.type === 'child_database') {
                    nodeType = 'database';
                    nodeTitle = blockInfo.child_database?.title || 'Untitled Database';
                } else {
                    const pageInfo = await withRetry(() => client.pages.retrieve({ page_id: nodeId }));
                    nodeType = 'page';
                    nodeTitle = extractPageTitle(pageInfo);
                    if (pageInfo.url) url = pageInfo.url;
                    if (pageInfo.last_edited_time) updatedAt = Date.parse(pageInfo.last_edited_time) || updatedAt;
                }
                if (blockInfo.last_edited_time) updatedAt = Date.parse(blockInfo.last_edited_time) || updatedAt;
            }

            if (nodeType === 'page') {
                contentMarkdown = await fetchBlocksToMarkdown(client, nodeId, 3, 0, true);
            }

            stagedItems.push({
                id: nodeId,
                guildId,
                parentId,
                databaseId,
                type: nodeType,
                title: nodeTitle,
                status: null,
                assignee: null,
                dueDate: null,
                propertiesJson: null,
                contentMarkdown,
                url,
                updatedAt,
            });

            const itemEmoji = nodeType === 'database' ? '🗄️' : '📄';
            tocLines.push(`${indent}- ${itemEmoji} **[${nodeTitle}](${url})** *(ID: ${nodeId})*`);

            const structNode = {
                id: nodeId,
                title: nodeTitle,
                type: nodeType,
                url,
                depth,
                children: [],
            };
            structure.push(structNode);

            if (nodeType === 'database') {
                const remainingBudget = Math.max(1, maxItems - itemsScannedCount);
                const rowBudget = Math.min(100, remainingBudget);
                const dbRows = await queryDatabasePaginated(client, nodeId, rowBudget);
                if (dbRows.truncated || dbRows.length >= rowBudget) truncated = true;

                for (const row of dbRows) {
                    if (itemsScannedCount >= maxItems) {
                        truncated = true;
                        break;
                    }

                    const rowId = normalizeNotionId(row.id);
                    const rowProps = parseDatabaseProperties(row.properties);
                    const stdProps = extractStandardProperties(rowProps, row.properties);
                    const rowTitle = stdProps.title || 'Untitled Row';
                    const rowUrl = row.url || `https://notion.so/${rowId}`;
                    const rowMarkdown = await fetchBlocksToMarkdown(client, rowId, 2, 0, true);

                    scannedIds.add(rowId);
                    itemsScannedCount++;

                    stagedItems.push({
                        id: rowId,
                        guildId,
                        parentId: nodeId,
                        databaseId: nodeId,
                        type: 'task',
                        title: rowTitle,
                        status: stdProps.status,
                        assignee: stdProps.assignee,
                        dueDate: stdProps.dueDate,
                        propertiesJson: JSON.stringify(rowProps),
                        contentMarkdown: rowMarkdown,
                        url: rowUrl,
                        updatedAt: Date.parse(row.last_edited_time) || Date.now(),
                    });

                    tocLines.push(`${indent}  - 📝 **[${rowTitle}](${rowUrl})** *(ID: ${rowId})* [Status: ${stdProps.status || 'None'}]`);
                    structNode.children.push({
                        id: rowId,
                        title: rowTitle,
                        type: 'task',
                        url: rowUrl,
                        status: stdProps.status,
                        assignee: stdProps.assignee,
                        dueDate: stdProps.dueDate,
                        depth: depth + 1,
                    });
                }
            } else if (nodeType === 'page') {
                const subItems = await findChildObjects(nodeId, depth + 1);
                for (const child of subItems) {
                    await scanNode(child.id, nodeId, databaseId, depth + 1);
                }
            }
        } catch (nodeErr) {
            errors.push({ id: nodeId, message: nodeErr.message });
            console.error(`[notionScanner] Error scanning node ${nodeId}:`, nodeErr.message);
        }
    }

    try {
        logAudit({
            guildId,
            userId: 'SYSTEM',
            userTag: 'System',
            action: 'WIKI_SCAN_START',
            details: { rootPageId: rootId, maxDepth, maxItems },
        });

        await scanNode(rootId, null, null, 0);
        const durationSeconds = ((Date.now() - startTime) / 1000).toFixed(1);

        // Never replace a known-good cache/TOC with a partial or failed scan.
        if (errors.length > 0) {
            logAudit({
                guildId,
                userId: 'SYSTEM',
                userTag: 'System',
                action: 'WIKI_SCAN_FAIL',
                details: { rootPageId: rootId, errors: errors.slice(0, 10), itemsScannedCount },
            });
            return {
                success: false,
                partial: itemsScannedCount > 0,
                error: `Scan failed for ${errors.length} Notion item(s); the previous cache was left unchanged.`,
                errors,
                itemsScannedCount,
                durationSeconds,
            };
        }

        const shouldPrune = !truncated && options.prune !== false && scannedIds.size > 0;
        const committed = commitNotionScan(guildId, stagedItems, scannedIds, { prune: shouldPrune });
        if (!committed) {
            return { success: false, error: 'Failed to commit the Notion scan to the local cache.' };
        }

        const tocMarkdown = tocLines.join('\n');
        if (!truncated) {
            upsertGuildWiki(guildId, rootId, tocMarkdown, JSON.stringify(structure), Date.now());
        }

        logAudit({
            guildId,
            userId: 'SYSTEM',
            userTag: 'System',
            action: 'WIKI_SCAN_COMPLETE',
            details: {
                rootPageId: rootId,
                durationSeconds,
                itemsScanned: itemsScannedCount,
                pruned: shouldPrune,
                truncated,
            },
        });

        return {
            success: true,
            itemsScannedCount,
            durationSeconds,
            tocMarkdown,
            structure,
            truncated,
            warning: truncated
                ? 'Scan reached the configured depth/item limit. Cached items were updated, but stale items were not pruned and the previous TOC was preserved.'
                : undefined,
        };
    } catch (err) {
        console.error('[notionScanner] Wiki scan failed:', err);
        logAudit({
            guildId,
            userId: 'SYSTEM',
            userTag: 'System',
            action: 'WIKI_SCAN_FAIL',
            details: { error: err.message },
        });
        return { success: false, error: err.message };
    } finally {
        inFlightScans.delete(guildId);
    }
}

/**
 * Triggers a non-blocking background refresh of the guild's Notion cache
 * if the last scan is older than maxAgeMs (default: 30 minutes).
 */
function refreshStaleWikiIfNeeded(guildId, maxAgeMs = 30 * 60 * 1000) {
    if (!guildId || inFlightScans.has(guildId)) return false;
    const config = getGuildConfig(guildId);
    if (!config?.notionToken || !config?.wikiPageId) return false;

    const wiki = getGuildWiki(guildId);
    const lastScanned = wiki?.last_scanned_at || 0;
    if (Date.now() - lastScanned < maxAgeMs) return false;

    scanNotionWiki(guildId, config.notionToken, config.wikiPageId, { maxDepth: 3, maxItems: 150 })
        .catch((err) => {
            console.warn(`[notionScanner] Background stale-wiki refresh failed for ${guildId}:`, err.message);
        });
    return true;
}

module.exports = {
    scanNotionWiki,
    refreshStaleWikiIfNeeded,
    queryDatabasePaginated,
    fetchBlocksToMarkdown,
    parseDatabaseProperties,
    extractStandardProperties,
};
