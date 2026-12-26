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
  TextInputStyle,
  MessageFlags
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

const AI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const aiEnabledTickets = new Set();
const aiHistories = new Map();
const aiBusyChannels = new Set();
const MAX_AI_HISTORY = 4;
const AI_TIMEOUT_MS = 8000;
const AI_FALLBACK_REPLY = 'Could not generate a response right now. Please try again shortly or wait for staff.';

function loadKnowledgeText() {
  if (!fs.existsSync(KNOWLEDGE_FILE)) return '';
  try {
    return fs.readFileSync(KNOWLEDGE_FILE, 'utf8').slice(0, 8000);
  } catch {
    return '';
  }
}

function getQuickLinkReply(rawText) {
  const q = String(rawText || '').trim().toLowerCase().replace(/[?!.]+$/g, '');
  const map = {
    kick: 'Here is the official King Chuks Kick channel: https://kick.com/kingchuks — stop by for daily streams and giveaways!',
    youtube: 'Here is the official King Chuks YouTube channel: https://www.youtube.com/@KingChuksonkick — subscribe and turn on notifications for new uploads.',
    instagram: 'Here is the official King Chuks Instagram: https://www.instagram.com/kingchukskick/ — follow for updates and clips.',
    ig: 'Here is the official King Chuks Instagram: https://www.instagram.com/kingchukskick/ — follow for updates and clips.',
    discord: 'Here is the official King Chuks Discord invite: https://discord.gg/chuks'
  };
  return map[q] || null;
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

async function generateTicketAiReply(channelId, userMessage) {
  const quick = getQuickLinkReply(userMessage);
  if (quick) return quick;

  if (!GEMINI_API_KEY) {
    return AI_FALLBACK_REPLY;
  }

  const prevHistory = (aiHistories.get(channelId) || []).slice(-MAX_AI_HISTORY);
  const nextContents = [
    ...prevHistory.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }]
    })),
    { role: 'user', parts: [{ text: userMessage }] }
  ];

  const knowledge = loadKnowledgeText();
  const systemInstruction =
    'You are the support AI inside a Discord ticket for King Chuks. ' +
    'Always reply strictly in English (never use Hindi or Hinglish). ' +
    'Be helpful, clear, and complete—like the original King Chuks ticket assistant. ' +
    'When asked who King Chuks is or for socials/info, give a concise intro followed by all official platform links from Knowledge as bullet points (Kick, YouTube, Discord, X, Instagram). ' +
    'When asked about Stake, referral code kingchukz, 200% deposit bonus, or 2x weekly bonus, include the exact rules and numbered steps from Knowledge. ' +
    'Stay strictly accurate to Knowledge; if something is missing, tell the user to wait for staff. ' +
    'Never output API errors, HTTP status codes, or model names.\n' +
    (knowledge ? `Knowledge:\n${knowledge}` : '');

  for (const model of AI_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

    try {
      let replyText = '';
      if (aiClient && typeof aiClient.models?.generateContent === 'function') {
        const res = await Promise.race([
          aiClient.models.generateContent({
            model,
            contents: nextContents,
            config: {
              systemInstruction,
              maxOutputTokens: 750,
              temperature: 0.5
            }
          }),
          new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(new Error('AbortError')), { once: true });
          })
        ]);
        replyText = (res?.text || '').trim();
      } else {
        const url =
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
          `?key=${encodeURIComponent(GEMINI_API_KEY)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemInstruction }] },
            contents: nextContents,
            generationConfig: { maxOutputTokens: 750, temperature: 0.5 }
          })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data?.error) {
          console.error(`[AI] ${model} failed (${res.status}):`, data?.error?.message || '');
          continue;
        }
        replyText = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
      }

      if (!replyText) continue;

      aiHistories.set(channelId, [
        ...prevHistory,
        { role: 'user', text: userMessage },
        { role: 'assistant', text: replyText }
      ].slice(-MAX_AI_HISTORY));

      return replyText;
    } catch (err) {
      console.error(`[AI] ${model} error:`, err?.name || err?.message || err);
    } finally {
      clearTimeout(timer);
    }
  }

  return AI_FALLBACK_REPLY;
}

async function handleTicketAiMessage(message, content) {
  const channelId = message.channel.id;

  const cleaned = String(content || '')
    .toLowerCase()
    .replace(/[^\w\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned === 'stop ai') {
    aiEnabledTickets.delete(channelId);
    aiBusyChannels.delete(channelId);
    await message.reply({
      content: '🛑 **AI Disabled** for this ticket. A member of staff will assist you shortly.',
      allowedMentions: { repliedUser: false }
    }).catch(() => {});
    return;
  }

  if (aiBusyChannels.has(channelId)) return;
  aiBusyChannels.add(channelId);
  

  await message.channel.sendTyping().catch(() => {});
  const typingTimer = setInterval(() => {
    message.channel.sendTyping().catch(() => {});
  }, 7000);

  try {
    const replyText = await generateTicketAiReply(channelId, content);
    const chunks = splitMessage(replyText);
    await message.reply({ content: chunks[0], allowedMentions: { repliedUser: false } });
    for (const extra of chunks.slice(1)) {
      await message.channel.send(extra);
    }
  } catch (err) {
    console.error('[AI] Handler error:', err);
    await message.reply({
      content: AI_FALLBACK_REPLY,
      allowedMentions: { repliedUser: false }
    }).catch(() => {});
  } finally {
    clearInterval(typingTimer);
    aiBusyChannels.delete(channelId);
  }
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
    db = JSON.parse(
      fs.readFileSync(DB_FILE, 'utf8')
    );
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
  fs.writeFileSync(
    DB_FILE,
    JSON.stringify(db, null, 2)
  );
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ],
  partials: [
    Partials.Channel,
    Partials.Message
  ]
});

// =====================================================
// DEFAULT EMBEDS
// =====================================================

function defaultEmbeds() {
  return {
    ticket: {
      color: '5865F2',
      title: '🎫 {type} Ticket',
      description:
        'Welcome <@{owner}>!\n\n' +
        'A member of the support team will assist you shortly.\n\n' +
        '> 👤 **Owner:** <@{owner}>\n' +
        '> 🎫 **Type:** {type}\n' +
        '> 🔢 **Ticket:** `{ticketId}`\n' +
        '> 🕐 **Opened:** <t:{created}:F> • <t:{created}:R>',
      footer: '{guild} • Ticket {ticketId}',
      thumbnail: 'server'
    },
    vouch: {
      color: '57F287',
      title: '💸 VOUCH REQUIRED',
      description:
        'Your payment has been marked as completed.\n\n' +
        '**Amount:** `${amount}`\n\n' +
        '**Vouch Format:**\n' +
        '`Legit got ${amount} from @user`\n\n' +
        'Click **📋 Copy Vouch** below to get the exact format.\n\n' +
        '⚠️ This ticket will remain open until your vouch is verified.',
      footer: '{guild} • Vouch Required',
      thumbnail: 'owner'
    },
    thankyou: {
      color: '57F287',
      title: '❤️ THANK YOU FOR VOUCHING!',
      description:
        'Your vouch has been successfully verified! 🎉\n\n' +
        'Thank you for your support and for taking the time to leave a vouch.\n\n' +
        'This ticket will be automatically deleted in **5 minutes**.',
      footer: '{guild} • Vouch Verified',
      thumbnail: 'owner'
    },
    reminder: {
      color: 'FEE75C',
      title: '⏰ VOUCH REMINDER',
      description:
        '<@{owner}>, your vouch is still pending.\n\n' +
        'Please post your vouch in {vouchChannel} using the required format.',
      footer: '{guild} • Vouch Reminder'
    },
    close: {
      color: 'ED4245',
      title: '🔒 TICKET CLOSED',
      description:
        'This ticket is being closed and a transcript will be generated.',
      footer: '{guild} • Ticket Closed'
    }
  };
}

// =====================================================
// SETTINGS
// =====================================================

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
  s.transcriptChannel ??= null;
  s.vouchChannel ??= null;
  s.reminderChannel ??= null;
  s.vouchUserId ??= null;
  s.reminderHours ??= 12;
  s.adminRoles ??= [];
  s.embeds ??= {};

  const defaults = defaultEmbeds();
  for (const [name, value] of Object.entries(defaults)) {
    s.embeds[name] = {
      ...value,
      ...(s.embeds[name] || {})
    };
  }
  return s;
}

// =====================================================
// PERMISSION HELPERS
// =====================================================

function isAdmin(member) {
  return member.permissions.has(PermissionsBitField.Flags.Administrator);
}

function isTicketAdmin(member, guildId) {
  if (isAdmin(member)) return true;
  return settings(guildId).adminRoles.some(roleId => member.roles.cache.has(roleId));
}

// =====================================================
// HELPERS
// =====================================================

function timestamp(time = Date.now()) {
  return Math.floor(time / 1000);
}

function serverIcon(guild) {
  return guild.iconURL({ extension: 'png', size: 256 }) || undefined;
}

function parseAmount(value) {
  const n = Number(String(value || '').replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function formatAmount(value) {
  const n = Number(value);
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2).replace(/\.00$/, '');
}

function render(text, data = {}) {
  return String(text || '').replace(/\{(\w+)\}/g, (_, key) => data[key] ?? '');
}

function hexColor(value) {
  const clean = String(value || '').replace('#', '').trim();
  if (!/^[0-9a-f]{6}$/i.test(clean)) return 0x5865F2;
  return parseInt(clean, 16);
}

function getTicket(channelId) {
  return db.tickets[channelId] || null;
}

function getWallet(userId) {
  db.wallets[userId] ??= {
    stakeUsername: null,
    usdt: null,
    sol: null,
    ltc: null
  };
  return db.wallets[userId];
}

function makeTicketId(guildId) {
  db.ticketCounters[guildId] ??= 0;
  db.ticketCounters[guildId] += 1;
  return String(db.ticketCounters[guildId]).padStart(4, '0');
}

// =====================================================
// EMBED BUILDER
// =====================================================

function makeEmbed(guild, type, data = {}) {
  const config = {
    ...defaultEmbeds()[type],
    ...(settings(guild.id).embeds[type] || {})
  };
  const values = { guild: guild.name, ...data };

  const embed = new EmbedBuilder()
    .setColor(hexColor(config.color))
    .setTitle(render(config.title, values).slice(0, 256))
    .setDescription(render(config.description, values).slice(0, 4096))
    .setTimestamp();

  if (config.footer) {
    embed.setFooter({ text: render(config.footer, values).slice(0, 2048) });
  }

  let thumbnail = null;
  if (config.thumbnail === 'server') thumbnail = serverIcon(guild);
  if (config.thumbnail === 'owner') thumbnail = data.ownerAvatar;
  if (config.thumbnail && /^https?:\/\//i.test(config.thumbnail)) thumbnail = config.thumbnail;
  if (thumbnail) embed.setThumbnail(thumbnail);

  return embed;
}

// =====================================================
// BUTTONS
// =====================================================

function closeButtonRow(channelId = null, isAiOn = false) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('ticket_close')
      .setLabel('Close Ticket')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger)
  );

  if (channelId) {
    row.addComponents(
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

  return row;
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

  if (panel.thumbnail) embed.setThumbnail(panel.thumbnail);
  else if (serverIcon(guild)) embed.setThumbnail(serverIcon(guild));
  if (panel.banner) embed.setImage(panel.banner);
  return embed;
}

function panelButtons(panel) {
  const rows = [];
  for (let i = 0; i < panel.buttons.length; i += 5) {
    const row = new ActionRowBuilder();
    for (const button of panel.buttons.slice(i, i + 5)) {
      const styles = {
        primary: ButtonStyle.Primary,
        success: ButtonStyle.Success,
        danger: ButtonStyle.Danger,
        secondary: ButtonStyle.Secondary
      };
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

// =====================================================
// TRANSCRIPT
// =====================================================

async function createTranscript(channel, ticket) {
  let messages = [];
  let before;
  try {
    while (messages.length < 1000) {
      const batch = await channel.messages.fetch({
        limit: 100,
        ...(before ? { before } : {})
      });
      if (!batch.size) break;
      messages.push(...batch.values());
      before = batch.last().id;
      if (batch.size < 100) break;
    }
  } catch (error) {
    console.error('Transcript fetch error:', error);
  }

  messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const safe = text => String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Ticket ${safe(ticket.ticketId)}</title><style>body{background:#0b0b0f;color:#eee;font-family:Arial,sans-serif;padding:25px}.header,.message{background:#15151c;padding:12px;margin:8px 0;border-radius:8px}.time{color:#888;font-size:12px}.content{margin-top:7px;white-space:pre-wrap}</style></head><body><div class="header"><h1>🎫 Ticket Transcript</h1><p><b>Ticket ID:</b> ${safe(ticket.ticketId)}<br><b>Owner:</b> ${safe(ticket.ownerTag)}<br><b>Type:</b> ${safe(ticket.type)}<br><b>Opened:</b> ${new Date(ticket.createdAt).toLocaleString()}</p></div>${messages.map(m => `<div class="message"><span class="name">${safe(m.author.tag)}</span> <span class="time">${new Date(m.createdTimestamp).toLocaleString()}</span><div class="content">${safe(m.content || '(No text message)')}</div></div>`).join('')}</body></html>`;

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
  try {
    await logChannel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865F2)
          .setTitle('📄 Ticket Transcript')
          .setDescription(`Transcript generated for **${channel.name}**`)
          .addFields(
            { name: '🎫 Ticket', value: `\`${ticket.ticketId}\``, inline: true },
            { name: '👤 Owner', value: `<@${ticket.ownerId}>`, inline: true },
            { name: '📁 Type', value: ticket.type, inline: true },
            { name: '🕐 Opened', value: `<t:${timestamp(ticket.createdAt)}:F>`, inline: true },
            { name: '🔒 Closed', value: `<t:${timestamp()}:F>`, inline: true }
          )
      ],
      files: [{ attachment: transcript.filePath, name: transcript.fileName }]
    });
  } catch (error) {
    console.error('Transcript send error:', error);
  }
  try { fs.unlinkSync(transcript.filePath); } catch {}
}

async function deleteTicket(channel, reason = 'Ticket closed') {
  const ticket = getTicket(channel.id);
  if (!ticket) return;
  try { await sendTranscript(channel.guild, channel, ticket); } catch {}
  for (const vouch of Object.values(db.vouches)) {
    if (vouch.ticketChannelId === channel.id && vouch.status === 'pending') vouch.status = 'cancelled';
  }
  aiEnabledTickets.delete(channel.id);
  aiHistories.delete(channel.id);
  aiBusyChannels.delete(channel.id);
  delete db.tickets[channel.id];
  saveDB();
  try { await channel.delete(reason); } catch (error) { console.error('Ticket delete error:', error); }
}

async function showPanelBuilder(interaction, panel) {
  const rows = panelButtons(panel);
  rows.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`panel_add_${panel.id}`).setLabel(panel.buttons.length >= 25 ? '25 Button Limit' : 'Add Ticket Button').setEmoji('➕').setStyle(ButtonStyle.Primary).setDisabled(panel.buttons.length >= 25),
      new ButtonBuilder().setCustomId(`panel_publish_${panel.id}`).setLabel('Publish Panel').setEmoji('📢').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`panel_edit_embed_${panel.id}`).setLabel('Edit Panel Embed').setEmoji('🎨').setStyle(ButtonStyle.Secondary)
    )
  );
  return interaction.update({
    content: `### 🎫 Ticket Panel Builder\nButtons: **${panel.buttons.length}/25**`,
    embeds: [panelEmbed(interaction.guild, panel)],
    components: rows
  });
}

// =====================================================
// MESSAGE COMMANDS + TICKET AI AUTO-REPLY
// =====================================================

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild) return;

  await checkVouchMessage(message);

  const content = message.content.trim();
  const ticket = getTicket(message.channel.id);

  // Ticket AI Auto-Reply when enabled
  if (ticket && aiEnabledTickets.has(message.channel.id) && !content.startsWith(PREFIX)) {
    await handleTicketAiMessage(message, content);
    return;
  }

  if (!content.startsWith(PREFIX)) return;

  const args = content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  if (command === 'wallet') {
    const target = message.mentions.users.first() || message.author;
    const wallet = getWallet(target.id);
    const fields = [
      ['stakeUsername', '<:emoji_55:1579436103566622760> Stake username', 'Stake'],
      ['usdt', '<:tether:1579435682781470740> USDT Polygon address', 'USDT'],
      ['sol', '<:solona:1579435371975024640> Solana address', 'SOL'],
      ['ltc', '<:litecoin:1579435557015003228> Litecoin address', 'LTC']
    ];
    const embed = new EmbedBuilder()
      .setColor(0x8000FF)
      .setTitle(`<:user:1579436472715714693> ${target.username}'s Wallet Details`)
      .setDescription(`Wallet details for <@${target.id}>.\n\nUse the buttons below to privately view a saved wallet detail.`)
      .addFields(fields.map(([key, label]) => ({
        name: label,
        value: wallet[key] ? `\`${wallet[key]}\`` : 'Not set',
        inline: true
      })));
    const available = fields.filter(([key]) => Boolean(wallet[key]));
    const rows = [];
    if (available.length) {
      rows.push(new ActionRowBuilder().addComponents(
        ...available.map(([key, , short]) => new ButtonBuilder()
          .setCustomId(`public_wallet_field:${target.id}:${key}`)
          .setLabel(`View ${short}`)
          .setStyle(ButtonStyle.Secondary))
      ));
    }
    return message.reply({ embeds: [embed], components: rows, allowedMentions: { users: [target.id] } });
  }

  if (command === 'setaddys' || command === 'seaddys') {
    if (!isAdmin(message.member)) return message.reply('❌ You need **Administrator** permission to edit wallet details.');
    const target = message.mentions.users.first() || (args[0] ? await client.users.fetch(args[0]).catch(() => null) : null);
    if (!target) return message.reply('❌ Usage: `.setaddys @user` (or `.seaddys @user`)');
    return message.reply({
      content: `Select below to edit wallet details for <@${target.id}>.`,
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`wallet_admin_edit:${target.id}`).setLabel('Edit Wallet Details').setEmoji('✏️').setStyle(ButtonStyle.Primary)
      )]
    });
  }

  if (command === 'thelp') {
    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865F2)
          .setTitle('🎫 Advanced Ticket Bot')
          .setDescription('Professional ticket management system.')
          .addFields(
            { name: '⚙️ Setup', value: '`.tsetting`\n`.tpanel`\n`.treminder #channel`' },
            { name: '🎫 Ticket', value: '`.vouch <amount>`\n`.rename <name>`\n`.delete`' }
          )
      ]
    });
  }

  if (command === 'tsetting') {
    if (!isAdmin(message.member)) return message.reply('❌ You need **Administrator** permission.');
    const s = settings(message.guild.id);
    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle('⚙️ Ticket Settings')
      .setDescription('Manage your ticket, vouch and embed settings below.')
      .addFields(
        { name: '📄 Transcript', value: s.transcriptChannel ? `<#${s.transcriptChannel}>` : 'Not configured', inline: true },
        { name: '💸 Vouch Channel', value: s.vouchChannel ? `<#${s.vouchChannel}>` : 'Not configured', inline: true },
        { name: '👤 Vouch User', value: s.vouchUserId ? `<@${s.vouchUserId}>` : 'Not configured', inline: true },
        { name: '⏰ Reminder', value: `${s.reminderHours} hours`, inline: true },
        { name: '🛡️ Ticket Admin', value: s.adminRoles.length ? s.adminRoles.map(id => `<@&${id}>`).join(', ') : 'Not configured' }
      );
    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('setting_transcript').setLabel('Transcript').setEmoji('📄').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('setting_vouch_channel').setLabel('Vouch Channel').setEmoji('💸').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('setting_vouch_user').setLabel('Vouch User').setEmoji('👤').setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('setting_roles').setLabel('Admin Roles').setEmoji('🛡️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('setting_embeds').setLabel('Embed Manager').setEmoji('🎨').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('setting_reminder').setLabel('Reminder').setEmoji('⏰').setStyle(ButtonStyle.Success)
    );
    return message.reply({ embeds: [embed], components: [row1, row2] });
  }

  if (command === 'tpanel') {
    if (!isAdmin(message.member)) return message.reply('❌ You need **Administrator** permission.');
    const id = `${message.guild.id}_${Date.now()}`;
    db.panels[id] = { id, guildId: message.guild.id, title: '🎫 Support Tickets', description: 'Select a ticket type below to open a ticket.', thumbnail: '', banner: '', color: '5865F2', buttons: [] };
    saveDB();
    return message.reply({
      content: '🎫 Click below to configure your ticket panel.',
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`panel_setup_${id}`).setLabel('Create Ticket Panel').setEmoji('🎫').setStyle(ButtonStyle.Primary)
      )]
    });
  }

  if (command === 'treminder') {
    if (!isAdmin(message.member)) return message.reply('❌ You need **Administrator** permission.');
    const channel = message.mentions.channels.first();
    if (!channel) return message.reply('❌ Usage: `.treminder #channel`');
    settings(message.guild.id).reminderChannel = channel.id;
    saveDB();
    return message.reply(`✅ Vouch reminder channel set to ${channel}.`);
  }

  if (command === 'delete') {
    if (!ticket) return message.reply('❌ This command can only be used inside a ticket.');
    if (!isTicketAdmin(message.member, message.guild.id)) return message.reply('❌ You do not have Ticket Admin permission.');
    await message.reply('📄 Generating transcript and deleting ticket...');
    return deleteTicket(message.channel, `Deleted by ${message.author.tag}`);
  }

  if (command === 'rename') {
    if (!ticket) return message.reply('❌ This command can only be used inside a ticket.');
    if (!isTicketAdmin(message.member, message.guild.id)) return message.reply('❌ You do not have Ticket Admin permission.');
    const newName = args.join('-').toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/-+/g, '-').slice(0, 90);
    if (!newName) return message.reply('❌ Usage: `.rename new-name`');
    await message.channel.setName(newName);
    return message.reply(`✅ Ticket renamed to **${newName}**`);
  }

  if (command === 'vouch') {
    if (!ticket) return message.reply('❌ `.vouch` can only be used inside a ticket.');
    if (!isTicketAdmin(message.member, message.guild.id)) return message.reply('❌ You do not have Ticket Admin permission.');
    const amount = parseAmount(args[0]);
    if (!amount) return message.reply('❌ Usage: `.vouch 2`');
    const s = settings(message.guild.id);
    if (!s.vouchChannel) return message.reply('❌ Vouch channel is not configured. Use `.tsetting` first.');
    if (!s.vouchUserId) return message.reply('❌ Vouch User is not configured. Open `.tsetting` and select the user.');

    const vouchId = `${message.channel.id}_${Date.now()}`;
    db.vouches[vouchId] = {
      id: vouchId,
      guildId: message.guild.id,
      ticketChannelId: message.channel.id,
      ticketId: ticket.ticketId,
      recipientId: ticket.ownerId,
      sentById: s.vouchUserId,
      amount,
      vouchChannelId: s.vouchChannel,
      status: 'pending',
      createdAt: Date.now(),
      reminderAt: Date.now() + (Number(s.reminderHours) * 60 * 60 * 1000)
    };
    saveDB();
    try { await message.channel.setName('paid'); } catch (error) { console.error('Ticket rename error:', error); }
    return message.channel.send({
      content: `<@${ticket.ownerId}>`,
      embeds: [makeEmbed(message.guild, 'vouch', {
        owner: ticket.ownerId,
        ownerAvatar: ticket.ownerAvatar,
        amount: formatAmount(amount),
        vouchChannel: `<#${s.vouchChannel}>`,
        user: s.vouchUserId,
        ticketId: ticket.ticketId
      })],
      components: [vouchButtonRow(vouchId)]
    });
  }
});

// =====================================================
// INTERACTION HANDLER
// =====================================================

client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isButton()) {
      const id = interaction.customId;

      if (id.startsWith('ticket_ai_on:') || id.startsWith('ticket_ai_off:')) {
        const [action, channelId] = id.split(':');
        if (interaction.channelId !== channelId) {
          return interaction.reply({ content: '❌ Use this button inside that ticket.', flags: MessageFlags.Ephemeral });
        }
        const ticket = getTicket(channelId);
        if (!ticket) return interaction.reply({ content: '❌ Ticket not found.', flags: MessageFlags.Ephemeral });
        const canToggle = interaction.user.id === ticket.ownerId || isTicketAdmin(interaction.member, interaction.guild.id);
        if (!canToggle) return interaction.reply({ content: '❌ Only the ticket owner or Ticket Admins can toggle AI.', flags: MessageFlags.Ephemeral });

        const enable = action === 'ticket_ai_on';
        if (enable) aiEnabledTickets.add(channelId);
        else aiEnabledTickets.delete(channelId);

        await interaction.update({ components: [closeButtonRow(channelId, enable)] });
        return interaction.followUp({
          content: enable
            ? '🤖 **AI Enabled** for this ticket. Ask any question and I will reply.'
            : '🛑 **AI Disabled** for this ticket. Human staff will take over.'
        });
      }

      if (id.startsWith('public_wallet_field:')) {
        const [, targetId, field] = id.split(':');
        const allowedFields = { stakeUsername: 'Stake username', usdt: 'USDT address', sol: 'Solana address', ltc: 'Litecoin address' };
        if (!allowedFields[field]) return interaction.reply({ content: '❌ Invalid wallet field.', flags: MessageFlags.Ephemeral });
        const wallet = getWallet(targetId);
        const value = wallet[field];
        if (!value) return interaction.reply({ content: '❌ This wallet detail has not been set.', flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: `**${allowedFields[field]}**\n\`${String(value).replace(/`/g, "'")}\``, flags: MessageFlags.Ephemeral });
      }

      if (id.startsWith('wallet_admin_edit:')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const targetId = id.split(':')[1];
        const wallet = getWallet(targetId);
        const modal = new ModalBuilder().setCustomId(`wallet_admin_modal:${targetId}`).setTitle('Edit Wallet Details');
        const inputs = [
          ['wallet_stake', 'Stake username', wallet.stakeUsername, 100],
          ['wallet_usdt', 'USDT address', wallet.usdt, 400],
          ['wallet_sol', 'Solana address', wallet.sol, 400],
          ['wallet_ltc', 'Litecoin address', wallet.ltc, 400]
        ];
        for (const [customId, label, currentValue, maxLength] of inputs) {
          const input = new TextInputBuilder().setCustomId(customId).setLabel(label).setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(maxLength);
          if (currentValue) input.setValue(String(currentValue).slice(0, maxLength));
          modal.addComponents(new ActionRowBuilder().addComponents(input));
        }
        return interaction.showModal(modal);
      }

      if (id.startsWith('copy_vouch_')) {
        const vouch = db.vouches[id.replace('copy_vouch_', '')];
        if (!vouch) return interaction.reply({ content: '❌ This vouch request no longer exists.', flags: MessageFlags.Ephemeral });
        const s = settings(interaction.guild.id);
        const mention = s.vouchUserId ? `<@${s.vouchUserId}>` : '@user';
        return interaction.reply({ content: `\`Legit got $${formatAmount(vouch.amount)} from ${mention}\``, flags: MessageFlags.Ephemeral });
      }

      if (id === 'ticket_close') {
        const ticket = getTicket(interaction.channel.id);
        if (!ticket) return interaction.reply({ content: '❌ This is not a ticket.', flags: MessageFlags.Ephemeral });
        if (!isTicketAdmin(interaction.member, interaction.guild.id)) return interaction.reply({ content: '❌ Only Ticket Admins can close this ticket.', flags: MessageFlags.Ephemeral });
        await interaction.reply({ content: '🔒 Closing ticket and generating transcript...', flags: MessageFlags.Ephemeral });
        return deleteTicket(interaction.channel, `Closed by ${interaction.user.tag}`);
      }

      if (id === 'setting_transcript') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: '📄 Select the channel where ticket transcripts should be sent.', components: [new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('select_transcript_channel').setPlaceholder('Select transcript channel').setChannelTypes(ChannelType.GuildText))], flags: MessageFlags.Ephemeral });
      }

      if (id === 'setting_vouch_channel') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: '💸 Select the channel where members must post their vouch.', components: [new ActionRowBuilder().addComponents(new ChannelSelectMenuBuilder().setCustomId('select_vouch_channel').setPlaceholder('Select vouch channel').setChannelTypes(ChannelType.GuildText))], flags: MessageFlags.Ephemeral });
      }

      if (id === 'setting_vouch_user') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: '👤 Select the user who should be mentioned in the vouch format.', components: [new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('select_vouch_user').setPlaceholder('Select vouch user').setMaxValues(1))], flags: MessageFlags.Ephemeral });
      }

      if (id === 'setting_roles') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        return interaction.reply({ content: '🛡️ Select the roles that can manage tickets.', components: [new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder().setCustomId('select_admin_roles').setPlaceholder('Select Ticket Admin roles').setMinValues(1).setMaxValues(10))], flags: MessageFlags.Ephemeral });
      }

      if (id === 'setting_reminder') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId('reminder_modal').setTitle('⏰ Vouch Reminder Settings');
        modal.addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('reminder_hours').setLabel('Reminder after how many hours?').setPlaceholder('Example: 12').setStyle(TextInputStyle.Short).setRequired(true).setValue(String(settings(interaction.guild.id).reminderHours))
        ));
        return interaction.showModal(modal);
      }

      if (id === 'setting_embeds') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const row1 = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('embed_edit_ticket').setLabel('Ticket Embed').setEmoji('🎫').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId('embed_edit_vouch').setLabel('Vouch Embed').setEmoji('💸').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('embed_edit_thankyou').setLabel('Thank You').setEmoji('❤️').setStyle(ButtonStyle.Success)
        );
        const row2 = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('embed_edit_reminder').setLabel('Reminder').setEmoji('⏰').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId('embed_reset_all').setLabel('Reset Embeds').setEmoji('♻️').setStyle(ButtonStyle.Danger)
        );
        return interaction.reply({ content: '🎨 **Embed Manager**\n\nSelect which embed you want to edit.', components: [row1, row2], flags: MessageFlags.Ephemeral });
      }

      if (id.startsWith('embed_edit_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const type = id.replace('embed_edit_', '');
        const embed = settings(interaction.guild.id).embeds[type];
        if (!embed) return interaction.reply({ content: '❌ Embed not found.', flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId(`embed_modal_${type}`).setTitle(`Edit ${type} Embed`);
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('embed_title').setLabel('Title').setStyle(TextInputStyle.Short).setRequired(false).setValue(String(embed.title || '').slice(0, 256))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('embed_description').setLabel('Description').setStyle(TextInputStyle.Paragraph).setRequired(false).setValue(String(embed.description || '').slice(0, 4000))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('embed_color').setLabel('Color HEX').setPlaceholder('5865F2').setStyle(TextInputStyle.Short).setRequired(false).setValue(String(embed.color || '5865F2'))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('embed_footer').setLabel('Footer').setStyle(TextInputStyle.Short).setRequired(false).setValue(String(embed.footer || '').slice(0, 2000)))
        );
        return interaction.showModal(modal);
      }

      if (id === 'embed_reset_all') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        settings(interaction.guild.id).embeds = defaultEmbeds();
        saveDB();
        return interaction.reply({ content: '♻️ All embeds have been reset to default.', flags: MessageFlags.Ephemeral });
      }

      if (id.startsWith('panel_setup_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[id.replace('panel_setup_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel expired.', flags: MessageFlags.Ephemeral });
        return showPanelBuilder(interaction, panel);
      }

      if (id.startsWith('panel_edit_embed_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[id.replace('panel_edit_embed_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel not found.', flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId(`panel_embed_modal_${panel.id}`).setTitle('🎨 Edit Ticket Panel');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('panel_title').setLabel('Panel Title').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(256).setValue(String(panel.title || '').slice(0, 256))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('panel_description').setLabel('Panel Description').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(4000).setValue(String(panel.description || '').slice(0, 4000))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('panel_color').setLabel('HEX Color').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(7).setPlaceholder('5865F2').setValue(String(panel.color || '5865F2'))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('panel_thumbnail').setLabel('Thumbnail Image URL (blank = server icon)').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(4000).setValue(String(panel.thumbnail || '').slice(0, 4000))),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('panel_banner').setLabel('Large Banner Image URL').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(4000).setValue(String(panel.banner || '').slice(0, 4000)))
        );
        return interaction.showModal(modal);
      }

      if (id.startsWith('panel_add_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[id.replace('panel_add_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel not found.', flags: MessageFlags.Ephemeral });
        if (panel.buttons.length >= 25) return interaction.reply({ content: '❌ Maximum 25 buttons allowed.', flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId(`panel_button_modal_${panel.id}`).setTitle('➕ Add Ticket Button');
        modal.addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('button_name').setLabel('Button Name').setPlaceholder('Support').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(80)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('button_category').setLabel('Category Channel ID').setPlaceholder('123456789012345678').setStyle(TextInputStyle.Short).setRequired(true)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('button_emoji').setLabel('Emoji').setPlaceholder('🎫').setStyle(TextInputStyle.Short).setRequired(false)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('button_style').setLabel('Style').setPlaceholder('primary / success / danger / secondary').setStyle(TextInputStyle.Short).setRequired(false).setValue('primary'))
        );
        return interaction.showModal(modal);
      }

      if (id.startsWith('panel_publish_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[id.replace('panel_publish_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel not found.', flags: MessageFlags.Ephemeral });
        if (!panel.buttons.length) return interaction.reply({ content: '❌ Add at least one ticket button first.', flags: MessageFlags.Ephemeral });
        await interaction.channel.send({ embeds: [panelEmbed(interaction.guild, panel)], components: panelButtons(panel) });
        return interaction.reply({ content: '✅ Ticket panel published successfully.', flags: MessageFlags.Ephemeral });
      }

      if (id.startsWith('ticket_open_')) {
        const buttonId = id.replace('ticket_open_', '');
        let selectedButton = null;
        for (const panel of Object.values(db.panels)) {
          const found = panel.buttons.find(b => b.id === buttonId);
          if (found) { selectedButton = found; break; }
        }
        if (!selectedButton) return interaction.reply({ content: '❌ This ticket button is no longer active.', flags: MessageFlags.Ephemeral });

        const existing = Object.values(db.tickets).find(
          t => t.guildId === interaction.guild.id && t.ownerId === interaction.user.id && t.status === 'open'
        );
        if (existing) return interaction.reply({ content: `❌ You already have an open ticket: <#${existing.channelId}>`, flags: MessageFlags.Ephemeral });

        const category = interaction.guild.channels.cache.get(selectedButton.categoryId);
        if (!category || category.type !== ChannelType.GuildCategory) return interaction.reply({ content: '❌ The configured ticket category is invalid or missing.', flags: MessageFlags.Ephemeral });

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
          components: [closeButtonRow(channel.id, false)]
        });

        return interaction.reply({ content: `✅ Ticket created: ${channel}`, flags: MessageFlags.Ephemeral });
      }
    }

    if (interaction.isChannelSelectMenu()) {
      if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
      const channelId = interaction.values[0];
      if (interaction.customId === 'select_transcript_channel') {
        settings(interaction.guild.id).transcriptChannel = channelId;
        saveDB();
        return interaction.update({ content: `✅ Transcript channel set to <#${channelId}>`, components: [] });
      }
      if (interaction.customId === 'select_vouch_channel') {
        settings(interaction.guild.id).vouchChannel = channelId;
        saveDB();
        return interaction.update({ content: `✅ Vouch channel set to <#${channelId}>`, components: [] });
      }
    }

    if (interaction.isUserSelectMenu() && interaction.customId === 'select_vouch_user') {
      if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
      const userId = interaction.values[0];
      settings(interaction.guild.id).vouchUserId = userId;
      saveDB();
      return interaction.update({ content: `✅ Vouch user set to <@${userId}>.\n\nThe vouch format will now use this user.`, components: [] });
    }

    if (interaction.isRoleSelectMenu() && interaction.customId === 'select_admin_roles') {
      if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
      settings(interaction.guild.id).adminRoles = interaction.values;
      saveDB();
      return interaction.update({ content: `✅ Ticket Admin roles updated.\n\n${interaction.values.map(id => `<@&${id}>`).join(', ')}`, components: [] });
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('wallet_admin_modal:')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const targetId = interaction.customId.split(':')[1];
        const wallet = getWallet(targetId);
        const stakeUsername = interaction.fields.getTextInputValue('wallet_stake').trim();
        const usdt = interaction.fields.getTextInputValue('wallet_usdt').trim();
        const sol = interaction.fields.getTextInputValue('wallet_sol').trim();
        const ltc = interaction.fields.getTextInputValue('wallet_ltc').trim();
        if (stakeUsername) wallet.stakeUsername = stakeUsername;
        if (usdt) wallet.usdt = usdt;
        if (sol) wallet.sol = sol;
        if (ltc) wallet.ltc = ltc;
        saveDB();
        return interaction.reply({ content: `✅ Wallet details saved for <@${targetId}>. Blank fields were left unchanged.`, flags: MessageFlags.Ephemeral });
      }

      if (interaction.customId === 'reminder_modal') {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const hours = Number(interaction.fields.getTextInputValue('reminder_hours'));
        if (!Number.isFinite(hours) || hours < 1 || hours > 168) return interaction.reply({ content: '❌ Enter a number between 1 and 168 hours.', flags: MessageFlags.Ephemeral });
        settings(interaction.guild.id).reminderHours = hours;
        saveDB();
        return interaction.reply({ content: `✅ Vouch reminder set to **${hours} hours**.`, flags: MessageFlags.Ephemeral });
      }

      if (interaction.customId.startsWith('embed_modal_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const type = interaction.customId.replace('embed_modal_', '');
        const embed = settings(interaction.guild.id).embeds[type];
        if (!embed) return interaction.reply({ content: '❌ Embed not found.', flags: MessageFlags.Ephemeral });
        const title = interaction.fields.getTextInputValue('embed_title');
        const description = interaction.fields.getTextInputValue('embed_description');
        const color = interaction.fields.getTextInputValue('embed_color');
        const footer = interaction.fields.getTextInputValue('embed_footer');
        if (color && !/^[0-9a-f]{6}$/i.test(color.replace('#', ''))) return interaction.reply({ content: '❌ Invalid HEX color. Example: `5865F2`', flags: MessageFlags.Ephemeral });
        embed.title = title || embed.title;
        embed.description = description || embed.description;
        embed.color = color.replace('#', '') || embed.color;
        embed.footer = footer;
        saveDB();
        return interaction.reply({ content: `✅ **${type}** embed updated successfully.`, flags: MessageFlags.Ephemeral });
      }

      if (interaction.customId.startsWith('panel_embed_modal_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[interaction.customId.replace('panel_embed_modal_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel not found.', flags: MessageFlags.Ephemeral });
        const title = interaction.fields.getTextInputValue('panel_title').trim();
        const description = interaction.fields.getTextInputValue('panel_description').trim();
        const color = interaction.fields.getTextInputValue('panel_color').trim().replace(/^#/, '');
        const thumbnail = interaction.fields.getTextInputValue('panel_thumbnail').trim();
        const banner = interaction.fields.getTextInputValue('panel_banner').trim();
        if (color && !/^[0-9a-f]{6}$/i.test(color)) return interaction.reply({ content: '❌ Invalid HEX color. Example: `5865F2`', flags: MessageFlags.Ephemeral });
        for (const [label, url] of [['Thumbnail', thumbnail], ['Banner', banner]]) {
          if (url) {
            try {
              const parsed = new URL(url);
              if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Invalid protocol');
            } catch {
              return interaction.reply({ content: `❌ ${label} must be a valid HTTP/HTTPS URL.`, flags: MessageFlags.Ephemeral });
            }
          }
        }
        panel.title = title || '🎫 Support Tickets';
        panel.description = description || 'Select a ticket type below to open a ticket.';
        panel.color = color || '5865F2';
        panel.thumbnail = thumbnail;
        panel.banner = banner;
        saveDB();
        return showPanelBuilder(interaction, panel);
      }

      if (interaction.customId.startsWith('panel_button_modal_')) {
        if (!isAdmin(interaction.member)) return interaction.reply({ content: '❌ Administrator permission required.', flags: MessageFlags.Ephemeral });
        const panel = db.panels[interaction.customId.replace('panel_button_modal_', '')];
        if (!panel) return interaction.reply({ content: '❌ Panel not found.', flags: MessageFlags.Ephemeral });
        const name = interaction.fields.getTextInputValue('button_name');
        const categoryId = interaction.fields.getTextInputValue('button_category').trim();
        const emoji = interaction.fields.getTextInputValue('button_emoji').trim();
        const style = interaction.fields.getTextInputValue('button_style').trim().toLowerCase();
        const category = interaction.guild.channels.cache.get(categoryId);
        if (!category || category.type !== ChannelType.GuildCategory) return interaction.reply({ content: '❌ Invalid Category ID. Please use the ID of a Category channel.', flags: MessageFlags.Ephemeral });
        const allowedStyles = ['primary', 'success', 'danger', 'secondary'];
        panel.buttons.push({
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name,
          categoryId,
          emoji,
          style: allowedStyles.includes(style) ? style : 'primary'
        });
        saveDB();
        return interaction.reply({ content: '✅ Ticket button added.', flags: MessageFlags.Ephemeral });
      }
    }
  } catch (error) {
    console.error('Interaction error:', error);
    try {
      if (interaction.replied || interaction.deferred) await interaction.followUp({ content: '❌ Something went wrong.', flags: MessageFlags.Ephemeral });
      else await interaction.reply({ content: '❌ Something went wrong.', flags: MessageFlags.Ephemeral });
    } catch {}
  }
});

// =====================================================
// VOUCH VERIFICATION & REMINDERS
// =====================================================

async function checkVouchMessage(message) {
  if (!message.guild || message.author.bot) return;
  const s = settings(message.guild.id);
  if (!s.vouchChannel || message.channel.id !== s.vouchChannel) return;
  const content = message.content.trim();
  const pending = Object.values(db.vouches).filter(v => v.guildId === message.guild.id && v.vouchChannelId === message.channel.id && v.status === 'pending');
  if (!pending.length) return;

  for (const vouch of pending) {
    if (message.author.id !== vouch.recipientId) continue;
    const amount = formatAmount(vouch.amount);
    const configuredUser = s.vouchUserId ? `<@${s.vouchUserId}>` : '';
    const configuredUserId = s.vouchUserId || '';
    const normalized = content.toLowerCase().replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
    const validExact = [
      `legit got $${amount} from ${configuredUser}`.toLowerCase(),
      `legit got $${amount} from <@${configuredUserId}>`.toLowerCase(),
      `legit got ${amount} from ${configuredUser}`.toLowerCase()
    ].includes(normalized);
    const amountRegex = new RegExp(`\\$?${escapeRegex(amount)}`);
    const flexibleValid = normalized.includes('legit got') && normalized.includes(' from ') && amountRegex.test(normalized) &&
      configuredUserId && (content.includes(`<@${configuredUserId}>`) || content.includes(`<@!${configuredUserId}>`));
    if (!validExact && !flexibleValid) continue;

    vouch.status = 'verified';
    vouch.verifiedAt = Date.now();
    vouch.vouchMessageId = message.id;
    vouch.vouchAuthorId = message.author.id;
    saveDB();
    try { await message.react('<a:tick:1450103435897602152>'); } catch {}

    const ticket = getTicket(vouch.ticketChannelId);
    const ticketChannel = ticket ? message.guild.channels.cache.get(vouch.ticketChannelId) : null;
    if (ticketChannel) {
      await ticketChannel.send({
        embeds: [makeEmbed(message.guild, 'thankyou', { owner: ticket.ownerId, ownerAvatar: ticket.ownerAvatar, amount, user: s.vouchUserId, ticketId: ticket.ticketId })]
      }).catch(error => console.error('Thank you embed error:', error));

      setTimeout(async () => {
        if (!getTicket(ticketChannel.id)) return;
        await deleteTicket(ticketChannel, 'Vouch verified - automatic deletion');
      }, 5 * 60 * 1000);
    }
  }
}

function escapeRegex(string) {
  return String(string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function checkVouchReminders() {
  const now = Date.now();
  for (const vouch of Object.values(db.vouches)) {
    if (vouch.status !== 'pending' || !vouch.reminderAt || now < vouch.reminderAt || vouch.reminderSent) continue;
    const guild = client.guilds.cache.get(vouch.guildId);
    const channel = guild?.channels.cache.get(vouch.ticketChannelId);
    if (!guild || !channel) continue;
    try {
      await channel.send({
        content: `<@${vouch.recipientId}>`,
        embeds: [makeEmbed(guild, 'reminder', { owner: vouch.recipientId, vouchChannel: `<#${vouch.vouchChannelId}>`, amount: formatAmount(vouch.amount) })]
      });
      vouch.reminderSent = true;
      vouch.reminderSentAt = Date.now();
      saveDB();
    } catch (error) {
      console.error('Reminder error:', error);
    }
  }
}

setInterval(() => { checkVouchReminders().catch(err => console.error('Reminder loop error:', err)); }, 60 * 1000);

setInterval(() => {
  const cutoff = Date.now() - (30 * 24 * 60 * 60 * 1000);
  let changed = false;
  for (const [id, vouch] of Object.entries(db.vouches)) {
    if (vouch.createdAt && vouch.createdAt < cutoff) { delete db.vouches[id]; changed = true; }
  }
  if (changed) saveDB();
}, 6 * 60 * 60 * 1000);

client.once('ready', () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
  client.user.setPresence({ activities: [{ name: 'Advanced Tickets', type: 3 }], status: 'online' });
});

client.on('error', error => console.error('Discord client error:', error));
process.on('unhandledRejection', error => console.error('Unhandled rejection:', error));
process.on('uncaughtException', error => console.error('Uncaught exception:', error));

const TOKEN = process.env.DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN || process.env.TOKEN;
if (!TOKEN) {
  console.error('❌ Discord bot token not found in .env');
  process.exit(1);
}
client.login(TOKEN);

// =====================================================
// EXTRA ADMIN COMMANDS
// =====================================================

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild || !message.content.startsWith('.')) return;
  const args = message.content.slice(1).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  if (command === 'vsetting') {
    if (!isAdmin(message.member)) return message.reply('❌ Administrator permission required.');
    const s = settings(message.guild.id);
    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle('💸 Vouch System Settings')
      .setDescription('Current vouch configuration for this server.')
      .addFields(
        { name: '💬 Vouch Channel', value: s.vouchChannel ? `<#${s.vouchChannel}>` : '❌ Not configured', inline: true },
        { name: '👤 Vouch User', value: s.vouchUserId ? `<@${s.vouchUserId}>` : '❌ Not configured', inline: true },
        { name: '⏰ Reminder', value: `${s.reminderHours} hours`, inline: true },
        { name: '📄 Transcript', value: s.transcriptChannel ? `<#${s.transcriptChannel}>` : '❌ Not configured', inline: true }
      )
      .setFooter({ text: `${message.guild.name} • Vouch System` });
    return message.reply({ embeds: [embed] });
  }

  if (command === 'vreset') {
    if (!isAdmin(message.member)) return message.reply('❌ Administrator permission required.');
    let count = 0;
    for (const vouch of Object.values(db.vouches)) {
      if (vouch.guildId === message.guild.id) { vouch.status = 'cancelled'; count++; }
    }
    saveDB();
    return message.reply(`♻️ Cancelled **${count}** pending vouch request(s).`);
  }
});

setInterval(() => { try { saveDB(); } catch (error) { console.error('Auto-save error:', error); } }, 5 * 60 * 1000);
process.on('SIGINT', () => { try { saveDB(); } catch {} client.destroy(); process.exit(0); });
process.on('SIGTERM', () => { try { saveDB(); } catch {} client.destroy(); process.exit(0); });
