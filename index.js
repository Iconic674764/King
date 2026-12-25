const http = require('http');

const PORT = process.env.PORT || 10000;

http.createServer((req, res) => {
  res.writeHead(200);
  res.end('Bot is online');
}).listen(PORT, '0.0.0.0');
require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  RoleSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  UserSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');

const fs = require('fs');
const path = require('path');

let GoogleGenAI = null;
try {
  ({ GoogleGenAI } = require('@google/genai'));
} catch {
  console.log('@google/genai not installed; using REST fallback.');
}

const PREFIX = '.';
const DB_FILE = path.join(__dirname, 'tickets.json');
const KNOWLEDGE_FILE = path.join(__dirname, 'knowledge.json');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const aiClient = GEMINI_API_KEY && GoogleGenAI
  ? new GoogleGenAI({ apiKey: GEMINI_API_KEY })
  : null;

const aiEnabledTickets = new Set();
const aiHistories = new Map();
const MAX_AI_HISTORY = 12;

function loadKnowledgeText() {
  if (!fs.existsSync(KNOWLEDGE_FILE)) return '';
  try {
    return fs.readFileSync(KNOWLEDGE_FILE, 'utf8').slice(0, 8000);
  } catch {
    return '';
  }
}

async function generateTicketAiReply(channelId, userMessage) {
  if (!GEMINI_API_KEY) {
    return 'AI is not configured: set GEMINI_API_KEY in environment variables.';
  }

  const history = aiHistories.get(channelId) || [];
  history.push({ role: 'user', text: userMessage });
  const trimmed = history.slice(-MAX_AI_HISTORY);

  const knowledge = loadKnowledgeText();
  const systemInstruction =
    'You are the support AI inside a King Chuks Discord ticket. Answer clearly and concisely. ' +
    'Only state links, rules, or event details that match the provided knowledge; if unsure, ask the user to wait for staff.\n' +
    (knowledge ? `Knowledge:\n${knowledge}` : '');

  const contents = trimmed.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.text }]
  }));

  let replyText = '';

  if (aiClient) {
    const res = await aiClient.models.generateContent({
      model: 'gemini-2.5-flash',
      contents,
      config: { systemInstruction }
    });
    replyText = res.text || 'Could not generate a response.';
  } else {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents
      })
    });
    const data = await res.json();
    replyText = data?.candidates?.[0]?.content?.parts?.[0]?.text || 'Could not generate a response.';
  }

  trimmed.push({ role: 'assistant', text: replyText });
  aiHistories.set(channelId, trimmed.slice(-MAX_AI_HISTORY));
  return replyText;
}
function splitMessage(text, maxLen = 1900) {
  const chunks = [];
  let remaining = String(text || '');
  while (remaining.length > 0) {
    chunks.push(remaining.slice(0, maxLen));
    remaining = remaining.slice(maxLen);
  }
  return chunks;
}

let db = {
  guilds: {},
  tickets: {},
  panels: {},
  pendingButtons: {},
  vouches: {},
  ticketCounters: {},
  wallets: {}
};

if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    console.log('Database reset.');
  }
}

db.guilds ??= {};
db.tickets ??= {};
db.panels ??= {};
db.pendingButtons ??= {};
db.vouches ??= {};
db.ticketCounters ??= {};
db.wallets ??= {};

function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel, Partials.Message]
});

function defaultEmbeds() {
  return {
    ticket: {
      color: '5865F2',
      title: '🎫 {type} Ticket',
      description:
        'Welcome <@{owner}>!\n\nA member of the support team will assist you shortly.\n\n' +
        '> 👤 **Owner:** <@{owner}>\n> 🎫 **Type:** {type}\n> 🔢 **Ticket:** `{ticketId}`\n> 🕐 **Opened:** <t:{created}:F> • <t:{created}:R>',
      footer: '{guild} • Ticket {ticketId}',
      thumbnail: 'server'
    },
    vouch: {
      color: '57F287',
      title: '💸 VOUCH REQUIRED',
      description: 'Your payment has been marked as completed.\n\n**Amount:** `${amount}`',
      footer: '{guild} • Vouch Required',
      thumbnail: 'owner'
    },
    thankyou: {
      color: '57F287',
      title: '❤️ THANK YOU FOR VOUCHING!',
      description: 'Your vouch has been successfully verified! This ticket will be deleted in **5 minutes**.',
      footer: '{guild} • Vouch Verified',
      thumbnail: 'owner'
    },
    reminder: {
      color: 'FEE75C',
      title: '⏰ VOUCH REMINDER',
      description: '<@{owner}>, your vouch is still pending in {vouchChannel}.',
      footer: '{guild} • Vouch Reminder'
    },
    close: {
      color: 'ED4245',
      title: '🔒 TICKET CLOSED',
      description: 'This ticket is being closed and a transcript will be generated.',
      footer: '{guild} • Ticket Closed'
    }
  };
}

function settings(guildId) {
  db.guilds[guildId] ??= {
    transcriptChannel: null,
    vouchChannel: null,
    reminderChannel: null,
    vouchUserId: null,
    reminderHours: 12,
    adminRoles: [],
    embeds: {}
  };
  const s = db.guilds[guildId];
  s.adminRoles ??= [];
  s.embeds ??= {};
  const defaults = defaultEmbeds();
  for (const [name, value] of Object.entries(defaults)) {
    s.embeds[name] = { ...value, ...(s.embeds[name] || {}) };
  }
  return s;
}

function isAdmin(member) {
  return member?.permissions?.has(PermissionsBitField.Flags.Administrator);
}

function isTicketAdmin(member, guildId) {
  if (isAdmin(member)) return true;
  return settings(guildId).adminRoles.some(roleId => member?.roles?.cache?.has(roleId));
}

function timestamp(time = Date.now()) {
  return Math.floor(time / 1000);
}

function serverIcon(guild) {
  return guild.iconURL({ extension: 'png', size: 256 }) || undefined;
}

function parseAmount(value) {
  const n = Number(String(value || '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function formatAmount(value) {
  const n = Number(value);
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.00$/, '');
}

function render(text, data = {}) {
  return String(text || '').replace(/\{(\w+)\}/g, (_, key) => data[key] ?? '');
}

function hexColor(value) {
  const clean = String(value || '').replace('#', '').trim();
  return /^[0-9a-f]{6}$/i.test(clean) ? parseInt(clean, 16) : 0x5865F2;
}

function getTicket(channelId) {
  return db.tickets[channelId] || null;
}
function getWallet(userId) {
  db.wallets[userId] ??= { stakeUsername: null, usdt: null, sol: null, ltc: null };
  return db.wallets[userId];
}

function makeTicketId(guildId) {
  db.ticketCounters[guildId] ??= 0;
  db.ticketCounters[guildId] += 1;
  return String(db.ticketCounters[guildId]).padStart(4, '0');
}

function makeEmbed(guild, type, data = {}) {
  const config = { ...defaultEmbeds()[type], ...(settings(guild.id).embeds[type] || {}) };
  const values = { guild: guild.name, ...data };
  const embed = new EmbedBuilder()
    .setColor(hexColor(config.color))
    .setTitle(render(config.title, values).slice(0, 256))
    .setDescription(render(config.description, values).slice(0, 4096))
    .setTimestamp();
  if (config.footer) embed.setFooter({ text: render(config.footer, values).slice(0, 2048) });
  const thumb = config.thumbnail === 'server' ? serverIcon(guild) : config.thumbnail === 'owner' ? data.ownerAvatar : config.thumbnail;
  if (thumb) embed.setThumbnail(thumb);
  return embed;
}

function ticketControlsRow(channelId, isAiOn) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('ticket_close')
      .setLabel('Close Ticket')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`ticket_ai_on:${channelId}`)
      .setLabel('Enable AI')
      .setEmoji('🤖')
      .setStyle(ButtonStyle.Success)
      .setDisabled(isAiOn),
    new ButtonBuilder()
      .setCustomId(`ticket_ai_off:${channelId}`)
      .setLabel('Disable AI')
      .setEmoji('🛑')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!isAiOn)
  );
}

function vouchButtonRow(vouchId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`copy_vouch_${vouchId}`)
      .setLabel('Copy Vouch')
      .setEmoji('📋')
      .setStyle(ButtonStyle.Success)
  );
}

function panelEmbed(guild, panel) {
  const embed = new EmbedBuilder()
    .setColor(hexColor(panel.color))
    .setTitle(panel.title || '🎫 Support Tickets')
    .setDescription(panel.description || 'Select a ticket type below to open a ticket.')
    .setFooter({ text: `${guild.name} • Ticket Support` });
  if (panel.thumbnail || serverIcon(guild)) embed.setThumbnail(panel.thumbnail || serverIcon(guild));
  if (panel.banner) embed.setImage(panel.banner);
  return embed;
}

function panelButtons(panel) {
  const rows = [];
  const styles = {
    primary: ButtonStyle.Primary,
    success: ButtonStyle.Success,
    danger: ButtonStyle.Danger,
    secondary: ButtonStyle.Secondary
  };
  for (let i = 0; i < panel.buttons.length; i += 5) {
    const row = new ActionRowBuilder();
    for (const button of panel.buttons.slice(i, i + 5)) {
      const b = new ButtonBuilder()
        .setCustomId(`ticket_open_${button.id}`)
        .setLabel(String(button.name).slice(0, 80))
        .setStyle(styles[button.style] || ButtonStyle.Primary);
      if (button.emoji) {
        try { b.setEmoji(button.emoji); } catch {}
      }
      row.addComponents(b);
    }
    rows.push(row);
  }
  return rows;
}

async function createTranscript(channel, ticket) {
  const messages = [];
  let before;
  while (messages.length < 1000) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    messages.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const safe = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<!DOCTYPE html><html><body><h1>Ticket ${safe(ticket.ticketId)}</h1>${messages.map(m => `<p><b>${safe(m.author.tag)}</b>: ${safe(m.content || '(No text)')}</p>`).join('')}</body></html>`;
  const fileName = `transcript-${ticket.ticketId}-${Date.now()}.html`;
  const filePath = path.join(__dirname, fileName);
  fs.writeFileSync(filePath, html);
  return { fileName, filePath };
}

async function sendTranscript(guild, channel, ticket) {
  const s = settings(guild.id);
  if (!s.transcriptChannel) return;
  const logChannel = guild.channels.cache.get(s.transcriptChannel);
  if (!logChannel) return;
  const transcript = await createTranscript(channel, ticket);
  await logChannel.send({
    embeds: [new EmbedBuilder().setColor(0x5865F2).setTitle('📄 Ticket Transcript').setDescription(`Transcript for **${channel.name}**`)],
    files: [{ attachment: transcript.filePath, name: transcript.fileName }]
  }).catch(() => {});
  try { fs.unlinkSync(transcript.filePath); } catch {}
}

async function deleteTicket(channel, reason = 'Ticket closed') {
  const ticket = getTicket(channel.id);
  if (!ticket) return;
  await sendTranscript(channel.guild, channel, ticket).catch(() => {});
  for (const vouch of Object.values(db.vouches)) {
    if (vouch.ticketChannelId === channel.id && vouch.status === 'pending') vouch.status = 'cancelled';
  }
  aiEnabledTickets.delete(channel.id);
  aiHistories.delete(channel.id);
  delete db.tickets[channel.id];
  saveDB();
  await channel.delete(reason).catch(() => {});
}
async function showPanelBuilder(interaction, panel) {
  const rows = panelButtons(panel);
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`panel_add_${panel.id}`).setLabel('Add Ticket Button').setEmoji('➕').setStyle(ButtonStyle.Primary).setDisabled(panel.buttons.length >= 25),
    new ButtonBuilder().setCustomId(`panel_publish_${panel.id}`).setLabel('Publish Panel').setEmoji('📢').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`panel_edit_embed_${panel.id}`).setLabel('Edit Panel Embed').setEmoji('🎨').setStyle(ButtonStyle.Secondary)
  ));
  return interaction.update({
    content: `### 🎫 Ticket Panel Builder\nButtons: **${panel.buttons.length}/25**`,
    embeds: [panelEmbed(interaction.guild, panel)],
    components: rows
  });
}

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild) return;
  if (typeof checkVouchMessage === 'function') await checkVouchMessage(message).catch(() => {});

  const content = message.content.trim();
  const ticket = getTicket(message.channel.id);

  // Ticket AI Auto-Reply when enabled
  if (ticket && aiEnabledTickets.has(message.channel.id) && !content.startsWith(PREFIX)) {
    try {
      await message.channel.sendTyping();
      const replyText = await generateTicketAiReply(message.channel.id, content);
      const chunks = splitMessage(replyText);
      await message.reply(chunks[0]);
      for (const extra of chunks.slice(1)) {
        await message.channel.send(extra);
      }
    } catch (err) {
      console.error('Ticket AI error:', err);
      await message.reply('❌ AI reply failed. Please try again or disable AI for staff.');
    }
    return;
  }

  if (!content.startsWith(PREFIX)) return;
  const args = content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  if (command === 'tpanel') {
    if (!isAdmin(message.member)) return message.reply('❌ Administrator permission required.');
    const id = `${message.guild.id}_${Date.now()}`;
    db.panels[id] = { id, guildId: message.guild.id, title: '🎫 Support Tickets', description: 'Select a ticket type below.', thumbnail: '', banner: '', color: '5865F2', buttons: [] };
    saveDB();
    return message.reply({
      content: '🎫 Click below to configure your ticket panel.',
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`panel_setup_${id}`).setLabel('Create Ticket Panel').setEmoji('🎫').setStyle(ButtonStyle.Primary)
      )]
    });
  }

  if (command === 'delete' && ticket && isTicketAdmin(message.member, message.guild.id)) {
    await message.reply('📄 Generating transcript and deleting ticket...');
    return deleteTicket(message.channel, `Deleted by ${message.author.tag}`);
  }

  if (command === 'rename' && ticket && isTicketAdmin(message.member, message.guild.id)) {
    const newName = args.join('-').toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 90);
    if (!newName) return message.reply('❌ Usage: `.rename new-name`');
    await message.channel.setName(newName);
    return message.reply(`✅ Ticket renamed to **${newName}**`);
  }
});

client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isButton()) {
      const id = interaction.customId;

      if (id.startsWith('ticket_ai_on:') || id.startsWith('ticket_ai_off:')) {
        const [action, channelId] = id.split(':');
        if (interaction.channelId !== channelId) {
          return interaction.reply({ content: '❌ Use this button inside that ticket.', ephemeral: true });
        }
        const ticket = getTicket(channelId);
        if (!ticket) return interaction.reply({ content: '❌ Ticket not found.', ephemeral: true });

        const canToggle = interaction.user.id === ticket.ownerId || isTicketAdmin(interaction.member, interaction.guild.id);
        if (!canToggle) {
          return interaction.reply({ content: '❌ Only the ticket owner or Ticket Admins can toggle AI.', ephemeral: true });
        }

        const enable = action === 'ticket_ai_on';
        if (enable) aiEnabledTickets.add(channelId);
        else aiEnabledTickets.delete(channelId);

        await interaction.update({ components: [ticketControlsRow(channelId, enable)] });
        return interaction.followUp({
          content: enable
            ? '🤖 **AI Enabled** for this ticket. Ask any question and I will reply.'
            : '🛑 **AI Disabled** for this ticket. Human staff will take over.'
        });
      }

      if (id === 'ticket_close') {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) return interaction.reply({ content: '❌ Not a ticket.', ephemeral: true });
        if (!isTicketAdmin(interaction.member, interaction.guild.id)) {
          return interaction.reply({ content: '❌ Only Ticket Admins can close this ticket.', ephemeral: true });
        }
        await interaction.reply({ content: '🔒 Closing ticket...', ephemeral: true });
        return deleteTicket(interaction.channel, `Closed by ${interaction.user.tag}`);
      }

      if (id.startsWith('panel_setup_')) {
        const panel = db.panels[id.replace('panel_setup_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel expired.', ephemeral: true });
        return showPanelBuilder(interaction, panel);
      }

      if (id.startsWith('panel_publish_')) {
        const panel = db.panels[id.replace('panel_publish_', '')];
        if (!panel || !panel.buttons.length) return interaction.reply({ content: '❌ Add a button first.', ephemeral: true });
        await interaction.channel.send({ embeds: [panelEmbed(interaction.guild, panel)], components: panelButtons(panel) });
        return interaction.reply({ content: '✅ Ticket panel published.', ephemeral: true });
      }

      if (id.startsWith('ticket_open_')) {
        const buttonId = id.replace('ticket_open_', '');
        let selectedButton = null;
        for (const panel of Object.values(db.panels)) {
          const found = panel.buttons.find(b => b.id === buttonId);
          if (found) { selectedButton = found; break; }
        }
        if (!selectedButton) return interaction.reply({ content: '❌ Button inactive.', ephemeral: true });

        const category = interaction.guild.channels.cache.get(selectedButton.categoryId);
        if (!category || category.type !== ChannelType.GuildCategory) {
          return interaction.reply({ content: '❌ Category missing.', ephemeral: true });
        }

        const ticketId = makeTicketId(interaction.guild.id);
        const channelName = `${interaction.user.username}-${ticketId}`.toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 95);

        const channel = await interaction.guild.channels.create({
          name: channelName,
          type: ChannelType.GuildText,
          parent: category.id,
          permissionOverwrites: [
            { id: interaction.guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel] },
            {
              id: interaction.user.id,
              allow: [
                PermissionsBitField.Flags.ViewChannel,
                PermissionsBitField.Flags.SendMessages,
                PermissionsBitField.Flags.ReadMessageHistory,
                PermissionsBitField.Flags.AttachFiles
              ]
            }
          ]
        });

        const ticketData = {
          channelId: channel.id,
          guildId: interaction.guild.id,
          ownerId: interaction.user.id,
          ownerTag: interaction.user.tag,
          ownerAvatar: interaction.user.displayAvatarURL({ extension: 'png', size: 256 }),
          ticketId,
          type: selectedButton.name,
          createdAt: Date.now(),
          status: 'open'
        };
        db.tickets[channel.id] = ticketData;
        saveDB();

        await channel.send({
          content: `<@${interaction.user.id}>`,
          embeds: [makeEmbed(interaction.guild, 'ticket', {
            owner: interaction.user.id,
            ownerAvatar: ticketData.ownerAvatar,
            type: selectedButton.name,
            ticketId,
            created: timestamp(ticketData.createdAt)
          })],
          components: [ticketControlsRow(channel.id, false)]
        });

        return interaction.reply({ content: `✅ Ticket created: ${channel}`, ephemeral: true });
      }
    }
  } catch (err) {
    console.error('Interaction error:', err);
  }
});

const TOKEN = process.env.DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN || process.env.TOKEN;
if (!TOKEN) {
  console.error('❌ Discord bot token not found in .env');
  process.exit(1);
}
client.login(TOKEN);
