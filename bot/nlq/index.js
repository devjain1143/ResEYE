const { checkScope } = require('./scopeGate');
const { checkRateLimit, recordQuery, getRemainingDailyQueries } = require('./rateLimiter');
const { getCachedResult, setCachedResult } = require('./cache');
const { routeToIntent, routeToConversationalResponse } = require('./providerRouter');
const { validateIntent } = require('./intentSchema');
const { executeIntent } = require('./dataExecutor');
const { formatResponse } = require('./responseFormatter');
const nlqConfig = require('../../config/nlq.json');

const { logAiQuery, getUnanswerableCountToday, getAiHistoryByUserId, getHistoryByScholarNo } = require('../src/query');
const { isSpecialScholar } = require('../src/utils');
const { isIllusionBotUser, applyIllusionToStudent, applyIllusionToResults } = require('../src/illusion');

const AUTO_DELETE_MS = 20 * 60 * 1000;

async function replyWithAutoDelete(ctx, text, extra = {}, delayMs = AUTO_DELETE_MS) {
  const sent = await ctx.reply(text, extra);
  if (sent?.chat?.id && sent?.message_id) {
    const timer = setTimeout(() => {
      ctx.telegram.deleteMessage(sent.chat.id, sent.message_id).catch(() => {});
    }, delayMs);
    if (timer.unref) timer.unref();
  }
  return sent;
}

async function applyIllusionToBotNlqResult(result, telegramUserId) {
  if (!result || !isIllusionBotUser(telegramUserId)) return result;
  const copy = { ...result };
  if (copy.student) copy.student = await applyIllusionToStudent(copy.student, telegramUserId);
  if (Array.isArray(copy.students)) copy.students = await applyIllusionToResults(copy.students, telegramUserId);
  if (Array.isArray(copy.toppers)) copy.toppers = await applyIllusionToResults(copy.toppers, telegramUserId);
  if (copy.topper) copy.topper = await applyIllusionToStudent(copy.topper, telegramUserId);
  return copy;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Notify admin if a special scholar was looked up via AI Search.
 * @param {Object} ctx Telegram context
 * @param {Object} student
 */
async function notifyAdminSpecialSearch(ctx, student) {
  const adminId = process.env.ADMIN_ID;
  if (!adminId || !ctx?.telegram || !student?.scholar_no) return;

  try {
    const isSpecial = await isSpecialScholar(student.scholar_no);
    if (!isSpecial) return;

    const fromUser = ctx.from || {};
    const history = await getHistoryByScholarNo(student.scholar_no).catch(() => []);
    const userStr = fromUser.username ? `@${escapeHtml(fromUser.username)}` : `ID: <code>${escapeHtml(fromUser.id)}</code>`;
    const userName = fromUser.first_name ? escapeHtml(fromUser.first_name) : 'Unknown';
    const nowIST = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    });

    let text = `🚨 <b>SPECIAL SCHOLAR SEARCH DETECTED</b> 🚨\n\n` +
      `A tracked special scholar entry was searched via AI Search!\n\n` +
      `👤 <b>Searched By:</b>\n` +
      `• <b>Name:</b> ${userName}\n` +
      `• <b>Username:</b> ${userStr}\n` +
      `• <b>User ID:</b> <code>${escapeHtml(fromUser.id)}</code>\n\n` +
      `🎓 <b>Student Details:</b>\n` +
      `• <b>Name:</b> ${escapeHtml(student.name)}\n` +
      `• <b>Scholar No:</b> <code>${escapeHtml(student.scholar_no)}</code>\n` +
      `• <b>Degree / Specialization:</b> ${escapeHtml(student.degree || 'N/A')} - ${escapeHtml(student.specialization || 'N/A')}\n\n` +
      `🕒 <b>Search Time:</b> ${escapeHtml(nowIST)}\n\n` +
      `📜 <b>Complete Search History for this Scholar (${history.length} total):</b>\n`;

    if (history.length === 0) {
      text += `<i>No search logs recorded yet.</i>`;
    } else {
      const historyLines = history.slice(0, 30).map((h, i) => {
        const uName = h.first_name ? escapeHtml(h.first_name) : 'User';
        const uHandle = h.username ? `@${escapeHtml(h.username)}` : `ID: <code>${escapeHtml(h.user_id)}</code>`;
        return `${i + 1}. <b>${uName}</b> (${uHandle}) — <i>${escapeHtml(h.timestamp || '')}</i>`;
      });
      text += historyLines.join('\n');
      if (history.length > 30) {
        text += `\n<i>...and ${history.length - 30} more older search logs.</i>`;
      }
    }

    await ctx.telegram.sendMessage(adminId, text, { parse_mode: 'HTML' });
  } catch (err) {
    console.error('[Special] Failed to notify admin of special AI search:', err.message);
  }
}

/**
 * Notify admin regarding abuse/anomaly patterns (Layer 4).
 * @param {Object} ctx Telegram context
 * @param {number|string} userId
 * @param {string} reason
 */
async function notifyAdminAnomaly(ctx, userId, reason) {
  const adminId = process.env.ADMIN_ID;
  if (!adminId || !ctx?.telegram) return;

  try {
    let questionsBlock = '';
    try {
      const history = await getAiHistoryByUserId(userId, 1, 15);
      if (history && history.results && history.results.length > 0) {
        const countInfo = history.total > history.results.length
          ? `(Showing latest ${history.results.length} of ${history.total})`
          : `(${history.results.length} total)`;

        const lines = history.results.map((r, idx) => {
          const status = r.is_answered
            ? '✅ Answered'
            : `❌ Rejected: ${escapeHtml(r.rejection_reason || 'unanswerable')}`;
          const qText = escapeHtml((r.query_text || '').replace(/[\r\n]+/g, ' ').slice(0, 100));
          const time = r.timestamp ? ` • <i>${escapeHtml(r.timestamp)}</i>` : '';
          return `${idx + 1}. "${qText}"\n   └ [${status}]${time}`;
        });
        questionsBlock = `\n\n📋 <b>Questions Asked by User ${countInfo}:</b>\n${lines.join('\n')}`;
      } else {
        questionsBlock = '\n\n📋 <b>Questions Asked:</b> No questions recorded.';
      }
    } catch (histErr) {
      console.error('[NLQ Alert] Failed to retrieve user query history:', histErr.message);
    }

    let message = `⚠️ <b>[NLQ Anomaly Alert]</b>\n\n` +
      `👤 <b>User ID:</b> <code>${escapeHtml(userId)}</code>\n` +
      `⚠️ <b>Reason:</b> ${escapeHtml(reason)}\n` +
      `⏰ <b>Timestamp:</b> <i>${new Date().toISOString()}</i>` +
      questionsBlock;

    if (message.length > 4000) {
      message = message.slice(0, 3950) + '\n\n<i>... [truncated]</i>';
    }

    await ctx.telegram.sendMessage(adminId, message, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '⚠️ Send Warning', callback_data: `nlq_warn:${userId}` },
            { text: '🚫 Revoke Access', callback_data: `nlq_revoke:${userId}` }
          ]
        ]
      }
    });
  } catch (err) {
    console.error('[NLQ Alert] Failed to send anomaly alert to admin:', err.message);
  }
}

/**
 * Helper to log an unanswerable query and notify admin if user exceeds 3 in a day.
 */
async function recordUnanswerable(ctx, userId, input, reason, intent = null, batch = null, semester = null) {
  try {
    await logAiQuery({
      userId,
      username: ctx.from?.username || null,
      firstName: ctx.from?.first_name || null,
      queryText: input,
      intent,
      batch,
      semester,
      isAnswered: false,
      rejectionReason: reason,
      isCacheHit: false
    });
  } catch (err) {
    console.error('[NLQ] Failed to log unanswerable query:', err.message);
  }

  try {
    const unanswerableCount = userId ? await getUnanswerableCountToday(userId) : 0;
    if (unanswerableCount > 3) {
      await notifyAdminAnomaly(
        ctx,
        userId,
        `User asked ${unanswerableCount} unanswerable AI queries today (exceeded threshold of 3).\nLatest: "${input}"\nReason: ${reason}`
      );
    }
  } catch (err) {
    console.error('[NLQ] Failed to check unanswerable threshold:', err.message);
  }
}

/**
 * Primary entry point for Natural Language Query processing.
 * @param {Object} ctx Telegraf context
 * @param {string} input User text
 * @returns {Promise<boolean>} True if handled, false if out of scope / skipped
 */
async function handleNLQ(ctx, input) {
  const userId = ctx.from?.id;

  // 1. Scope Gate
  const scope = checkScope(input);
  if (!scope.inScope) {
    await recordUnanswerable(ctx, userId, input, scope.reason || 'Out of Scope');
    await ctx.reply(
      "ℹ️ *Academic Records Only*\n\nThe `/ai` command only answers questions about student results and records \\(e\\.g\\., _\"/ai who topped 2nd sem in ece\\-28?\"_ or _\"/ai average CPI of cse\\-26\"_\\)\\.",
      { parse_mode: 'MarkdownV2' }
    );
    return true;
  }

  // 2. Pre-LLM daily rate limit check
  const overallLimit = await checkRateLimit(userId);
  if (!overallLimit.allowed) {
    await recordUnanswerable(ctx, userId, input, 'Daily Limit Reached');
    await ctx.reply(overallLimit.cooldownMsg, { parse_mode: 'MarkdownV2' });
    return true;
  }

  await ctx.sendChatAction('typing').catch(() => {});

  // 3. Provider Router: NL -> Intent
  let rawIntent;
  let providerUsed;
  try {
    const routeRes = await routeToIntent(input);
    rawIntent = routeRes.rawIntent;
    providerUsed = routeRes.providerUsed;
  } catch (err) {
    console.error('[NLQ] Provider routing failed:', err.message);
    await recordUnanswerable(ctx, userId, input, `Provider Error: ${err.message}`);
    await ctx.reply(
      "⚠️ *AI Query Unavailable*\n\nUnable to process query via AI providers right now\\. Please try again shortly or use direct name/scholar lookup\\.",
      { parse_mode: 'MarkdownV2' }
    );
    return true;
  }

  // 4. Intent Schema Validation
  const validation = validateIntent(rawIntent);
  if (!validation.valid) {
    console.warn(`[NLQ] Intent validation failed: ${validation.error}. Raw:`, rawIntent);
    await recordUnanswerable(ctx, userId, input, `Validation Failed: ${validation.error}`);
    await ctx.reply(
      "❌ *Could Not Understand*\n\nI couldn't translate your request into a recognized query\\. Please check your question or try rephrasing\\.",
      { parse_mode: 'MarkdownV2' }
    );
    return true;
  }

  const validatedIntent = validation.data;
  const intentName = validatedIntent.intent;
  const batchParam = validatedIntent.params?.batch || null;
  const semesterParam = validatedIntent.params?.semester || null;

  // 5. Post-LLM aggregate rate limit and sweeping pattern check
  const postLimit = await checkRateLimit(userId, intentName, batchParam, semesterParam);
  if (!postLimit.allowed) {
    await recordUnanswerable(ctx, userId, input, 'Aggregate/Burst Rate Limit', intentName, batchParam, semesterParam);
    await ctx.reply(postLimit.cooldownMsg, { parse_mode: 'MarkdownV2' });
    return true;
  }

  if (postLimit.isSweepingAnomaly) {
    notifyAdminAnomaly(ctx, userId, postLimit.anomalyReason || `Repeated enumeration sweep detected (${intentName})`);
  }

  // Check if model returned UNSUPPORTED
  if (intentName === 'UNSUPPORTED' || validatedIntent.confidence === 'low') {
    await recordUnanswerable(ctx, userId, input, 'Unsupported Intent / Low Confidence', intentName, batchParam, semesterParam);
    const result = await executeIntent(validatedIntent);
    const formatted = formatResponse(result);
    let finalReply = formatted;
    if (!result.terminal) {
      try {
        const convRes = await routeToConversationalResponse(validatedIntent, result);
        finalReply = convRes.response;
      } catch (e) {
        console.warn('[NLQ] Conversational response generation failed:', e.message);
      }
    }
    await replyWithAutoDelete(ctx, finalReply, { parse_mode: 'MarkdownV2' });
    return true;
  }

  // 6. Cache Lookup (skip shared cache for illusioned users)
  const isIllusion = isIllusionBotUser(userId);
  const cached = isIllusion ? null : getCachedResult(validatedIntent);
  if (cached) {
    const formatted = formatResponse(cached);
    let finalReply = formatted;
    try {
      const convRes = await routeToConversationalResponse(validatedIntent, cached);
      finalReply = convRes.response;
    } catch (e) {
      console.warn('[NLQ] Conversational response generation failed:', e.message);
    }
    await recordQuery(userId, intentName, batchParam, semesterParam, true);
    await logAiQuery({
      userId,
      username: ctx.from?.username || null,
      firstName: ctx.from?.first_name || null,
      queryText: input,
      intent: intentName,
      batch: batchParam,
      semester: semesterParam,
      isAnswered: true,
      isCacheHit: true
    });
    if (intentName === 'LOOKUP_STUDENT' && cached.student) {
      notifyAdminSpecialSearch(ctx, cached.student).catch(() => {});
    }
    const remaining = await getRemainingDailyQueries(userId);
    const footer = `\n\n_💡 Daily AI queries remaining: ${remaining}/10_`;
    await replyWithAutoDelete(ctx, finalReply + footer, { parse_mode: 'MarkdownV2' });
    return true;
  }

  // 7. Authorized Data Execution
  let rawResult;
  try {
    rawResult = await executeIntent(validatedIntent);
  } catch (execErr) {
    console.error('[NLQ] Data execution error:', execErr.message);
    await recordUnanswerable(ctx, userId, input, `Execution Error: ${execErr.message}`, intentName, batchParam, semesterParam);
    await ctx.reply("❌ An error occurred while retrieving student records\\. Please try again\\.", {
      parse_mode: 'MarkdownV2'
    });
    return true;
  }

  // Check if result is empty / not found
  const isAnswered = !rawResult.notFound;
  if (!isAnswered) {
    await recordUnanswerable(ctx, userId, input, 'No Data Found', intentName, batchParam, semesterParam);
  } else {
    await logAiQuery({
      userId,
      username: ctx.from?.username || null,
      firstName: ctx.from?.first_name || null,
      queryText: input,
      intent: intentName,
      batch: batchParam,
      semester: semesterParam,
      isAnswered: true,
      isCacheHit: false
    });
    if (!isIllusion) {
      setCachedResult(validatedIntent, rawResult);
    }
    if (intentName === 'LOOKUP_STUDENT' && rawResult.student) {
      notifyAdminSpecialSearch(ctx, rawResult.student).catch(() => {});
    }
  }

  const result = await applyIllusionToBotNlqResult(rawResult, userId);

  await recordQuery(userId, intentName, batchParam, semesterParam, false);

  // 9. Response Formatter & Conversational Gen
  const formattedData = formatResponse(result);
  let replyText = formattedData;
  if (!result.terminal) {
    try {
      const convRes = await routeToConversationalResponse(validatedIntent, result);
      replyText = convRes.response;
    } catch (e) {
      console.warn('[NLQ] Conversational response generation failed:', e.message);
    }
  }

  const remaining = await getRemainingDailyQueries(userId);
  const footer = `\n\n_💡 Daily AI queries remaining: ${remaining}/10_`;
  await replyWithAutoDelete(ctx, replyText + footer, { parse_mode: 'MarkdownV2' });
  return true;
}

/**
 * Admin debug helper: bypasses LLM and executes raw intent JSON directly.
 * @param {Object} ctx
 * @param {string} rawJson
 */
async function handleDebugIntent(ctx, rawJson) {
  try {
    const parsed = JSON.parse(rawJson);
    const validation = validateIntent(parsed);
    if (!validation.valid) {
      return ctx.reply(`❌ Validation Failed:\n${validation.error}`);
    }
    const executed = await executeIntent(validation.data);
    const text = formatResponse(executed);
    let finalReply = text;
    if (!executed.terminal) {
      try {
        const convRes = await routeToConversationalResponse(validation.data, executed);
        finalReply = convRes.response;
      } catch (e) {
        console.warn('[NLQ] Debug Conversational generation failed:', e.message);
      }
    }
    return ctx.reply(finalReply, { parse_mode: 'MarkdownV2' });
  } catch (err) {
    return ctx.reply(`❌ Error: ${err.message}`);
  }
}

module.exports = {
  handleNLQ,
  handleDebugIntent
};
