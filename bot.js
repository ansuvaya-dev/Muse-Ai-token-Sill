// DEV Ansu - Muse AI Referral Telegram Bot (Cloudflare Pages, advanced mode)
// Secrets/env are set in Cloudflare, never in this file:
//   BOT_TOKEN            Telegram bot token from BotFather (secret)
//   MUSE_REFERRAL_CODE   Ansu's own Muse invite code
//   MUSE_REFERRAL_LINK   Ansu's own Muse invite link
//   ADMIN_KEY            A private key Ansu invents (secret). Opens /setup once.
//   REWARD_LINE          Optional. Exact reward wording from the Muse Invite screen.
//   GROUP_CHAT_ID        Optional. Telegram group id where submitted codes auto-forward.
//   EMOJI_JOIN_ID / EMOJI_HOW_ID / EMOJI_SUBMIT_ID / EMOJI_CODE_ID
//                        Optional premium custom-emoji ids for inline buttons.
//                        Bot owner needs Telegram Premium for these to show.
//   ADMIN_CHAT_ID        Optional. If empty, first private /start user becomes admin.
//   BOT_KV               Optional Cloudflare KV binding for permanent admin data.
//   FIREBASE_DB_URL      Realtime Database url, e.g. https://xxx-default-rtdb.firebaseio.com
//   FIREBASE_API_KEY     Web API key from Firebase project settings
//   FIREBASE_BOT_EMAIL   Bot-only Firebase Auth user email
//   FIREBASE_BOT_PASSWORD Bot-only Firebase Auth user password (secret)

function esc(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const REQUIRED = ["BOT_TOKEN"];

function missing(env) {
  return REQUIRED.filter((name) => !env[name]);
}

function configured(env) {
  return missing(env).length === 0;
}

async function secretOf(env) {
  if (env.ADMIN_KEY) return env.ADMIN_KEY;
  const data = new TextEncoder().encode("ansu-bot-" + (env.BOT_TOKEN || ""));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
async function telegram(env, method, payload) {
  const send = async (body) => {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json().catch(() => ({ ok: false }));
  };
  const result = await send(payload);
  // Premium emoji na cholle (owner er Premium nai / vul id) normal emoji diye abar pathao,
  // jate bot kokhono atke na jay.
  if (!result.ok && payload && payload.reply_markup && (/icon_custom_emoji_id|"style"/.test(JSON.stringify(payload.reply_markup)))) {
    const plain = JSON.parse(JSON.stringify(payload));
    for (const row of plain.reply_markup.inline_keyboard || []) {
      for (const btn of row) { delete btn.icon_custom_emoji_id; delete btn.style; }
    }
    return send(plain);
  }
  return result;
}

function premiumBtn(env, idName, emoji, text, extra, style) {
  const id = env[idName];
  if (id) return { text, icon_custom_emoji_id: String(id), ...(style ? { style } : {}), ...extra };
  return { text: `${emoji} ${text}`, ...(style ? { style } : {}), ...extra };
}

const MEM = { settings: { paused: false, blocked: [], adminId: null, admins: [], groupId: null }, subs: [], forwarded: 0 };
let FB_TOKEN = null;
async function firebaseToken(env) {
  if (FB_TOKEN && FB_TOKEN.exp > Date.now() + 60000) return FB_TOKEN.value;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env.FIREBASE_BOT_EMAIL, password: env.FIREBASE_BOT_PASSWORD, returnSecureToken: true }),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.idToken) return null;
  FB_TOKEN = { value: data.idToken, exp: Date.now() + Number(data.expiresIn || 3600) * 1000 };
  return FB_TOKEN.value;
}
function firebaseReady(env) {
  return !!(env.FIREBASE_DB_URL || env.FIREBASE_DATABASE_URL);
}
function firebaseAuthReady(env) {
  return !!(env.FIREBASE_API_KEY && env.FIREBASE_BOT_EMAIL && env.FIREBASE_BOT_PASSWORD);
}
async function loadState(env) {
  if (firebaseReady(env)) {
    try {
      const token = firebaseAuthReady(env) ? await firebaseToken(env) : null;
      {
        const res = await fetch(`${String(env.FIREBASE_DB_URL || env.FIREBASE_DATABASE_URL).replace(/\/$/, "")}/bot_state.json${token ? `?auth=${token}` : ""}`);
        const data = await res.json().catch(() => null);
        if (data) return { settings: { paused: false, blocked: [], ...(data.settings || {}) }, subs: data.subs || [], forwarded: data.forwarded || 0 };
        return MEM;
      }
    } catch {}
  }
  if (env.BOT_KV) {
    try {
      const raw = await env.BOT_KV.get("state");
      if (raw) return { ...MEM, ...JSON.parse(raw) };
    } catch {}
  }
  return MEM;
}
async function saveState(env, state) {
  MEM.settings = state.settings; MEM.subs = state.subs; MEM.forwarded = state.forwarded;
  if (firebaseReady(env)) {
    try {
      const token = firebaseAuthReady(env) ? await firebaseToken(env) : null;
      await fetch(`${String(env.FIREBASE_DB_URL || env.FIREBASE_DATABASE_URL).replace(/\/$/, "")}/bot_state.json${token ? `?auth=${token}` : ""}`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(state),
      });
    } catch {}
  }
  if (env.BOT_KV) { try { await env.BOT_KV.put("state", JSON.stringify(state)); } catch {} }
}
function isAdmin(env, userId, state) {
  if (env.ADMIN_CHAT_ID) return String(userId) === String(env.ADMIN_CHAT_ID);
  if (!state || !state.settings) return false;
  if (state.settings.adminId && String(userId) === String(state.settings.adminId)) return true;
  return Array.isArray(state.settings.admins) && state.settings.admins.map(String).includes(String(userId));
}
function groupIdOf(env, state) { return env.GROUP_CHAT_ID || (state && state.settings && state.settings.groupId) || null; }
async function forwardToGroup(env, who, value, state) {
  const isLink = /^https:\/\//.test(value);
  return telegram(env, "sendMessage", {
    chat_id: groupIdOf(env, state),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    text: ["🎁 <b>Muse referral " + (isLink ? "link" : "code") + "</b>", "", `${isLink ? "Link" : "Code"} dise: ${esc(who)}`, isLink ? esc(value) : `<code>${esc(value)}</code>`, "", "Notun user hole link diye join kore Muse app e Settings &gt; Redeem referral code e 48 ghontar moddhe redeem koro.", "⚠️ Admin ba bot karo account e auto redeem korte pare na. Token Muse er offer terms onujayi ashbe, guarantee nai."].join("\n"),
    ...(isLink ? { reply_markup: { inline_keyboard: [[premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Muse AI te join koro", { url: value }, "success")]] } } : {}),
  });
}
function adminPanel(env, state) {
  const paused = state.settings.paused;
  return {
    text: ["🛠 <b>Admin Panel</b>", "", `Mot submit: ${state.subs.length}`, `Group e forward hoise: ${state.forwarded}`, `Forward: ${paused ? "⏸ Bondho" : "▶️ Chalu"}`, `Block user: ${state.settings.blocked.length} jon`, `Group: ${groupIdOf(env, state) ? "set ache" : "set nai"}`, `Data save: ${firebaseReady(env) ? "Firebase" : env.BOT_KV ? "permanent (KV)" : "temporary, Firebase/KV setup korle permanent hobe"}`].join("\n"),
    reply_markup: { inline_keyboard: [
      [{ text: "📊 Stats", callback_data: "admin_stats", style: "primary" }, { text: "📩 Last submit gula", callback_data: "admin_list", style: "primary" }],
      [{ text: paused ? "▶️ Forward chalu koro" : "⏸ Forward bondho koro", callback_data: "admin_toggle", style: paused ? "success" : "danger" }],
      [{ text: "🔁 Refer kore dao", callback_data: "admin_refer", style: "success" }, { text: "🚫 Block list", callback_data: "admin_blocked", style: "primary" }],
      [{ text: "📢 Group-e message", callback_data: "admin_broadcast", style: "primary" }, { text: "⚙️ Settings", callback_data: "admin_settings", style: "primary" }],
      [{ text: "👑 Admin banano", callback_data: "admin_make", style: "primary" }, { text: "🗑 Sob data muche dao", callback_data: "admin_clear", style: "danger" }],
    ]},
  };
}

function codeMessage(env) {
  const reward =
    env.REWARD_LINE ||
    "Token er poriman Muse er offer terms onujayi hobe. Bot token dite pare na, token Muse thekei ashe.";
  const lines = [
    "🎁 <b>Muse AI Referral Code</b>",
    "",
    ...(env.MUSE_REFERRAL_CODE ? ["Code ta copy koro (code er upor tap korlei copy hobe):", `<code>${esc(env.MUSE_REFERRAL_CODE)}</code>`] : ["Tomar Muse invite link bot-e paste koro, group-e auto forward hobe."]),
    "",
    esc(reward),
    "",
    "⚠️ Code ta Muse join korar prothom 48 ghontar moddhe redeem korte hobe. Age ekbar redeem kore thakle abar hobe na.",
  ];
  const buttons = [];
  if (env.MUSE_REFERRAL_LINK) {
    buttons.push([premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Muse AI te join koro", { url: env.MUSE_REFERRAL_LINK }, "success")]);
  }
  buttons.push([premiumBtn(env, "EMOJI_HOW_ID", "❓", "Kivabe token nibo?", { callback_data: "how" }, "primary")]);
  buttons.push([premiumBtn(env, "EMOJI_SUBMIT_ID", "📩", "Amar link group e pathao", { callback_data: "submit" }, "primary")]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: buttons } };
}

function howMessage(env) {
  return {
    text: [
      "📌 <b>Kivabe redeem korba</b>",
      "",
      "1. Uporer button diye Muse AI te join koro",
      "2. Muse app khulo",
      "3. <b>Settings &gt; Redeem referral code</b> e jao",
      "4. Bot er deya code ta bosiye confirm koro",
      "",
      "Join korar 48 ghonta par hoye gele ei option ta ar thakbe na, tai deri koiro na.",
      "",
      "Code abar lagle /code likho.",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [[premiumBtn(env || {}, "EMOJI_CODE_ID", "🎁", "Code ta abar dao", { callback_data: "code" }, "success")]],
    },
  };
}

async function handleUpdate(env, update) {
  const msg = update.message;
  const cb = update.callback_query;

  if (cb) {
    await telegram(env, "answerCallbackQuery", { callback_query_id: cb.id });
    const chatId = cb.message && cb.message.chat && cb.message.chat.id;
    if (!chatId) return;
    if (cb.data === "claim_admin") {
      const state = await loadState(env);
      if (!env.ADMIN_CHAT_ID && !state.settings.adminId && !(state.settings.admins || []).length) {
        state.settings.adminId = String(cb.from && cb.from.id);
        state.settings.admins = [state.settings.adminId];
        const ct = cb.message && cb.message.chat && cb.message.chat.type;
        if (ct === "group" || ct === "supergroup") state.settings.groupId = String(chatId);
        await saveState(env, state);
        const out = adminPanel(env, state);
        await telegram(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "👑 Tumi admin hoye geso.\n\n" + out.text, reply_markup: out.reply_markup });
      } else {
        await telegram(env, "sendMessage", { chat_id: chatId, text: "⛔ Admin agei set hoye gese." });
      }
      return;
    }
    if (String(cb.data || "").startsWith("admin_")) {
      const state = await loadState(env);
      if (!isAdmin(env, cb.from && cb.from.id, state)) {
        await telegram(env, "sendMessage", { chat_id: chatId, text: "⛔ Ei panel sudhu admin er jonno." });
        return;
      }
      let out;
      if (cb.data === "admin_refer") {
        const last = state.subs.slice(-5).reverse();
        out = last.length ? {
          text: "🔁 <b>Refer kore dao</b>\nKar link group-e abar refer kore diba, button-e tap koro:",
          reply_markup: { inline_keyboard: [
            ...last.map((x) => [{ text: `${x.referred ? "✅" : "🆕"} ${x.who} — refer koro`, callback_data: `admin_refer_${x.at}`, style: "success" }]),
            [{ text: "⬅️ Panel-e firo", callback_data: "admin_stats", style: "primary" }],
          ]},
        } : { text: "Ekhono keu link submit kore nai, refer korar kichu nai.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data.startsWith("admin_refer_")) {
        const at = Number(cb.data.replace("admin_refer_", ""));
        const sub = state.subs.find((x) => x.at === at);
        if (!sub) {
          out = { text: "Ei submit-ta pawa jay nai.", reply_markup: adminPanel(env, state).reply_markup };
        } else if (!groupIdOf(env, state)) {
          out = { text: "Group set nai, age GROUP_CHAT_ID bosao.", reply_markup: adminPanel(env, state).reply_markup };
        } else {
          const sent = await forwardToGroup(env, sub.who, sub.value, state);
          if (sent.ok) { sub.referred = true; state.forwarded += 1; await saveState(env, state); }
          out = { text: sent.ok ? `✅ ${esc(sub.who)}-er link group-e refer kore dilam.` : "❌ Group-e pathano jay nai.", reply_markup: adminPanel(env, state).reply_markup };
        }
      } else if (cb.data === "admin_make") {
        const admins = [...new Set([state.settings.adminId, ...(state.settings.admins || [])].filter(Boolean).map(String))];
        out = { text: ["👑 <b>Admin banano</b>", "", "Ekhon admin ache:", ...admins.map((x) => `• <code>${esc(x)}</code>`), "", "Notun admin banate likho:", "<code>/addadmin USER_ID</code>", "", "Admin bad dite likho:", "<code>/removeadmin USER_ID</code>"].join("\n"), reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_broadcast") {
        out = { text: "📢 Group-e message pathate likho:\n\n<code>/broadcast TOMAR_MESSAGE</code>", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_settings") {
        out = { text: ["⚙️ <b>Settings</b>", "", `Forward: ${state.settings.paused ? "bondho" : "chalu"}`, `Group: ${groupIdOf(env, state) ? "set ache" : "set nai"}`, `Data: ${firebaseReady(env) ? "Firebase" : "Firebase setup baki"}`, `Admin: sudhu tumi (${esc(env.ADMIN_CHAT_ID || state.settings.adminId || "set nai")})`, `Block: ${state.settings.blocked.length} jon`, "", "Block: /block USER_ID", "Unblock: /unblock USER_ID", "Group message: /broadcast MESSAGE"].join("\n"), reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_clear") {
        out = { text: "🗑 Sob submit data muche diba? Sure hole niche tap koro.", reply_markup: { inline_keyboard: [[{ text: "✅ Ha, sob muche dao", callback_data: "admin_clear_yes", style: "danger" }],[{ text: "⬅️ Na, panel-e firo", callback_data: "admin_stats", style: "primary" }]] } };
      } else if (cb.data === "admin_clear_yes") {
        state.subs = []; state.forwarded = 0;
        await saveState(env, state);
        out = { text: "🗑 Sob submit data muche dilam.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_toggle") {
        state.settings.paused = !state.settings.paused;
        await saveState(env, state);
        out = adminPanel(env, state);
      } else if (cb.data === "admin_list") {
        const last = state.subs.slice(-10).reverse();
        out = { text: last.length ? "📩 <b>Last submit gula</b>\n\n" + last.map((x,i)=>`${i+1}. ${esc(x.who)} (${esc(x.userId)})\n${esc(x.value)}`).join("\n\n") : "Ekhono keu link/code submit kore nai.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_blocked") {
        out = { text: state.settings.blocked.length ? "🚫 Block list:\n" + state.settings.blocked.join("\n") + "\n\nUnblock: /unblock USER_ID" : "🚫 Keu block nai.\nBlock korte: /block USER_ID", reply_markup: adminPanel(env, state).reply_markup };
      } else {
        out = adminPanel(env, state);
      }
      await telegram(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", disable_web_page_preview: true, ...out });
      return;
    }
    const out = cb.data === "how" ? howMessage(env) : cb.data === "submit" ? { text: "📩 Tomar Muse referral link ba code group e pathate likho:\n\n<code>/submit TOMAR_LINK</code>\n\nSudhu Muse invite link ba code diba, password / OTP diba na. Code group e auto forward hobe. Group er notun user redeem korle token Muse theke ashbe, bot guarantee dite pare na." } : codeMessage(env);
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...out,
    });
    return;
  }

  if (!msg || !msg.chat) return;
  const text = String(msg.text || "").trim().toLowerCase();
  // Group e spam na hok: group e sudhu command e reply dibe, private chat e jekono message ei code dibe.
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  if (isGroup && !text.startsWith("/")) return;
  if (text.startsWith("/admin") || text.startsWith("/block") || text.startsWith("/unblock") || text.startsWith("/broadcast") || text.startsWith("/addadmin") || text.startsWith("/removeadmin")) {
    const state = await loadState(env);
    if (!env.ADMIN_CHAT_ID && !state.settings.adminId && !(state.settings.admins || []).length) {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "👑 Admin ekhono set hoy nai. Nicher button-e tap korlei tumi direct admin hoye jaba.", reply_markup: { inline_keyboard: [[{ text: "👑 Ami admin hobo", callback_data: "claim_admin", style: "success" }]] } });
      return;
    }
    if (!isAdmin(env, msg.from && msg.from.id, state)) {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "⛔ Ei panel sudhu admin er jonno." });
      return;
    }
    const arg = String(msg.text || "").trim().split(/\s+/)[1] || "";
    if (!Array.isArray(state.settings.admins)) state.settings.admins = state.settings.adminId ? [String(state.settings.adminId)] : [];
    if (text.startsWith("/addadmin")) {
      if (!arg) { await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "Likho: /addadmin USER_ID" }); return; }
      if (!state.settings.admins.map(String).includes(arg)) state.settings.admins.push(arg);
      await saveState(env, state);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: `👑 ${arg} ekhon admin. Se /admin dile panel khulbe.` });
      return;
    }
    if (text.startsWith("/removeadmin")) {
      if (!arg || arg === String(state.settings.adminId) || arg === String(msg.from && msg.from.id)) {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "Main admin / nijeke bad deya jabe na. Onno admin bad dite: /removeadmin USER_ID" });
        return;
      }
      state.settings.admins = state.settings.admins.filter((x) => String(x) !== arg);
      await saveState(env, state);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: `✅ ${arg} admin theke bad gelo.` });
      return;
    }
    if (text.startsWith("/block") && arg) {
      if (!state.settings.blocked.includes(arg)) state.settings.blocked.push(arg);
      await saveState(env, state);
    }
    if (text.startsWith("/unblock") && arg) {
      state.settings.blocked = state.settings.blocked.filter((x) => x !== arg);
      await saveState(env, state);
    }
    if (text.startsWith("/broadcast") || text.startsWith("/addadmin") || text.startsWith("/removeadmin")) {
      const message = String(msg.text || "").replace(/^\/broadcast(@\S+)?\s*/i, "").trim();
      if (!message || !groupIdOf(env, state)) {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: !groupIdOf(env, state) ? "Group set nai." : "Likho: /broadcast TOMAR_MESSAGE" });
        return;
      }
      const sent = await telegram(env, "sendMessage", { chat_id: groupIdOf(env, state), text: `📢 Admin message:\n\n${message}` });
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: sent.ok ? "✅ Group-e message pathai dilam." : "❌ Group-e pathano jay nai." });
      return;
    }
    const out = adminPanel(env, state);
    await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", ...out });
    return;
  }
  if (text.startsWith("/id")) {
    await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: `Chat ID: ${msg.chat.id}` });
    return;
  }
  const directLink = String(msg.text || "").match(/https:\/\/[^\s]+/);
  if (text.startsWith("/submit") || text.startsWith("/mycode") || (!isGroup && directLink)) {
    const raw = String(msg.text || "").trim();
    const value = text.startsWith("/submit") || text.startsWith("/mycode") ? (raw.split(/\s+/)[1] || "") : directLink[0];
    let reply;
    let isLink = false;
    let valid = false;
    try {
      const u = new URL(value);
      isLink = true;
      valid = u.protocol === "https:" && (u.hostname === "muse.ai" || u.hostname.endsWith(".muse.ai"));
    } catch { valid = /^[A-Za-z0-9_-]{4,64}$/.test(value); }
    const state = await loadState(env);
    const userId = String((msg.from && msg.from.id) || "");
    if (!valid) {
      reply = "Thik moto dao. Likho: /submit TOMAR_MUSE_LINK\nSudhu muse.ai invite link ba code, onno link/password/OTP diba na.";
    } else if (state.settings.blocked.includes(userId)) {
      reply = "⛔ Tumi block acho, link pathano jabe na.";
    } else if (state.settings.paused) {
      state.subs.push({ who: (msg.from && msg.from.username) ? "@"+msg.from.username : "user", userId, value, at: Date.now(), referred: false });
      await saveState(env, state);
      reply = "⏸ Forward ekhon admin bondho rakhse. Tomar link admin panel e save hoise.";
    } else if (!groupIdOf(env, state)) {
      reply = "Group forward ekhono setup hoy nai. Admin ke bolo GROUP_CHAT_ID bosate.";
    } else {
      const who = msg.from && msg.from.username ? "@" + msg.from.username : (msg.from && msg.from.first_name) || "Ekjon user";
      const sent = await telegram(env, "sendMessage", {
        chat_id: groupIdOf(env, state),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        text: ["🎁 <b>Notun Muse referral " + (isLink ? "link" : "code") + "</b>", "", `${isLink ? "Link" : "Code"} dise: ${esc(who)}`, isLink ? esc(value) : `<code>${esc(value)}</code>`, "", "Notun user hole link diye join kore Muse app e Settings &gt; Redeem referral code e 48 ghontar moddhe redeem koro.", "⚠️ Admin ba bot karo account e auto redeem korte pare na. Token Muse er offer terms onujayi ashbe, guarantee nai."].join("\n"),
        ...(isLink ? { reply_markup: { inline_keyboard: [[premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Muse AI te join koro", { url: value }, "success")]] } } : {}),
      });
      state.subs.push({ who, userId, value, at: Date.now(), referred: !!sent.ok });
      if (sent.ok) state.forwarded += 1;
      await saveState(env, state);
      reply = sent.ok ? "✅ Tomar link group e auto forward hoise. Group er notun user join/redeem korle token Muse theke ashbe." : "❌ Group e pathano jay nai. Bot group e ache kina ar GROUP_CHAT_ID thik kina admin check koruk.";
    }
    await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: reply });
    return;
  }
  if (text.startsWith("/start") && !env.ADMIN_CHAT_ID) {
    const state = await loadState(env);
    if (!state.settings.adminId) {
      state.settings.adminId = String(msg.from && msg.from.id);
      state.settings.admins = [state.settings.adminId];
      if (isGroup) state.settings.groupId = String(msg.chat.id);
      await saveState(env, state);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "👑 Tumi bot-er prothom /start diso, tai tumi-i admin. /admin likhle admin panel khulbe." });
    }
  }
  const isHow = text.startsWith("/how") || text.startsWith("/help");
  const out = isHow ? howMessage(env) : codeMessage(env);
  await telegram(env, "sendMessage", {
    chat_id: msg.chat.id,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...out,
  });
}

export async function autoSetup(env) {
  const base = env.RENDER_EXTERNAL_URL;
  if (!base || !env.BOT_TOKEN) return;
  await telegram(env, "setWebhook", { url: `${base.replace(/\/$/, "")}/telegram`, secret_token: await secretOf(env), allowed_updates: ["message", "callback_query"] });
  await telegram(env, "setMyCommands", { commands: [
    { command: "start", description: "Bot shuru koro" },
    { command: "admin", description: "Admin panel" },
    { command: "id", description: "Chat ID dekho" },
  ] });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      const ready = configured(env);
      const body = `<!doctype html><html lang="bn"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DEV Ansu Muse Referral Bot</title>
<body style="font-family:sans-serif;background:#0b0b12;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0">
<main style="text-align:center;padding:24px">
<h1>🎁 Muse AI Referral Bot</h1>
<p>${ready ? "Bot ready ache. Telegram e giye /start dao." : `Setup baki ache. Cloudflare e ei secret gula bosao, tarpor abar deploy koro: ${missing(env).join(", ")}`}</p>
<p style="opacity:.7">DEV Ansu</p>
</main></body></html>`;
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/setup") {
      if (env.ADMIN_KEY && url.searchParams.get("key") !== env.ADMIN_KEY) {
        return new Response("Wrong key.", { status: 403 });
      }
      if (!env.BOT_TOKEN) return new Response("BOT_TOKEN bosano nai.", { status: 500 });
      const webhookUrl = `${url.origin}/telegram`;
      const result = await telegram(env, "setWebhook", {
        url: webhookUrl,
        secret_token: await secretOf(env),
        allowed_updates: ["message", "callback_query"],
      });
      if (result.ok) {
        // Bot er menu te command gula dekhabe, user ke type korte hobe na.
        await telegram(env, "setMyCommands", {
          commands: [
            { command: "start", description: "Muse referral code nao" },
            { command: "code", description: "Code ta abar dao" },
            { command: "how", description: "Kivabe token nibo" },
            { command: "submit", description: "Amar link group e pathao" },
            { command: "id", description: "Group chat id dekho (admin)" },
            { command: "admin", description: "Admin panel (sudhu admin)" },
          ],
        });
        await telegram(env, "setMyShortDescription", {
          short_description: "Muse AI referral code nao, 48 ghontar moddhe redeem koro. DEV Ansu",
        });
      }
      return new Response(
        result.ok
          ? "✅ Webhook set hoise. Ekhon Telegram bot e /start diye test koro."
          : "❌ Webhook set hoy nai. BOT_TOKEN thik ache kina check koro.",
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("x-telegram-bot-api-secret-token") !== await secretOf(env)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!configured(env)) return new Response("Not configured", { status: 500 });
      const update = await request.json().catch(() => null);
      if (update) await handleUpdate(env, update);
      return new Response("ok");
    }

    return new Response("Not found", { status: 404 });
  },
};
