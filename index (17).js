const { Client, GatewayIntentBits, Collection, REST, Routes, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, ChannelType, PermissionFlagsBits, StringSelectMenuBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');

const CLIENT_ID = process.env.CLIENT_ID || 'YOUR_CLIENT_ID';
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const BOT_OWNER_ID = process.env.BOT_OWNER_ID || 'YOUR_BOT_OWNER_ID';
const BLOCKCYPHER_API_KEY = process.env.BLOCKCYPHER_API_KEY || '';

const LTC_FEE_TOLERANCE = 0.05;
const CONFIRMATION_THRESHOLDS = {
    small: { maxAmount: 0.1, confirmations: 1 },
    medium: { maxAmount: 1, confirmations: 3 },
    large: { maxAmount: 10, confirmations: 6 },
    xlarge: { confirmations: 10 }
};

const commandsPath = path.join(__dirname, 'commands');

const db = require('./database');

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers
    ]
});

client.config = {
    CLIENT_ID,
    BOT_OWNER_ID,
    BLOCKCYPHER_API_KEY,
    CONFIRMATION_THRESHOLDS,
    LTC_FEE_TOLERANCE
};

client.commands = new Collection();
client.pendingProducts = new Map();
client.pendingOrders = new Map();
client.purchaseSessions = new Map();

const loadedCommands = [];
const cmdFiles = fs.existsSync(commandsPath) ? fs.readdirSync(commandsPath).filter(f => f.endsWith('.js')) : [];

for (const file of cmdFiles) {
    try {
        const command = require(path.join(commandsPath, file));
        if ('data' in command && 'execute' in command) {
            client.commands.set(command.data.name, command);
            loadedCommands.push(command.data.toJSON());
            console.log(`📌 Loaded: /${command.data.name}`);
        }
    } catch (e) {
        console.error(`❌ Error loading ${file}:`, e.message);
    }
}

async function registerCommands() {
    if (loadedCommands.length === 0) {
        console.log("⚠️ No commands to register.");
        return;
    }

    const rest = new REST().setToken(DISCORD_TOKEN);
    try {
        console.log('🔄 Registering slash commands...');
        await rest.put(Routes.applicationCommands(CLIENT_ID), { body: loadedCommands });
        console.log(`✅ Registered ${loadedCommands.length} slash commands!`);
    } catch (error) {
        console.error('❌ Failed to register commands:', error);
    }
}

async function assignClientRole(client, guildId, userId) {
    try {
        const config = db.getServerConfig(guildId);
        if (!config?.client_role_id) return;

        const guild = await client.guilds.fetch(guildId);
        const member = await guild.members.fetch(userId);
        await member.roles.add(config.client_role_id);
        console.log(`✅ Assigned client role to ${userId} in ${guildId}`);
    } catch (e) {
        console.error('❌ Could not assign client role:', e.message);
    }
}

async function generateTranscript(channel) {
    try {
        const messages = await channel.messages.fetch({ limit: 100 });
        const sorted = messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

        let transcript = `📜 TICKET TRANSCRIPT\n`;
        transcript += `Channel: ${channel.name}\n`;
        transcript += `Generated: ${new Date().toISOString()}\n`;
        transcript += `${'='.repeat(50)}\n\n`;

        for (const [, msg] of sorted) {
            const timestamp = new Date(msg.createdTimestamp).toLocaleString();
            transcript += `[${timestamp}] ${msg.author.tag}:\n`;
            if (msg.content) transcript += `${msg.content}\n`;
            if (msg.embeds.length > 0) {
                msg.embeds.forEach(embed => {
                    if (embed.title) transcript += `[Embed: ${embed.title}]\n`;
                    if (embed.description) transcript += `${embed.description}\n`;
                });
            }
            transcript += '\n';
        }

        return transcript;
    } catch (e) {
        console.error('Error generating transcript:', e);
        return null;
    }
}

async function sendTranscript(client, guildId, ticketChannel, ticketInfo) {
    try {
        const config = db.getServerConfig(guildId);
        if (!config?.transcript_channel_id) return;

        const transcriptChannel = await client.channels.fetch(config.transcript_channel_id);
        if (!transcriptChannel) return;

        const transcript = await generateTranscript(ticketChannel);
        if (!transcript) return;

        const embed = new EmbedBuilder()
            .setTitle('📜 Ticket Transcript')
            .setColor(0x00AAFF)
            .addFields(
                { name: 'Ticket ID', value: ticketInfo.ticket_id, inline: true },
                { name: 'User', value: `<@${ticketInfo.user_id}>`, inline: true },
                { name: 'Type', value: ticketInfo.type, inline: true },
                { name: 'Claimed By', value: ticketInfo.claimed_by ? `<@${ticketInfo.claimed_by}>` : 'Not claimed', inline: true }
            )
            .setTimestamp();

        const buffer = Buffer.from(transcript, 'utf-8');

        await transcriptChannel.send({
            embeds: [embed],
            files: [{
                attachment: buffer,
                name: `transcript-${ticketInfo.ticket_id}.txt`
            }]
        });

        console.log(`📜 Transcript sent for ticket ${ticketInfo.ticket_id}`);
    } catch (e) {
        console.error('Error sending transcript:', e);
    }
}

client.on('interactionCreate', async interaction => {
    if (interaction.isChatInputCommand()) {
        const command = client.commands.get(interaction.commandName);
        if (!command) return;

        try {
            await command.execute(interaction, client);
        } catch (error) {
            console.error(`❌ Error in /${interaction.commandName}:`, error);
            const reply = { content: '❌ Command error!', ephemeral: true };
            if (interaction.replied || interaction.deferred) {
                await interaction.followUp(reply);
            } else {
                await interaction.reply(reply);
            }
        }
    }

    if (interaction.isButton()) {
        await handleButtonInteraction(interaction, client);
    }

    if (interaction.isModalSubmit()) {
        await handleModalSubmit(interaction, client);
    }

    if (interaction.isStringSelectMenu()) {
        await handleSelectMenu(interaction, client);
    }
});

async function handleButtonInteraction(interaction, client) {
    const customId = interaction.customId;

    if (customId.startsWith('start_purchase_')) {
        const guildId = customId.replace('start_purchase_', '');
        await startDMPurchaseFlow(interaction, client, guildId);
        return;
    }

    if (customId === 'open_purchase_ticket') {
        await showPurchaseModal(interaction);
        return;
    }

    if (customId === 'open_support_ticket') {
        await showSupportModal(interaction);
        return;
    }

    if (customId === 'ticket_close') {
        await closeTicket(interaction, client);
        return;
    }

    if (customId === 'ticket_claim') {
        await claimTicket(interaction, client);
        return;
    }

    if (customId.startsWith('check_')) {
        const orderId = customId.replace('check_', '');
        const order = db.getOrderById(orderId);
        if (!order) {
            return interaction.reply({ content: '❌ Order not found.', ephemeral: true });
        }

        const statusEmoji = {
            'pending': '⏳',
            'paid': '✅',
            'delivered': '📦',
            'refunded': '💸',
            'cancelled': '❌'
        }[order.status] || '❓';

        let statusMsg = `${statusEmoji} Order **${orderId}** status: **${order.status.toUpperCase()}**`;
        if (order.status === 'pending' && order.amount_received > 0) {
            const remaining = order.amount - order.amount_received;
            statusMsg += `\n💰 Received: ${order.amount_received} LTC | Remaining: ${remaining.toFixed(8)} LTC`;
        }

        await interaction.reply({ content: statusMsg, ephemeral: true });
        return;
    }

    if (customId.startsWith('cancel_')) {
        const orderId = customId.replace('cancel_', '');
        const order = db.getOrderById(orderId);
        if (!order) {
            return interaction.reply({ content: '❌ Order not found.', ephemeral: true });
        }

        if (order.user_id !== interaction.user.id) {
            return interaction.reply({ content: '❌ This is not your order.', ephemeral: true });
        }

        if (order.status !== 'pending') {
            return interaction.reply({ content: `❌ Cannot cancel order with status: ${order.status}`, ephemeral: true });
        }

        db.updateOrderStatus(orderId, 'cancelled');
        client.pendingOrders.delete(orderId);

        await interaction.reply({ content: `✅ Order **${orderId}** has been cancelled.`, ephemeral: true });
        return;
    }

    if (customId.startsWith('confirm_purchase_')) {
        await confirmPurchase(interaction, client, customId);
        return;
    }

    if (customId.startsWith('decline_purchase_')) {
        await interaction.reply({ content: '❌ Purchase cancelled.', ephemeral: true });
        return;
    }
}

async function startDMPurchaseFlow(interaction, client, guildId) {
    const sellers = db.getSellersWithProducts(guildId);

    if (sellers.length === 0) {
        return interaction.reply({ content: '❌ No sellers available.', ephemeral: true });
    }

    if (sellers.length === 1) {
        await showProductSelection(interaction, client, guildId, sellers[0].user_id);
        return;
    }

    const options = [];
    for (const seller of sellers) {
        let sellerUser;
        try {
            sellerUser = await client.users.fetch(seller.user_id);
        } catch {
            sellerUser = { username: 'Unknown', id: seller.user_id };
        }
        options.push({
            label: sellerUser.username,
            description: `${seller.product_count} products available`,
            value: seller.user_id
        });
    }

    const row = new ActionRowBuilder()
        .addComponents(
            new StringSelectMenuBuilder()
                .setCustomId(`select_seller_${guildId}`)
                .setPlaceholder('Which seller would you like to buy from?')
                .addOptions(options)
        );

    const embed = new EmbedBuilder()
        .setTitle('🛒 Select a Seller')
        .setColor(0x00AAFF)
        .setDescription('Which seller would you like to buy from?');

    await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
}

async function showProductSelection(interaction, client, guildId, sellerId) {
    const products = db.getProductsBySeller(guildId, sellerId).filter(p => p.stock > 0);

    if (products.length === 0) {
        return interaction.reply({ content: '❌ No products available from this seller.', ephemeral: true });
    }

    const options = products.map((product, index) => ({
        label: `${index + 1}. ${product.name}`,
        description: `$${product.usd_price || product.ltc_price + ' LTC'} - Stock: ${product.stock}`,
        value: `${guildId}_${sellerId}_${product.product_id}`
    }));

    const row = new ActionRowBuilder()
        .addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('select_product')
                .setPlaceholder('Select a product to purchase')
                .addOptions(options)
        );

    const embed = new EmbedBuilder()
        .setTitle('🛒 Select a Product')
        .setColor(0x00AAFF)
        .setDescription('Choose a product from the list below:');

    if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ embeds: [embed], components: [row], ephemeral: true });
    } else {
        await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
    }
}

async function handleSelectMenu(interaction, client) {
    const customId = interaction.customId;

    if (customId.startsWith('select_seller_')) {
        const guildId = customId.replace('select_seller_', '');
        const sellerId = interaction.values[0];
        await showProductSelection(interaction, client, guildId, sellerId);
        return;
    }

    if (customId === 'select_product') {
        const [guildId, sellerId, productId] = interaction.values[0].split('_');
        const product = db.getProductById(productId, guildId);
        const seller = db.getSeller(guildId, sellerId);
        const config = db.getServerConfig(guildId);

        if (!product) {
            return interaction.reply({ content: '❌ Product not found.', ephemeral: true });
        }

        const ltcAddress = seller?.ltc_address || config?.ltc_address;
        const qrUrl = seller?.ltc_qr_url || config?.ltc_qr_url;

        if (!ltcAddress) {
            return interaction.reply({ content: '❌ Payment not configured for this seller.', ephemeral: true });
        }

        const order = db.createOrder(
            interaction.user.id,
            product.product_id,
            ltcAddress,
            product.ltc_price,
            product.usd_price,
            guildId,
            sellerId
        );

        const embed = new EmbedBuilder()
            .setTitle('💳 Payment Details')
            .setColor(0x00FF00)
            .setDescription(`**Product:** ${product.name}\n**Price:** $${product.usd_price} (${product.ltc_price} LTC)`)
            .addFields(
                { name: '📋 Order ID', value: order.order_id, inline: true },
                { name: '💰 Send exactly', value: `${product.ltc_price} LTC`, inline: true },
                { name: '📬 LTC Address', value: `\`${ltcAddress}\`` }
            )
            .setFooter({ text: 'Payment will be detected automatically' });

        if (qrUrl) {
            embed.setThumbnail(qrUrl);
        }

        const row = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId(`check_${order.order_id}`)
                    .setLabel('Check Status')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(`cancel_${order.order_id}`)
                    .setLabel('Cancel')
                    .setStyle(ButtonStyle.Danger)
            );

        await interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
        return;
    }
}

async function showPurchaseModal(interaction) {
    const modal = new ModalBuilder()
        .setCustomId('purchase_ticket_modal')
        .setTitle('Purchase Ticket');

    const productInput = new TextInputBuilder()
        .setCustomId('product_name')
        .setLabel('What product are you interested in?')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

    const messageInput = new TextInputBuilder()
        .setCustomId('message')
        .setLabel('Additional message (optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(false);

    modal.addComponents(
        new ActionRowBuilder().addComponents(productInput),
        new ActionRowBuilder().addComponents(messageInput)
    );

    await interaction.showModal(modal);
}

async function showSupportModal(interaction) {
    const modal = new ModalBuilder()
        .setCustomId('support_ticket_modal')
        .setTitle('Support Ticket');

    const subjectInput = new TextInputBuilder()
        .setCustomId('subject')
        .setLabel('Subject')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

    const messageInput = new TextInputBuilder()
        .setCustomId('message')
        .setLabel('How can we help you?')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true);

    modal.addComponents(
        new ActionRowBuilder().addComponents(subjectInput),
        new ActionRowBuilder().addComponents(messageInput)
    );

    await interaction.showModal(modal);
}

async function handleModalSubmit(interaction, client) {
    if (interaction.customId === 'purchase_ticket_modal') {
        await createPurchaseTicket(interaction, client);
        return;
    }

    if (interaction.customId === 'support_ticket_modal') {
        await createSupportTicket(interaction, client);
        return;
    }
}

async function createPurchaseTicket(interaction, client) {
    const productName = interaction.fields.getTextInputValue('product_name');
    const message = interaction.fields.getTextInputValue('message') || '';
    const config = db.getServerConfig(interaction.guild.id);

    if (!config?.ticket_category_id) {
        return interaction.reply({ content: '❌ Ticket system not configured.', ephemeral: true });
    }

    try {
        const channel = await interaction.guild.channels.create({
            name: `purchase-${interaction.user.username}`,
            type: ChannelType.GuildText,
            parent: config.ticket_category_id,
            permissionOverwrites: [
                {
                    id: interaction.guild.id,
                    deny: [PermissionFlagsBits.ViewChannel]
                },
                {
                    id: interaction.user.id,
                    allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]
                }
            ]
        });

        const ticket = db.createTicket(
            interaction.guild.id,
            channel.id,
            interaction.user.id,
            'purchase',
            null,
            productName
        );

        const embed = new EmbedBuilder()
            .setTitle('🛒 Purchase Ticket')
            .setColor(0x00AAFF)
            .setDescription(`**User:** <@${interaction.user.id}>\n**Product:** ${productName}\n**Message:** ${message || 'None'}`)
            .setTimestamp();

        const row = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId('ticket_claim')
                    .setLabel('Claim')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('ticket_close')
                    .setLabel('Close')
                    .setStyle(ButtonStyle.Danger)
            );

        await channel.send({ content: `<@${interaction.user.id}>`, embeds: [embed], components: [row] });
        await interaction.reply({ content: `✅ Ticket created: <#${channel.id}>`, ephemeral: true });
    } catch (e) {
        console.error('Error creating ticket:', e);
        await interaction.reply({ content: '❌ Failed to create ticket.', ephemeral: true });
    }
}

async function createSupportTicket(interaction, client) {
    const subject = interaction.fields.getTextInputValue('subject');
    const message = interaction.fields.getTextInputValue('message');
    const config = db.getServerConfig(interaction.guild.id);

    const categoryId = config?.support_category_id || config?.ticket_category_id;

    if (!categoryId) {
        return interaction.reply({ content: '❌ Ticket system not configured.', ephemeral: true });
    }

    try {
        const channel = await interaction.guild.channels.create({
            name: `support-${interaction.user.username}`,
            type: ChannelType.GuildText,
            parent: categoryId,
            permissionOverwrites: [
                {
                    id: interaction.guild.id,
                    deny: [PermissionFlagsBits.ViewChannel]
                },
                {
                    id: interaction.user.id,
                    allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]
                }
            ]
        });

        const ticket = db.createTicket(
            interaction.guild.id,
            channel.id,
            interaction.user.id,
            'support'
        );

        const embed = new EmbedBuilder()
            .setTitle('❓ Support Ticket')
            .setColor(0xFFAA00)
            .setDescription(`**User:** <@${interaction.user.id}>\n**Subject:** ${subject}\n**Message:** ${message}`)
            .setTimestamp();

        const row = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId('ticket_claim')
                    .setLabel('Claim')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId('ticket_close')
                    .setLabel('Close')
                    .setStyle(ButtonStyle.Danger)
            );

        await channel.send({ content: `<@${interaction.user.id}>`, embeds: [embed], components: [row] });
        await interaction.reply({ content: `✅ Ticket created: <#${channel.id}>`, ephemeral: true });
    } catch (e) {
        console.error('Error creating ticket:', e);
        await interaction.reply({ content: '❌ Failed to create ticket.', ephemeral: true });
    }
}

async function claimTicket(interaction, client) {
    const ticket = db.getTicketByChannel(interaction.channel.id);
    if (!ticket) {
        return interaction.reply({ content: '❌ This is not a ticket channel.', ephemeral: true });
    }

    if (!db.isServerAdmin(interaction.guild.id, interaction.user.id)) {
        return interaction.reply({ content: '❌ Only admins can claim tickets.', ephemeral: true });
    }

    db.claimTicket(ticket.ticket_id, interaction.user.id);

    await interaction.reply({ content: `✅ Ticket claimed by <@${interaction.user.id}>` });
}

async function closeTicket(interaction, client) {
    const ticket = db.getTicketByChannel(interaction.channel.id);
    if (!ticket) {
        return interaction.reply({ content: '❌ This is not a ticket channel.', ephemeral: true });
    }

    await sendTranscript(client, interaction.guild.id, interaction.channel, ticket);
    db.closeTicket(ticket.ticket_id);

    await interaction.reply({ content: '✅ Ticket will be deleted in 5 seconds...' });

    setTimeout(async () => {
        try {
            await interaction.channel.delete();
        } catch (e) {
            console.error('Error deleting channel:', e);
        }
    }, 5000);
}

async function confirmPurchase(interaction, client, customId) {
    await interaction.reply({ content: '✅ Purchase confirmed! Please complete payment.', ephemeral: true });
}

client.once('ready', async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    await registerCommands();
});

if (DISCORD_TOKEN) {
    client.login(DISCORD_TOKEN);
} else {
    console.log('⚠️ DISCORD_TOKEN not set. Please set it in environment variables.');
    console.log('Bot structure ready for fps.ms deployment.');
}
