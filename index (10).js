require("dotenv").config();

// --- DUMMY HTTP SERVER FOR RENDER PORT BINDING ---
const http = require("http");
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Bot is running!");
}).listen(PORT, () => {
  console.log(`Dummy HTTP server is listening on port ${PORT}`);
});

const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ChannelSelectMenuBuilder,
  ChannelType,
  AttachmentBuilder,
  SlashCommandBuilder,
  REST,
  Routes,
  PermissionFlagsBits,
  Collection,
} = require("discord.js");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const sharp = require("sharp");

const token = process.env.DISCORD_TOKEN;
if (!token) {
  throw new Error("DISCORD_TOKEN is required.");
}

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const MAX_TIMEOUT_MS = 2_147_000_000;
const timers = new Map();
const pendingTournaments = new Map();
const pendingWithRole = new Map();
const pendingConfigured = new Map();
const pendingCodeAdditions = new Map();
const inviteCache = new Map(); // guildId -> Collection(code -> uses)

const ID = {
  SETUP_BUTTON: "poker_setup_button",
  SETUP_MODAL: "poker_setup_modal",
  ROLE_SELECT: "poker_role_select:",
  CAPACITY_BUTTON: "poker_capacity_button:",
  CAPACITY_MODAL: "poker_capacity_modal:",
  CODES_MODULE1_BUTTON: "poker_codes_m1_button:",
  CODES_MODULE2_BUTTON: "poker_codes_m2_button:",
  CODES_MODULE1_MODAL: "poker_codes_m1_modal:",
  CODES_MODULE2_MODAL: "poker_codes_m2_modal:",
  ADD_CODES_MODULE1_BUTTON: "poker_add_codes_m1_button:",
  ADD_CODES_MODULE2_BUTTON: "poker_add_codes_m2_button:",
  ADD_CODES_MODULE1_MODAL: "poker_add_codes_m1_modal:",
  ADD_CODES_MODULE2_MODAL: "poker_add_codes_m2_modal:",
  CREATE_BUTTON: "poker_create_button:",
  REGISTER_BUTTON: "poker_register_button:",
  REGISTER_MODAL: "poker_register_modal:",
  PANEL_PREV: "poker_panel_prev:",
  PANEL_NEXT: "poker_panel_next:",
  PANEL_REFRESH: "poker_panel_refresh:",
  HELP_MENU: "poker_help_menu",

  // Event & Invite Tracker IDs
  EVENT_PERSONAL_LINK: "event_personal_link",
  EVENT_MY_STATS: "event_my_stats",
  EVENT_ADD_PRIZE_BTN: "event_add_prize_btn",
  EVENT_ADD_PRIZE_MODAL: "event_add_prize_modal",
  INVITE_RESET_USER_BTN: "invite_reset_user_btn",
  INVITE_RESET_ALL_BTN: "invite_reset_all_btn",
  INVITE_RESET_USER_MODAL: "invite_reset_user_modal",

  // Settings IDs
  SETTINGS_WITHDRAW_CHANNEL: "settings_withdraw_channel",
  SETTINGS_VOUCH_CHANNEL: "settings_vouch_channel",

  // Wallet & Withdrawal IDs
  WALLET_EDIT_BTN: "wallet_edit_btn",
  WALLET_EDIT_MODAL: "wallet_edit_modal",
  WALLET_WITHDRAW_BTN: "wallet_withdraw_btn",
  WALLET_WITHDRAW_MODAL: "wallet_withdraw_modal",
  WITHDRAW_DONE_PREFIX: "withdraw_done:",
  WITHDRAW_REJECT_PREFIX: "withdraw_reject:",
};

function emptyData() {
  return {
    version: 2,
    tournaments: [],
    registrations: [],
    invites: {}, // guildId -> { userId -> { invites, regular, left, rejoins, linkCode, claimedTiers, invitedUsers: [{ userId, username, status, joinedAt, leftAt }] } }
    event: null, // { id, guildId, channelId, messageId, title, description, rules, prizes: [{ invitesRequired, amount }], createdAt }
    wallets: {}, // userId -> { stakeUsername, usdt, ltc, sol, balance, totalRewards, transactions: [...] }
    withdrawals: {}, // withdrawalId -> { id, guildId, userId, amount, stakeUsername, usdt, ltc, sol, status, createdAt, completedAt, completedBy }
    settings: {}, // guildId -> { withdrawalChannelId, vouchChannelId }
  };
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return emptyData();
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const base = emptyData();
    return {
      version: 2,
      tournaments: Array.isArray(parsed.tournaments) ? parsed.tournaments : [],
      registrations: Array.isArray(parsed.registrations) ? parsed.registrations : [],
      invites: parsed.invites && typeof parsed.invites === "object" ? parsed.invites : base.invites,
      event: parsed.event || null,
      wallets: parsed.wallets && typeof parsed.wallets === "object" ? parsed.wallets : base.wallets,
      withdrawals: parsed.withdrawals && typeof parsed.withdrawals === "object" ? parsed.withdrawals : base.withdrawals,
      settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : base.settings,
    };
  } catch (error) {
    console.error("Could not read data.json:", error);
    throw error;
  }
}

function saveData(data) {
  const directory = path.dirname(DATA_FILE);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporaryFile, JSON.stringify(data, null, 2));
  fs.renameSync(temporaryFile, DATA_FILE);
}

const data = loadData();

// ============================================================================
// WALLET, REWARDS & WITHDRAWAL HELPERS
// ============================================================================

function getGuildSettings(guildId) {
  if (!data.settings[guildId]) {
    data.settings[guildId] = {
      withdrawalChannelId: null,
      vouchChannelId: null,
    };
    saveData(data);
  }
  return data.settings[guildId];
}

function getWallet(userId) {
  if (!data.wallets[userId]) {
    data.wallets[userId] = {
      stakeUsername: null,
      usdt: null,
      ltc: null,
      sol: null,
      balance: 0,
      totalRewards: 0,
      transactions: [],
    };
    saveData(data);
  }
  if (!Array.isArray(data.wallets[userId].transactions)) {
    data.wallets[userId].transactions = [];
  }
  return data.wallets[userId];
}

function addTransaction(wallet, tx) {
  wallet.transactions.unshift({
    id: crypto.randomUUID().slice(0, 8),
    createdAt: new Date().toISOString(),
    ...tx,
  });
  if (wallet.transactions.length > 30) {
    wallet.transactions = wallet.transactions.slice(0, 30);
  }
}

function creditUserReward(userId, amount, reason = "Invite Event Prize") {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) return null;
  const wallet = getWallet(userId);
  wallet.balance = Number((Number(wallet.balance || 0) + numericAmount).toFixed(2));
  wallet.totalRewards = Number((Number(wallet.totalRewards || 0) + numericAmount).toFixed(2));
  addTransaction(wallet, {
    type: "REWARD",
    amount: numericAmount,
    status: "Credited",
    note: reason,
  });
  saveData(data);
  return wallet;
}

// ============================================================================
// INVITE TRACKER (FALCON STYLE) & EVENT HELPERS
// ============================================================================

function getInviteRecord(guildId, userId) {
  if (!data.invites[guildId]) data.invites[guildId] = {};
  if (!data.invites[guildId][userId]) {
    data.invites[guildId][userId] = {
      invites: 0,
      regular: 0,
      left: 0,
      rejoins: 0,
      linkCode: null,
      claimedTiers: [],
      invitedUsers: [],
    };
  }
  const rec = data.invites[guildId][userId];
  if (!Array.isArray(rec.invitedUsers)) rec.invitedUsers = [];
  if (!Array.isArray(rec.claimedTiers)) rec.claimedTiers = [];
  return rec;
}

async function cacheGuildInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    const map = new Collection();
    for (const inv of invites.values()) {
      map.set(inv.code, inv.uses || 0);
    }
    inviteCache.set(guild.id, map);
  } catch (err) {
    console.warn(`Could not cache invites for guild ${guild.id}:`, err.message);
  }
}

function parsePrizeTiers(rawText) {
  const tiers = [];
  const lines = String(rawText || "").split(/\r?\n|,/);
  for (const line of lines) {
    const match = line.match(/(\d+)\s*(?:invites?|inv)?\s*(?:=|:|-|->)?\s*\$?\s*(\d+(?:\.\d+)?)/i);
    if (match) {
      const invitesRequired = Number.parseInt(match[1], 10);
      const amount = Number.parseFloat(match[2]);
      if (invitesRequired > 0 && amount > 0) {
        tiers.push({ invitesRequired, amount });
      }
    }
  }
  return tiers.sort((a, b) => a.invitesRequired - b.invitesRequired);
}

function formatPrizeTiers(prizes) {
  if (!Array.isArray(prizes) || prizes.length === 0) return "No prize tiers configured yet.";
  return prizes
    .map((p) => `• **${p.invitesRequired} Invites** → **$${Number(p.amount).toFixed(2)}** Wallet Credit`)
    .join("\n");
}

function checkAndAwardInvitePrizes(guildId, userId) {
  const event = data.event;
  if (!event || event.guildId !== guildId || !Array.isArray(event.prizes) || event.prizes.length === 0) {
    return [];
  }
  const rec = getInviteRecord(guildId, userId);
  const awarded = [];

  for (const tier of event.prizes) {
    if (rec.invites >= tier.invitesRequired && !rec.claimedTiers.includes(tier.invitesRequired)) {
      rec.claimedTiers.push(tier.invitesRequired);
      creditUserReward(
        userId,
        tier.amount,
        `Event "${event.title}" — ${tier.invitesRequired} Invites Milestone`
      );
      awarded.push(tier);
    }
  }
  if (awarded.length > 0) {
    saveData(data);
  }
  return awarded;
}

function buildEventEmbed(event) {
  return new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle(`🎉 ${event.title}`)
    .setDescription(event.description || "Invite friends using your personal link to earn wallet rewards!")
    .addFields(
      {
        name: "📜 Rules",
        value: event.rules ? `\`\`\`${event.rules}\`\`\`` : "`No special rules set.`",
        inline: false,
      },
      {
        name: "🏆 Invite Prize Structure (Auto Wallet Credit)",
        value: formatPrizeTiers(event.prizes),
        inline: false,
      },
      {
        name: "🔗 How It Works",
        value:
          "1. Click **Get Personal Link** below to get your unique invite link.\n" +
          "2. Share your link with friends.\n" +
          "3. Reaching invite milestones automatically adds money to your **Bot Wallet**!",
        inline: false,
      }
    )
    .setFooter({ text: `Event ID: ${event.id} • Invite & Wallet Rewards System` })
    .setTimestamp();
}

function buildEventComponents(eventId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ID.EVENT_PERSONAL_LINK}:${eventId}`)
        .setLabel("Get Personal Link")
        .setEmoji("🔗")
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`${ID.EVENT_MY_STATS}:${eventId}`)
        .setLabel("My Invites & Rewards")
        .setEmoji("📊")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`${ID.EVENT_ADD_PRIZE_BTN}:${eventId}`)
        .setLabel("Add Prize")
        .setEmoji("🎁")
        .setStyle(ButtonStyle.Secondary)
    ),
  ];
}

async function refreshEventAnnouncement(client, event) {
  if (!event || !event.channelId || !event.messageId) return;
  try {
    const channel = await client.channels.fetch(event.channelId);
    if (!channel || !channel.isTextBased()) return;
    const msg = await channel.messages.fetch(event.messageId);
    await msg.edit({
      embeds: [buildEventEmbed(event)],
      components: buildEventComponents(event.id),
    });
  } catch (err) {
    console.warn("Could not refresh event announcement:", err.message);
  }
}

async function getOrCreatePersonalInvite(member, client) {
  const guild = member.guild;
  const rec = getInviteRecord(guild.id, member.id);

  if (rec.linkCode) {
    try {
      const existingInvites = await guild.invites.fetch();
      const found = existingInvites.find((inv) => inv.code === rec.linkCode);
      if (found) {
        return found.url;
      }
    } catch (_) {}
  }

  const targetChannel =
    guild.systemChannel ||
    guild.channels.cache.find(
      (ch) => ch.isTextBased() && ch.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.CreateInstantInvite)
    );

  if (!targetChannel) {
    throw new Error("Bot does not have permission to create an invite in any channel.");
  }

  const invite = await targetChannel.createInvite({
    maxAge: 0,
    maxUses: 0,
    unique: true,
    reason: `Personal event invite link for ${member.user.tag}`,
  });

  rec.linkCode = invite.code;
  saveData(data);

  const currentCache = inviteCache.get(guild.id) || new Collection();
  currentCache.set(invite.code, invite.uses || 0);
  inviteCache.set(guild.id, currentCache);

  return invite.url;
}

function buildWalletEmbed(user) {
  const wallet = getWallet(user.id);
  const lastTx = wallet.transactions[0];
  const lastTxText = lastTx
    ? `\`[${lastTx.type}]\` **$${Number(lastTx.amount).toFixed(2)}** — ${lastTx.note || lastTx.status}`
    : "`No transactions yet`";

  return new EmbedBuilder()
    .setColor(0x6366f1)
    .setTitle(`💼 ${user.username}'s Wallet`)
    .setDescription("Manage your payout addresses, check balance, and submit withdrawal requests.")
    .addFields(
      { name: "💰 Current Balance", value: `**$${Number(wallet.balance || 0).toFixed(2)}**`, inline: true },
      { name: "🎁 Total Rewards Earned", value: `**$${Number(wallet.totalRewards || 0).toFixed(2)}**`, inline: true },
      { name: "🎮 Stake Username", value: wallet.stakeUsername ? `\`${wallet.stakeUsername}\`` : "`Not Set`", inline: true },
      { name: "🪙 USDT Address", value: wallet.usdt ? `\`${wallet.usdt}\`` : "`Not Set`", inline: false },
      { name: "🥈 LTC Address", value: wallet.ltc ? `\`${wallet.ltc}\`` : "`Not Set`", inline: true },
      { name: "⚡ SOL Address", value: wallet.sol ? `\`${wallet.sol}\`` : "`Not Set`", inline: true },
      { name: "🕒 Last Transaction", value: lastTxText, inline: false }
    )
    .setTimestamp();
}

function buildWalletComponents() {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(ID.WALLET_EDIT_BTN)
        .setLabel("Save / Edit Wallet")
        .setEmoji("✏️")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(ID.WALLET_WITHDRAW_BTN)
        .setLabel("Withdraw")
        .setEmoji("💸")
        .setStyle(ButtonStyle.Success)
    ),
  ];
}

function buildSettingsEmbed(guild) {
  const settings = getGuildSettings(guild.id);
  const wChannel = settings.withdrawalChannelId ? `<#${settings.withdrawalChannelId}>` : "`Not Set`";
  const vChannel = settings.vouchChannelId ? `<#${settings.vouchChannelId}>` : "`Not Set`";

  return new EmbedBuilder()
    .setColor(0x3b82f6)
    .setTitle("⚙️ Bot & Withdrawal Settings")
    .setDescription("Select the **Withdrawal Request Channel** and **Vouch Channel** from the dropdowns below.")
    .addFields(
      { name: "💸 Withdrawal Channel", value: wChannel, inline: true },
      { name: "🌟 Vouch Channel", value: vChannel, inline: true }
    )
    .setTimestamp();
}

function buildSettingsComponents(guild) {
  const withdrawSelect = new ChannelSelectMenuBuilder()
    .setCustomId(ID.SETTINGS_WITHDRAW_CHANNEL)
    .setPlaceholder("Select Withdrawal Request Channel...")
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  const vouchSelect = new ChannelSelectMenuBuilder()
    .setCustomId(ID.SETTINGS_VOUCH_CHANNEL)
    .setPlaceholder("Select Vouch Channel...")
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  return [
    new ActionRowBuilder().addComponents(withdrawSelect),
    new ActionRowBuilder().addComponents(vouchSelect),
  ];
}

// ============================================================================
// EXISTING POKER TOURNAMENT HELPERS
// ============================================================================

function normalizeUrl(raw) {
  const value = raw.trim();
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function parseDuration(raw) {
  const input = raw.trim().toLowerCase();
  if (!input) return null;

  const tokenPattern = /(\d+(?:\.\d+)?)\s*(d|h|m|s)\b/gi;
  let totalMs = 0;
  let match;

  while ((match = tokenPattern.exec(input)) !== null) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    const multiplier =
      unit === "d"
        ? 24 * 60 * 60 * 1000
        : unit === "h"
          ? 60 * 60 * 1000
          : unit === "m"
            ? 60 * 1000
            : 1000;
    totalMs += amount * multiplier;
  }

  const remainder = input.replace(tokenPattern, "").replace(/[\s,]+/g, "");
  if (remainder || !Number.isFinite(totalMs) || totalMs < 60_000) return null;
  return totalMs;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function discordTimestamp(date, style = "F") {
  return `<t:${Math.floor(new Date(date).getTime() / 1000)}:${style}>`;
}

function buildTournamentEmbed(tournament) {
  const roleText = tournament.requiredRoleId
    ? `<@&${tournament.requiredRoleId}>`
    : "Open to Everyone";
  const closed = tournament.status !== "active";
  const endText = tournament.endsAt
    ? `${discordTimestamp(tournament.endsAt, "F")} (${discordTimestamp(tournament.endsAt, "R")})`
    : "Not set";

  return new EmbedBuilder()
    .setColor(closed ? 0x747f8d : 0x5865f2)
    .setTitle(`🃏  ${tournament.pokerName}`)
    .setDescription(
      closed
        ? "**Registration is closed. This tournament has ended.**"
        : "**A new Poker.now tournament has been announced!**\nClick **Register** below to join. Fill in your Poker username to secure your spot."
    )
    .addFields(
      { name: "<:rules:1456926146456195278>   Rules", value: `\`\`\`${tournament.rules}\`\`\``, inline: false },
      { name: "<a:Gift:1456927010264715268>   Prizes", value: `\`\`\`${tournament.prizes}\`\`\``, inline: false },
      { name: "<a:arrowNeon:1456927008167825543>   Registration closes", value: endText, inline: false },
      { name: "<a:arrowNeon:1456927008167825543>   Required Role", value: roleText, inline: true },
      { name: "<:GradientProfile:1430783792024522763>   Host", value: `<@${tournament.hostId}>`, inline: false }
    )
    .setImage("attachment://banner.png")
    .setFooter({
      text: `Tournament ID: ${tournament.id}  •  Good luck at the tables!`,
    })
    .setTimestamp();
}

function buildRegistrationButton(tournament) {
  const hasLimit = Number(tournament.maxEntries) > 0;
  const isFull = hasLimit && tournament.registeredCount >= tournament.maxEntries;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${ID.REGISTER_BUTTON}${tournament.id}`)
      .setLabel(
        hasLimit
          ? `Register  (${tournament.registeredCount}/${tournament.maxEntries})`
          : `Register  (${tournament.registeredCount})`
      )
      .setEmoji("✅")
      .setStyle(ButtonStyle.Success)
      .setDisabled(isFull)
  );
}

async function generateTournamentBanner(name) {
  const safeName = escapeXml(name);
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="1200" height="360">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#071b12"/>
          <stop offset="100%" stop-color="#2d6a4f"/>
        </linearGradient>
      </defs>
      <rect width="1200" height="360" fill="url(#bg)"/>
      <rect x="18" y="18" width="1164" height="324" rx="22" fill="none" stroke="#ffd700" stroke-width="3" opacity=".75"/>
      <text x="600" y="105" text-anchor="middle" font-family="Georgia, serif" font-size="32" fill="#ffd700">♠  POKER.NOW TOURNAMENT  ♣</text>
      <text x="600" y="205" text-anchor="middle" font-family="Arial, sans-serif" font-size="46" font-weight="bold" fill="#ffffff">${safeName}</text>
      <text x="600" y="270" text-anchor="middle" font-family="Arial, sans-serif" font-size="20" fill="#d9f2e3">Register now • Good luck at the tables</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function generatePlayersImage(tournament, players, requestedPage = 0) {
  const width = 1100;
  const padding = 40;
  const headerHeight = 150;
  const rowHeight = 52;
  const footerHeight = 54;
  const pageSize = 50;
  const pageCount = Math.max(1, Math.ceil(players.length / pageSize));
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const pageStart = page * pageSize;
  const pagePlayers = players.slice(pageStart, pageStart + pageSize);
  const tableHeight = Math.max(pagePlayers.length, 1) * rowHeight;
  const height = padding + headerHeight + 44 + tableHeight + footerHeight + padding;
  const tableTop = padding + headerHeight + 44;
  const tableWidth = width - padding * 2;

  const discordX = padding + 90;
  const pokerX = padding + 700;
  let rows = "";

  if (pagePlayers.length === 0) {
    rows = `
      <rect x="${padding}" y="${tableTop}" width="${tableWidth}" height="${rowHeight}" fill="#1b4332"/>
      <text x="${width / 2}" y="${tableTop + 33}" text-anchor="middle" font-family="Arial" font-size="18" fill="#cbd5e0">No players registered yet.</text>
    `;
  } else {
    rows = pagePlayers.map((player, index) => {
      const y = tableTop + index * rowHeight;
      const fill = index % 2 === 0 ? "#1b4332" : "#163a2b";
      return `
        <rect x="${padding}" y="${y}" width="${tableWidth}" height="${rowHeight}" fill="${fill}"/>
        <line x1="${padding}" y1="${y + rowHeight}" x2="${width - padding}" y2="${y + rowHeight}" stroke="#2a5c42"/>
        <text x="${padding + 24}" y="${y + 34}" font-family="monospace" font-size="17" fill="#b8860b">${String(pageStart + index + 1).padStart(2, "0")}</text>
        <text x="${discordX}" y="${y + 32}" font-family="Arial" font-size="17" fill="#ffffff">${escapeXml(`${player.discordDisplayName}  @${player.discordUsername}`)}</text>
        <text x="${pokerX}" y="${y + 32}" font-family="monospace" font-size="17" font-weight="bold" fill="#ffd700">${escapeXml(player.pokerName)}</text>
      `;
    }).join("");
  }

  const now = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <defs>
        <linearGradient id="panelBg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#132a1e"/>
          <stop offset="100%" stop-color="#0a1f15"/>
        </linearGradient>
      </defs>
      <rect width="${width}" height="${height}" rx="18" fill="url(#panelBg)"/>
      <rect x="2" y="2" width="${width - 4}" height="${height - 4}" rx="17" fill="none" stroke="#ffd700" stroke-width="2" opacity=".7"/>
      <text x="${width / 2}" y="${padding + 45}" text-anchor="middle" font-family="Georgia, serif" font-size="31" font-weight="bold" fill="#ffd700">🏆  ${escapeXml(tournament.pokerName)}</text>
      <text x="${width / 2}" y="${padding + 84}" text-anchor="middle" font-family="Arial" font-size="16" fill="#cbd5e0">Host: ${escapeXml(tournament.hostName)}  •  ${players.length} Players  •  Page ${page + 1}/${pageCount}</text>
      <line x1="${padding}" y1="${padding + 112}" x2="${width - padding}" y2="${padding + 112}" stroke="#ffd700" opacity=".7"/>
      <rect x="${padding}" y="${padding + 126}" width="${tableWidth}" height="44" rx="5" fill="#2d6a4f"/>
      <text x="${padding + 24}" y="${padding + 155}" font-family="Arial" font-size="15" font-weight="bold" fill="#ffd700">#</text>
      <text x="${discordX}" y="${padding + 155}" font-family="Arial" font-size="15" font-weight="bold" fill="#ffd700">DISCORD</text>
      <text x="${pokerX}" y="${padding + 155}" font-family="Arial" font-size="15" font-weight="bold" fill="#ffd700">POKER NAME</text>
      ${rows}
      <rect x="${padding}" y="${tableTop}" width="${tableWidth}" height="${tableHeight}" fill="none" stroke="#ffd700" opacity=".35"/>
      <text x="${width / 2}" y="${height - padding - 12}" text-anchor="middle" font-family="Arial" font-size="13" fill="#cbd5e0">Updated: ${escapeXml(now)}  •  Cwallet Poker Bot</text>
    </svg>
  `;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function playersFor(tournamentId) {
  return data.registrations
    .filter((registration) => registration.tournamentId === tournamentId)
    .sort((a, b) => new Date(a.registeredAt) - new Date(b.registeredAt));
}

async function updateAnnouncement(client, tournament, components) {
  if (!tournament.channelId || !tournament.messageId) return;
  try {
    const channel = await client.channels.fetch(tournament.channelId);
    if (!channel || !channel.isTextBased()) return;
    const message = await channel.messages.fetch(tournament.messageId);
    await message.edit({
      embeds: [buildTournamentEmbed(tournament)],
      components,
    });
  } catch (error) {
    console.warn(`Could not update announcement ${tournament.id}:`, error.message);
  }
}

async function expireTournament(client, tournament) {
  if (tournament.status !== "active") return;
  tournament.status = "completed";
  saveData(data);
  timers.delete(tournament.id);
  await updateAnnouncement(client, tournament, []);
}

function scheduleExpiry(client, tournament) {
  if (!tournament.endsAt || tournament.status !== "active") return;

  const oldTimer = timers.get(tournament.id);
  if (oldTimer) clearTimeout(oldTimer);

  const remaining = new Date(tournament.endsAt).getTime() - Date.now();
  const wait = Math.max(0, Math.min(remaining, MAX_TIMEOUT_MS));
  const timer = setTimeout(() => {
    if (remaining > MAX_TIMEOUT_MS) {
      scheduleExpiry(client, tournament);
    } else {
      expireTournament(client, tournament).catch((error) =>
        console.error(`Could not expire tournament ${tournament.id}:`, error)
      );
    }
  }, wait);
  timer.unref?.();
  timers.set(tournament.id, timer);
}

function setupModal() {
  const modal = new ModalBuilder()
    .setCustomId(ID.SETUP_MODAL)
    .setTitle("🃏 Create Poker Tournament");

  const input = (id, label, style, placeholder, maxLength) =>
    new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setStyle(style)
      .setPlaceholder(placeholder)
      .setRequired(true)
      .setMaxLength(maxLength);

  modal.addComponents(
    new ActionRowBuilder().addComponents(input("t_name", "Tournament Name", TextInputStyle.Short, "Sunday Showdown Pro", 80)),
    new ActionRowBuilder().addComponents(input("t_link", "Poker.now Link", TextInputStyle.Short, "poker.now/g/abc123", 200)),
    new ActionRowBuilder().addComponents(input("t_rules", "Tournament Rules", TextInputStyle.Paragraph, "1. No multi-account\n2. Starting chips: 10,000", 1000)),
    new ActionRowBuilder().addComponents(input("t_prizes", "Prize Structure", TextInputStyle.Paragraph, "1st: 500$\n2nd: 300$", 500)),
    new ActionRowBuilder().addComponents(input("t_duration", "Registration Duration", TextInputStyle.Short, "2h 10m, 1d, 5h 30m", 40))
  );
  return modal;
}

async function handleSetupModal(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const rawDuration = interaction.fields.getTextInputValue("t_duration");
  const durationMs = parseDuration(rawDuration);
  if (!durationMs) {
    await interaction.editReply("❌ Invalid duration. Use `2h 10m`, `1d`, `5h`, or `30m`.");
    return;
  }

  const pendingId = crypto.randomUUID();
  pendingTournaments.set(pendingId, {
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    hostId: interaction.user.id,
    name: interaction.fields.getTextInputValue("t_name").trim(),
    pokerLink: normalizeUrl(interaction.fields.getTextInputValue("t_link")),
    rules: interaction.fields.getTextInputValue("t_rules").trim(),
    prizes: interaction.fields.getTextInputValue("t_prizes").trim(),
    durationMs,
  });

  const roles = [...(await interaction.guild.roles.fetch()).values()]
    .filter((role) => !role.managed && role.name !== "@everyone")
    .sort((a, b) => b.position - a.position)
    .slice(0, 24);
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${ID.ROLE_SELECT}${pendingId}`)
    .setPlaceholder("Pick a required role…")
    .addOptions([
      new StringSelectMenuOptionBuilder()
        .setLabel("Open to Everyone")
        .setValue("none")
        .setDescription("No role restriction"),
      ...roles.map((role) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(role.name)
          .setValue(role.id)
          .setDescription(`Required role: ${role.name}`)
      ),
    ]);

  await interaction.editReply({
    content: "**Step 2 — Choose the required role:**",
    components: [new ActionRowBuilder().addComponents(menu)],
  });
}

async function handleRoleSelect(interaction, pendingId) {
  await interaction.deferUpdate();
  const pending = pendingTournaments.get(pendingId);
  pendingTournaments.delete(pendingId);

  if (!pending || !interaction.guild) {
    await interaction.editReply({ content: "❌ Session expired. Run `!poker` again.", components: [] });
    return;
  }

  pendingWithRole.set(pendingId, {
    ...pending,
    requiredRoleId: interaction.values[0] === "none" ? null : interaction.values[0],
  });

  await interaction.editReply({
    content:
      `Role selected: ${interaction.values[0] === "none" ? "Open to Everyone" : `<@&${interaction.values[0]}>`}\n\n` +
      "**Step 3 — Set the maximum number of entries:**",
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.CAPACITY_BUTTON}${pendingId}`)
          .setLabel("Set Maximum Entries")
          .setEmoji("👥")
          .setStyle(ButtonStyle.Primary)
      ),
    ],
  });
}

async function handleCapacityButton(interaction, pendingId) {
  const modal = new ModalBuilder()
    .setCustomId(`${ID.CAPACITY_MODAL}${pendingId}`)
    .setTitle("Set Maximum Entries");
  const entriesInput = new TextInputBuilder()
    .setCustomId("max_entries")
    .setLabel("Maximum entries")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("e.g. 50, 300, 1000")
    .setRequired(true)
    .setMaxLength(7);
  modal.addComponents(new ActionRowBuilder().addComponents(entriesInput));
  await interaction.showModal(modal);
}

async function handleCapacityModal(interaction, pendingId) {
  await interaction.deferReply({ ephemeral: true });
  const pending = pendingWithRole.get(pendingId);
  const maxEntries = Number(interaction.fields.getTextInputValue("max_entries").trim());

  if (!pending || !interaction.guild) {
    await interaction.editReply("❌ Session expired. Run `!poker` again.");
    return;
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 1_000_000) {
    await interaction.editReply(
      "❌ Invalid entry limit. Enter a whole number between 1 and 1,000,000."
    );
    return;
  }

  pendingWithRole.delete(pendingId);
  pendingConfigured.set(pendingId, {
    ...pending,
    maxEntries,
    codes: [],
    codeModules: [[], []],
  });
  await interaction.editReply({
    content:
      `Maximum entries: **${maxEntries}**\n\n` +
      "**Step 4 — Optional:** Add codes, or create the tournament now.",
    components: buildFinalSetupComponents(pendingId),
  });
}

function buildFinalSetupComponents(pendingId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ID.CODES_MODULE1_BUTTON}${pendingId}`)
        .setLabel("Codes Module 1")
        .setEmoji("🔐")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${ID.CODES_MODULE2_BUTTON}${pendingId}`)
        .setLabel("Codes Module 2")
        .setEmoji("🔐")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${ID.CREATE_BUTTON}${pendingId}`)
        .setLabel("Create Tournament")
        .setEmoji("✅")
        .setStyle(ButtonStyle.Success)
    ),
  ];
}

async function handleCodesButton(interaction, pendingId, moduleIndex) {
  const modal = new ModalBuilder()
    .setCustomId(
      `${moduleIndex === 0 ? ID.CODES_MODULE1_MODAL : ID.CODES_MODULE2_MODAL}${pendingId}`
    )
    .setTitle(`Add Codes Module ${moduleIndex + 1}`);
  const codesInput = new TextInputBuilder()
    .setCustomId("code_list")
    .setLabel("One code per line (max 4000 characters)")
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder("CODE-001\nCODE-002\nCODE-003")
    .setRequired(true)
    .setMaxLength(4000);
  modal.addComponents(new ActionRowBuilder().addComponents(codesInput));
  await interaction.showModal(modal);
}

async function handleCodesModal(interaction, pendingId, moduleIndex) {
  await interaction.deferReply({ ephemeral: true });
  const pending = pendingConfigured.get(pendingId);
  if (!pending) {
    await interaction.editReply("❌ Session expired. Run `!poker` again.");
    return;
  }
  const codes = interaction.fields
    .getTextInputValue("code_list")
    .split(/\r?\n/)
    .map((code) => code.trim())
    .filter(Boolean);
  const otherModuleIndex = moduleIndex === 0 ? 1 : 0;
  const totalCodes = codes.length + pending.codeModules[otherModuleIndex].length;
  if (totalCodes > pending.maxEntries) {
    await interaction.editReply(
      `❌ These modules would contain ${totalCodes} codes, but the tournament limit is ${pending.maxEntries}.`
    );
    return;
  }
  pending.codeModules[moduleIndex] = codes;
  pending.codes = [
    ...pending.codeModules[0],
    ...pending.codeModules[1],
  ];
  await interaction.editReply({
    content:
      `✅ Saved **${codes.length}** codes in Module ${moduleIndex + 1}.\n` +
      `Total ready: **${pending.codes.length}** codes.\n\n` +
      "Codes will be assigned in order: Module 1, then Module 2.",
  });
}

function buildAddCodesComponents(sessionId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${ID.ADD_CODES_MODULE1_BUTTON}${sessionId}`)
        .setLabel("Add Codes — Module 1")
        .setEmoji("🔐")
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`${ID.ADD_CODES_MODULE2_BUTTON}${sessionId}`)
        .setLabel("Add Codes — Module 2")
        .setEmoji("🔐")
        .setStyle(ButtonStyle.Secondary)
    ),
  ];
}

async function handleAddCodesButton(interaction, sessionId, moduleIndex) {
  const session = pendingCodeAdditions.get(sessionId);
  if (
    !session ||
    !interaction.guild ||
    interaction.guild.id !== session.guildId ||
    interaction.user.id !== session.userId
  ) {
    await interaction.reply({
      content: "❌ This code-add session expired or belongs to another user.",
      ephemeral: true,
    });
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId(
      `${moduleIndex === 0 ? ID.ADD_CODES_MODULE1_MODAL : ID.ADD_CODES_MODULE2_MODAL}${sessionId}`
    )
    .setTitle(`Add More Codes — Module ${moduleIndex + 1}`);
  const codesInput = new TextInputBuilder()
    .setCustomId("code_list")
    .setLabel("One code per line (max 4000 characters)")
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder("CODE-401\nCODE-402\nCODE-403")
    .setRequired(true)
    .setMaxLength(4000);
  modal.addComponents(new ActionRowBuilder().addComponents(codesInput));
  await interaction.showModal(modal);
}

async function handleAddCodesModal(interaction, sessionId, moduleIndex) {
  await interaction.deferReply({ ephemeral: true });

  const session = pendingCodeAdditions.get(sessionId);
  if (
    !session ||
    !interaction.guild ||
    interaction.guild.id !== session.guildId ||
    interaction.user.id !== session.userId
  ) {
    await interaction.editReply("❌ This code-add session expired.");
    return;
  }

  const newCodes = interaction.fields
    .getTextInputValue("code_list")
    .split(/\r?\n/)
    .map((code) => code.trim())
    .filter(Boolean);
  if (!newCodes.length) {
    await interaction.editReply("❌ Please provide at least one code.");
    return;
  }

  const tournament = data.tournaments.find(
    (item) =>
      item.id === session.tournamentId &&
      item.guildId === session.guildId &&
      item.status === "active"
  );
  if (!tournament) {
    await interaction.editReply("❌ Tournament not found or registration is closed.");
    pendingCodeAdditions.delete(sessionId);
    return;
  }

  const existingCodes = Array.isArray(tournament.codes) ? tournament.codes : [];
  const totalCodes = existingCodes.length + newCodes.length;
  if (Number(tournament.maxEntries) > 0 && totalCodes > tournament.maxEntries) {
    await interaction.editReply(
      `❌ This would make **${totalCodes}** codes, but the tournament limit is **${tournament.maxEntries}**.`
    );
    return;
  }

  tournament.codes = [...existingCodes, ...newCodes];
  saveData(data);
  await interaction.editReply({
    content:
      `✅ Added **${newCodes.length}** codes from Module ${moduleIndex + 1}.\n` +
      `Total available codes: **${tournament.codes.length}**.\n\n` +
      "These codes were appended after the existing codes and will be assigned in order.",
  });
}

async function handleCreateTournament(interaction, pendingId, client) {
  await interaction.deferUpdate();
  const pending = pendingConfigured.get(pendingId);
  pendingConfigured.delete(pendingId);

  if (!pending || !interaction.guild) {
    await interaction.editReply({ content: "❌ Session expired. Run `!poker` again.", components: [] });
    return;
  }

  const tournament = {
    id: crypto.randomUUID(),
    guildId: pending.guildId,
    channelId: pending.channelId,
    messageId: null,
    hostId: pending.hostId,
    hostName: `<@${pending.hostId}>`,
    pokerName: pending.name,
    pokerLink: pending.pokerLink,
    rules: pending.rules,
    prizes: pending.prizes,
    requiredRoleId: pending.requiredRoleId,
    status: "active",
    registeredCount: 0,
    maxEntries: pending.maxEntries,
    codes: pending.codes,
    endsAt: new Date(Date.now() + pending.durationMs).toISOString(),
    createdAt: new Date().toISOString(),
  };

  const channel = interaction.channel;
  if (!channel || !channel.isTextBased()) {
    await interaction.editReply({ content: "❌ Channel not found.", components: [] });
    return;
  }

  const banner = new AttachmentBuilder(await generateTournamentBanner(tournament.pokerName), {
    name: "banner.png",
  });
  const announcement = await channel.send({
    content: "📢 **New Poker Tournament Announced!**",
    files: [banner],
    embeds: [buildTournamentEmbed(tournament)],
    components: [buildRegistrationButton(tournament)],
  });

  tournament.messageId = announcement.id;
  data.tournaments.push(tournament);
  saveData(data);
  scheduleExpiry(client, tournament);

  const roleName = tournament.requiredRoleId
    ? interaction.guild.roles.cache.get(tournament.requiredRoleId)?.name || tournament.requiredRoleId
    : "Open to Everyone";
  await interaction.editReply({
    content:
      `✅ **${tournament.pokerName}** announced!\n` +
      `Required role: **${roleName}**\n` +
      `Maximum entries: **${pending.maxEntries}**\n` +
      `Codes: **${pending.codes.length ? `${pending.codes.length} loaded` : "Not configured"}**`,
    components: [],
  });
}

async function handleRegisterButton(interaction, tournamentId, client) {
  const tournament = data.tournaments.find((item) => item.id === tournamentId);
  if (!tournament) {
    await interaction.reply({ content: "❌ Tournament not found.", ephemeral: true });
    return;
  }

  if (tournament.status !== "active") {
    await interaction.reply({ content: "❌ Registration is closed. This tournament has ended.", ephemeral: true });
    return;
  }
  if (tournament.endsAt && new Date(tournament.endsAt).getTime() <= Date.now()) {
    await expireTournament(client, tournament);
    await interaction.reply({ content: "❌ Registration is closed. This tournament has ended.", ephemeral: true });
    return;
  }

  if (tournament.requiredRoleId && !interaction.member.roles.cache.has(tournament.requiredRoleId)) {
    await interaction.reply({
      content: `❌ You need the <@&${tournament.requiredRoleId}> role to register.`,
      ephemeral: true,
    });
    return;
  }

  const existing = data.registrations.find(
    (registration) =>
      registration.tournamentId === tournamentId &&
      registration.discordUserId === interaction.user.id
  );
  if (existing) {
    await interaction.reply({
      content:
        `✅ You are already registered!\n\n` +
        `Poker.now username: **${existing.pokerName}**\n` +
        (existing.assignedCode ? `🔐 Code: **${existing.assignedCode}**\n` : "") +
        `<a:arrowNeon:1456927008167825543>  **Join the table here:**\n${tournament.pokerLink}`,
      ephemeral: true,
    });
    return;
  }

  if (Number(tournament.maxEntries) > 0 && tournament.registeredCount >= tournament.maxEntries) {
    await interaction.reply({
      content: `❌ Registration is full (${tournament.maxEntries} entries reached).`,
      ephemeral: true,
    });
    return;
  }

  const modal = new ModalBuilder()
    .setCustomId(`${ID.REGISTER_MODAL}${tournamentId}`)
    .setTitle("Register for Tournament");
  const pokerName = new TextInputBuilder()
    .setCustomId("poker_name")
    .setLabel("Your Poker.now Username")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("e.g. PokerKing99")
    .setRequired(true)
    .setMaxLength(50);
  modal.addComponents(new ActionRowBuilder().addComponents(pokerName));
  await interaction.showModal(modal);
}

async function handleRegisterModal(interaction, tournamentId, client) {
  await interaction.deferReply({ ephemeral: true });
  const tournament = data.tournaments.find((item) => item.id === tournamentId);
  if (!tournament || tournament.status !== "active") {
    await interaction.editReply("❌ Registration is closed. This tournament has ended.");
    return;
  }
  if (tournament.endsAt && new Date(tournament.endsAt).getTime() <= Date.now()) {
    await expireTournament(client, tournament);
    await interaction.editReply("❌ Registration is closed. This tournament has ended.");
    return;
  }

  if (Number(tournament.maxEntries) > 0 && tournament.registeredCount >= tournament.maxEntries) {
    await interaction.editReply(
      `❌ Registration is full (${tournament.maxEntries} entries reached).`
    );
    return;
  }

  const duplicate = data.registrations.find(
    (registration) =>
      registration.tournamentId === tournamentId &&
      registration.discordUserId === interaction.user.id
  );
  if (duplicate) {
    await interaction.editReply(
      `✅ Already registered as **${duplicate.pokerName}**.\n` +
        (duplicate.assignedCode ? `🔐 Code: **${duplicate.assignedCode}**\n` : "") +
        `🃏 ${tournament.pokerLink}`
    );
    return;
  }

  const member = interaction.member;
  const assignedCodeCount = data.registrations.filter(
    (item) => item.tournamentId === tournamentId && item.assignedCode
  ).length;
  const registration = {
    id: crypto.randomUUID(),
    tournamentId,
    discordUserId: interaction.user.id,
    discordDisplayName: member.displayName,
    discordUsername: interaction.user.username,
    pokerName: interaction.fields.getTextInputValue("poker_name").trim(),
    assignedCode: Array.isArray(tournament.codes)
      ? tournament.codes[assignedCodeCount] || null
      : null,
    registeredAt: new Date().toISOString(),
  };
  data.registrations.push(registration);
  tournament.registeredCount = data.registrations.filter(
    (item) => item.tournamentId === tournamentId
  ).length;
  saveData(data);

  await updateAnnouncement(client, tournament, [buildRegistrationButton(tournament)]);
  await interaction.editReply(
    `✅ **Registered!**\n\n` +
      `Discord: **${registration.discordDisplayName}** (@${registration.discordUsername})\n` +
      `Poker Name: **${registration.pokerName}**\n` +
      (registration.assignedCode ? `🔐 Code: **${registration.assignedCode}**\n` : "") +
      `\n` +
      `🃏 **Join the table here:**\n${tournament.pokerLink}\n\n` +
      "Good luck! 🍀"
  );
}

async function buildPanel(tournament, requestedPage = 0) {
  const players = playersFor(tournament.id);
  const pageSize = 50;
  const pageCount = Math.max(1, Math.ceil(players.length / pageSize));
  const page = Math.max(0, Math.min(requestedPage, pageCount - 1));
  const image = await generatePlayersImage(tournament, players, page);
  return {
    files: [new AttachmentBuilder(image, { name: "current-tournament.png" })],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.PANEL_PREV}${tournament.id}:${Math.max(0, page - 1)}`)
          .setLabel("Previous")
          .setEmoji("◀️")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === 0),
        new ButtonBuilder()
          .setCustomId("poker_panel_page_info")
          .setLabel(`Page ${page + 1}/${pageCount}`)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setCustomId(`${ID.PANEL_NEXT}${tournament.id}:${Math.min(pageCount - 1, page + 1)}`)
          .setLabel("Next")
          .setEmoji("▶️")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= pageCount - 1)
      ),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${ID.PANEL_REFRESH}${tournament.id}:${page}`)
          .setLabel("Refresh")
          .setEmoji("🔄")
          .setStyle(ButtonStyle.Secondary)
      ),
    ],
  };
}

async function handlePanelNavigation(interaction, client, tournamentId, page) {
  await interaction.deferUpdate();

  const tournament = data.tournaments.find(
    (item) => item.id === tournamentId && item.guildId === interaction.guildId
  );

  if (!tournament) {
    await interaction.editReply({
      content: "❌ Tournament not found in this server.",
      files: [],
      components: [],
    });
    return;
  }

  if (
    tournament.status === "active" &&
    tournament.endsAt &&
    new Date(tournament.endsAt).getTime() <= Date.now()
  ) {
    await expireTournament(client, tournament);
  }

  const panel = await buildPanel(tournament, page);
  await interaction.editReply({ content: "", files: panel.files, components: panel.components });
}

// ============================================================================
// CLIENT & SLASH COMMAND REGISTRATION
// ============================================================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildInvites,
  ],
});

const slashCommands = [
  new SlashCommandBuilder()
    .setName("event")
    .setDescription("Create an Invite Event with Title, Description, Rules & Prizes")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("addprize")
    .setDescription("Add invite prize tier(s) to the active event (Admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("wallet")
    .setDescription("Open your wallet, save Stake/USDT/LTC/SOL addresses & withdraw"),

  new SlashCommandBuilder()
    .setName("invites")
    .setDescription("View invite stats, invited list, rejoins, leaves & reset options")
    .addUserOption((opt) =>
      opt.setName("user").setDescription("Target member to check invites for").setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("settings")
    .setDescription("Configure Withdrawal Channel & Vouch Channel (Admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map((c) => c.toJSON());

client.once("ready", async () => {
  console.log(`Bot ready as ${client.user.tag}`);

  for (const tournament of data.tournaments) {
    if (tournament.status === "active" && tournament.endsAt) {
      scheduleExpiry(client, tournament);
    }
  }

  for (const guild of client.guilds.cache.values()) {
    await cacheGuildInvites(guild);
  }

  try {
    const rest = new REST({ version: "10" }).setToken(token);
    await rest.put(Routes.applicationCommands(client.user.id), { body: slashCommands });
    console.log("Slash commands registered.");
  } catch (err) {
    console.error("Failed to register slash commands:", err);
  }
});

client.on("inviteCreate", async (invite) => {
  const map = inviteCache.get(invite.guild.id) || new Collection();
  map.set(invite.code, invite.uses || 0);
  inviteCache.set(invite.guild.id, map);
});

client.on("inviteDelete", async (invite) => {
  const map = inviteCache.get(invite.guild.id);
  if (map) map.delete(invite.code);
});

client.on("guildMemberAdd", async (member) => {
  try {
    const guild = member.guild;
    const prevUses = inviteCache.get(guild.id) || new Collection();
    const currentInvites = await guild.invites.fetch().catch(() => null);
    if (!currentInvites) return;

    let usedInvite = null;
    for (const inv of currentInvites.values()) {
      const oldCount = prevUses.get(inv.code) || 0;
      if ((inv.uses || 0) > oldCount) {
        usedInvite = inv;
        break;
      }
    }

    const updatedMap = new Collection();
    for (const inv of currentInvites.values()) {
      updatedMap.set(inv.code, inv.uses || 0);
    }
    inviteCache.set(guild.id, updatedMap);

    if (!usedInvite || !usedInvite.inviter) return;

    const inviterId = usedInvite.inviter.id;
    if (inviterId === member.id) return;

    const rec = getInviteRecord(guild.id, inviterId);
    const existingEntry = rec.invitedUsers.find((u) => u.userId === member.id);

    if (existingEntry) {
      rec.rejoins += 1;
      rec.invites += 1;
      rec.regular += 1;
      existingEntry.status = "Active (Rejoined)";
      existingEntry.username = member.user.tag;
      existingEntry.joinedAt = new Date().toISOString();
      existingEntry.leftAt = null;
    } else {
      rec.invites += 1;
      rec.regular += 1;
      rec.invitedUsers.push({
        userId: member.id,
        username: member.user.tag,
        status: "Active",
        joinedAt: new Date().toISOString(),
        leftAt: null,
      });
    }

    saveData(data);
    checkAndAwardInvitePrizes(guild.id, inviterId);
  } catch (err) {
    console.error("guildMemberAdd invite error:", err);
  }
});

client.on("guildMemberRemove", async (member) => {
  try {
    const guildInvites = data.invites[member.guild.id];
    if (!guildInvites) return;

    for (const [inviterId, rec] of Object.entries(guildInvites)) {
      if (!Array.isArray(rec.invitedUsers)) continue;
      const entry = rec.invitedUsers.find((u) => u.userId === member.id);
      if (entry && !entry.status?.startsWith("Left")) {
        entry.status = "Left";
        entry.leftAt = new Date().toISOString();
        rec.left = (rec.left || 0) + 1;
        rec.invites = Math.max(0, (rec.invites || 0) - 1);
        saveData(data);
        break;
      }
    }
  } catch (err) {
    console.error("guildMemberRemove invite error:", err);
  }
});

// ============================================================================
// PREFIX COMMANDS (EXISTING POKER BOT COMMANDS)
// ============================================================================

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild) return;
  const command = message.content.trim().toLowerCase();
  const commandParts = message.content.trim().split(/\s+/);
  const channel = message.channel;

  if (command === "!help") {
    await message.delete().catch(() => {});

    const helpEmbed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🃏Play Poker Tournament Bot — Help Center")
      .setDescription(
        "Welcome to the Poker Tournament Bot!\n\n" +
          "Use the dropdown menu below to view detailed information about each command and feature."
      )
      .addFields(
        {
          name: "🎯 Create Tournament",
          value: "`!poker`\nCreate and configure a new Poker.now tournament.",
          inline: false,
        },
        {
          name: "📋 Available Commands",
          value:
            "`!poker` • Create tournament\n" +
            "`!panel` • View participant data\n" +
            "`!addcode <Tournament ID>` • Add more codes\n" +
            "`/event` • Invite Event & Personal Links\n" +
            "`/addprize` • Add Invite Prize Tiers (Admin)\n" +
            "`/wallet` • Wallet & Withdrawals\n" +
            "`/invites` • Invite Tracker & Reset\n" +
            "`/settings` • Set Withdrawal & Vouch Channels",
          inline: false,
        }
      )
      .setFooter({
        text: "Play Poker Bot • Help Center",
      });

    const helpMenu = new StringSelectMenuBuilder()
      .setCustomId(ID.HELP_MENU)
      .setPlaceholder("📖 Select a topic to learn more")
      .addOptions(
        new StringSelectMenuOptionBuilder().setLabel("Create Tournament").setDescription("Learn how to use !poker").setEmoji("🎯").setValue("poker"),
        new StringSelectMenuOptionBuilder().setLabel("Registration Duration").setDescription("Learn about tournament duration").setEmoji("⏱️").setValue("duration"),
        new StringSelectMenuOptionBuilder().setLabel("Tournament Codes").setDescription("How tournament codes work").setEmoji("🔐").setValue("codes"),
        new StringSelectMenuOptionBuilder().setLabel("Add More Codes").setDescription("Use !addcode to add codes later").setEmoji("➕").setValue("addcode"),
        new StringSelectMenuOptionBuilder().setLabel("Participant Panel").setDescription("View registered players").setEmoji("📊").setValue("panel"),
        new StringSelectMenuOptionBuilder().setLabel("Tournament ID").setDescription("Learn about Tournament IDs").setEmoji("🆔").setValue("tournamentid"),
        new StringSelectMenuOptionBuilder().setLabel("Required Role").setDescription("Role restriction information").setEmoji("👤").setValue("role"),
        new StringSelectMenuOptionBuilder().setLabel("Maximum Entries").setDescription("Set registration capacity").setEmoji("👥").setValue("entries"),
        new StringSelectMenuOptionBuilder().setLabel("All Commands").setDescription("View all available commands").setEmoji("📚").setValue("commands")
      );

    const sent = await channel.send({
      embeds: [helpEmbed],
      components: [new ActionRowBuilder().addComponents(helpMenu)],
    });

    setTimeout(() => {
      sent.delete().catch(() => {});
    }, 600000);
    return;
  }

  if (commandParts[0]?.toLowerCase() === "!addcode") {
    await message.delete().catch(() => {});
    if (!message.member.permissions.has("Administrator")) {
      const sent = await channel.send("❌ Only server Administrators can use `!addcode`.");
      setTimeout(() => sent.delete().catch(() => {}), 10_000);
      return;
    }
    const tournamentId = commandParts[1];
    if (!tournamentId || commandParts.length !== 2) {
      const sent = await channel.send("❌ Usage: `!addcode <tournament-id>`");
      setTimeout(() => sent.delete().catch(() => {}), 60_000);
      return;
    }

    const tournament = data.tournaments.find(
      (item) => item.id === tournamentId && item.guildId === message.guild.id && item.status === "active"
    );
    if (!tournament) {
      const sent = await channel.send("❌ Active tournament not found. Check the tournament ID and try again.");
      setTimeout(() => sent.delete().catch(() => {}), 60_000);
      return;
    }

    const sessionId = message.id;
    pendingCodeAdditions.set(sessionId, {
      guildId: message.guild.id,
      channelId: message.channel.id,
      userId: message.author.id,
      tournamentId: tournament.id,
    });
    const currentCodes = Array.isArray(tournament.codes) ? tournament.codes.length : 0;
    const remaining =
      Number(tournament.maxEntries) > 0
        ? `Remaining capacity: **${Math.max(Number(tournament.maxEntries) - currentCodes, 0)}**`
        : "Remaining capacity: **Unlimited**";
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("🔐 Add More Tournament Codes")
      .setDescription(
        `Tournament: **${tournament.pokerName}**\n` +
          `ID: \`${tournament.id}\`\n\n` +
          "Choose a module and paste one code per line. Each submission is appended after the existing codes.\n" +
          "Each module accepts up to **4,000 characters**."
      )
      .addFields(
        { name: "Codes already loaded", value: `**${currentCodes}**`, inline: true },
        { name: "Capacity", value: remaining, inline: true }
      )
      .setFooter({ text: "Only the tournament host can use these buttons." });
    const sent = await channel.send({
      embeds: [embed],
      components: buildAddCodesComponents(sessionId),
    });
    setTimeout(() => {
      pendingCodeAdditions.delete(sessionId);
      sent.delete().catch(() => {});
    }, 60_000);
    return;
  }

  if (command === "!panel") {
    await message.delete().catch(() => {});
    try {
      const tournamentId = commandParts[1];

      if (!tournamentId || commandParts.length !== 2) {
        const sent = await channel.send("❌ Usage: `!panel <Tournament ID>`");
        setTimeout(() => sent.delete().catch(() => {}), 60_000);
        return;
      }

      const tournament = data.tournaments.find(
        (item) => item.id === tournamentId && item.guildId === message.guild.id
      );

      if (!tournament) {
        const sent = await channel.send("❌ Tournament not found in this server. Please check the Tournament ID.");
        setTimeout(() => sent.delete().catch(() => {}), 60_000);
        return;
      }

      if (tournament.status === "active" && tournament.endsAt && new Date(tournament.endsAt).getTime() <= Date.now()) {
        await expireTournament(client, tournament);
      }

      const panel = await buildPanel(tournament);
      const sent = await channel.send(panel);
      setTimeout(() => sent.delete().catch(() => {}), 60_000);
    } catch (error) {
      console.error("Panel error:", error);
      const sent = await channel.send("❌ Failed to load the panel. Please try again.").catch(() => null);
      if (sent) setTimeout(() => sent.delete().catch(() => {}), 60_000);
    }
    return;
  }

  if (command !== "!poker") return;

  await message.delete().catch(() => {});

  if (!message.member.permissions.has("Administrator")) {
    const sent = await channel.send("❌ Only server Administrators can use `!poker`.");
    setTimeout(() => sent.delete().catch(() => {}), 10_000);
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🃏  Create a Poker Tournament")
    .setDescription(
      "Click **Setup Tournament** below to configure your poker tournament.\n" +
        "Duration examples: `2h 10m`, `1d`, `5h`, `30m`."
    )
    .addFields({
      name: "What you can set",
      value: "Tournament Name\nPoker.now Link\nRules\nPrize Structure\nRequired Role\nMaximum Entries\nRegistration Duration",
    })
    .setFooter({ text: "This setup message expires in 1 minute." });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(ID.SETUP_BUTTON)
      .setLabel("Setup Tournament")
      .setEmoji("⚙️")
      .setStyle(ButtonStyle.Primary)
  );
  const sent = await channel.send({ embeds: [embed], components: [row] });
  setTimeout(() => sent.delete().catch(() => {}), 60_000);
});

// ============================================================================
// INTERACTIONS (SLASH COMMANDS, BUTTONS, SELECT MENUS & MODALS)
// ============================================================================

client.on("interactionCreate", async (interaction) => {
  try {
    // --- SLASH COMMANDS ---
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === "event") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can use `/event`.", ephemeral: true });
          return;
        }

        const modal = new ModalBuilder()
          .setCustomId("event_create_modal")
          .setTitle("🎉 Create Invite Event");

        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("ev_title")
              .setLabel("Event Title")
              .setStyle(TextInputStyle.Short)
              .setPlaceholder("Mega Invite Rush")
              .setRequired(true)
              .setMaxLength(100)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("ev_desc")
              .setLabel("Description")
              .setStyle(TextInputStyle.Paragraph)
              .setPlaceholder("Invite active members and earn wallet rewards automatically!")
              .setRequired(true)
              .setMaxLength(1000)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("ev_rules")
              .setLabel("Rules")
              .setStyle(TextInputStyle.Paragraph)
              .setPlaceholder("1. Real invites only\n2. Fake/bot accounts will be removed")
              .setRequired(true)
              .setMaxLength(1000)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("ev_prizes")
              .setLabel("Prizes (Invites = Wallet Amount)")
              .setStyle(TextInputStyle.Paragraph)
              .setPlaceholder("5 = 10\n10 = 25\n25 = 75")
              .setRequired(true)
              .setMaxLength(500)
          )
        );

        await interaction.showModal(modal);
        return;
      }

      if (interaction.commandName === "addprize") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can use `/addprize`.", ephemeral: true });
          return;
        }
        if (!data.event || data.event.guildId !== interaction.guildId) {
          await interaction.reply({ content: "❌ No active event found. Create one first with `/event`.", ephemeral: true });
          return;
        }

        const modal = new ModalBuilder()
          .setCustomId(ID.EVENT_ADD_PRIZE_MODAL)
          .setTitle("🎁 Add Invite Prize Tiers");

        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("prize_tiers_input")
              .setLabel("Invites Required = Wallet Reward ($)")
              .setStyle(TextInputStyle.Paragraph)
              .setPlaceholder("15 = 40\n50 = 150")
              .setRequired(true)
              .setMaxLength(500)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      if (interaction.commandName === "wallet") {
        await interaction.reply({
          embeds: [buildWalletEmbed(interaction.user)],
          components: buildWalletComponents(),
          ephemeral: true,
        });
        return;
      }

      if (interaction.commandName === "invites") {
        const targetUser = interaction.options.getUser("user") || interaction.user;
        const rec = getInviteRecord(interaction.guildId, targetUser.id);

        const listLines = rec.invitedUsers.slice(-15).map((u, idx) => {
          const badge = u.status?.startsWith("Left") ? "🔴 Left" : u.status?.includes("Rejoined") ? "🟡 Rejoined" : "🟢 Joined";
          return `${idx + 1}. <@${u.userId}> (\`${u.username}\`) — **${badge}**`;
        });

        const embed = new EmbedBuilder()
          .setColor(0x0ea5e9)
          .setTitle(`📊 Invite Tracker — ${targetUser.username}`)
          .addFields(
            { name: "Total Invites", value: `**${rec.invites}**`, inline: true },
            { name: "Regular", value: `**${rec.regular}**`, inline: true },
            { name: "Left", value: `**${rec.left}**`, inline: true },
            { name: "Rejoins", value: `**${rec.rejoins}**`, inline: true },
            { name: "Personal Link Code", value: rec.linkCode ? `\`${rec.linkCode}\`` : "`Not generated yet`", inline: true },
            {
              name: `Invited Users (${rec.invitedUsers.length})`,
              value: listLines.length ? listLines.join("\n") : "`No invites recorded yet.`",
              inline: false,
            }
          )
          .setTimestamp();

        const rows = [];
        if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          rows.push(
            new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(ID.INVITE_RESET_USER_BTN)
                .setLabel("Reset User")
                .setEmoji("♻️")
                .setStyle(ButtonStyle.Secondary),
              new ButtonBuilder()
                .setCustomId(ID.INVITE_RESET_ALL_BTN)
                .setLabel("Reset All Invites")
                .setEmoji("🗑️")
                .setStyle(ButtonStyle.Danger)
            )
          );
        }

        await interaction.reply({
          embeds: [embed],
          components: rows,
          ephemeral: true,
        });
        return;
      }

      if (interaction.commandName === "settings") {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can use `/settings`.", ephemeral: true });
          return;
        }
        await interaction.reply({
          embeds: [buildSettingsEmbed(interaction.guild)],
          components: buildSettingsComponents(interaction.guild),
          ephemeral: true,
        });
        return;
      }
    }

    // --- BUTTONS ---
    if (interaction.isButton()) {
      // Event personal invite link
      if (interaction.customId.startsWith(ID.EVENT_PERSONAL_LINK)) {
        await interaction.deferReply({ ephemeral: true });
        try {
          const url = await getOrCreatePersonalInvite(interaction.member, client);
          await interaction.editReply({
            content:
              `🔗 **Your Personal Invite Link:**\n${url}\n\n` +
              "Share this link with others. Whenever someone joins using it, your invite count increases automatically!",
          });
        } catch (err) {
          await interaction.editReply(`❌ Could not generate invite link: ${err.message}`);
        }
        return;
      }

      // Event my stats
      if (interaction.customId.startsWith(ID.EVENT_MY_STATS)) {
        const rec = getInviteRecord(interaction.guildId, interaction.user.id);
        const wallet = getWallet(interaction.user.id);
        await interaction.reply({
          content:
            `📊 **Your Event Stats (${interaction.user.username}):**\n` +
            `• Total Invites: **${rec.invites}** (Left: **${rec.left}**, Rejoins: **${rec.rejoins}**)\n` +
            `• Wallet Balance: **$${Number(wallet.balance || 0).toFixed(2)}**\n` +
            `• Total Event Rewards Earned: **$${Number(wallet.totalRewards || 0).toFixed(2)}**`,
          ephemeral: true,
        });
        return;
      }

      // Event Add Prize button (Admin)
      if (interaction.customId.startsWith(ID.EVENT_ADD_PRIZE_BTN)) {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can add prizes.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(ID.EVENT_ADD_PRIZE_MODAL)
          .setTitle("🎁 Add Invite Prize Tiers");
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("prize_tiers_input")
              .setLabel("Invites Required = Wallet Reward ($)")
              .setStyle(TextInputStyle.Paragraph)
              .setPlaceholder("15 = 40\n50 = 150")
              .setRequired(true)
              .setMaxLength(500)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      // Invite Reset User button
      if (interaction.customId === ID.INVITE_RESET_USER_BTN) {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Admin only.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(ID.INVITE_RESET_USER_MODAL)
          .setTitle("♻️ Reset User Invites");
        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("target_user_id")
              .setLabel("Discord User ID to Reset")
              .setStyle(TextInputStyle.Short)
              .setPlaceholder("123456789012345678")
              .setRequired(true)
              .setMaxLength(30)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      // Invite Reset All button
      if (interaction.customId === ID.INVITE_RESET_ALL_BTN) {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Admin only.", ephemeral: true });
          return;
        }
        data.invites[interaction.guildId] = {};
        saveData(data);
        await interaction.reply({ content: "✅ All invite stats in this server have been reset.", ephemeral: true });
        return;
      }

      // Wallet Save / Edit Modal
      if (interaction.customId === ID.WALLET_EDIT_BTN) {
        const wallet = getWallet(interaction.user.id);
        const modal = new ModalBuilder()
          .setCustomId(ID.WALLET_EDIT_MODAL)
          .setTitle("💼 Save Wallet Addresses");

        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("w_stake")
              .setLabel("Stake Username")
              .setStyle(TextInputStyle.Short)
              .setValue(wallet.stakeUsername || "")
              .setPlaceholder("Your Stake username")
              .setRequired(false)
              .setMaxLength(80)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("w_usdt")
              .setLabel("USDT Address (TRC20 / ERC20 / Polygon)")
              .setStyle(TextInputStyle.Short)
              .setValue(wallet.usdt || "")
              .setPlaceholder("USDT deposit address")
              .setRequired(false)
              .setMaxLength(150)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("w_ltc")
              .setLabel("LTC Address")
              .setStyle(TextInputStyle.Short)
              .setValue(wallet.ltc || "")
              .setPlaceholder("Litecoin address")
              .setRequired(false)
              .setMaxLength(150)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("w_sol")
              .setLabel("SOL Address")
              .setStyle(TextInputStyle.Short)
              .setValue(wallet.sol || "")
              .setPlaceholder("Solana wallet address")
              .setRequired(false)
              .setMaxLength(150)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      // Wallet Withdraw Modal
      if (interaction.customId === ID.WALLET_WITHDRAW_BTN) {
        const wallet = getWallet(interaction.user.id);
        if (Number(wallet.balance || 0) <= 0) {
          await interaction.reply({ content: "❌ Your wallet balance is `$0.00`.", ephemeral: true });
          return;
        }
        const modal = new ModalBuilder()
          .setCustomId(ID.WALLET_WITHDRAW_MODAL)
          .setTitle("💸 Submit Withdrawal Request");

        modal.addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("withdraw_amount")
              .setLabel(`Amount to Withdraw (Available: $${Number(wallet.balance).toFixed(2)})`)
              .setStyle(TextInputStyle.Short)
              .setPlaceholder("e.g. 10.00")
              .setRequired(true)
              .setMaxLength(20)
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId("withdraw_method")
              .setLabel("Preferred Channel / Method (Stake / USDT / LTC / SOL)")
              .setStyle(TextInputStyle.Short)
              .setPlaceholder("e.g. USDT or Stake or LTC or SOL")
              .setRequired(true)
              .setMaxLength(60)
          )
        );
        await interaction.showModal(modal);
        return;
      }

      // Withdrawal Done button (Admin)
      if (interaction.customId.startsWith(ID.WITHDRAW_DONE_PREFIX)) {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can mark withdrawals as Done.", ephemeral: true });
          return;
        }
        const withdrawalId = interaction.customId.slice(ID.WITHDRAW_DONE_PREFIX.length);
        const wReq = data.withdrawals[withdrawalId];
        if (!wReq) {
          await interaction.reply({ content: "❌ Withdrawal request not found.", ephemeral: true });
          return;
        }
        if (wReq.status !== "Pending") {
          await interaction.reply({ content: `❌ Already marked as **${wReq.status}**.`, ephemeral: true });
          return;
        }

        wReq.status = "Completed";
        wReq.completedAt = new Date().toISOString();
        wReq.completedBy = interaction.user.id;

        const userWallet = getWallet(wReq.userId);
        const tx = userWallet.transactions.find((t) => t.refId === withdrawalId);
        if (tx) tx.status = "Completed";
        saveData(data);

        const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
          .setColor(0x22c55e)
          .spliceFields(2, 1, { name: "📌 Status", value: `**Completed** by <@${interaction.user.id}>`, inline: true });

        await interaction.update({
          embeds: [updatedEmbed],
          components: [],
        });

        const settings = getGuildSettings(wReq.guildId);
        const vouchMention = settings.vouchChannelId ? `<#${settings.vouchChannelId}>` : "the Vouch Channel";

        try {
          const targetUser = await client.users.fetch(wReq.userId);
          const dmEmbed = new EmbedBuilder()
            .setColor(0x22c55e)
            .setTitle("✅ Withdrawal Paid & Completed!")
            .setDescription(
              `Your withdrawal request (\`${wReq.id}\`) of **$${Number(wReq.amount).toFixed(2)}** has been **paid**!\n\n` +
                `Please post your vouch in ${vouchMention} to help the community!`
            )
            .addFields(
              { name: "💵 Paid Amount", value: `**$${Number(wReq.amount).toFixed(2)}**`, inline: true },
              { name: "💳 Method", value: `\`${wReq.method}\``, inline: true },
              { name: "🎮 Stake", value: wReq.stakeUsername ? `\`${wReq.stakeUsername}\`` : "`N/A`", inline: true },
              { name: "🪙 USDT", value: wReq.usdt ? `\`${wReq.usdt}\`` : "`N/A`", inline: false },
              { name: "🥈 LTC", value: wReq.ltc ? `\`${wReq.ltc}\`` : "`N/A`", inline: true },
              { name: "⚡ SOL", value: wReq.sol ? `\`${wReq.sol}\`` : "`N/A`", inline: true }
            )
            .setTimestamp();
          await targetUser.send({ embeds: [dmEmbed] });
        } catch (_) {}

        if (settings.vouchChannelId) {
          try {
            const vouchChannel = await client.channels.fetch(settings.vouchChannelId);
            if (vouchChannel && vouchChannel.isTextBased()) {
              await vouchChannel.send(
                `🌟 <@${wReq.userId}>'s withdrawal of **$${Number(wReq.amount).toFixed(2)}** (\`${wReq.method}\`) has been **paid**! Please drop a vouch here.`
              );
            }
          } catch (_) {}
        }
        return;
      }

      // Withdrawal Reject button (Admin -> refunds balance)
      if (interaction.customId.startsWith(ID.WITHDRAW_REJECT_PREFIX)) {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
          await interaction.reply({ content: "❌ Only Administrators can reject withdrawals.", ephemeral: true });
          return;
        }
        const withdrawalId = interaction.customId.slice(ID.WITHDRAW_REJECT_PREFIX.length);
        const wReq = data.withdrawals[withdrawalId];
        if (!wReq || wReq.status !== "Pending") {
          await interaction.reply({ content: "❌ Withdrawal request not found or already processed.", ephemeral: true });
          return;
        }

        wReq.status = "Rejected & Refunded";
        const wallet = getWallet(wReq.userId);
        wallet.balance = Number((Number(wallet.balance || 0) + Number(wReq.amount)).toFixed(2));
        addTransaction(wallet, {
          type: "REFUND",
          amount: Number(wReq.amount),
          status: "Refunded",
          note: `Withdrawal ${wReq.id} rejected by admin`,
          refId: withdrawalId,
        });
        saveData(data);

        const updatedEmbed = EmbedBuilder.from(interaction.message.embeds[0])
          .setColor(0xef4444)
          .spliceFields(2, 1, { name: "📌 Status", value: `**Rejected & Refunded** by <@${interaction.user.id}>`, inline: true });

        await interaction.update({ embeds: [updatedEmbed], components: [] });
        return;
      }

      // --- EXISTING POKER BUTTONS ---
      if (interaction.customId === ID.SETUP_BUTTON) {
        await interaction.showModal(setupModal());
      } else if (interaction.customId.startsWith(ID.REGISTER_BUTTON)) {
        await handleRegisterButton(
          interaction,
          interaction.customId.slice(ID.REGISTER_BUTTON.length),
          client
        );
      } else if (
        interaction.customId.startsWith(ID.PANEL_PREV) ||
        interaction.customId.startsWith(ID.PANEL_NEXT) ||
        interaction.customId.startsWith(ID.PANEL_REFRESH)
      ) {
        const id = interaction.customId;
        const prefix = id.startsWith(ID.PANEL_PREV)
          ? ID.PANEL_PREV
          : id.startsWith(ID.PANEL_NEXT)
            ? ID.PANEL_NEXT
            : ID.PANEL_REFRESH;
        const [tournamentId, pageText] = id.slice(prefix.length).split(":");
        const page = Number.parseInt(pageText || "0", 10);
        await handlePanelNavigation(
          interaction,
          client,
          tournamentId,
          Number.isFinite(page) ? page : 0
        );
      } else if (interaction.customId.startsWith(ID.CAPACITY_BUTTON)) {
        await handleCapacityButton(
          interaction,
          interaction.customId.slice(ID.CAPACITY_BUTTON.length)
        );
      } else if (interaction.customId.startsWith(ID.CODES_MODULE1_BUTTON)) {
        await handleCodesButton(
          interaction,
          interaction.customId.slice(ID.CODES_MODULE1_BUTTON.length),
          0
        );
      } else if (interaction.customId.startsWith(ID.CODES_MODULE2_BUTTON)) {
        await handleCodesButton(
          interaction,
          interaction.customId.slice(ID.CODES_MODULE2_BUTTON.length),
          1
        );
      } else if (interaction.customId.startsWith(ID.ADD_CODES_MODULE1_BUTTON)) {
        await handleAddCodesButton(
          interaction,
          interaction.customId.slice(ID.ADD_CODES_MODULE1_BUTTON.length),
          0
        );
      } else if (interaction.customId.startsWith(ID.ADD_CODES_MODULE2_BUTTON)) {
        await handleAddCodesButton(
          interaction,
          interaction.customId.slice(ID.ADD_CODES_MODULE2_BUTTON.length),
          1
        );
      } else if (interaction.customId.startsWith(ID.CREATE_BUTTON)) {
        await handleCreateTournament(
          interaction,
          interaction.customId.slice(ID.CREATE_BUTTON.length),
          client
        );
      }
    }

    // --- CHANNEL SELECT MENUS (SETTINGS) ---
    else if (interaction.isChannelSelectMenu()) {
      if (interaction.customId === ID.SETTINGS_WITHDRAW_CHANNEL) {
        const channelId = interaction.values[0];
        const settings = getGuildSettings(interaction.guildId);
        settings.withdrawalChannelId = channelId;
        saveData(data);
        await interaction.update({
          embeds: [buildSettingsEmbed(interaction.guild)],
          components: buildSettingsComponents(interaction.guild),
        });
        await interaction.followUp({
          content: `✅ Withdrawal Request Channel set to <#${channelId}>.`,
          ephemeral: true,
        });
        return;
      }

      if (interaction.customId === ID.SETTINGS_VOUCH_CHANNEL) {
        const channelId = interaction.values[0];
        const settings = getGuildSettings(interaction.guildId);
        settings.vouchChannelId = channelId;
        saveData(data);
        await interaction.update({
          embeds: [buildSettingsEmbed(interaction.guild)],
          components: buildSettingsComponents(interaction.guild),
        });
        await interaction.followUp({
          content: `✅ Vouch Channel set to <#${channelId}>.`,
          ephemeral: true,
        });
        return;
      }
    }

    // --- STRING SELECT MENUS ---
    else if (interaction.isStringSelectMenu()) {
      if (interaction.customId === ID.HELP_MENU) {
        const selected = interaction.values[0];
        let detailEmbed;

        if (selected === "poker") {
          detailEmbed = new EmbedBuilder()
            .setTitle("🃏 Create Tournament")
            .setDescription("Use `!poker` to create a new Poker tournament.")
            .addFields(
              { name: "Tournament Name", value: "Set your tournament name." },
              { name: "Poker.now Link", value: "Add the Poker.now game link." },
              { name: "Rules", value: "Add your tournament rules." },
              { name: "Prize Structure", value: "Enter the prize information." },
              { name: "Registration Duration", value: "Set how long registration stays open." },
              { name: "Required Role", value: "Choose who can register." },
              { name: "Maximum Entries", value: "Set the maximum number of participants." },
              { name: "Tournament Codes", value: "Add codes for registered players." }
            );
        } else if (selected === "duration") {
          detailEmbed = new EmbedBuilder()
            .setTitle("⏱️ Registration Duration")
            .setDescription(
              "Set how long players can register.\n\n" +
                "**Examples:**\n`30m` = 30 minutes\n`5h` = 5 hours\n`2h 10m` = 2 hours 10 minutes\n`1d` = 1 day\n\nMinimum duration is **1 minute**."
            );
        } else if (selected === "codes") {
          detailEmbed = new EmbedBuilder()
            .setTitle("🎟️ Tournament Codes")
            .setDescription("You can add Poker.now tournament codes in Module 1 and Module 2.\n\nAdd **one code per line**. Codes are assigned to participants in order.");
        } else if (selected === "addcode") {
          detailEmbed = new EmbedBuilder()
            .setTitle("➕ Add More Codes")
            .setDescription("Use:\n`!addcode <Tournament ID>`\n\n⚠️ Only **Server Administrators** can use this command.");
        } else if (selected === "panel") {
          detailEmbed = new EmbedBuilder()
            .setTitle("📊 Participant Panel")
            .setDescription("Use `!panel <Tournament ID>` to view tournament participant data.");
        } else if (selected === "tournamentid") {
          detailEmbed = new EmbedBuilder()
            .setTitle("🆔 Tournament ID")
            .setDescription("Every tournament gets a unique **Tournament ID** displayed in the footer.");
        } else if (selected === "role") {
          detailEmbed = new EmbedBuilder()
            .setTitle("🎭 Required Role")
            .setDescription("Select a Discord role required to register, or leave open to everyone.");
        } else if (selected === "entries") {
          detailEmbed = new EmbedBuilder()
            .setTitle("👥 Maximum Entries")
            .setDescription("Set the maximum number of participants allowed in the tournament.");
        } else if (selected === "commands") {
          detailEmbed = new EmbedBuilder()
            .setTitle("📋 All Commands")
            .setDescription(
              "**`!poker`** • Create a Poker tournament\n" +
                "**`!panel <Tournament ID>`** • View participant data\n" +
                "**`!addcode <Tournament ID>`** • Add tournament codes\n" +
                "**`/event`** • Create Invite Event\n" +
                "**`/addprize`** • Add Invite Prize Tiers\n" +
                "**`/wallet`** • Wallet & Withdrawals\n" +
                "**`/invites`** • Invite Tracker & Reset\n" +
                "**`/settings`** • Set Withdrawal & Vouch Channels"
            );
        }

        if (detailEmbed) {
          await interaction.reply({ embeds: [detailEmbed], ephemeral: true });
        }
        return;
      }

      if (interaction.customId.startsWith(ID.ROLE_SELECT)) {
        await handleRoleSelect(interaction, interaction.customId.slice(ID.ROLE_SELECT.length), client);
      }
    }

    // --- MODALS ---
    else if (interaction.isModalSubmit()) {
      if (interaction.customId === "event_create_modal") {
        const title = interaction.fields.getTextInputValue("ev_title").trim();
        const description = interaction.fields.getTextInputValue("ev_desc").trim();
        const rules = interaction.fields.getTextInputValue("ev_rules").trim();
        const rawPrizes = interaction.fields.getTextInputValue("ev_prizes").trim();
        const prizes = parsePrizeTiers(rawPrizes);

        const eventObj = {
          id: crypto.randomUUID().slice(0, 8),
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          messageId: null,
          title,
          description,
          rules,
          prizes,
          createdAt: new Date().toISOString(),
        };

        const sentMsg = await interaction.channel.send({
          embeds: [buildEventEmbed(eventObj)],
          components: buildEventComponents(eventObj.id),
        });
        eventObj.messageId = sentMsg.id;
        data.event = eventObj;
        saveData(data);

        await interaction.reply({ content: "✅ Invite Event created and posted!", ephemeral: true });
        return;
      }

      if (interaction.customId === ID.EVENT_ADD_PRIZE_MODAL) {
        if (!data.event || data.event.guildId !== interaction.guildId) {
          await interaction.reply({ content: "❌ No active event found.", ephemeral: true });
          return;
        }
        const rawPrizes = interaction.fields.getTextInputValue("prize_tiers_input").trim();
        const added = parsePrizeTiers(rawPrizes);
        if (added.length === 0) {
          await interaction.reply({ content: "❌ Invalid format. Use `10 = 25` (one per line).", ephemeral: true });
          return;
        }

        const existingMap = new Map();
        for (const t of data.event.prizes || []) {
          existingMap.set(t.invitesRequired, t.amount);
        }
        for (const t of added) {
          existingMap.set(t.invitesRequired, t.amount);
        }
        data.event.prizes = [...existingMap.entries()]
          .map(([invitesRequired, amount]) => ({ invitesRequired, amount }))
          .sort((a, b) => a.invitesRequired - b.invitesRequired);
        saveData(data);

        await refreshEventAnnouncement(client, data.event);
        await interaction.reply({
          content: `✅ Updated event prize tiers:\n${formatPrizeTiers(data.event.prizes)}`,
          ephemeral: true,
        });
        return;
      }

      if (interaction.customId === ID.INVITE_RESET_USER_MODAL) {
        const targetId = interaction.fields.getTextInputValue("target_user_id").trim();
        if (data.invites[interaction.guildId]?.[targetId]) {
          delete data.invites[interaction.guildId][targetId];
          saveData(data);
        }
        await interaction.reply({ content: `✅ Invite data reset for <@${targetId}> (\`${targetId}\`).`, ephemeral: true });
        return;
      }

      if (interaction.customId === ID.WALLET_EDIT_MODAL) {
        const wallet = getWallet(interaction.user.id);
        wallet.stakeUsername = interaction.fields.getTextInputValue("w_stake").trim() || null;
        wallet.usdt = interaction.fields.getTextInputValue("w_usdt").trim() || null;
        wallet.ltc = interaction.fields.getTextInputValue("w_ltc").trim() || null;
        wallet.sol = interaction.fields.getTextInputValue("w_sol").trim() || null;
        saveData(data);

        await interaction.reply({
          content: "✅ Wallet details saved!",
          embeds: [buildWalletEmbed(interaction.user)],
          components: buildWalletComponents(),
          ephemeral: true,
        });
        return;
      }

      if (interaction.customId === ID.WALLET_WITHDRAW_MODAL) {
        const rawAmount = Number.parseFloat(interaction.fields.getTextInputValue("withdraw_amount").trim());
        const method = interaction.fields.getTextInputValue("withdraw_method").trim();
        const wallet = getWallet(interaction.user.id);

        if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
          await interaction.reply({ content: "❌ Please enter a valid positive amount.", ephemeral: true });
          return;
        }
        if (rawAmount > Number(wallet.balance || 0)) {
          await interaction.reply({
            content: `❌ Insufficient balance. Your current balance is **$${Number(wallet.balance || 0).toFixed(2)}**.`,
            ephemeral: true,
          });
          return;
        }

        const settings = getGuildSettings(interaction.guildId);
        if (!settings.withdrawalChannelId) {
          await interaction.reply({
            content: "❌ Withdrawal channel is not configured yet. Ask an admin to set it in `/settings`.",
            ephemeral: true,
          });
          return;
        }

        const withdrawChannel = await client.channels.fetch(settings.withdrawalChannelId).catch(() => null);
        if (!withdrawChannel || !withdrawChannel.isTextBased()) {
          await interaction.reply({ content: "❌ Configured withdrawal channel could not be accessed.", ephemeral: true });
          return;
        }

        const prevBalance = Number(wallet.balance || 0);
        wallet.balance = Number((prevBalance - rawAmount).toFixed(2));
        const withdrawalId = crypto.randomUUID().slice(0, 8);
        const lastTx = wallet.transactions[0];

        addTransaction(wallet, {
          type: "WITHDRAWAL",
          amount: rawAmount,
          status: "Pending",
          note: `Withdraw via ${method}`,
          refId: withdrawalId,
        });

        data.withdrawals[withdrawalId] = {
          id: withdrawalId,
          guildId: interaction.guildId,
          userId: interaction.user.id,
          amount: rawAmount,
          method,
          stakeUsername: wallet.stakeUsername,
          usdt: wallet.usdt,
          ltc: wallet.ltc,
          sol: wallet.sol,
          status: "Pending",
          createdAt: new Date().toISOString(),
        };
        saveData(data);

        const rec = getInviteRecord(interaction.guildId, interaction.user.id);
        const lastTxSummary = lastTx
          ? `\`${lastTx.type}\` • **$${Number(lastTx.amount).toFixed(2)}** (${lastTx.status})`
          : "`None`";

        const reqEmbed = new EmbedBuilder()
          .setColor(0xf59e0b)
          .setTitle(`💸 Withdrawal Request — #${withdrawalId}`)
          .addFields(
            { name: "👤 User", value: `<@${interaction.user.id}> (\`${interaction.user.id}\`)`, inline: true },
            { name: "💵 Requested Amount", value: `**$${rawAmount.toFixed(2)}** (\`${method}\`)`, inline: true },
            { name: "📌 Status", value: "**Pending**", inline: true },
            { name: "💰 Remaining Balance", value: `**$${wallet.balance.toFixed(2)}**`, inline: true },
            { name: "🎁 Total Rewards", value: `**$${Number(wallet.totalRewards || 0).toFixed(2)}**`, inline: true },
            { name: "👥 Invites", value: `**${rec.invites}**`, inline: true },
            { name: "🎮 Stake Username", value: wallet.stakeUsername ? `\`${wallet.stakeUsername}\`` : "`Not Set`", inline: true },
            { name: "🪙 USDT", value: wallet.usdt ? `\`${wallet.usdt}\`` : "`Not Set`", inline: true },
            { name: "🥈 LTC / ⚡ SOL", value: `LTC: ${wallet.ltc ? `\`${wallet.ltc}\`` : "`N/A`"}\nSOL: ${wallet.sol ? `\`${wallet.sol}\`` : "`N/A`"}`, inline: true },
            { name: "🕒 Previous Transaction", value: lastTxSummary, inline: false }
          )
          .setTimestamp();

        const reqRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`${ID.WITHDRAW_DONE_PREFIX}${withdrawalId}`)
            .setLabel("Done")
            .setEmoji("✅")
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`${ID.WITHDRAW_REJECT_PREFIX}${withdrawalId}`)
            .setLabel("Reject & Refund")
            .setEmoji("❌")
            .setStyle(ButtonStyle.Danger)
        );

        await withdrawChannel.send({ embeds: [reqEmbed], components: [reqRow] });
        await interaction.reply({
          content: `✅ Withdrawal request **#${withdrawalId}** for **$${rawAmount.toFixed(2)}** submitted! Your new balance is **$${wallet.balance.toFixed(2)}**.`,
          ephemeral: true,
        });
        return;
      }

      // --- EXISTING POKER MODALS ---
      if (interaction.customId === ID.SETUP_MODAL) {
        await handleSetupModal(interaction);
      } else if (interaction.customId.startsWith(ID.CAPACITY_MODAL)) {
        await handleCapacityModal(
          interaction,
          interaction.customId.slice(ID.CAPACITY_MODAL.length)
        );
      } else if (interaction.customId.startsWith(ID.CODES_MODULE1_MODAL)) {
        await handleCodesModal(
          interaction,
          interaction.customId.slice(ID.CODES_MODULE1_MODAL.length),
          0
        );
      } else if (interaction.customId.startsWith(ID.CODES_MODULE2_MODAL)) {
        await handleCodesModal(
          interaction,
          interaction.customId.slice(ID.CODES_MODULE2_MODAL.length),
          1
        );
      } else if (interaction.customId.startsWith(ID.ADD_CODES_MODULE1_MODAL)) {
        await handleAddCodesModal(
          interaction,
          interaction.customId.slice(ID.ADD_CODES_MODULE1_MODAL.length),
          0
        );
      } else if (interaction.customId.startsWith(ID.ADD_CODES_MODULE2_MODAL)) {
        await handleAddCodesModal(
          interaction,
          interaction.customId.slice(ID.ADD_CODES_MODULE2_MODAL.length),
          1
        );
      } else if (interaction.customId.startsWith(ID.REGISTER_MODAL)) {
        await handleRegisterModal(
          interaction,
          interaction.customId.slice(ID.REGISTER_MODAL.length),
          client
        );
      }
    }
  } catch (error) {
    console.error("Interaction error:", error);
    const response = { content: "❌ Something went wrong. Please try again.", ephemeral: true };
    if (interaction.isRepliable()) {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(response).catch(() => {});
      } else {
        await interaction.reply(response).catch(() => {});
      }
    }
  }
});

client.on("error", (error) => console.error("Discord client error:", error));
client.login(token);
