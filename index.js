require('dotenv').config();
const fs = require('fs');
const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
  PermissionFlagsBits, EmbedBuilder, AuditLogEvent, Partials, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, Options, OverwriteType, MessageFlags,
} = require('discord.js');

const env = process.env;
for (const k of ['DISCORD_TOKEN', 'CLIENT_ID']) {
  if (!env[k]) { console.error(`Variable manquante dans .env : ${k}`); process.exit(1); }
}

// ---------- stockage simple (JSON) ----------
const DB = 'data.json';
let db = {};
try { if (fs.existsSync(DB)) db = JSON.parse(fs.readFileSync(DB, 'utf8')); }
catch (e) { console.error('data.json illisible, sauvegarde en .bak et repart de zéro :', e.message); try { fs.copyFileSync(DB, DB + '.bak'); } catch {} }
db.warns ||= {};
db.vips ||= {};
db.settings ||= {};
db.polls ||= [];
db.tickets ||= {};
db.rr ||= {};          // rôles par réaction : guildId -> messageId -> emoji -> roleId
db.giveaways ||= [];   // concours : { gid, cid, mid, at, prize, winners }
db.reminders ||= [];   // rappels : { uid, cid, at, text }
db.legacy ||= { warns: {}, vips: {} };
// migration : anciens formats globaux (userId -> ...) => par serveur (guildId -> userId -> ...)
for (const [k, v] of Object.entries(db.warns)) if (Array.isArray(v)) { db.legacy.warns[k] = v; delete db.warns[k]; }
for (const [k, v] of Object.entries(db.vips)) if (typeof v === 'number') { db.legacy.vips[k] = v; delete db.vips[k]; }
function migrateLegacy(gid) {
  if (!gid) return;
  if (Object.keys(db.legacy.warns).length) { db.warns[gid] = { ...db.legacy.warns, ...(db.warns[gid] || {}) }; db.legacy.warns = {}; }
  if (Object.keys(db.legacy.vips).length) { db.vips[gid] = { ...db.legacy.vips, ...(db.vips[gid] || {}) }; db.legacy.vips = {}; }
  save();
}
let saveTimer = null;
function save() {                       // écriture groupée + atomique (pas de fichier corrompu en cas de crash)
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.promises.writeFile(DB + '.tmp', JSON.stringify(db))      // asynchrone : ne bloque plus la boucle d'événements
      .then(() => fs.promises.rename(DB + '.tmp', DB))
      .catch(e => console.error('Sauvegarde impossible :', e.message));
  }, 200);
}
function flushNow() { try { fs.writeFileSync(DB + '.tmp', JSON.stringify(db)); fs.renameSync(DB + '.tmp', DB); } catch {} }
process.on('exit', flushNow);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));   // l'événement 'exit' sauvegarde

// ---------- constantes de configuration (toutes regroupées ici) ----------
const MAX_WARNS = 3;
const WARN_DAYS = +env.WARN_EXPIRE_DAYS || 30;  // un warn expire après X jours
const ASK_COOLDOWN = +env.ASK_COOLDOWN || 10;   // secondes entre deux questions IA
const ASK_DAILY = +env.ASK_DAILY || 20;         // questions IA max par 24 h et par membre
const SPAM_MSGS = +env.SPAM_MSGS || 5;          // messages ...
const SPAM_SECONDS = +env.SPAM_SECONDS || 5;    // ... en X secondes
const MAX_MENTIONS = +env.MAX_MENTIONS || 5;    // mentions par message
const RAID_JOINS = +env.RAID_JOINS || 5;        // arrivées ...
const RAID_SECONDS = +env.RAID_SECONDS || 10;   // ... en X secondes
const RAID_LOCK_MIN = +env.RAID_LOCK_MIN || 5;  // durée du mode raid
const NUKE_ACTIONS = +env.NUKE_ACTIONS || 3;    // actions destructrices ...
const NUKE_SECONDS = +env.NUKE_SECONDS || 10;   // ... en X secondes
const WHITELIST = (env.WHITELIST_IDS || '').split(',').map(x => x.trim()).filter(Boolean);

class UserError extends Error {}                // message affichable tel quel aux membres

// ---------- commandes ----------
const MOD = PermissionFlagsBits;
const commands = [
  new SlashCommandBuilder().setName('ban').setDescription('Bannir un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison'))
    .setDefaultMemberPermissions(MOD.BanMembers),
  new SlashCommandBuilder().setName('kick').setDescription('Expulser un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison'))
    .setDefaultMemberPermissions(MOD.KickMembers),
  new SlashCommandBuilder().setName('timeout').setDescription('Mute temporaire')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('Durée (min)').setRequired(true).setMinValue(1).setMaxValue(40320))
    .addStringOption(o => o.setName('raison').setDescription('Raison'))
    .setDefaultMemberPermissions(MOD.ModerateMembers),
  new SlashCommandBuilder().setName('warn').setDescription('Avertir un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addStringOption(o => o.setName('raison').setDescription('Raison').setRequired(true))
    .setDefaultMemberPermissions(MOD.ModerateMembers),
  new SlashCommandBuilder().setName('warnings').setDescription('Voir les warns d\'un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .setDefaultMemberPermissions(MOD.ModerateMembers),
  new SlashCommandBuilder().setName('clear').setDescription('Supprimer des messages')
    .addIntegerOption(o => o.setName('nombre').setDescription('1-100').setRequired(true).setMinValue(1).setMaxValue(100))
    .setDefaultMemberPermissions(MOD.ManageMessages),
  new SlashCommandBuilder().setName('vip').setDescription('Infos et paiement du VIP'),
  new SlashCommandBuilder().setName('vip-grant').setDescription('Donner le VIP après avoir vérifié le paiement')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addIntegerOption(o => o.setName('jours').setDescription('Durée en jours (défaut 30)').setMinValue(1))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('vip-revoke').setDescription('Retirer le VIP')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('antilink').setDescription('Activer / désactiver l\'anti-lien')
    .addStringOption(o => o.setName('mode').setDescription('on, off ou état').setRequired(true)
      .addChoices({ name: 'Activer', value: 'on' }, { name: 'Désactiver', value: 'off' }, { name: 'État', value: 'status' }))
    .setDefaultMemberPermissions(MOD.ManageGuild),
  new SlashCommandBuilder().setName('arewelegit').setDescription('Poster le vote « Are we legit ? » (✅ / ❌)')
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('antieveryone').setDescription('Anti @everyone / @here : retire le droit de ping et expulse ceux qui essaient')
    .addStringOption(o => o.setName('mode').setDescription('on, off ou état').setRequired(true)
      .addChoices({ name: 'Activer', value: 'on' }, { name: 'Désactiver', value: 'off' }, { name: 'État', value: 'status' }))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('antibot').setDescription('Anti-bot : expulse les bots qui rejoignent le serveur')
    .addStringOption(o => o.setName('mode').setDescription('on, off ou état').setRequired(true)
      .addChoices({ name: 'Activer', value: 'on' }, { name: 'Désactiver', value: 'off' }, { name: 'État', value: 'status' }))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('antinuke').setDescription('Anti-nuke : salons, nom et photo du serveur protégés')
    .addStringOption(o => o.setName('mode').setDescription('Action').setRequired(true)
      .addChoices({ name: 'Activer (+ sauvegarde)', value: 'on' }, { name: 'Désactiver', value: 'off' }, { name: 'État', value: 'status' },
        { name: 'Actualiser la sauvegarde', value: 'save' }, { name: 'Restaurer nom, photo et salons manquants', value: 'restore' }))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('attention').setDescription('Poster l\'avertissement : nous ne sommes pas responsables de l\'usage des techs')
    .setDefaultMemberPermissions(MOD.ManageMessages),
  new SlashCommandBuilder().setName('antiraid').setDescription('Anti-raid : état, activer, désactiver, verrouiller')
    .addStringOption(o => o.setName('mode').setDescription('Action').setRequired(true)
      .addChoices({ name: 'Activer', value: 'on' }, { name: 'Désactiver', value: 'off' }, { name: 'État', value: 'status' },
        { name: 'Lancer le mode raid maintenant', value: 'lockdown' }, { name: 'Arrêter le mode raid', value: 'unlock' }))
    .setDefaultMemberPermissions(MOD.Administrator),
  new SlashCommandBuilder().setName('stats').setDescription('Statistiques du serveur'),
  new SlashCommandBuilder().setName('technews').setDescription('Top actus tech du moment (Hacker News)'),
  new SlashCommandBuilder().setName('ask').setDescription('[VIP] Pose une question à l\'IA')
    .addStringOption(o => o.setName('question').setDescription('Ta question').setRequired(true)),
  new SlashCommandBuilder().setName('ping').setDescription('Latence du bot'),
  new SlashCommandBuilder().setName('avatar').setDescription('Afficher l\'avatar d\'un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre (toi par défaut)')),
  new SlashCommandBuilder().setName('userinfo').setDescription('Infos sur un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre (toi par défaut)')),
  new SlashCommandBuilder().setName('unban').setDescription('Débannir un utilisateur')
    .addStringOption(o => o.setName('id').setDescription('ID de l\'utilisateur').setRequired(true))
    .setDefaultMemberPermissions(MOD.BanMembers),
  new SlashCommandBuilder().setName('untimeout').setDescription('Retirer le mute d\'un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .setDefaultMemberPermissions(MOD.ModerateMembers),
  new SlashCommandBuilder().setName('clearwarns').setDescription('Effacer les warns d\'un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .setDefaultMemberPermissions(MOD.ModerateMembers),
  new SlashCommandBuilder().setName('slowmode').setDescription('Mode lent du salon (0 = désactivé)')
    .addIntegerOption(o => o.setName('secondes').setDescription('0-21600').setRequired(true).setMinValue(0).setMaxValue(21600))
    .setDefaultMemberPermissions(MOD.ManageChannels),
  new SlashCommandBuilder().setName('lock').setDescription('Verrouiller le salon (personne ne peut écrire)')
    .setDefaultMemberPermissions(MOD.ManageChannels),
  new SlashCommandBuilder().setName('unlock').setDescription('Déverrouiller le salon')
    .setDefaultMemberPermissions(MOD.ManageChannels),
  new SlashCommandBuilder().setName('poll').setDescription('Créer un sondage 👍 / 👎')
    .addStringOption(o => o.setName('question').setDescription('Question').setRequired(true).setMaxLength(300)),
  new SlashCommandBuilder().setName('welcome').setDescription('Message de bienvenue automatique')
    .addStringOption(o => o.setName('mode').setDescription('Action').setRequired(true)
      .addChoices({ name: 'Configurer / activer', value: 'set' }, { name: 'Désactiver', value: 'off' }, { name: 'Tester', value: 'test' }, { name: 'État', value: 'status' }))
    .addChannelOption(o => o.setName('salon').setDescription('Salon de bienvenue').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addStringOption(o => o.setName('message').setDescription('Texte : {user} {server} {count}').setMaxLength(500))
    .setDefaultMemberPermissions(MOD.ManageGuild),
  new SlashCommandBuilder().setName('reactionrole').setDescription('Rôle donné quand on réagit à un message')
    .addStringOption(o => o.setName('mode').setDescription('Action').setRequired(true)
      .addChoices({ name: 'Ajouter', value: 'add' }, { name: 'Retirer', value: 'remove' }))
    .addStringOption(o => o.setName('message_id').setDescription('ID du message (dans ce salon)').setRequired(true))
    .addStringOption(o => o.setName('emoji').setDescription('Emoji (classique ou personnalisé)').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Rôle à donner (requis pour ajouter)'))
    .setDefaultMemberPermissions(MOD.ManageRoles),
  new SlashCommandBuilder().setName('remind').setDescription('Me rappeler quelque chose plus tard')
    .addIntegerOption(o => o.setName('minutes').setDescription('Dans combien de minutes').setRequired(true).setMinValue(1).setMaxValue(43200))
    .addStringOption(o => o.setName('texte').setDescription('Rappel').setRequired(true).setMaxLength(300)),
  new SlashCommandBuilder().setName('say').setDescription('Faire parler le bot dans ce salon')
    .addStringOption(o => o.setName('message').setDescription('Message').setRequired(true).setMaxLength(1900))
    .setDefaultMemberPermissions(MOD.ManageMessages),
  new SlashCommandBuilder().setName('roleinfo').setDescription('Infos sur un rôle')
    .addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true)),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Infos détaillées du serveur'),
  new SlashCommandBuilder().setName('giveaway').setDescription('Lancer un concours (réaction 🎉)')
    .addIntegerOption(o => o.setName('minutes').setDescription('Durée en minutes').setRequired(true).setMinValue(1).setMaxValue(43200))
    .addStringOption(o => o.setName('lot').setDescription('Ce qu\'on gagne').setRequired(true).setMaxLength(200))
    .addIntegerOption(o => o.setName('gagnants').setDescription('Nombre de gagnants (1 par défaut)').setMinValue(1).setMaxValue(10))
    .setDefaultMemberPermissions(MOD.ManageGuild),
  new SlashCommandBuilder().setName('addrole').setDescription('Donner un rôle à un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true))
    .setDefaultMemberPermissions(MOD.ManageRoles),
  new SlashCommandBuilder().setName('removerole').setDescription('Retirer un rôle à un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true))
    .setDefaultMemberPermissions(MOD.ManageRoles),
  new SlashCommandBuilder().setName('nick').setDescription('Changer le pseudo d\'un membre')
    .addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true))
    .addStringOption(o => o.setName('pseudo').setDescription('Nouveau pseudo (vide = réinitialiser)').setMaxLength(32))
    .setDefaultMemberPermissions(MOD.ManageNicknames),
  new SlashCommandBuilder().setName('announce').setDescription('Poster une annonce (embed) dans ce salon')
    .addStringOption(o => o.setName('titre').setDescription('Titre').setRequired(true).setMaxLength(200))
    .addStringOption(o => o.setName('texte').setDescription('Contenu').setRequired(true).setMaxLength(3500))
    .setDefaultMemberPermissions(MOD.ManageMessages),
  new SlashCommandBuilder().setName('suggest').setDescription('Proposer une idée (vote 👍 / 👎)')
    .addStringOption(o => o.setName('idee').setDescription('Ton idée').setRequired(true).setMaxLength(1000)),
  new SlashCommandBuilder().setName('dice').setDescription('Lancer un dé')
    .addIntegerOption(o => o.setName('faces').setDescription('Nombre de faces (6 par défaut)').setMinValue(2).setMaxValue(1000)),
  new SlashCommandBuilder().setName('coinflip').setDescription('Pile ou face'),
  new SlashCommandBuilder().setName('8ball').setDescription('Pose une question à la boule magique')
    .addStringOption(o => o.setName('question').setDescription('Ta question').setRequired(true).setMaxLength(200)),
].map(c => c.toJSON());

// ---------- helpers ----------
const isVip = (uid, gid) => (db.vips[gid]?.[uid] || 0) > Date.now();
const warnsOf = gid => (db.warns[gid] ||= {});
const activeWarns = (gid, uid) => {             // warns non expirés
  const l = (warnsOf(gid)[uid] || []).filter(w => Date.now() - w.at < WARN_DAYS * 86400000);
  warnsOf(gid)[uid] = l;
  return l;
};
const askLog = new Map(); // userId -> [timestamps]
function askLimit(userId, exempt) {
  if (exempt) return null;
  const now = Date.now();
  const l = (askLog.get(userId) || []).filter(t => now - t < 86400000);
  askLog.set(userId, l);
  if (l.length && now - l[l.length - 1] < ASK_COOLDOWN * 1000)
    return `<a:sentrix_chargement:1563240151604269096> Attends ${Math.ceil((ASK_COOLDOWN * 1000 - (now - l[l.length - 1])) / 1000)} s avant la prochaine question.`;
  if (l.length >= ASK_DAILY) return `<a:sentrix_croix:1563240154666377309> Limite de ${ASK_DAILY} questions par 24 h atteinte.`;
  l.push(now);
  return null;
}
function hierarchyError(i, m) {               // le modérateur doit être au-dessus de sa cible
  if (m.id === i.user.id) return 'Tu ne peux pas te cibler toi-même.';
  if (m.id === i.guild.ownerId) return 'Tu ne peux pas cibler le propriétaire du serveur.';
  if (i.user.id !== i.guild.ownerId && i.member.roles.highest.comparePositionTo(m.roles.highest) <= 0)
    return 'Ce membre a un rôle égal ou supérieur au tien.';
  return null;
}
const sanction = r => r.action === 'ban' ? ' → **banni**' : r.action === 'timeout' ? ' → **mute 1 h**' : '';
const logCh = new Map();
const log = (guild, text) => {
  let ch = logCh.get(guild.id);
  if (!ch || !guild.channels.cache.has(ch.id)) {
    ch = guild.channels.cache.find(c => c.name === 'mod-logs' && c.isTextBased());
    if (ch) logCh.set(guild.id, ch);
  }
  ch?.send(text).catch(() => {});
};
const fetchJson = async (url, opts = {}) => {      // toujours avec un délai max : plus de blocage
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

async function askAI(question) {
  if (!env.OPENAI_API_KEY) throw new UserError('L\'IA n\'est pas configurée.');
  let j;
  try {
    j = await fetchJson('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.OPENAI_MODEL || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'Tu es un assistant Discord utile et concis. Réponds en français.' },
          { role: 'user', content: String(question).slice(0, 1500) },
        ],
        max_tokens: 600,
      }),
    });
  } catch (e) {
    console.error('OpenAI :', e.message);
    throw new UserError(e.name === 'TimeoutError' ? 'L\'IA ne répond pas (délai dépassé).' : 'L\'IA est indisponible, réessaie plus tard.');
  }
  return (j.choices?.[0]?.message?.content || 'Pas de réponse.').slice(0, 1900);
}

let newsCache = { at: 0, text: '' };
async function topNews() {
  if (Date.now() - newsCache.at < 300000) return newsCache.text;   // cache 5 min : réponse instantanée
  const text = await fetchNews();
  newsCache = { at: Date.now(), text };
  return text;
}
async function fetchNews() {
  const ids = await fetchJson('https://hacker-news.firebaseio.com/v0/topstories.json');
  const items = await Promise.all(ids.slice(0, 7).map(id => fetchJson(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)));
  return items.map(i => `• [${i.title}](${i.url || `https://news.ycombinator.com/item?id=${i.id}`}) (${i.score} pts)`).join('\n');
}

// ---------- client ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildModeration, GatewayIntentBits.GuildMessageReactions],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
  makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 50 }),
  sweepers: { ...Options.DefaultSweeperSettings, messages: { interval: 300, lifetime: 900 } },
});

// ne jamais laisser le bot planter pour une erreur isolée
client.on('error', e => console.error('client error:', e));
client.on('shardError', e => console.error('shard error:', e));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));
process.on('uncaughtException', e => console.error('uncaughtException:', e));

const rest = new REST({ version: '10' }).setToken(env.DISCORD_TOKEN);
async function register(id) {
  try {
    await rest.put(Routes.applicationGuildCommands(env.CLIENT_ID, id), { body: commands });
    console.log(`Commandes enregistrées sur le serveur ${id}`);
  } catch (e) {
    console.error(`Commandes NON enregistrées sur ${id} :`, e.message,
      '(réinvite le bot avec le scope applications.commands)');
  }
}

client.once('clientReady', async () => {
  console.log(`Connecté en tant que ${client.user.tag}`);
  const ids = env.GUILD_ID ? [env.GUILD_ID] : [...client.guilds.cache.keys()];
  console.log(`Serveurs : ${client.guilds.cache.size}`);
  if (!client.guilds.cache.size) console.log('Le bot n\'est dans aucun serveur : invite-le avec le lien OAuth2.');
  await Promise.all(ids.map(register));
  migrateLegacy(env.GUILD_ID || (client.guilds.cache.size === 1 ? client.guilds.cache.firstKey() : null));
  if (!env.GUILD_ID && client.guilds.cache.size > 1 && (Object.keys(db.legacy.warns).length || Object.keys(db.legacy.vips).length))
    console.warn('Anciennes données (warns/VIP) non migrées : plusieurs serveurs et GUILD_ID vide. Renseigne GUILD_ID.');
  client.guilds.cache.forEach(g => { if (g.memberCount <= 5000) g.members.fetch().catch(() => {}); });   // gros serveurs : on évite un fetch complet
});

client.on('messageCreate', async m => {
  if (m.linkDeleted || m.author.bot || !m.guild || !m.mentions.users.has(client.user.id)) return;
  const q = m.content.replace(/<@!?\d+>/g, '').trim();
  if (!q) return m.reply('Pose-moi une question après la mention 🙂').catch(() => {});
  const admin = m.member?.permissions.has(MOD.Administrator);
  if (!isVip(m.author.id, m.guild.id) && !admin) return m.reply('<a:sentrix_lock:1555730604283273306> Réservé aux VIP — voir `/vip`.').catch(() => {});
  const lim = askLimit(m.author.id, admin);
  if (lim) return m.reply(lim).catch(() => {});
  try {
    await m.channel.sendTyping();
    await m.reply(await askAI(q));
  } catch (e) {
    console.error(e);
    m.reply(`Erreur : ${e instanceof UserError ? e.message : 'une erreur est survenue.'}`).catch(() => {});
  }
});

client.on('guildCreate', g => register(g.id));

// Expiration des VIP toutes les 10 min
setInterval(async () => {
  for (const [gid, map] of Object.entries(db.vips)) {
    const guild = client.guilds.cache.get(gid);
    for (const [id, exp] of Object.entries(map)) {
      if (exp > Date.now()) continue;
      delete map[id]; save();
      if (env.VIP_ROLE_ID && guild) {
        const m = await guild.members.fetch(id).catch(() => null);
        m?.roles.remove(env.VIP_ROLE_ID).catch(() => {});
      }
    }
  }
}, 600000);

client.on('interactionCreate', async i => {
  if (i.isButton() && i.customId === 'ticket_close') {
    const owner = Object.keys(db.tickets).find(k => db.tickets[k] === i.channelId);
    const staff = i.memberPermissions?.has(MOD.ManageMessages);
    if (i.user.id !== owner && !staff) return i.reply({ content: 'Tu ne peux pas fermer ce ticket.', flags: MessageFlags.Ephemeral });
    if (owner) { delete db.tickets[owner]; save(); }
    await i.reply('<a:sentrix_lock:1555730604283273306> Ticket fermé, suppression du salon dans 5 secondes…');
    return setTimeout(() => i.channel.delete().catch(() => {}), 5000);
  }
  if (i.isButton() && i.customId === 'antieveryone_confirm') {
    if (!i.memberPermissions?.has(MOD.Administrator)) return i.reply({ content: 'Réservé aux administrateurs.', flags: MessageFlags.Ephemeral });
    await i.update({ content: '<a:sentrix_chargement:1563240151604269096> Application en cours…', components: [] });
    const st = (db.settings[i.guild.id] ||= {});
    st.antieveryone = true; st.everyonePerms ||= {};
    let done = 0;
    for (const role of i.guild.roles.cache.values()) {   // inclut @everyone
      if (role.managed || role.permissions.has(MOD.Administrator) || !role.permissions.has(MOD.MentionEveryone)) continue;
      if (await role.setPermissions(role.permissions.remove(MOD.MentionEveryone), 'Anti-everyone').then(() => true, () => false)) { done++; st.everyonePerms[role.id] = true; }
    }
    save();
    log(i.guild, `<a:sentrix_alert:1555730449433755658> Anti-everyone activé par ${i.user.tag} (${done} rôle(s) modifié(s))`);
    return i.editReply(`<a:sentrix_alert:1555730449433755658> Anti @everyone/@here **activé** (${done} rôle(s) modifié(s)). Premier ping : avertissement, récidive : expulsion. \`/antieveryone off\` rend les permissions retirées.`);
  }
  if (!i.isChatInputCommand()) return;
  const opt = n => i.options.get(n)?.value;
  const target = () => i.options.getMember('membre');
  try {
    switch (i.commandName) {
      case 'ban': case 'kick': {
        const m = target();
        if (!m) return i.reply({ content: 'Membre introuvable.', flags: MessageFlags.Ephemeral });
        const he = hierarchyError(i, m);
        if (he) return i.reply({ content: he, flags: MessageFlags.Ephemeral });
        const ok = i.commandName === 'ban' ? m.bannable : m.kickable;
        if (!ok) return i.reply({ content: 'Je ne peux pas sanctionner ce membre.', flags: MessageFlags.Ephemeral });
        const reason = opt('raison') || 'Aucune raison';
        await i.deferReply();                          // accusé immédiat, l'action Discord se fait ensuite
        await (i.commandName === 'ban' ? m.ban({ reason }) : m.kick(reason));
        log(i.guild, `<a:sentrix_c_ban:1567599520412602498> **${i.commandName}** ${m.user.tag} par ${i.user.tag} — ${reason}`);
        return i.editReply(`<a:sentrix_valide:1563240161704419379> ${m.user.tag} : ${i.commandName} (${reason})`);
      }
      case 'timeout': {
        const m = target();
        if (!m?.moderatable) return i.reply({ content: 'Impossible de mute ce membre.', flags: MessageFlags.Ephemeral });
        const he = hierarchyError(i, m);
        if (he) return i.reply({ content: he, flags: MessageFlags.Ephemeral });
        await i.deferReply();
        await m.timeout(opt('minutes') * 60000, opt('raison') || undefined);
        log(i.guild, `<a:sentrix_c_mute:1567599975465099385> timeout ${m.user.tag} ${opt('minutes')} min par ${i.user.tag}`);
        return i.editReply(`<a:sentrix_c_mute:1567599975465099385> ${m.user.tag} mute ${opt('minutes')} min.`);
      }
      case 'warn': {
        const u = i.options.getUser('membre');
        const tm = target();
        if (tm) { const he = hierarchyError(i, tm); if (he) return i.reply({ content: he, flags: MessageFlags.Ephemeral }); }
        await i.deferReply();
        const r = await addWarn(i.guild, u, opt('raison'), i.user.tag);
        return i.editReply(`<a:sentrix_c_warn:1567600198836817941> ${u.tag} averti (${r.n}/${MAX_WARNS})${sanction(r)} : ${opt('raison')}`);
      }
      case 'warnings': {
        const u = i.options.getUser('membre');
        const w = activeWarns(i.guild.id, u.id);
        return i.reply({
          content: w.length ? w.map((x, n) => `${n + 1}. ${x.reason} — ${x.by} (<t:${Math.floor(x.at / 1000)}:d>)`).join('\n') + `\n_Les warns expirent après ${WARN_DAYS} jours._` : 'Aucun warn.',
          flags: MessageFlags.Ephemeral,
        });
      }
      case 'clear': {
        const want = opt('nombre');
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const d = await i.channel.bulkDelete(want, true);
        return i.editReply({ content: `<a:sentrix_c_trash:1567600148060569720> ${d.size} message(s) supprimé(s).` +
          (d.size < want ? '\nLes autres ont plus de 14 jours : Discord ne permet pas de les supprimer en masse.' : '') });
      }
      case 'vip': {
        const e = new EmbedBuilder().setTitle('⭐ VIP').setColor(0xf1c40f)
          .setDescription(
            `**Prix : ${env.VIP_PRICE || 1} €** (30 jours)\n` +
            `Avantages : commande \`/ask\` (IA), salons VIP, rôle exclusif.\n\n` +
            `**PayPal :** ${env.PAYPAL_LINK || 'non configuré'}\n` +
            `**LTC :** \`${env.LTC_ADDRESS || 'non configurée'}\`\n\n` +
            `Après paiement, envoie la preuve à un admin : il activera ton VIP avec \`/vip-grant\`.`)
          .setFooter({ text: isVip(i.user.id, i.guild.id) ? `Ton VIP expire le ${new Date(db.vips[i.guild.id][i.user.id]).toLocaleDateString('fr-FR')}` : 'Tu n\'es pas VIP' });
        return i.reply({ embeds: [e] });
      }
      case 'vip-grant': {
        const m = target();
        if (!m) return i.reply({ content: 'Membre introuvable.', flags: MessageFlags.Ephemeral });
        const days = opt('jours') || 30;
        await i.deferReply();
        const gv = (db.vips[i.guild.id] ||= {});
        gv[m.id] = Math.max(gv[m.id] || 0, Date.now()) + days * 86400000;
        save();
        if (env.VIP_ROLE_ID) await m.roles.add(env.VIP_ROLE_ID).catch(() => {});
        log(i.guild, `<a:sentrix_c_winner:1567600220206928019> VIP +${days}j pour ${m.user.tag} par ${i.user.tag}`);
        return i.editReply(`<a:sentrix_c_winner:1567600220206928019> ${m.user.tag} est VIP pour ${days} jours.`);
      }
      case 'vip-revoke': {
        const m = target();
        if (!m) return i.reply({ content: 'Membre introuvable.', flags: MessageFlags.Ephemeral });
        await i.deferReply();
        delete db.vips[i.guild.id]?.[m.id]; save();
        if (env.VIP_ROLE_ID) await m.roles.remove(env.VIP_ROLE_ID).catch(() => {});
        return i.editReply(`VIP retiré à ${m.user.tag}.`);
      }
      case 'antilink': {
        const st = (db.settings[i.guild.id] ||= {});
        if (opt('mode') !== 'status') { st.antilink = opt('mode') === 'on'; save(); log(i.guild, `<a:sentrix_c_antiscam:1567599480776433725> Anti-lien ${st.antilink ? 'activé' : 'désactivé'} par ${i.user.tag}`); }
        return i.reply(`<a:sentrix_c_antiscam:1567599480776433725> Anti-lien : **${st.antilink ? 'activé' : 'désactivé'}**`);
      }
      case 'arewelegit': {
        const msg = await i.channel.send(
          '# **Are we legit ?**\n\n> ✅ = *Legit*\n\n> ❌ = *Ban* **( without proof )**');
        await msg.react('✅');
        await msg.react('❌');
        db.polls.push(msg.id); if (db.polls.length > 50) db.polls.splice(0, db.polls.length - 50); save();
        return i.reply({ content: 'Vote posté <a:sentrix_valide:1563240161704419379>', flags: MessageFlags.Ephemeral });
      }
      case 'antieveryone': {
        const st = (db.settings[i.guild.id] ||= {});
        const mode = opt('mode');
        if (mode === 'status') return i.reply(`<a:sentrix_alert:1555730449433755658> Anti @everyone/@here : **${st.antieveryone ? 'activé' : 'désactivé'}**`);
        if (mode === 'off') {
          await i.deferReply();
          st.antieveryone = false;
          let back = 0;
          for (const rid of Object.keys(st.everyonePerms || {})) {       // rend les permissions retirées par /antieveryone on
            const role = i.guild.roles.cache.get(rid);
            if (role && await role.setPermissions(role.permissions.add(MOD.MentionEveryone), 'Anti-everyone désactivé').then(() => true, () => false)) back++;
          }
          st.everyonePerms = {}; save();
          log(i.guild, `<a:sentrix_alert:1555730449433755658> Anti-everyone désactivé par ${i.user.tag} (${back} rôle(s) restauré(s))`);
          return i.editReply(`<a:sentrix_alert:1555730449433755658> Anti @everyone/@here **désactivé** (${back} rôle(s) retrouvent le droit de ping).`);
        }
        return i.reply({
          content: '<a:sentrix_c_warn:1567600198836817941> Cette action retire le droit @everyone/@here à **tous** les rôles (restaurable avec `/antieveryone off`). Confirmer ?',
          flags: MessageFlags.Ephemeral,
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('antieveryone_confirm').setLabel('Confirmer').setStyle(ButtonStyle.Danger))],
        });
      }
      case 'antibot': {
        const st = (db.settings[i.guild.id] ||= {});
        if (opt('mode') !== 'status') { st.antibot = opt('mode') === 'on'; save(); log(i.guild, `<a:sentrix_c_bot:1567599527765086399> Anti-bot ${st.antibot ? 'activé' : 'désactivé'} par ${i.user.tag}`); }
        return i.reply(`<a:sentrix_c_bot:1567599527765086399> Anti-bot : **${st.antibot ? 'activé' : 'désactivé'}**${st.antibot ? ' (les bots qui rejoignent sont expulsés, sauf ceux de WHITELIST_IDS)' : ''}`);
      }
      case 'antinuke': {
        const st = (db.settings[i.guild.id] ||= {});
        const m = opt('mode');
        if (m === 'on' || m === 'save') {
          await i.deferReply();
          if (m === 'on') st.antinuke = true;
          await backupGuild(i.guild); save();
          log(i.guild, `<a:sentrix_bouclier:1563240148030857268> Anti-nuke ${m === 'on' ? 'activé' : 'sauvegarde actualisée'} par ${i.user.tag}`);
          return i.editReply(`<a:sentrix_bouclier:1563240148030857268> ${m === 'on' ? 'Anti-nuke **activé**. ' : ''}Sauvegarde faite : nom, photo et ${Object.keys(bk(i.guild.id).channels).length} salon(s).`);
        }
        if (m === 'off') { st.antinuke = false; save(); log(i.guild, `<a:sentrix_bouclier:1563240148030857268> Anti-nuke désactivé par ${i.user.tag}`); }
        if (m === 'restore') {
          await i.deferReply();
          const r = await restoreAll(i.guild);
          log(i.guild, `<a:sentrix_bouclier:1563240148030857268> Restauration manuelle par ${i.user.tag} : ${r.n}/${r.total} salon(s) recréé(s)`);
          return i.editReply(`<a:sentrix_bouclier:1563240148030857268> Nom et photo restaurés, ${r.n}/${r.total} salon(s) manquant(s) recréé(s).`);
        }
        return i.reply(`<a:sentrix_bouclier:1563240148030857268> Anti-nuke : **${st.antinuke ? 'activé' : 'désactivé'}**` +
          (st.antinuke ? '\n• Salon créé (sauf par moi / WHITELIST_IDS) → supprimé\n• Salon supprimé → recréé\n• Nom / photo du serveur modifiés → restaurés\n• 3 actions destructrices en 10 s → ban' : ''));
      }
      case 'attention': {
        const logo = env.LOGO_URL || i.guild.iconURL({ size: 256 });
        const e = new EmbedBuilder().setColor(0xe74c3c)
          .setTitle('⚠️ ATTENTION ⚠️')
          .setDescription('**Nous ne sommes pas responsables de l\'usage des techs disponibles !**\n\n✅ Faites-en bonne utilisation !')
          .setFooter({ text: i.guild.name, iconURL: logo || undefined });
        if (logo) e.setThumbnail(logo);
        await i.channel.send({ embeds: [e] });
        return i.reply({ content: 'Avertissement posté <a:sentrix_valide:1563240161704419379>', flags: MessageFlags.Ephemeral });
      }
      case 'antiraid': {
        const st = (db.settings[i.guild.id] ||= {});
        const m = opt('mode');
        if (m === 'on' || m === 'off') { st.antiraid = m === 'on'; save(); log(i.guild, `<a:sentrix_alerte:1563240138476228729> Anti-raid ${st.antiraid ? 'activé' : 'désactivé'} par ${i.user.tag}`); }
        if (m === 'lockdown') { if (st.antiraid === false) { st.antiraid = true; save(); } startRaid(i.guild, `lancé par ${i.user.tag}`); }
        if (m === 'unlock') { raidUntil.delete(i.guild.id); log(i.guild, `<a:sentrix_valide:1563240161704419379> Mode raid arrêté par ${i.user.tag}`); }
        const on = raidOn(i.guild), act = raidActive(i.guild);
        return i.reply(`<a:sentrix_alerte:1563240138476228729> Anti-raid : **${on ? 'activé' : 'désactivé'}** — mode raid : **${act ? `ACTIF (encore ${Math.ceil((raidUntil.get(i.guild.id) - Date.now()) / 60000)} min)` : 'inactif'}**\n` +
          `• Déclenchement : ${RAID_JOINS} arrivées en ${RAID_SECONDS}s\n• Durée : ${RAID_LOCK_MIN} min\n` +
          `• Pendant le raid : ${RAID_STRICT ? 'tous les arrivants' : `comptes < ${RAID_MIN_AGE_DAYS} jours ou sans avatar`} → ${RAID_BAN ? 'ban' : 'kick'}`);
      }
      case 'stats': {
        await i.deferReply();
        const g = i.guild;
        const members = g.members.cache;
        const bots = members.filter(m => m.user.bot).size;
        const ch = g.channels.cache;
        const vips = Object.values(db.vips[g.id] || {}).filter(t => t > Date.now()).length;
        const warns = Object.values(warnsOf(g.id)).reduce((a, w) => a + w.length, 0);
        const up = Math.floor(process.uptime());
        const e = new EmbedBuilder().setTitle(`📊 ${g.name}`).setColor(0x2ecc71)
          .setThumbnail(g.iconURL())
          .addFields(
            { name: '👥 Membres', value: `${g.memberCount} (${g.memberCount - bots} humains, ${bots} bots)`, inline: true },
            { name: '⭐ VIP actifs', value: String(vips), inline: true },
            { name: '⚠️ Warns donnés', value: String(warns), inline: true },
            { name: '💬 Salons', value: `${ch.filter(c => c.isTextBased() && !c.isVoiceBased()).size} textuels, ${ch.filter(c => c.isVoiceBased()).size} vocaux`, inline: true },
            { name: '🎭 Rôles', value: String(g.roles.cache.size - 1), inline: true },
            { name: '💎 Boosts', value: `${g.premiumSubscriptionCount || 0} (niveau ${g.premiumTier})`, inline: true },
            { name: '🔗 Anti-lien', value: db.settings[g.id]?.antilink ? 'activé' : 'désactivé', inline: true },
            { name: '📅 Créé le', value: `<t:${Math.floor(g.createdTimestamp / 1000)}:D>`, inline: true },
            { name: '🤖 Bot', value: `${client.ws.ping} ms · en ligne depuis ${Math.floor(up / 3600)}h${String(Math.floor(up % 3600 / 60)).padStart(2, '0')}`, inline: true },
          );
        return i.editReply({ embeds: [e] });
      }
      case 'technews': {
        await i.deferReply();
        return i.editReply({ embeds: [new EmbedBuilder().setTitle('📰 Actus tech').setDescription(await topNews()).setColor(0x3498db)] });
      }
      case 'ping': return i.reply(`🏓 Pong ! API : **${client.ws.ping} ms** · réponse : **${Date.now() - i.createdTimestamp} ms**`);
      case 'avatar': {
        const u = i.options.getUser('membre') || i.user;
        return i.reply({ embeds: [new EmbedBuilder().setTitle(`Avatar de ${u.tag}`).setColor(0x3498db).setImage(u.displayAvatarURL({ size: 1024 }))] });
      }
      case 'userinfo': {
        const u = i.options.getUser('membre') || i.user;
        const m = i.options.getMember('membre') || (u.id === i.user.id ? i.member : null);
        const roles = m ? m.roles.cache.filter(r => r.id !== i.guild.id).sort((a, b) => b.position - a.position).map(r => r.toString()).slice(0, 15).join(' ') || 'Aucun' : 'Pas sur le serveur';
        const e = new EmbedBuilder().setTitle(`👤 ${u.tag}`).setColor(0x9b59b6).setThumbnail(u.displayAvatarURL({ size: 256 }))
          .addFields(
            { name: 'ID', value: u.id, inline: true },
            { name: 'Compte créé', value: `<t:${Math.floor(u.createdTimestamp / 1000)}:R>`, inline: true },
            { name: 'A rejoint', value: m?.joinedTimestamp ? `<t:${Math.floor(m.joinedTimestamp / 1000)}:R>` : '—', inline: true },
            { name: 'VIP', value: isVip(u.id, i.guild.id) ? `jusqu'au ${new Date(db.vips[i.guild.id][u.id]).toLocaleDateString('fr-FR')}` : 'Non', inline: true },
            { name: 'Warns actifs', value: String(activeWarns(i.guild.id, u.id).length), inline: true },
            { name: 'Bot', value: u.bot ? 'Oui' : 'Non', inline: true },
            { name: 'Rôles', value: roles.slice(0, 1000) },
          );
        return i.reply({ embeds: [e] });
      }
      case 'unban': {
        const id = String(opt('id')).trim();
        if (!/^\d{15,25}$/.test(id)) return i.reply({ content: 'ID invalide.', flags: MessageFlags.Ephemeral });
        await i.deferReply();
        const ok = await i.guild.members.unban(id, `Par ${i.user.tag}`).then(() => true, () => false);
        if (ok) log(i.guild, `🔓 <@${id}> débanni par ${i.user.tag}`);
        return i.editReply(ok ? `✅ <@${id}> a été débanni.` : 'Cet utilisateur n\'est pas banni (ou ID introuvable).');
      }
      case 'untimeout': {
        const m = target();
        if (!m?.moderatable) return i.reply({ content: 'Impossible de modifier ce membre.', flags: MessageFlags.Ephemeral });
        await i.deferReply();
        await m.timeout(null, `Par ${i.user.tag}`);
        log(i.guild, `🔊 ${m.user.tag} unmute par ${i.user.tag}`);
        return i.editReply(`🔊 ${m.user.tag} peut de nouveau parler.`);
      }
      case 'clearwarns': {
        const u = i.options.getUser('membre');
        const n = activeWarns(i.guild.id, u.id).length;
        warnsOf(i.guild.id)[u.id] = []; save();
        log(i.guild, `🧽 Warns de ${u.tag} effacés (${n}) par ${i.user.tag}`);
        return i.reply(`🧽 ${n} warn(s) effacé(s) pour ${u.tag}.`);
      }
      case 'slowmode': {
        await i.deferReply();
        await i.channel.setRateLimitPerUser(opt('secondes'), `Par ${i.user.tag}`);
        return i.editReply(opt('secondes') ? `🐌 Mode lent : **${opt('secondes')} s** dans ce salon.` : '🐌 Mode lent désactivé.');
      }
      case 'lock': case 'unlock': {
        const lock = i.commandName === 'lock';
        await i.deferReply();
        await i.channel.permissionOverwrites.edit(i.guild.roles.everyone, { SendMessages: lock ? false : null }, { reason: `Par ${i.user.tag}` });
        log(i.guild, `${lock ? '🔒' : '🔓'} ${i.channel} ${lock ? 'verrouillé' : 'déverrouillé'} par ${i.user.tag}`);
        return i.editReply(lock ? '🔒 Salon verrouillé.' : '🔓 Salon déverrouillé.');
      }
      case 'poll': {
        const msg = await i.reply({ embeds: [new EmbedBuilder().setTitle('📊 Sondage').setDescription(`**${opt('question')}**`).setColor(0xf39c12).setFooter({ text: `Par ${i.user.tag}` })], fetchReply: true });
        await msg.react('👍').catch(() => {});
        await msg.react('👎').catch(() => {});
        return;
      }
      case 'welcome': {
        const st = (db.settings[i.guild.id] ||= {});
        const mode = opt('mode');
        if (mode === 'set') {
          const ch = i.options.getChannel('salon');
          if (!ch && !st.welcomeChannel) return i.reply({ content: 'Indique un salon.', flags: MessageFlags.Ephemeral });
          if (ch) st.welcomeChannel = ch.id;
          if (opt('message')) st.welcomeMsg = opt('message');
          save();
        } else if (mode === 'off') { st.welcomeChannel = null; save(); }
        else if (mode === 'test') {
          if (!st.welcomeChannel) return i.reply({ content: 'Bienvenue non configuré.', flags: MessageFlags.Ephemeral });
          await sendWelcome(i.member);
        }
        return i.reply({ content: st.welcomeChannel
          ? `👋 Bienvenue : **activé** dans <#${st.welcomeChannel}>\n> ${welcomeText(st, i.member)}`
          : '👋 Bienvenue : **désactivé**', flags: MessageFlags.Ephemeral });
      }
      case 'reactionrole': {
        const key = emojiKey(opt('emoji'));
        const mid = String(opt('message_id')).trim();
        const rr = ((db.rr[i.guild.id] ||= {})[mid] ||= {});
        if (opt('mode') === 'remove') {
          delete rr[key]; if (!Object.keys(rr).length) delete db.rr[i.guild.id][mid]; save();
          return i.reply({ content: 'Rôle par réaction retiré.', flags: MessageFlags.Ephemeral });
        }
        const role = i.options.getRole('role');
        if (!role) return i.reply({ content: 'Indique le rôle à donner.', flags: MessageFlags.Ephemeral });
        const me = i.guild.members.me;
        if (role.managed || role.id === i.guild.id || role.position >= me.roles.highest.position)
          return i.reply({ content: 'Je ne peux pas donner ce rôle (rôle géré, @everyone ou au-dessus du mien).', flags: MessageFlags.Ephemeral });
        if (role.permissions.has([MOD.Administrator]) || role.permissions.has(MOD.ManageRoles) || role.permissions.has(MOD.ManageGuild))
          return i.reply({ content: 'Rôle trop sensible pour être donné par réaction.', flags: MessageFlags.Ephemeral });
        if (i.user.id !== i.guild.ownerId && role.position >= i.member.roles.highest.position)
          return i.reply({ content: 'Ce rôle est égal ou supérieur au tien.', flags: MessageFlags.Ephemeral });
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const msg = await i.channel.messages.fetch(mid).catch(() => null);
        if (!msg) return i.editReply('Message introuvable dans ce salon.');
        if (!await msg.react(key).then(() => true, () => false)) return i.editReply('Emoji invalide ou inaccessible.');
        rr[key] = role.id; save();
        return i.editReply(`✅ Réagir avec ${opt('emoji')} sur ce message donne le rôle ${role}.`);
      }
      case 'remind': {
        if (db.reminders.filter(r => r.uid === i.user.id).length >= 10)
          return i.reply({ content: 'Tu as déjà 10 rappels en attente.', flags: MessageFlags.Ephemeral });
        const at = Date.now() + opt('minutes') * 60000;
        db.reminders.push({ uid: i.user.id, cid: i.channelId, at, text: opt('texte') }); save();
        return i.reply({ content: `⏰ Je te rappelle <t:${Math.floor(at / 1000)}:R> : ${opt('texte')}`, flags: MessageFlags.Ephemeral });
      }
      case 'say': {
        await i.channel.send({ content: opt('message'), allowedMentions: { parse: [] } });
        log(i.guild, `📣 /say par ${i.user.tag} dans ${i.channel}`);
        return i.reply({ content: 'Envoyé ✅', flags: MessageFlags.Ephemeral });
      }
      case 'roleinfo': {
        const r = i.options.getRole('role');
        const e = new EmbedBuilder().setTitle(`🎭 ${r.name}`).setColor(r.color || 0x95a5a6)
          .addFields(
            { name: 'ID', value: r.id, inline: true },
            { name: 'Membres', value: String(r.members.size), inline: true },
            { name: 'Position', value: String(r.position), inline: true },
            { name: 'Mentionnable', value: r.mentionable ? 'Oui' : 'Non', inline: true },
            { name: 'Affiché à part', value: r.hoist ? 'Oui' : 'Non', inline: true },
            { name: 'Admin', value: r.permissions.has(MOD.Administrator) ? 'Oui' : 'Non', inline: true },
            { name: 'Créé', value: `<t:${Math.floor(r.createdTimestamp / 1000)}:R>`, inline: true },
          );
        return i.reply({ embeds: [e] });
      }
      case 'serverinfo': {
        const g = i.guild;
        const e = new EmbedBuilder().setTitle(`🏰 ${g.name}`).setColor(0x1abc9c).setThumbnail(g.iconURL())
          .addFields(
            { name: 'Propriétaire', value: `<@${g.ownerId}>`, inline: true },
            { name: 'ID', value: g.id, inline: true },
            { name: 'Créé', value: `<t:${Math.floor(g.createdTimestamp / 1000)}:R>`, inline: true },
            { name: 'Membres', value: String(g.memberCount), inline: true },
            { name: 'Salons', value: String(g.channels.cache.size), inline: true },
            { name: 'Rôles', value: String(g.roles.cache.size - 1), inline: true },
            { name: 'Emojis', value: String(g.emojis.cache.size), inline: true },
            { name: 'Boosts', value: `${g.premiumSubscriptionCount || 0} (niveau ${g.premiumTier})`, inline: true },
            { name: 'Vérification', value: String(g.verificationLevel), inline: true },
          );
        return i.reply({ embeds: [e] });
      }
      case 'giveaway': {
        const at = Date.now() + opt('minutes') * 60000, n = opt('gagnants') || 1;
        const msg = await i.channel.send({ embeds: [new EmbedBuilder().setTitle('🎉 CONCOURS 🎉').setColor(0xe91e63)
          .setDescription(`**${opt('lot')}**\n\nRéagis avec 🎉 pour participer !\nFin : <t:${Math.floor(at / 1000)}:R> · ${n} gagnant(s)`)
          .setFooter({ text: `Organisé par ${i.user.tag}` })] });
        await msg.react('🎉').catch(() => {});
        db.giveaways.push({ gid: i.guild.id, cid: i.channelId, mid: msg.id, at, prize: opt('lot'), winners: n }); save();
        return i.reply({ content: 'Concours lancé ✅', flags: MessageFlags.Ephemeral });
      }
      case 'addrole': case 'removerole': {
        const m = target(), role = i.options.getRole('role');
        if (!m) return i.reply({ content: 'Membre introuvable.', flags: MessageFlags.Ephemeral });
        const me = i.guild.members.me, owner = i.user.id === i.guild.ownerId;
        if (role.managed || role.id === i.guild.id || role.position >= me.roles.highest.position)
          return i.reply({ content: 'Je ne peux pas gérer ce rôle (géré, @everyone ou au-dessus du mien).', flags: MessageFlags.Ephemeral });
        if (!owner && role.position >= i.member.roles.highest.position)
          return i.reply({ content: 'Ce rôle est égal ou supérieur au tien.', flags: MessageFlags.Ephemeral });
        if (!owner && role.permissions.has(MOD.Administrator))
          return i.reply({ content: 'Seul le propriétaire peut gérer un rôle administrateur.', flags: MessageFlags.Ephemeral });
        await i.deferReply();
        const add = i.commandName === 'addrole';
        await m.roles[add ? 'add' : 'remove'](role, `Par ${i.user.tag}`);
        log(i.guild, `🎭 Rôle ${role.name} ${add ? 'donné à' : 'retiré à'} ${m.user.tag} par ${i.user.tag}`);
        return i.editReply(`✅ Rôle **${role.name}** ${add ? 'donné à' : 'retiré à'} ${m.user.tag}.`);
      }
      case 'nick': {
        const m = target();
        if (!m?.manageable) return i.reply({ content: 'Impossible de modifier ce membre.', flags: MessageFlags.Ephemeral });
        const he = m.id === i.user.id ? null : hierarchyError(i, m);
        if (he) return i.reply({ content: he, flags: MessageFlags.Ephemeral });
        await i.deferReply();
        await m.setNickname(opt('pseudo') || null, `Par ${i.user.tag}`);
        return i.editReply(`✅ Pseudo de ${m.user.tag} ${opt('pseudo') ? `changé en **${opt('pseudo')}**` : 'réinitialisé'}.`);
      }
      case 'announce': {
        await i.channel.send({ embeds: [new EmbedBuilder().setTitle(opt('titre')).setDescription(opt('texte')).setColor(0x3498db)
          .setFooter({ text: i.guild.name, iconURL: i.guild.iconURL() || undefined }).setTimestamp()], allowedMentions: { parse: [] } });
        log(i.guild, `📣 Annonce par ${i.user.tag} dans ${i.channel}`);
        return i.reply({ content: 'Annonce postée ✅', flags: MessageFlags.Ephemeral });
      }
      case 'suggest': {
        const msg = await i.reply({ embeds: [new EmbedBuilder().setTitle('💡 Suggestion').setDescription(opt('idee')).setColor(0x2ecc71)
          .setFooter({ text: `Par ${i.user.tag}`, iconURL: i.user.displayAvatarURL() })], fetchReply: true });
        await msg.react('👍').catch(() => {}); await msg.react('👎').catch(() => {});
        return;
      }
      case 'dice': { const f = opt('faces') || 6; return i.reply(`🎲 Dé à ${f} faces : **${1 + Math.floor(Math.random() * f)}**`); }
      case 'coinflip': return i.reply(`🪙 **${Math.random() < 0.5 ? 'Pile' : 'Face'}** !`);
      case '8ball': {
        const A = ['Oui, sans aucun doute.', 'C\'est certain.', 'Très probablement.', 'Les signes disent oui.', 'Redemande plus tard.',
          'Impossible à prédire maintenant.', 'Mieux vaut ne pas te le dire.', 'Ne compte pas dessus.', 'Ma réponse est non.', 'Très improbable.'];
        return i.reply(`🎱 **${opt('question')}**\n${A[Math.floor(Math.random() * A.length)]}`);
      }
      case 'ask': {
        const admin = i.memberPermissions?.has(MOD.Administrator);
        if (!isVip(i.user.id, i.guild.id) && !admin) return i.reply({ content: '<a:sentrix_lock:1555730604283273306> Réservé aux VIP — voir `/vip`.', flags: MessageFlags.Ephemeral });
        const lim = askLimit(i.user.id, admin);
        if (lim) return i.reply({ content: lim, flags: MessageFlags.Ephemeral });
        await i.deferReply();
        return i.editReply(await askAI(opt('question')));
      }
    }
  } catch (err) {
    console.error(err);
    const msg = { content: `Erreur : ${err instanceof UserError ? err.message : 'une erreur est survenue (voir les logs du bot).'}`, flags: MessageFlags.Ephemeral };
    (i.deferred || i.replied ? i.followUp(msg) : i.reply(msg)).catch(() => {});
  }
});


// ================= PROTECTIONS =================
async function addWarn(guild, user, reason, by = 'AutoMod', soft = false) {
  const list = activeWarns(guild.id, user.id);
  list.push({ reason, by, at: Date.now() });
  save();
  log(guild, `<a:sentrix_c_warn:1567600198836817941> warn ${user.tag} (${list.length}/${MAX_WARNS}) par ${by} — ${reason}`);
  const n = list.length;
  let action = null;
  if (n >= MAX_WARNS) {
    if (soft) {      // filtre d'insultes : jamais de ban automatique, mute 1 h puis compteur remis à zéro
      const m = await guild.members.fetch(user.id).catch(() => null);
      action = await (m ? m.timeout(3600000, `${MAX_WARNS} warns (${reason})`).then(() => 'timeout', () => null) : null);
      if (action) { warnsOf(guild.id)[user.id] = []; save(); log(guild, `<a:sentrix_c_mute:1567599975465099385> ${user.tag} mute 1 h (${MAX_WARNS} warns)`); }
    } else {
      action = await guild.members.ban(user.id, { reason: `${MAX_WARNS} warns (dernier : ${reason})` })
        .then(() => { log(guild, `<a:sentrix_c_ban:1567599520412602498> ${user.tag} banni automatiquement (${MAX_WARNS} warns)`); return 'ban'; })
        .catch(e => { log(guild, `<a:sentrix_croix:1563240154666377309> Impossible de bannir ${user.tag} : ${e.message}`); return null; });
    }
  }
  return { n, action };
}


// ---------- filtre d'insultes ----------
const norm = t => ' ' + t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/0/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4|@/g, 'a').replace(/5|\$/g, 's').replace(/7/g, 't')
  .replace(/[^a-z]+/g, ' ').replace(/(?<= |^)(?:[a-z](?: |$)){2,}/g, x => x.replace(/ /g, '') + ' ').replace(/(.)\1+/g, '$1') + ' ';
const BASE_WORDS = [
  'ntm', 'ntgrm', 'fdp', 'pute', 'putes', 'putain', 'salope', 'salopes', 'salaud', 'connard', 'connards',
  'connasse', 'encule', 'enculee', 'enculer', 'enculees', 'batard', 'batards', 'nique', 'niquer', 'niquez',
  'ta gueule', 'ferme ta gueule', 'nique ta mere', 'nique ta race', 'fils de pute', 'fils de chien',
  'sale pute', 'sale chien', 'sale merde', 'merdeux', 'debile', 'abruti', 'abrutie', 'mongol', 'trou du cul',
  'va te faire foutre', 'vtff', 'cretin', 'cretine', 'ordure', 'grosse merde', 'ta mere la pute',
];
const EXTRA = (env.BAD_WORDS || '').split(',').map(x => x.trim()).filter(Boolean);
const BAD = [...BASE_WORDS, ...EXTRA].map(w => norm(w).trim()).filter(Boolean);
const hasInsult = text => { const n = norm(text); return BAD.some(w => n.includes(` ${w} `)); };

// ---------- anti-lien ----------
const LINK_RE = /(https?:\/\/|www\.|discord(app)?\.(gg|com\/invite)|\b[a-z0-9-]+\.(com|fr|net|org|io|gg|xyz|me|tv|co|ly|link|app|dev|ru|cc|tk|to|info|shop|store|site|online|club|top)\b)/i;

// ---------- anti-lien (prioritaire, sans sanction, optimisé pour les rafales) ----------
// 1er lien : suppression immédiate. Pendant une rafale : suppression GROUPÉE (bulkDelete,
// jusqu'à 100 messages en une seule requête) pour ne pas se heurter aux limites de débit Discord.
const linkQ = new Map();     // channelId -> { ids: [], timer, burstUntil }
const linkNotice = new Map(); // channelId -> dernier avertissement
function flushLinks(channel, q) {
  q.timer = null;
  const ids = q.ids.splice(0, 100);
  if (!ids.length) return;
  (ids.length === 1 ? channel.messages.delete(ids[0]) : channel.bulkDelete(ids, true)).catch(() => {});
  if (q.ids.length) q.timer = setTimeout(() => flushLinks(channel, q), 50);
}
function linkGuard(m) {
  if (!m.guild || !m.content || m.author?.id === client.user.id) return;
  if (m.author?.bot && !m.webhookId) return;
  if (!db.settings[m.guild.id]?.antilink) return;
  if (!LINK_RE.test(m.content)) return;
  const mem = m.member || m.guild.members.cache.get(m.author.id);
  if (!mem && !m.webhookId) return;
  if (WHITELIST.includes(m.author.id) || mem?.permissions.has(MOD.ManageMessages)) return;

  m.linkDeleted = true;   // les autres modules (spam, insultes, IA) ignorent ce message : aucune sanction
  const now = Date.now();
  const q = linkQ.get(m.channelId) || { ids: [], timer: null, burstUntil: 0 };
  linkQ.set(m.channelId, q);
  if (now > q.burstUntil) {
    m.delete().catch(() => {});                       // immédiat
  } else {
    q.ids.push(m.id);                                 // rafale : on groupe
    if (!q.timer) q.timer = setTimeout(() => flushLinks(m.channel, q), 80);
  }
  q.burstUntil = now + 3000;

  // un seul avertissement par salon toutes les 15 s (évite de saturer l'API)
  if (now - (linkNotice.get(m.channelId) || 0) > 15000) {
    linkNotice.set(m.channelId, now);
    m.channel.send(`<a:sentrix_c_antiscam:1567599480776433725> ${m.author}, les liens sont interdits ici.`)
      .then(x => setTimeout(() => x.delete().catch(() => {}), 4000)).catch(() => {});
  }
}
client.prependListener('messageCreate', linkGuard);
client.on('messageUpdate', (_old, m) => linkGuard(m)); // lien ajouté en éditant un message

// ---------- anti-spam ----------
const recent = new Map(); // userId -> [{id, channel, at, content}]
const cooldown = new Map();
client.on('messageCreate', async m => {
  if (m.linkDeleted || m.author.bot || !m.guild || !m.member) return;
  if (m.member.permissions.has(MOD.ManageMessages) || WHITELIST.includes(m.author.id)) return;
  const now = Date.now();

  if (m.content && hasInsult(m.content)) {
    m.delete().catch(() => {});
    if (now - (cooldown.get(m.author.id) || 0) < 10000) return; // un seul warn par rafale
    cooldown.set(m.author.id, now);
    const r = await addWarn(m.guild, m.author, 'Insulte', 'AutoMod', true);
    m.channel.send(`<a:sentrix_c_warn:1567600198836817941> ${m.author}, les insultes sont interdites — warn ${r.n}/${MAX_WARNS}${r.action === 'timeout' ? ' → mute 1 h' : ''}.`)
      .then(x => setTimeout(() => x.delete().catch(() => {}), 8000)).catch(() => {});
    return;
  }

  const list = (recent.get(m.author.id) || []).filter(x => now - x.at < SPAM_SECONDS * 1000);
  list.push({ msg: m, at: now });
  recent.set(m.author.id, list);

  let reason = null;
  if (list.length >= SPAM_MSGS) reason = `Spam (${list.length} messages en ${SPAM_SECONDS}s)`;
  else if (m.mentions.users.size + m.mentions.roles.size >= MAX_MENTIONS) reason = 'Spam de mentions';
  else if (m.content && list.filter(x => x.msg.content === m.content).length >= 3) reason = 'Message répété';
  if (!reason) return;

  list.forEach(x => x.msg.delete().catch(() => {}));
  m.delete().catch(() => {});
  recent.delete(m.author.id);
  if (now - (cooldown.get(m.author.id) || 0) < 10000) return; // un seul warn par rafale
  cooldown.set(m.author.id, now);
  const r = await addWarn(m.guild, m.author, reason);
  m.channel.send(`<a:sentrix_c_warn:1567600198836817941> ${m.author}, ${reason.toLowerCase()} — warn ${r.n}/${MAX_WARNS}${r.action === 'ban' ? ' → banni' : ''}.`)
    .then(x => setTimeout(() => x.delete().catch(() => {}), 8000)).catch(() => {});
});

// ---------- anti-raid ----------
// Détection : RAID_JOINS arrivées (humains) en RAID_SECONDS => mode raid pendant RAID_LOCK_MIN minutes.
//  • la vague qui déclenche le raid est entièrement sanctionnée
//  • pendant le mode raid, les nouveaux comptes suspects (récents / sans avatar) sont sanctionnés
//    (tous les arrivants si RAID_STRICT=true)
//  • RAID_ACTION=ban : ban + suppression de leurs messages de la dernière heure (défaut : kick)
const RAID_MIN_AGE_DAYS = +env.RAID_MIN_AGE_DAYS || 30;
const RAID_STRICT = env.RAID_STRICT === 'true';
const RAID_BAN = (env.RAID_ACTION || 'kick').toLowerCase() === 'ban';
const joins = new Map();      // guildId -> [{ member, at }]
const raidUntil = new Map();  // guildId -> timestamp de fin du mode raid
const raidStats = new Map();  // guildId -> nombre de comptes sanctionnés pendant ce raid
const raidOn = g => db.settings[g.id]?.antiraid !== false;   // activé par défaut
const raidActive = g => (raidUntil.get(g.id) || 0) > Date.now();

function punishRaider(member, reason) {
  const p = RAID_BAN
    ? member.ban({ reason, deleteMessageSeconds: 3600 })
    : member.kick(reason);
  return p.then(() => true, () => false);
}
function startRaid(guild, why) {
  raidUntil.set(guild.id, Date.now() + RAID_LOCK_MIN * 60000);
  raidStats.set(guild.id, 0);
  log(guild, `<a:sentrix_alerte:1563240138476228729> **MODE RAID activé** (${why}) pour ${RAID_LOCK_MIN} min — ${RAID_STRICT ? 'tous les arrivants' : `comptes de moins de ${RAID_MIN_AGE_DAYS} jours ou sans avatar`} seront ${RAID_BAN ? 'bannis' : 'expulsés'}.`);
  setTimeout(() => {
    if (raidActive(guild)) return;                    // prolongé entre-temps
    log(guild, `<a:sentrix_valide:1563240161704419379> Mode raid terminé : ${raidStats.get(guild.id) || 0} compte(s) sanctionné(s).`);
  }, RAID_LOCK_MIN * 60000 + 500).unref();
}
const suspicious = m => RAID_STRICT
  || Date.now() - m.user.createdTimestamp < RAID_MIN_AGE_DAYS * 86400000
  || !m.user.avatar;

client.on('guildMemberAdd', async member => {
  const g = member.guild;
  if (member.user.bot || WHITELIST.includes(member.id) || !raidOn(g)) return;   // les bots : voir /antibot
  const now = Date.now();
  const list = (joins.get(g.id) || []).filter(x => now - x.at < RAID_SECONDS * 1000);
  list.push({ member, at: now });
  joins.set(g.id, list);

  if (list.length >= RAID_JOINS && !raidActive(g)) {
    startRaid(g, `${list.length} arrivées en ${RAID_SECONDS}s`);
    joins.delete(g.id);
    const res = await Promise.all(list.map(x => punishRaider(x.member, 'Anti-raid : vague d\'arrivées')));
    const n = res.filter(Boolean).length;
    raidStats.set(g.id, (raidStats.get(g.id) || 0) + n);
    log(g, `<a:sentrix_alerte:1563240138476228729> Vague neutralisée : ${n}/${list.length} compte(s) sanctionné(s) → ${list.map(x => x.member.user.tag).join(', ').slice(0, 900)}`);
    return;
  }
  if (raidActive(g) && suspicious(member)) {
    if (await punishRaider(member, 'Anti-raid (mode raid actif)')) {
      raidStats.set(g.id, (raidStats.get(g.id) || 0) + 1);
      raidUntil.set(g.id, Math.max(raidUntil.get(g.id), now + 60000));   // une arrivée suspecte prolonge d'au moins 1 min
    }
  }
});

// ---------- anti-nuke ----------
const WATCHED = new Set([
  AuditLogEvent.ChannelDelete, AuditLogEvent.RoleDelete, AuditLogEvent.MemberBanAdd,
  AuditLogEvent.MemberKick, AuditLogEvent.WebhookCreate, AuditLogEvent.EmojiDelete,
  AuditLogEvent.ChannelCreate, AuditLogEvent.RoleCreate,
]);
const actions = new Map(); // executorId -> [timestamps]
// (le handler guildAuditLogEntryCreate unique est plus bas, dans la section sauvegarde/restauration)


// ================= VOTE "ARE WE LEGIT" + TICKETS =================
const ticketCool = new Map();   // userId -> dernier ticket ouvert (anti-boucle <a:sentrix_valide:1563240161704419379>/<a:sentrix_croix:1563240154666377309>)
async function openTicket(guild, user) {
  const existing = db.tickets[user.id];
  if (existing && guild.channels.cache.has(existing)) return;
  if (Date.now() - (ticketCool.get(user.id) || 0) < 600000) return;
  ticketCool.set(user.id, Date.now());
  const P = PermissionFlagsBits;
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [P.ViewChannel] },
    { id: user.id, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles] },
    { id: client.user.id, allow: [P.ViewChannel, P.SendMessages, P.ManageChannels] },
  ];
  if (env.STAFF_ROLE_ID) overwrites.push({ id: env.STAFF_ROLE_ID, allow: [P.ViewChannel, P.SendMessages, P.ReadMessageHistory] });
  const name = (('ticket-' + (user.username || '')).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80) + '-' + user.id.slice(-4));
  const ch = await guild.channels.create({
    name, type: ChannelType.GuildText,
    parent: env.TICKET_CATEGORY_ID || undefined,
    permissionOverwrites: overwrites,
  }).catch(e => { log(guild, `<a:sentrix_croix:1563240154666377309> Ticket impossible pour ${user.id} : ${e.message} (permission « Gérer les salons » ?)`); return null; });
  if (!ch) return;
  db.tickets[user.id] = ch.id; save();
  await ch.send({
    content: `<@${user.id}> tu as voté ❌ **Ban ( without proof )**.\nExplique-nous pourquoi et envoie tes preuves ici : le staff va te répondre.`,
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('ticket_close').setLabel('Fermer le ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger))],
  });
  log(guild, `<a:sentrix_c_ticket:1567600089839444129> Ticket ouvert pour ${user.tag || user.id} (vote <a:sentrix_croix:1563240154666377309>) : ${ch}`);
}

client.on('messageReactionAdd', async (reaction, user) => {
  try {
    if (user.partial) await user.fetch();
    if (user.bot) return;
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();
  } catch { return; }
  const msg = reaction.message;
  if (!msg.guild || !db.polls.includes(msg.id)) return;
  const emoji = reaction.emoji.name;
  if (emoji !== '✅' && emoji !== '❌') return reaction.users.remove(user.id).catch(() => {});
  // un seul vote par personne
  msg.reactions.cache.get(emoji === '✅' ? '❌' : '✅')?.users.remove(user.id).catch(() => {});
  if (emoji === '❌') openTicket(msg.guild, user);
});


client.on('channelDelete', c => { for (const [k, v] of Object.entries(db.tickets)) if (v === c.id) { delete db.tickets[k]; save(); } });
client.on('messageDelete', m => { const k = db.polls.indexOf(m.id); if (k >= 0) { db.polls.splice(k, 1); save(); } });


// ================= ANTI-NUKE RENFORCÉ + ANTI-EVERYONE =================
// IDs de bots de confiance : mets-les dans WHITELIST_IDS (.env), sinon ils seront expulsés.
const botChan = new Map(); // botId -> [timestamps]

// 2) anti-bot (commande /antibot) : bot ajouté sans être whitelisté => expulsé
client.on('guildMemberAdd', member => {
  if (!db.settings[member.guild.id]?.antibot) return;   // désactivé par défaut : /antibot on pour l'activer
  if (!member.user.bot || member.id === client.user.id || WHITELIST.includes(member.id)) return;
  member.kick('Anti-nuke : bot non autorisé').then(
    () => log(member.guild, `<a:sentrix_bouclier:1563240148030857268> Bot non autorisé **${member.user.tag}** expulsé (ajoute son ID à WHITELIST_IDS pour l'autoriser).`),
    e => log(member.guild, `<a:sentrix_croix:1563240154666377309> Impossible d'expulser le bot ${member.user.tag} : ${e.message}`));
});

// 3) anti @everyone / @here
const EVERYONE_RE = /(^|[^\w@])@(everyone|here)\b/i;
const everyStrikes = new Map(); // guildId:userId -> { at }
const inviteCache = new Map(); // guildId -> { url, at }
async function getInvite(guild) {
  const c = inviteCache.get(guild.id);
  if (c && Date.now() - c.at < 3300000) return c.url;
  const ch = guild.rulesChannel || guild.systemChannel
    || guild.channels.cache.find(x => x.type === ChannelType.GuildText && x.permissionsFor(client.user)?.has('CreateInstantInvite'));
  if (!ch) return null;
  const inv = await guild.invites.create(ch, { maxAge: 3600, maxUses: 0, unique: true, reason: 'Lien de retour anti-everyone' }).catch(() => null);
  if (inv) inviteCache.set(guild.id, { url: inv.url, at: Date.now() });
  return inv?.url || null;
}
async function everyoneGuard(m) {
  if (!m.guild || !m.content || !EVERYONE_RE.test(m.content)) return;
  if (!db.settings[m.guild.id]?.antieveryone) return;
  const id = m.author?.id;
  if (!id || id === client.user.id || id === m.guild.ownerId || WHITELIST.includes(id)) return;
  if (m.member?.permissions.has(MOD.Administrator)) return;

  m.linkDeleted = true;                              // pas de double sanction par les autres modules
  m.delete().catch(() => {});
  if (m.webhookId) {                                 // webhook : on supprime le webhook
    m.fetchWebhook().then(w => w.delete('Anti-everyone')).catch(() => {});
    return log(m.guild, `<a:sentrix_alert:1555730449433755658> Webhook **${m.author.username}** a tenté un @everyone/@here : message et webhook supprimés.`);
  }
  const member = m.member || await m.guild.members.fetch(id).catch(() => null);
  if (!member) return;
  if (!m.author.bot) {                               // humain : 1er ping = avertissement, récidive (1 h) = expulsion
    const key = `${m.guild.id}:${id}`, t = Date.now(), prev = everyStrikes.get(key);
    if (!prev || t - prev.at > 3600000) {
      everyStrikes.set(key, { at: t });
      m.channel.send(`<a:sentrix_c_warn:1567600198836817941> ${m.author}, les pings @everyone / @here sont interdits. **La prochaine fois : expulsion.**`)
        .then(x => setTimeout(() => x.delete().catch(() => {}), 8000)).catch(() => {});
      return log(m.guild, `<a:sentrix_alert:1555730449433755658> ${m.author.tag} averti (ping @everyone/@here).`);
    }
  }
  if (!m.author.bot) {                               // humain : lien d'invitation AVANT l'expulsion (après, le DM serait impossible)
    const url = await getInvite(m.guild);
    await member.send(`<a:sentrix_c_warn:1567600198836817941> Tu as été expulsé de **${m.guild.name}** : les pings @everyone / @here sont interdits.${url ? `\nTu peux revenir ici : ${url}` : ''}`).catch(() => {});
  }
  member.kick('Ping @everyone/@here').then(
    () => log(m.guild, `<a:sentrix_alert:1555730449433755658> ${m.author.tag} expulsé (ping @everyone/@here).`),
    e => log(m.guild, `<a:sentrix_croix:1563240154666377309> Impossible d'expulser ${m.author.tag} : ${e.message} (rôle du bot trop bas ?)`));
}
client.prependListener('messageCreate', everyoneGuard);
client.on('messageUpdate', (_o, m) => everyoneGuard(m));


// ================= ANTI-NUKE : sauvegarde + restauration (salons, nom, photo du serveur) =================
db.backups ||= {};   // guildId -> { name, iconHash, channels: { id: {...} } }
const SNAP_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory,
  ChannelType.GuildAnnouncement, ChannelType.GuildStageVoice, ChannelType.GuildForum]);
const snaps = new Map();          // channelId -> réglages du salon (permissions en BigInt)
const idMap = new Map();          // ancien id -> id du salon recréé
const pendingParent = new Map();  // ancien id de catégorie -> [salons recréés en attente de leur catégorie]
const iconPath = id => `icon_${id}.bin`;
const bk = gid => (db.backups[gid] ||= { channels: {} });
const toDB = d => ({ ...d, overwrites: d.overwrites.map(o => ({ ...o, allow: String(o.allow), deny: String(o.deny) })) });
const fromDB = d => ({ ...d, overwrites: d.overwrites.map(o => ({ ...o, allow: BigInt(o.allow), deny: BigInt(o.deny) })) });
for (const [gid, b] of Object.entries(db.backups))          // recharge la sauvegarde des salons au démarrage
  for (const [id, d] of Object.entries(b.channels || {})) snaps.set(id, fromDB(d));

function snap(c) {
  if (!c.guild || !SNAP_TYPES.has(c.type)) return;
  const prev = snaps.get(c.id);
  let parentId = c.parentId;      // si la catégorie vient d'être supprimée, on garde l'ancienne pour pouvoir la remettre
  if (!parentId && prev?.parentId && !c.guild.channels.cache.has(prev.parentId)) parentId = prev.parentId;
  const d = {
    guildId: c.guild.id, name: c.name, type: c.type, parentId, position: c.rawPosition,
    topic: c.topic ?? undefined, nsfw: c.nsfw, rateLimitPerUser: c.rateLimitPerUser,
    bitrate: c.bitrate, userLimit: c.userLimit,
    overwrites: c.permissionOverwrites.cache.map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield })),
  };
  snaps.set(c.id, d);
  bk(c.guild.id).channels[c.id] = toDB(d);
  save();
}
function forget(id) {
  const d = snaps.get(id);
  snaps.delete(id);
  if (d && db.backups[d.guildId]) { delete db.backups[d.guildId].channels[id]; save(); }
}

async function saveIcon(gid, hash) {
  try {
    const ext = hash.startsWith('a_') ? 'gif' : 'png';
    const r = await fetch(`https://cdn.discordapp.com/icons/${gid}/${hash}.${ext}?size=1024`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    fs.writeFileSync(iconPath(gid), Buffer.from(await r.arrayBuffer()));
    return true;
  } catch { return false; }
}
async function backupGuild(guild) {   // photo de profil + nom + tous les salons
  const b = bk(guild.id);
  b.name = guild.name;
  if (!guild.icon) b.iconHash = null;
  else if (guild.icon !== b.iconHash || !fs.existsSync(iconPath(guild.id))) { if (await saveIcon(guild.id, guild.icon)) b.iconHash = guild.icon; }
  guild.channels.cache.forEach(snap);   // les salons déjà supprimés restent dans la sauvegarde (pour /antinuke restore)
  save();
}
async function restoreInfo(guild, { name = true, icon = true } = {}) {
  const b = db.backups[guild.id];
  if (!b) return false;
  if (name && b.name) await guild.setName(b.name, 'Anti-nuke : nom restauré').catch(e => log(guild, `<a:sentrix_croix:1563240154666377309> Nom non restauré : ${e.message}`));
  if (icon) {
    if (b.iconHash && fs.existsSync(iconPath(guild.id)))
      await guild.setIcon(fs.readFileSync(iconPath(guild.id)), 'Anti-nuke : photo restaurée').catch(e => log(guild, `<a:sentrix_croix:1563240154666377309> Photo non restaurée : ${e.message}`));
    else if (!b.iconHash) await guild.setIcon(null, 'Anti-nuke : photo restaurée').catch(() => {});
  }
  return true;
}

async function recreateChannel(guild, oldId, d) {
  const alive = id => id && guild.channels.cache.has(id);
  const parent = alive(idMap.get(d.parentId)) ? idMap.get(d.parentId) : (alive(d.parentId) ? d.parentId : undefined);
  const opts = {
    name: d.name, type: d.type, parent, topic: d.topic, nsfw: d.nsfw,
    rateLimitPerUser: d.rateLimitPerUser,
    permissionOverwrites: d.overwrites.filter(o => o.type === OverwriteType.Role ? guild.roles.cache.has(o.id) : guild.members.cache.has(o.id)),
    reason: 'Anti-nuke : salon recréé',
  };
  if (d.type === ChannelType.GuildVoice || d.type === ChannelType.GuildStageVoice) { opts.bitrate = d.bitrate; opts.userLimit = d.userLimit; }
  const nc = await guild.channels.create(opts).catch(e => { log(guild, `<a:sentrix_croix:1563240154666377309> Impossible de recréer **${d.name}** : ${e.message}`); return null; });
  if (!nc) return null;
  idMap.set(oldId, nc.id);
  forget(oldId);
  nc.setPosition(d.position).catch(() => {});
  if (d.parentId && !parent) (pendingParent.get(d.parentId) || pendingParent.set(d.parentId, []).get(d.parentId)).push(nc.id);
  if (d.type === ChannelType.GuildCategory) {         // remet dedans les salons qui étaient dans cette catégorie
    for (const id of pendingParent.get(oldId) || []) guild.channels.cache.get(id)?.setParent(nc.id).catch(() => {});
    pendingParent.delete(oldId);
    for (const [cid, c] of snaps) if (c.parentId === oldId && cid !== oldId && alive(cid)) guild.channels.cache.get(cid)?.setParent(nc.id).catch(() => {});
  }
  return nc;
}
async function restoreAll(guild) {      // commande /antinuke restore : nom, photo et tous les salons manquants
  await restoreInfo(guild);
  const missing = [...snaps].filter(([id, d]) => d.guildId === guild.id && !guild.channels.cache.has(id))
    .sort((x, y) => (y[1].type === ChannelType.GuildCategory) - (x[1].type === ChannelType.GuildCategory));
  let n = 0;
  for (const [id, d] of missing) {
    if (await recreateChannel(guild, id, d)) n++;
    await new Promise(r => setTimeout(r, 400));      // évite les limites de débit Discord
  }
  return { n, total: missing.length };
}

client.on('clientReady', async () => {
  for (const g of client.guilds.cache.values()) {
    if (!db.backups[g.id]?.name) await backupGuild(g);      // 1re fois seulement : on ne réécrase pas une sauvegarde saine
    else g.channels.cache.forEach(snap);
  }
});
client.on('guildCreate', g => backupGuild(g));
client.on('channelCreate', snap);
client.on('channelUpdate', (_o, c) => snap(c));

async function punishNuker(guild, id, why) {
  const m = await guild.members.fetch(id).catch(() => null);
  if (m) {
    await m.roles.set([], 'Anti-nuke').catch(() => {});      // neutralise d'abord, puis bannit
    await m.ban({ reason: `Anti-nuke : ${why}` })
      .then(() => log(guild, `<a:sentrix_bouclier:1563240148030857268> **ANTI-NUKE** : ${m.user.tag} banni (${why}).`))
      .catch(e => log(guild, `<a:sentrix_croix:1563240154666377309> Anti-nuke : impossible de bannir ${m.user.tag} (${e.message}). Mets le rôle du bot tout en haut.`));
  } else {
    await guild.members.ban(id, { reason: `Anti-nuke : ${why}` }).catch(() => {});
    log(guild, `<a:sentrix_bouclier:1563240148030857268> **ANTI-NUKE** : <@${id}> banni (${why}).`);
  }
}

// UN SEUL handler pour tout l'anti-nuke (avant : trois handlers qui se marchaient dessus)
client.on('guildAuditLogEntryCreate', async (entry, guild) => {
  const id = entry.executorId;
  if (!id) return;
  const nukeOn = db.settings[guild.id]?.antinuke;
  const trusted = id === client.user.id || id === guild.ownerId || WHITELIST.includes(id);
  const act = entry.action;

  // ----- nom / photo du serveur -----
  if (act === AuditLogEvent.GuildUpdate) {
    const nameCh = (entry.changes || []).find(c => c.key === 'name');
    const iconCh = (entry.changes || []).find(c => c.key === 'icon_hash');
    if (!nameCh && !iconCh) return;
    const b = bk(guild.id);
    if (!nukeOn || trusted) {          // changement légitime (ou protection coupée) : la sauvegarde suit
      if (nameCh) b.name = nameCh.new;
      if (iconCh) {
        if (!iconCh.new) b.iconHash = null;
        else if (await saveIcon(guild.id, iconCh.new)) b.iconHash = iconCh.new;
      }
      return save();
    }
    await restoreInfo(guild, { name: !!nameCh, icon: !!iconCh });
    return log(guild, `<a:sentrix_bouclier:1563240148030857268> ${nameCh ? 'Nom' : ''}${nameCh && iconCh ? ' et ' : ''}${iconCh ? 'photo' : ''} du serveur modifié(e) par <@${id}> : restauré(e).`);
  }

  // suppression légitime (ou protection coupée) : on oublie la copie du salon
  if (act === AuditLogEvent.ChannelDelete && (!nukeOn || trusted)) return forget(entry.targetId);
  if (trusted) return;

  if (act === AuditLogEvent.ChannelCreate) {
    const user = entry.executor || await client.users.fetch(id).catch(() => null);
    if (nukeOn || user?.bot) {         // anti-nuke actif, ou salon créé par un bot non autorisé => supprimé aussitôt
      const ch = guild.channels.cache.get(entry.targetId) || await guild.channels.fetch(entry.targetId).catch(() => null);
      if (ch) {
        forget(ch.id);
        ch.delete('Anti-nuke : création de salon interdite').catch(() => {});
        log(guild, `<a:sentrix_bouclier:1563240148030857268> Salon **${ch.name}** créé par <@${id}> : supprimé.`);
      }
    }
    if (user?.bot) {                   // bot qui crée des salons en rafale => banni
      const now = Date.now();
      const l = (botChan.get(id) || []).filter(t => now - t < 10000);
      l.push(now); botChan.set(id, l);
      if (l.length >= 3) { botChan.delete(id); return punishNuker(guild, id, 'bot qui crée des salons en rafale'); }
    }
  } else if (act === AuditLogEvent.ChannelDelete) {   // ici nukeOn est vrai : on recrée le salon
    const d = snaps.get(entry.targetId);
    if (!d) log(guild, `<a:sentrix_c_warn:1567600198836817941> Salon supprimé par <@${id}> mais je n'ai pas de copie pour le recréer.`);
    else {
      const nc = await recreateChannel(guild, entry.targetId, d);
      if (nc) log(guild, `<a:sentrix_bouclier:1563240148030857268> Salon **${d.name}** supprimé par <@${id}> : recréé (${nc}).`);
    }
  }

  // ----- compteur d'actions destructrices en rafale -----
  if (!nukeOn || !WATCHED.has(act)) return;
  const now = Date.now();
  const list = (actions.get(id) || []).filter(t => now - t < NUKE_SECONDS * 1000);
  list.push(now);
  actions.set(id, list);
  if (list.length < NUKE_ACTIONS) return;
  actions.delete(id);
  return punishNuker(guild, id, `${list.length} actions destructrices en ${NUKE_SECONDS}s`);
});

setInterval(() => {                    // évite que la mémoire grossit avec le temps
  const now = Date.now();
  for (const [k, l] of recent) if (!l.length || now - l[l.length - 1].at > 60000) recent.delete(k);
  for (const [k, t] of cooldown) if (now - t > 60000) cooldown.delete(k);
  for (const [k, l] of joins) if (!l.length || now - l[l.length - 1].at > 60000) joins.delete(k);
  for (const [k, l] of actions) if (!l.length || now - l[l.length - 1] > 60000) actions.delete(k);
  for (const [k, l] of botChan) if (!l.length || now - l[l.length - 1] > 60000) botChan.delete(k);
  for (const [k, l] of askLog) if (!l.length || now - l[l.length - 1] > 86400000) askLog.delete(k);
  for (const [k, v] of everyStrikes) if (now - v.at > 3600000) everyStrikes.delete(k);
  for (const [k, t] of ticketCool) if (now - t > 600000) ticketCool.delete(k);
  for (const [k, q] of linkQ) if (!q.ids.length && now > q.burstUntil + 60000) linkQ.delete(k);
}, 60000).unref();

// ================= BIENVENUE, RÔLES PAR RÉACTION, RAPPELS =================
const welcomeText = (st, member) => (st.welcomeMsg || 'Bienvenue {user} sur **{server}** ! Tu es le membre n°{count} 🎉')
  .replaceAll('{user}', `<@${member.id}>`).replaceAll('{server}', member.guild.name).replaceAll('{count}', member.guild.memberCount);
async function sendWelcome(member) {
  const st = db.settings[member.guild.id];
  if (!st?.welcomeChannel) return;
  const ch = member.guild.channels.cache.get(st.welcomeChannel);
  await ch?.send({ content: welcomeText(st, member), allowedMentions: { users: [member.id] } }).catch(() => {});
}
client.on('guildMemberAdd', member => {
  if (member.user.bot || raidActive(member.guild)) return;     // pas de bienvenue pendant un raid
  sendWelcome(member);
});

const emojiKey = e => { const m = /<a?:\w+:(\d+)>/.exec(e); return m ? m[1] : String(e).trim(); };
async function rrHandle(reaction, user, add) {
  if (user.bot) return;
  try { if (reaction.partial) await reaction.fetch(); } catch { return; }
  const gid = reaction.message.guildId;
  const roleId = db.rr[gid]?.[reaction.message.id]?.[reaction.emoji.id || reaction.emoji.name];
  if (!roleId) return;
  const member = await client.guilds.cache.get(gid)?.members.fetch(user.id).catch(() => null);
  if (member) member.roles[add ? 'add' : 'remove'](roleId, 'Rôle par réaction').catch(() => {});
}
client.on('messageReactionAdd', (r, u) => rrHandle(r, u, true));
client.on('messageReactionRemove', (r, u) => rrHandle(r, u, false));
client.on('messageDelete', m => { if (db.rr[m.guildId]?.[m.id]) { delete db.rr[m.guildId][m.id]; save(); } });

async function endGiveaway(g) {
  const ch = await client.channels.fetch(g.cid).catch(() => null);
  const msg = await ch?.messages.fetch(g.mid).catch(() => null);
  if (!msg) return;
  const users = await msg.reactions.cache.get('🎉')?.users.fetch().catch(() => null);
  const pool = [...(users?.values() || [])].filter(u => !u.bot);
  for (let k = pool.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [pool[k], pool[j]] = [pool[j], pool[k]]; }
  const win = pool.slice(0, g.winners);
  await msg.edit({ embeds: [new EmbedBuilder().setTitle('🎉 CONCOURS TERMINÉ 🎉').setColor(0x95a5a6)
    .setDescription(`**${g.prize}**\n\nGagnant(s) : ${win.length ? win.map(u => `<@${u.id}>`).join(', ') : 'personne (aucun participant)'}`)] }).catch(() => {});
  ch.send({ content: win.length ? `🎉 Félicitations ${win.map(u => `<@${u.id}>`).join(', ')} ! Vous gagnez **${g.prize}** !` : `Personne n'a participé au concours **${g.prize}** 😢`,
    allowedMentions: { users: win.map(u => u.id) } }).catch(() => {});
}
setInterval(() => {                               // fin des concours
  const now = Date.now();
  const due = db.giveaways.filter(g => g.at <= now);
  if (!due.length) return;
  db.giveaways = db.giveaways.filter(g => g.at > now); save();
  due.forEach(g => endGiveaway(g).catch(e => console.error('giveaway :', e.message)));
}, 15000).unref();

setInterval(async () => {                         // rappels
  const now = Date.now();
  const due = db.reminders.filter(r => r.at <= now);
  if (!due.length) return;
  db.reminders = db.reminders.filter(r => r.at > now); save();
  for (const r of due) {
    const text = `⏰ <@${r.uid}> rappel : ${r.text}`;
    const ch = await client.channels.fetch(r.cid).catch(() => null);
    const ok = ch ? await ch.send({ content: text, allowedMentions: { users: [r.uid] } }).then(() => true, () => false) : false;
    if (!ok) client.users.send(r.uid, text).catch(() => {});
  }
}, 15000).unref();

client.login(env.DISCORD_TOKEN);
