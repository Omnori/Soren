const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const {
    getGuildConfig,
    setGuildNotionConfig,
    upsertUserMapping,
    getUserMappingsByGuild,
    clearGuildNotionData,
} = require('../../lib/guildConfig');
const { hasAdminPermission } = require('../../lib/assistantDiscord');
const { getNotionClient, validateWikiPageAccess, provisionWikiStructure, withRetry } = require('../../lib/notion');
const { scanNotionWiki } = require('../../lib/notionScanner');
const { getGuildWiki, getNotionItemsByGuild } = require('../../lib/database');
const { sanitizeErrorMessage } = require('../../lib/safeError');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('notion')
        .setDescription('Connect, index, and manage Soren\'s Notion Central Wiki brain (Admins)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        // Subcommand: setup
        .addSubcommand((sub) =>
            sub
                .setName('setup')
                .setDescription('Link Notion token & Central Wiki page (auto-provisions Meetings, Tasks, Org Info & Members)')
                .addStringOption((opt) =>
                    opt
                        .setName('token')
                        .setDescription('Your Notion Integration API Secret Token (starts with ntn_)')
                        .setRequired(true)
                )
                .addStringOption((opt) =>
                    opt
                        .setName('wiki_page_id')
                        .setDescription('The UUID or full URL of your Central Wiki Root Page')
                        .setRequired(true)
                )
        )
        // Subcommand: scan
        .addSubcommand((sub) =>
            sub
                .setName('scan')
                .setDescription('Perform a recursive scan of the Central Wiki and cache pages/databases')
                .addIntegerOption((opt) =>
                    opt
                        .setName('depth')
                        .setDescription('Scan depth (default: 3)')
                        .setRequired(false)
                )
                .addIntegerOption((opt) =>
                    opt
                        .setName('limit')
                        .setDescription('Maximum page/database items to scan (default: 100)')
                        .setRequired(false)
                )
        )
        // Subcommand: status
        .addSubcommand((sub) =>
            sub
                .setName('status')
                .setDescription('View Notion integration settings, cached items, and member mappings')
        )
        // Subcommand: link-member
        .addSubcommand((sub) =>
            sub
                .setName('link-member')
                .setDescription('Link a Discord server member to their Notion user profile')
                .addUserOption((opt) =>
                    opt
                        .setName('discord_user')
                        .setDescription('Select the Discord user')
                        .setRequired(true)
                )
                .addStringOption((opt) =>
                    opt
                        .setName('notion_name_or_email')
                        .setDescription('Their exact Notion Name or email address')
                        .setRequired(true)
                )
        ),

    async execute(interaction) {
        const guildId = interaction.guildId;
        if (!guildId) {
            return interaction.reply({
                content: 'This command can only be used within a Discord server.',
                flags: [64], // Ephemeral
            });
        }

        if (!hasAdminPermission(interaction)) {
            return interaction.reply({
                content: '⛔ You need Manage Server or Administrator permission to manage Notion.',
                flags: MessageFlags.Ephemeral,
            });
        }

        const subcommand = interaction.options.getSubcommand();

        try {
            switch (subcommand) {
                case 'setup': {
                    const token = interaction.options.getString('token').trim();
                    const wikiInput = interaction.options.getString('wiki_page_id').trim();

                    // Parse/normalize Wiki ID
                    const uuidRegex = /[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}/;
                    const match = wikiInput.match(uuidRegex);
                    const cleanWikiId = match ? match[0].replace(/-/g, '') : wikiInput.replace(/-/g, '');

                    await interaction.deferReply({ flags: [64] }); // Ephemeral defer for security

                    // Validate access
                    let validation;
                    try {
                        validation = await validateWikiPageAccess(token, cleanWikiId);
                        if (!validation?.valid) {
                            return interaction.editReply({
                                content: `❌ Could not verify access to the provided Wiki Root Page ID (${sanitizeErrorMessage(validation?.message || 'Access denied')}). Check your Notion Integration Token and ensure your Integration is added to the page.`,
                            });
                        }
                    } catch (err) {
                        return interaction.editReply({
                            content: `❌ Notion Access Verification failed: ${sanitizeErrorMessage(err)}`,
                        });
                    }

                    // Auto-provision or link Meetings, Org Info, Action Items, and Members DBs
                    const existingConfig = getGuildConfig(guildId);
                    let provision;
                    try {
                        provision = await provisionWikiStructure(token, validation.pageId, {
                            ...existingConfig,
                            orgName: interaction.guild?.name,
                        });
                    } catch (provErr) {
                        console.warn(`[notionCommand] Provisioning failed:`, provErr.message);
                        return interaction.editReply({
                            content: `❌ Notion access was verified, but provisioning failed: ${sanitizeErrorMessage(provErr)}\nNo configuration was changed.`,
                        });
                    }

                    if (existingConfig.wikiPageId && existingConfig.wikiPageId !== validation.pageId) {
                        clearGuildNotionData(guildId, { includeMappings: false });
                    }

                    // Save config
                    setGuildNotionConfig(guildId, {
                        notionToken: token,
                        wikiPageId: validation.pageId,
                        meetingsDbId: provision?.meetingsDbId,
                        orgInfoPageId: provision?.orgInfoPageId,
                        actionItemsDbId: provision?.actionItemsDbId,
                        membersDbId: provision?.membersDbId,
                    });

                    const provisionSummary = provision
                        ? `\n- Meetings DB: \`${provision.meetingsDbId}\`\n- Org Info Page: \`${provision.orgInfoPageId}\`\n- Action Items DB: \`${provision.actionItemsDbId}\`\n- Members DB: \`${provision.membersDbId}\``
                        : '';

                    return interaction.editReply({
                        content: `✅ **Notion Integration Connected & Provisioned!**\n- Wiki Page: **${validation.title || 'Central Wiki'}** (\`${validation.pageId}\`)${provisionSummary}\n\nRun \`/notion scan\` to perform your first workspace search index crawl!`,
                    });
                }

                case 'scan': {
                    const config = getGuildConfig(guildId);
                    if (!config.notionToken || !config.wikiPageId) {
                        return interaction.reply({
                            content: '❌ Notion integration is not set up yet. Run `/notion setup` first.',
                            flags: [64],
                        });
                    }

                    await interaction.deferReply();

                    const depth = interaction.options.getInteger('depth') || 3;
                    const limit = interaction.options.getInteger('limit') || 100;

                    await interaction.editReply({
                        content: `⏳ Starting recursive scan of Notion Central Wiki...\n- Depth Limit: \`${depth}\`\n- Item Limit: \`${limit}\`\n*(Please wait, this may take up to a minute depending on workspace size)*`,
                    });

                    const result = await scanNotionWiki(guildId, config.notionToken, config.wikiPageId, {
                        maxDepth: depth,
                        maxItems: limit,
                    });

                    if (result.success) {
                        const warning = result.warning ? `\n\n⚠️ ${result.warning}` : '';
                        return interaction.editReply({
                            content: `✅ **Notion Central Wiki Scan Complete!**\n- Items Scanned & Cached: \`${result.itemsScannedCount}\`\n- Total Time: \`${result.durationSeconds}s\`${warning}\n\nGrounding context has been compiled and indexed. You can now use \`/ask\` to query the wiki workspace!`,
                        });
                    }
                    if (result.code === 'SCAN_IN_PROGRESS') {
                        return interaction.editReply({ content: `⏳ ${result.error}` });
                    }
                    return interaction.editReply({
                        content: `❌ **Wiki Scan Failed:** ${result.error}\nThe previous cache was left unchanged.`,
                    });
                }

                case 'status': {
                    const config = getGuildConfig(guildId);
                    if (!config.notionToken) {
                        return interaction.reply({
                            content: '❌ Notion Integration is not configured for this server.',
                            flags: [64],
                        });
                    }

                    const wiki = getGuildWiki(guildId);
                    const items = getNotionItemsByGuild(guildId);
                    const mappings = getUserMappingsByGuild(guildId);

                    const pagesCount = items.filter((i) => i.type === 'page').length;
                    const databasesCount = items.filter((i) => i.type === 'database').length;
                    const tasksCount = items.filter((i) => i.type === 'task').length;

                    const statusStr = `## 📊 Notion Integration Status
- **Wiki Page ID**: \`${config.wikiPageId}\`
- **Sync Mode**: \`${config.syncMode || 'manual'}\`
- **Last Crawl**: ${wiki?.last_scanned_at ? `<t:${Math.floor(wiki.last_scanned_at / 1000)}:f>` : '`Never`'}

### 🗄️ SQLite Caches
- **Total Cached Items**: \`${items.length}\`
  - 📄 Pages: \`${pagesCount}\`
  - 🗄️ Databases: \`${databasesCount}\`
  - 📝 Tasks/Rows: \`${tasksCount}\`

### 👥 Linked Members (${mappings.length})
${mappings.map((m) => `- <@${m.discord_user_id}> ➡️ **Notion: ${m.notion_user_name}** *(ID: ${m.notion_user_id || 'Not verified'})*`).join('\n') || '_No members linked yet. Use `/notion link-member` to map users._'}`;

                    return interaction.reply({ content: statusStr });
                }

                case 'link-member': {
                    const config = getGuildConfig(guildId);
                    if (!config.notionToken) {
                        return interaction.reply({
                            content: '❌ Notion Integration is not set up. Run `/notion setup` first.',
                            flags: [64],
                        });
                    }

                    await interaction.deferReply({ flags: [64] });

                    const discordUser = interaction.options.getUser('discord_user');
                    const targetNameOrEmail = interaction.options.getString('notion_name_or_email').trim();

                    const client = getNotionClient(config.notionToken);

                    let notionUserId = null;
                    let matchedName = targetNameOrEmail;

                    try {
                        const targetLower = targetNameOrEmail.toLowerCase();
                        const matches = [];
                        let cursor;
                        do {
                            const usersRes = await withRetry(() => client.users.list({
                                start_cursor: cursor,
                                page_size: 100,
                            }));
                            for (const user of (usersRes.results || [])) {
                                if (user.type !== 'person') continue;
                                if (user.name?.toLowerCase() === targetLower || user.person?.email?.toLowerCase() === targetLower) {
                                    matches.push(user);
                                }
                            }
                            cursor = usersRes.has_more ? usersRes.next_cursor : undefined;
                        } while (cursor);

                        if (matches.length > 1) {
                            return interaction.editReply({
                                content: `⚠️ Multiple Notion users match **${targetNameOrEmail}**. Use their exact email address instead.`,
                            });
                        }
                        if (matches.length === 1) {
                            notionUserId = matches[0].id;
                            matchedName = matches[0].name || matchedName;
                        }
                    } catch (err) {
                        console.warn('[notionCommand] Warning fetching Notion users list:', err.message);
                    }

                    upsertUserMapping(guildId, discordUser.id, discordUser.displayName, matchedName, notionUserId);

                    const verifyNote = notionUserId
                        ? `✅ Linked <@${discordUser.id}> to Notion User **${matchedName}** *(ID: ${notionUserId})*!`
                        : `⚠️ Linked <@${discordUser.id}> to Notion Name **${matchedName}** (could not verify ID in workspace users list).`;

                    return interaction.editReply({ content: verifyNote });
                }
            }
        } catch (err) {
            console.error('[notionCommand] Error:', err);
            const safeErr = sanitizeErrorMessage(err);
            return interaction.reply({
                content: `❌ Error: ${safeErr}`,
                flags: MessageFlags.Ephemeral,
            }).catch(() => {
                interaction.followUp({ content: `❌ Error: ${safeErr}`, flags: MessageFlags.Ephemeral });
            });
        }
    },
};
