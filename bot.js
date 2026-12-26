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
    text: ["🎁 <b>Muse referral " + (isLink ? "link" : "code") + "</b>", "", `${isLink ? "Link" : "Code"} from: ${esc(who)}`, isLink ? esc(value) : `<code>${esc(value)}</code>`, "", "New user? Join with this link, then redeem in the Muse app: Settings &gt; Redeem referral code, within 48 hours.", "⚠️ The admin and bot cannot auto-redeem in anyone's account. Tokens come from Muse under its offer terms, no guarantee."].join("\n"),
    ...(isLink ? { reply_markup: { inline_keyboard: [[premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Join Muse AI", { url: value }, "success")]] } } : {}),
  });
}
function adminPanel(env, state) {
  const paused = state.settings.paused;
  return {
    text: ["🛠 <b>Admin Panel</b>", "", `Total submissions: ${state.subs.length}`, `Forwarded to group: ${state.forwarded}`, `Forward: ${paused ? "⏸ Paused" : "▶️ On"}`, `Blocked users: ${state.settings.blocked.length} users`, `Group: ${groupIdOf(env, state) ? "✅ connected — submitted links auto-forward to the group" : "❌ not connected — tap Add group below"}`, `Data storage: ${firebaseReady(env) ? "Firebase" : env.BOT_KV ? "permanent (KV)" : "temporary"}`].join("\n"),
    reply_markup: { inline_keyboard: [
      [{ text: "📊 Stats", callback_data: "admin_stats", style: "primary" }, { text: "📩 Latest submissions", callback_data: "admin_list", style: "primary" }],
      [{ text: paused ? "▶️ Resume forwarding" : "⏸ Pause forwarding", callback_data: "admin_toggle", style: paused ? "success" : "danger" }],
      [{ text: "🔁 Refer to group", callback_data: "admin_refer", style: "success" }, { text: "🚫 Block list", callback_data: "admin_blocked", style: "primary" }],
      [{ text: "📢 Group message", callback_data: "admin_broadcast", style: "primary" }, { text: "⚙️ Settings", callback_data: "admin_settings", style: "primary" }],
      [{ text: "➕ Add group", callback_data: "admin_addgroup", style: "success" }, { text: "👑 Make admin", callback_data: "admin_make", style: "primary" }],
      [{ text: "🗑 Delete all data", callback_data: "admin_clear", style: "danger" }],
    ]},
  };
}

function codeMessage(env) {
  const reward =
    env.REWARD_LINE ||
    "The token amount depends on Muse's offer terms. This bot cannot give tokens; tokens come from Muse.";
  const lines = [
    "🎁 <b>Muse AI Referral Code</b>",
    "",
    ...(env.MUSE_REFERRAL_CODE ? ["Copy this code (tap it to copy):", `<code>${esc(env.MUSE_REFERRAL_CODE)}</code>`] : ["Paste your Muse invite link here and it will auto-forward to the group."]),
    "",
    esc(reward),
    "",
    "⚠️ Redeem within the first 48 hours after joining Muse. If you already redeemed once, it will not work again.",
  ];
  const buttons = [];
  if (env.MUSE_REFERRAL_LINK) {
    buttons.push([premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Join Muse AI", { url: env.MUSE_REFERRAL_LINK }, "success")]);
  }
  buttons.push([premiumBtn(env, "EMOJI_HOW_ID", "❓", "How do I get tokens?", { callback_data: "how" }, "primary")]);
  buttons.push([premiumBtn(env, "EMOJI_SUBMIT_ID", "📩", "Send my link to the group", { callback_data: "submit" }, "primary")]);
  return { text: lines.join("\n"), reply_markup: { inline_keyboard: buttons } };
}

function howMessage(env) {
  return {
    text: [
      "📌 <b>How to redeem</b>",
      "",
      "1. Join Muse AI with the button above",
      "2. Open the Muse app",
      "3. Go to <b>Settings &gt; Redeem referral code</b>",
      "4. Enter the code and confirm",
      "",
      "This option disappears 48 hours after joining, so do not wait.",
      "",
      "Need the code again? Send /code.",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [[premiumBtn(env || {}, "EMOJI_CODE_ID", "🎁", "Show code again", { callback_data: "code" }, "success")]],
    },
  };
}

function mainKeyboard(env, state, userId) {
  const rows = [
    [{ text: "📩 Submit Code" }, { text: "🎁 Referral Code" }],
    [{ text: "❓ How to Redeem" }, { text: "👤 My Account" }],
    [{ text: "ℹ️ About" }, { text: "🆘 Help" }],
  ];
  if (isAdmin(env, userId, state)) rows.push([{ text: "🛠 Admin Panel" }, { text: "📊 Statistics" }]);
  return { keyboard: rows, resize_keyboard: true, is_persistent: true };
}
function adminKeyboard(state) {
  const paused = state && state.settings && state.settings.paused;
  return { keyboard: [
    [{ text: "📊 Statistics" }, { text: "📩 Submissions" }],
    [{ text: "🔁 Refer to Group" }, { text: "➕ Add Group" }],
    [{ text: "👑 Make Admin" }, { text: "🚫 Block List" }],
    [{ text: "📢 Broadcast" }, { text: "⚙️ Settings" }],
    [{ text: paused ? "▶️ Resume Forward" : "⏸ Pause Forward" }, { text: "🗑 Delete Data" }],
    [{ text: "⬅️ Main Menu" }],
  ], resize_keyboard: true, is_persistent: true };
}

function welcomeMessage(env, state, msg) {
  const name = esc((msg.from && msg.from.first_name) || "friend");
  return {
    text: ["👋 <b>Welcome, " + name + "!</b>", "", "🎁 <b>Muse AI Referral Bot</b>", "", "Tap <b>📩 Submit Code</b> and send your Muse invite link or code. It will auto-forward to our group, and new users can redeem it within 48 hours.", "", "Use the buttons below 👇"].join("\n"),
    reply_markup: mainKeyboard(env, state, msg.from && msg.from.id),
  };
}

async function handleUpdate(env, update) {
  if (update.my_chat_member) {
    const m = update.my_chat_member;
    const chat = m.chat || {};
    const status = m.new_chat_member && m.new_chat_member.status;
    if (chat.type === "group" || chat.type === "supergroup") {
      const state = await loadState(env);
      if (["member", "administrator", "creator"].includes(status)) {
        state.settings.groupId = String(chat.id);
        await saveState(env, state);
        await telegram(env, "sendMessage", { chat_id: chat.id, text: "✅ Group connected. Submitted Muse referral links will auto-forward here.\n\nAdmin: send /admin in this group to open the admin panel." });
      } else if ((status === "left" || status === "kicked") && String(state.settings.groupId) === String(chat.id)) {
        state.settings.groupId = null;
        await saveState(env, state);
      }
    }
    return;
  }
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
        await telegram(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", text: "👑 You are now the admin.\n\n" + out.text, reply_markup: out.reply_markup });
      } else {
        await telegram(env, "sendMessage", { chat_id: chatId, text: "⛔ An admin is already set." });
      }
      return;
    }
    if (String(cb.data || "").startsWith("admin_")) {
      const state = await loadState(env);
      if (!isAdmin(env, cb.from && cb.from.id, state)) {
        await telegram(env, "sendMessage", { chat_id: chatId, text: "⛔ This panel is for admins only." });
        return;
      }
      let out;
      if (cb.data === "admin_refer") {
        const last = state.subs.slice(-5).reverse();
        out = last.length ? {
          text: "🔁 <b>Refer to group</b>\nTap a submission to refer it to the group again:",
          reply_markup: { inline_keyboard: [
            ...last.map((x) => [{ text: `${x.referred ? "✅" : "🆕"} ${x.who} — refer`, callback_data: `admin_refer_${x.at}`, style: "success" }]),
            [{ text: "⬅️ Panel-e firo", callback_data: "admin_stats", style: "primary" }],
          ]},
        } : { text: "No submissions yet, nothing to refer.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data.startsWith("admin_refer_")) {
        const at = Number(cb.data.replace("admin_refer_", ""));
        const sub = state.subs.find((x) => x.at === at);
        if (!sub) {
          out = { text: "Submission not found.", reply_markup: adminPanel(env, state).reply_markup };
        } else if (!groupIdOf(env, state)) {
          out = { text: "Group is not set yet. Send /admin in the group first.", reply_markup: adminPanel(env, state).reply_markup };
        } else {
          const sent = await forwardToGroup(env, sub.who, sub.value, state);
          if (sent.ok) { sub.referred = true; state.forwarded += 1; await saveState(env, state); }
          out = { text: sent.ok ? `✅ ${esc(sub.who)}'s link was referred to the group.` : "❌ Could not send to the group.", reply_markup: adminPanel(env, state).reply_markup };
        }
      } else if (cb.data === "admin_addgroup") {
        out = { text: ["➕ <b>Add group</b>", "", groupIdOf(env, state) ? "✅ Group is connected. Submitted links auto-forward to the group." : "❌ No group connected yet.", "", "1. Add this bot to your Telegram group", "2. The bot auto-connects that group", "3. After that, every submitted link auto-forwards to the group", "", "To change the group, add the bot to the new group and send /admin there."].join("\n"), reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_make") {
        const admins = [...new Set([state.settings.adminId, ...(state.settings.admins || [])].filter(Boolean).map(String))];
        out = { text: ["👑 <b>Make admin</b>", "", "Current admins:", ...admins.map((x) => `• <code>${esc(x)}</code>`), "", "To add a new admin, send:", "<code>/addadmin USER_ID</code>", "", "To remove an admin, send:", "<code>/removeadmin USER_ID</code>"].join("\n"), reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_broadcast") {
        out = { text: "📢 To send a group message, send:\n\n<code>/broadcast YOUR_MESSAGE</code>", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_settings") {
        out = { text: ["⚙️ <b>Settings</b>", "", `Forward: ${state.settings.paused ? "paused" : "on"}`, `Group: ${groupIdOf(env, state) ? "✅ connected — submitted links auto-forward to the group" : "❌ not connected — tap Add group below"}`, `Data: ${firebaseReady(env) ? "Firebase" : "not set"}`, `Admin (${esc(env.ADMIN_CHAT_ID || state.settings.adminId || "not set")})`, `Block: ${state.settings.blocked.length} users`, "", "Block: /block USER_ID", "Unblock: /unblock USER_ID", "Group message: /broadcast MESSAGE"].join("\n"), reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_clear") {
        out = { text: "🗑 Delete all submission data? Tap below to confirm.", reply_markup: { inline_keyboard: [[{ text: "✅ Yes, delete all", callback_data: "admin_clear_yes", style: "danger" }],[{ text: "⬅️ No, back to panel", callback_data: "admin_stats", style: "primary" }]] } };
      } else if (cb.data === "admin_clear_yes") {
        state.subs = []; state.forwarded = 0;
        await saveState(env, state);
        out = { text: "🗑 All submission data deleted.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_toggle") {
        state.settings.paused = !state.settings.paused;
        await saveState(env, state);
        out = adminPanel(env, state);
      } else if (cb.data === "admin_list") {
        const last = state.subs.slice(-10).reverse();
        out = { text: last.length ? "📩 <b>Latest submissions</b>\n\n" + last.map((x,i)=>`${i+1}. ${esc(x.who)} (${esc(x.userId)})\n${esc(x.value)}`).join("\n\n") : "No one has submitted a link/code yet.", reply_markup: adminPanel(env, state).reply_markup };
      } else if (cb.data === "admin_blocked") {
        out = { text: state.settings.blocked.length ? "🚫 Block list:\n" + state.settings.blocked.join("\n") + "\n\nUnblock: /unblock USER_ID" : "🚫 No one is blocked.\nTo block: /block USER_ID", reply_markup: adminPanel(env, state).reply_markup };
      } else {
        out = adminPanel(env, state);
      }
      await telegram(env, "sendMessage", { chat_id: chatId, parse_mode: "HTML", disable_web_page_preview: true, ...out });
      return;
    }
    const out = cb.data === "how" ? howMessage(env) : cb.data === "submit" ? { text: "📩 To send your Muse referral link or code to the group, send:\n\n<code>/submit YOUR_LINK</code>\n\nOnly send a Muse invite link or code, never a password or OTP. It auto-forwards to the group. Tokens come from Muse when a new user redeems; no guarantee." } : codeMessage(env);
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
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "👑 No admin is set yet. Tap the button below to become the admin directly.", reply_markup: { inline_keyboard: [[{ text: "👑 Make me admin", callback_data: "claim_admin", style: "success" }]] } });
      return;
    }
    if (!isAdmin(env, msg.from && msg.from.id, state)) {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "⛔ This panel is for admins only." });
      return;
    }
    const arg = String(msg.text || "").trim().split(/\s+/)[1] || "";
    if (!Array.isArray(state.settings.admins)) state.settings.admins = state.settings.adminId ? [String(state.settings.adminId)] : [];
    if (text.startsWith("/addadmin")) {
      if (!arg) { await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "Send: /addadmin USER_ID" }); return; }
      if (!state.settings.admins.map(String).includes(arg)) state.settings.admins.push(arg);
      await saveState(env, state);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: `👑 ${arg} is now an admin. They can open /admin.` });
      return;
    }
    if (text.startsWith("/removeadmin")) {
      if (!arg || arg === String(state.settings.adminId) || arg === String(msg.from && msg.from.id)) {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "You cannot remove the main admin or yourself. To remove another admin: /removeadmin USER_ID" });
        return;
      }
      state.settings.admins = state.settings.admins.filter((x) => String(x) !== arg);
      await saveState(env, state);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: `✅ ${arg} was removed from admins.` });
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
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: !groupIdOf(env, state) ? "Group is not set." : "Likho: /broadcast YOUR_MESSAGE" });
        return;
      }
      const sent = await telegram(env, "sendMessage", { chat_id: groupIdOf(env, state), text: `📢 Admin message:\n\n${message}` });
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: sent.ok ? "✅ Group message sent." : "❌ Could not send to the group." });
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

  const btnText = String(msg.text || "").trim();
  if (["📩 Submit Code", "🎁 Referral Code", "❓ How to Redeem", "👤 My Account", "ℹ️ About", "🆘 Help", "🛠 Admin Panel", "📊 Statistics", "📩 Submissions", "🔁 Refer to Group", "➕ Add Group", "👑 Make Admin", "🚫 Block List", "📢 Broadcast", "⚙️ Settings", "⏸ Pause Forward", "▶️ Resume Forward", "🗑 Delete Data", "⬅️ Main Menu"].includes(btnText)) {
    const state = await loadState(env);
    const kb = mainKeyboard(env, state, msg.from && msg.from.id);
    if (btnText === "📩 Submit Code") {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: "📩 <b>Submit your code</b>\n\nPaste your Muse invite link or code here and send it. It will auto-forward to the group.\n\nOnly muse.ai links or codes. Never send a password or OTP.", reply_markup: kb });
    } else if (btnText === "🎁 Referral Code") {
      const out = codeMessage(env);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: out.text, reply_markup: kb });
    } else if (btnText === "❓ How to Redeem") {
      const out = howMessage(env);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: out.text, reply_markup: kb });
    } else if (btnText === "👤 My Account") {
      const mine = state.subs.filter((x) => String(x.userId) === String(msg.from && msg.from.id));
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: ["👤 <b>My Account</b>", "", `Name: ${esc((msg.from && msg.from.first_name) || "-")}`, `Username: ${msg.from && msg.from.username ? "@" + esc(msg.from.username) : "-"}`, `User ID: <code>${esc(String((msg.from && msg.from.id) || "-"))}</code>`, `Submitted codes: ${mine.length}`].join("\n"), reply_markup: kb });
    } else if (btnText === "ℹ️ About") {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: "ℹ️ <b>About</b>\n\nSubmit your Muse invite link or code and it auto-forwards to our group. New users redeem within 48 hours and Muse credits the reward under its offer terms.\n\nDEV Ansu", reply_markup: kb });
    } else if (btnText === "🆘 Help") {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: "🆘 <b>Help</b>\n\n1. Tap 📩 Submit Code\n2. Paste your Muse invite link or code\n3. It auto-forwards to the group\n\nNew users: redeem in Muse &gt; Settings &gt; Redeem referral code within 48 hours.", reply_markup: kb });
    } else if (btnText === "⬅️ Main Menu") {
      const out = welcomeMessage(env, state, msg);
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", ...out });
    } else if (isAdmin(env, msg.from && msg.from.id, state)) {
      const akb = adminKeyboard(state);
      const panel = adminPanel(env, state);
      if (btnText === "🛠 Admin Panel" || btnText === "📊 Statistics") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: panel.text, reply_markup: akb });
      } else if (btnText === "📩 Submissions") {
        const last = state.subs.slice(-10).reverse();
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: last.length ? "📩 <b>Latest submissions</b>\n\n" + last.map((x,i)=>`${i+1}. ${esc(x.who)} (${esc(x.userId)})\n${esc(x.value)}`).join("\n\n") : "No submissions yet.", reply_markup: akb });
      } else if (btnText === "🔁 Refer to Group") {
        const last = state.subs.slice(-5).reverse();
        if (!last.length) await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "No submissions yet, nothing to refer.", reply_markup: akb });
        else await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: "🔁 <b>Refer to group</b>\nTap a submission:", reply_markup: { inline_keyboard: last.map((x) => [{ text: `${x.referred ? "✅" : "🆕"} ${x.who} — refer`, callback_data: `admin_refer_${x.at}`, style: "success" }]) } });
      } else if (btnText === "➕ Add Group") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: ["➕ <b>Add group</b>", "", groupIdOf(env, state) ? "✅ Group is connected. Submitted links auto-forward to the group." : "❌ No group connected yet.", "", "1. Add this bot to your Telegram group", "2. The bot auto-connects that group", "3. Every submitted link then auto-forwards to the group"].join("\n"), reply_markup: akb });
      } else if (btnText === "👑 Make Admin") {
        const admins = [...new Set([state.settings.adminId, ...(state.settings.admins || [])].filter(Boolean).map(String))];
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: ["👑 <b>Make admin</b>", "", "Current admins:", ...admins.map((x) => `• <code>${esc(x)}</code>`), "", "Add: <code>/addadmin USER_ID</code>", "Remove: <code>/removeadmin USER_ID</code>"].join("\n"), reply_markup: akb });
      } else if (btnText === "🚫 Block List") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: state.settings.blocked.length ? "🚫 Block list:\n" + state.settings.blocked.join("\n") + "\n\nUnblock: /unblock USER_ID" : "🚫 No one is blocked.\nBlock: /block USER_ID", reply_markup: akb });
      } else if (btnText === "📢 Broadcast") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: "📢 Send: <code>/broadcast YOUR_MESSAGE</code>", reply_markup: akb });
      } else if (btnText === "⚙️ Settings") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, parse_mode: "HTML", text: ["⚙️ <b>Settings</b>", "", `Forwarding: ${state.settings.paused ? "paused" : "on"}`, `Group: ${groupIdOf(env, state) ? "connected" : "not connected"}`, `Data: ${firebaseReady(env) ? "Firebase" : "temporary"}`, `Blocked: ${state.settings.blocked.length}`].join("\n"), reply_markup: akb });
      } else if (btnText === "⏸ Pause Forward" || btnText === "▶️ Resume Forward") {
        state.settings.paused = btnText.startsWith("⏸");
        await saveState(env, state);
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: state.settings.paused ? "⏸ Forwarding paused." : "▶️ Forwarding resumed.", reply_markup: adminKeyboard(state) });
      } else if (btnText === "🗑 Delete Data") {
        await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "🗑 Delete all submission data? Tap to confirm.", reply_markup: { inline_keyboard: [[{ text: "✅ Yes, delete all", callback_data: "admin_clear_yes", style: "danger" }]] } });
      }
    } else {
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "⛔ This panel is for admins only.", reply_markup: kb });
    }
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
      reply = "Invalid. Send: /submit YOUR_MUSE_LINK\nOnly a muse.ai invite link or code. No other links, passwords or OTPs.";
    } else if (state.settings.blocked.includes(userId)) {
      reply = "⛔ You are blocked and cannot submit links.";
    } else if (state.settings.paused) {
      state.subs.push({ who: (msg.from && msg.from.username) ? "@"+msg.from.username : "user", userId, value, at: Date.now(), referred: false });
      await saveState(env, state);
      reply = "⏸ Forwarding is paused by the admin. Your link was saved in the admin panel.";
    } else if (!groupIdOf(env, state)) {
      reply = "Group forwarding is not set up yet. Ask the admin to send /admin in the group.";
    } else {
      const who = msg.from && msg.from.username ? "@" + msg.from.username : (msg.from && msg.from.first_name) || "Ekjon user";
      const sent = await telegram(env, "sendMessage", {
        chat_id: groupIdOf(env, state),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        text: ["🎁 <b>New Muse referral " + (isLink ? "link" : "code") + "</b>", "", `${isLink ? "Link" : "Code"} from: ${esc(who)}`, isLink ? esc(value) : `<code>${esc(value)}</code>`, "", "New user? Join with this link, then redeem in the Muse app: Settings &gt; Redeem referral code, within 48 hours.", "⚠️ The admin and bot cannot auto-redeem in anyone's account. Tokens come from Muse under its offer terms, no guarantee."].join("\n"),
        ...(isLink ? { reply_markup: { inline_keyboard: [[premiumBtn(env, "EMOJI_JOIN_ID", "🚀", "Join Muse AI", { url: value }, "success")]] } } : {}),
      });
      state.subs.push({ who, userId, value, at: Date.now(), referred: !!sent.ok });
      if (sent.ok) state.forwarded += 1;
      await saveState(env, state);
      reply = sent.ok ? "✅ Your link was auto-forwarded to the group. Tokens come from Muse when a new group user joins and redeems." : "❌ Could not send to the group. Admin, check the bot is in the group.";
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
      await telegram(env, "sendMessage", { chat_id: msg.chat.id, text: "👑 You sent the first /start, so you are the admin. Send /admin to open the admin panel." });
    }
  }
  const isHow = text.startsWith("/how") || text.startsWith("/help");
  let out;
  if (text.startsWith("/start") || text.startsWith("/menu")) {
    const state = await loadState(env);
    out = welcomeMessage(env, state, msg);
  } else {
    out = isHow ? howMessage(env) : codeMessage(env);
  }
  await telegram(env, "sendMessage", {
    chat_id: msg.chat.id,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...out,
  });
}

const BOT_COMMANDS = [
  { command: "start", description: "Start the bot" },
  { command: "submit", description: "Submit your Muse invite link" },
  { command: "code", description: "Show referral code" },
  { command: "how", description: "How to redeem" },
];
async function setCommands(env) {
  for (const scope of [undefined, { type: "all_private_chats" }, { type: "all_group_chats" }, { type: "all_chat_administrators" }]) {
    await telegram(env, "setMyCommands", scope ? { commands: BOT_COMMANDS, scope } : { commands: BOT_COMMANDS });
  }
  await telegram(env, "setChatMenuButton", { menu_button: { type: "commands" } });
}
export async function autoSetup(env) {
  const base = env.RENDER_EXTERNAL_URL;
  if (!base || !env.BOT_TOKEN) return;
  await telegram(env, "setWebhook", { url: `${base.replace(/\/$/, "")}/telegram`, secret_token: await secretOf(env), allowed_updates: ["message", "callback_query", "my_chat_member"] });
  await setCommands(env);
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
<p>${ready ? "Bot is ready. Open Telegram and send /start." : `Setup incomplete. Set these variables on Render, then redeploy: ${missing(env).join(", ")}`}</p>
<p style="opacity:.7">DEV Ansu</p>
</main></body></html>`;
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/setup") {
      if (env.ADMIN_KEY && url.searchParams.get("key") !== env.ADMIN_KEY) {
        return new Response("Wrong key.", { status: 403 });
      }
      if (!env.BOT_TOKEN) return new Response("BOT_TOKEN is not set.", { status: 500 });
      const webhookUrl = `${url.origin}/telegram`;
      const result = await telegram(env, "setWebhook", {
        url: webhookUrl,
        secret_token: await secretOf(env),
        allowed_updates: ["message", "callback_query", "my_chat_member"],
      });
      if (result.ok) {
        // Bot er menu te command gula dekhabe, user ke type korte hobe na.
        await setCommands(env);
        await telegram(env, "setMyShortDescription", {
          short_description: "Get a Muse AI referral code and redeem within 48 hours. DEV Ansu",
        });
      }
      return new Response(
        result.ok
          ? "✅ Webhook set. Now test with /start in Telegram."
          : "❌ Webhook failed. Check BOT_TOKEN.",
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
