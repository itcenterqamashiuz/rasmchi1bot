"use strict";

require("dotenv").config();

const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");

const BOT_TOKEN = process.env.BOT_TOKEN;

if (!BOT_TOKEN) {
  console.error("XATO: BOT_TOKEN .env faylda topilmadi.");
  console.error("Iltimos, .env fayl yarating va BOT_TOKEN ni kiriting.");
  process.exit(1);
}

// ========================================
// Sozlamalar
// ========================================
const COOLDOWN_MS = 15_000; // 15 soniya
const POLLINATIONS_RETRIES = 3;
const POLLINATIONS_TIMEOUT_MS = 90_000;

// Har bir user uchun cooldown saqlanadi
const userCooldowns = new Map();

// ========================================
// Yordamchi funksiyalar
// ========================================

/**
 * Berilgan millisekundcha kutadi.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Prompt asosida Pollinations image URL yasaydi.
 * So'ralgan query parametrlari kiritiladi.
 * @param {string} prompt
 * @returns {string}
 */
function buildImageUrl(prompt) {
  const cleanPrompt = String(prompt || "").trim();
  const seed = crypto.randomInt(1, 2_147_483_647);

  const baseUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPrompt)}`;
  const params = new URLSearchParams({
    width: "1024",
    height: "1024",
    seed: String(seed),
    nologo: "true",
    enhance: "true",
  });

  return `${baseUrl}?${params.toString()}`;
}

/**
 * Fetch uchun timeout bilan signal qaytaradi.
 * Node.js 18+ da AbortController ishlaydi.
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createTimeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeout),
  };
}

/**
 * Pollinations dan rasm olib, Buffer qaytaradi.
 * Vaqtinchalik xatolarda retry ishlaydi.
 * @param {string} prompt
 * @param {number} retries
 * @returns {Promise<Buffer>}
 */
async function generateImageBuffer(prompt, retries = POLLINATIONS_RETRIES) {
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const imageUrl = buildImageUrl(prompt);
    const { signal, cleanup } = createTimeoutSignal(POLLINATIONS_TIMEOUT_MS);

    try {
      console.log(`[Pollinations] ${attempt}/${retries} urinish: ${imageUrl}`);

      const response = await fetch(imageUrl, {
        method: "GET",
        signal,
        headers: {
          Accept: "image/*",
          "User-Agent": "telegram-pollinations-bot/1.0",
        },
      });

      if (!response.ok) {
        throw new Error(`Pollinations HTTP ${response.status} ${response.statusText}`);
      }

      const contentType = response.headers.get("content-type") || "";
      if (!contentType.startsWith("image/")) {
        const maybeText = await response.text().catch(() => "");
        throw new Error(
          `Kutilmagan javob turi: ${contentType || "unknown"}. Javob: ${maybeText.slice(0, 300)}`
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (!buffer || buffer.length === 0) {
        throw new Error("Bo'sh rasm buffer qaytdi.");
      }

      return buffer;
    } catch (error) {
      lastError = error;
      console.error(`[Pollinations] ${attempt}-urinishda xato:`, error);

      if (attempt < retries) {
        // Kichik exponential backoff
        const waitMs = attempt * 2_000;
        console.log(`[Pollinations] ${waitMs} ms kutib, qayta uriniladi...`);
        await sleep(waitMs);
      }
    } finally {
      cleanup();
    }
  }

  throw lastError || new Error("Rasm generatsiyasida noma'lum xato yuz berdi.");
}

/**
 * User cooldown holatini tekshiradi.
 * @param {number|string} userId
 * @returns {{ allowed: boolean, remainingMs: number }}
 */
function checkCooldown(userId) {
  const now = Date.now();
  const lastRequestAt = userCooldowns.get(userId);

  if (!lastRequestAt) {
    userCooldowns.set(userId, now);
    return { allowed: true, remainingMs: 0 };
  }

  const diff = now - lastRequestAt;
  if (diff < COOLDOWN_MS) {
    return {
      allowed: false,
      remainingMs: COOLDOWN_MS - diff,
    };
  }

  userCooldowns.set(userId, now);
  return { allowed: true, remainingMs: 0 };
}

/**
 * Promptni qayta ishlaydi: cooldown tekshiradi, rasm generatsiya qiladi,
 * keyin Telegram ichiga yuboradi.
 * @param {import('node-telegram-bot-api').Message} msg
 * @param {string} prompt
 * @returns {Promise<void>}
 */
async function handlePrompt(msg, prompt) {
  const chatId = msg.chat.id;
  const userId = msg.from ? msg.from.id : msg.chat.id;
  const text = String(prompt || "").trim();

  if (!text) {
    await bot.sendMessage(
      chatId,
      "Iltimos, rasm uchun matn kiriting.\n\nMisol:\n/img qorli tog‘lar fonida uy",
      {
        reply_to_message_id: msg.message_id,
      }
    );
    return;
  }

  if (text.length > 1000) {
    await bot.sendMessage(
      chatId,
      "Prompt juda uzun. Iltimos, 1000 ta belgidan qisqaroq matn yuboring.",
      {
        reply_to_message_id: msg.message_id,
      }
    );
    return;
  }

  const cooldown = checkCooldown(userId);
  if (!cooldown.allowed) {
    const seconds = Math.ceil(cooldown.remainingMs / 1000);
    await bot.sendMessage(
      chatId,
      `Biroz kuting. Keyingi rasm so‘rovi uchun taxminan ${seconds} soniya qoldi.`,
      {
        reply_to_message_id: msg.message_id,
      }
    );
    return;
  }

  try {
    await bot.sendChatAction(chatId, "upload_photo");

    await bot.sendMessage(chatId, "Rasm tayyorlanmoqda, biroz kuting...", {
      reply_to_message_id: msg.message_id,
    });

    const imageBuffer = await generateImageBuffer(text, POLLINATIONS_RETRIES);

    await bot.sendPhoto(
      chatId,
      imageBuffer,
      {
        caption: `Tayyor.\n\nPrompt: ${text}`,
        reply_to_message_id: msg.message_id,
      },
      {
        filename: "pollinations-image.jpg",
        contentType: "image/jpeg",
      }
    );
  } catch (error) {
    console.error("[handlePrompt] Xato:", error);

    await bot.sendMessage(
      chatId,
      "Kechirasiz, rasm generatsiya qilishda xato yuz berdi. Birozdan keyin yana urinib ko‘ring.",
      {
        reply_to_message_id: msg.message_id,
      }
    );
  }
}

// ========================================
// Telegram bot yaratish
// IPv4 muammosi uchun request.agentOptions.family = 4 beriladi
// va start script orqali --no-network-family-autoselection ham qo'llanadi.
// ========================================
const bot = new TelegramBot(BOT_TOKEN, {
  polling: {
    autoStart: true,
    interval: 300,
    params: {
      timeout: 10,
    },
  },
  request: {
    forever: true,
    simple: false,
    gzip: true,
    timeout: 30000,
    agentOptions: {
      family: 4, // IPv4 ni majburlash
    },
  },
});

// ========================================
// Global xato handlerlari
// ========================================
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection] Ushlanmagan promise xatosi:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("[uncaughtException] Ushlanmagan istisno:", error);
});

process.on("SIGINT", () => {
  console.log("Bot to‘xtatilmoqda (SIGINT)...");
  process.exit(0);
});

process.on("SIGTERM", () => {
  console.log("Bot to‘xtatilmoqda (SIGTERM)...");
  process.exit(0);
});

// ========================================
// Polling xatolari logi
// ========================================
bot.on("polling_error", (error) => {
  console.error("[polling_error]", error);

  const message = error && error.message ? error.message : String(error);
  if (message.includes("ETIMEDOUT") || message.includes("EFATAL")) {
    console.error(
      "[polling_error] Tarmoq timeout yoki Telegram ulanish xatosi aniqlandi. IPv4 majburlash yoqilgan."
    );
  }
});

bot.on("webhook_error", (error) => {
  console.error("[webhook_error]", error);
});

bot.on("error", (error) => {
  console.error("[bot error]", error);
});

// ========================================
// Komandalar
// ========================================
bot.onText(/^\/start$/, async (msg) => {
  const chatId = msg.chat.id;

  const text =
    "Assalomu alaykum.\n\n" +
    "Men Pollinations orqali rasm generatsiya qiluvchi botman.\n\n" +
    "Foydalanish usullari:\n" +
    "/img <prompt> — rasm yaratish\n" +
    "/help — yordam\n\n" +
    "Shuningdek, oddiy matn yuborsangiz ham uni prompt deb qabul qilaman.";

  try {
    await bot.sendMessage(chatId, text, {
      reply_to_message_id: msg.message_id,
    });
  } catch (error) {
    console.error("/start xatosi:", error);
  }
});

bot.onText(/^\/help$/, async (msg) => {
  const chatId = msg.chat.id;

  const text =
    "Yordam:\n\n" +
    "1) /img yordamida prompt yuboring:\n" +
    "   /img neon uslubidagi futuristik shahar\n\n" +
    "2) Yoki oddiy matn yuboring:\n" +
    "   sahroda ketayotgan tuya, cinematic light\n\n" +
    "Eslatma:\n" +
    `- Har bir foydalanuvchi uchun ${COOLDOWN_MS / 1000} soniya cooldown mavjud\n` +
    "- Juda tez-tez so‘rov yuborsangiz, biroz kutish so‘raladi";

  try {
    await bot.sendMessage(chatId, text, {
      reply_to_message_id: msg.message_id,
    });
  } catch (error) {
    console.error("/help xatosi:", error);
  }
});

bot.onText(/^\/img(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const prompt = match && match[1] ? match[1].trim() : "";
  await handlePrompt(msg, prompt);
});

// Oddiy matn yuborilsa ham prompt deb qabul qilinadi
bot.on("message", async (msg) => {
  try {
    const text = msg && typeof msg.text === "string" ? msg.text.trim() : "";

    if (!text) {
      return;
    }

    // Komandalarni bu yerda qayta ishlamaymiz
    if (text.startsWith("/")) {
      return;
    }

    await handlePrompt(msg, text);
  } catch (error) {
    console.error("[message handler] Xato:", error);
  }
});

// Keraksiz eski cooldown yozuvlarini tozalab turish
setInterval(() => {
  const now = Date.now();

  for (const [userId, lastRequestAt] of userCooldowns.entries()) {
    if (now - lastRequestAt > COOLDOWN_MS * 10) {
      userCooldowns.delete(userId);
    }
  }
}, 60_000).unref();

console.log("Bot ishga tushdi. Polling mode faol.");