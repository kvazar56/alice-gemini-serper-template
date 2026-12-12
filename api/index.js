const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 4;
const MAX_HISTORY_MESSAGE_CHARS = 500;
const MAX_ALICE_TEXT = 1024;
const TOTAL_RESPONSE_BUDGET_MS = 4500;
const SERPER_TIMEOUT_MS = 1500;
const TAVILY_TIMEOUT_MS = 1500;
const GEMINI_TIMEOUT_MS = 3300;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Учитывай историю диалога. Короткие уточнения вроде «какие конкретно?» относятся к последней теме разговора; восстанови предмет вопроса из предыдущих сообщений и отвечай по существу, не переспрашивай без необходимости.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Для новостей и других свежих сведений используй найденные результаты, учитывай даты публикаций и отвечай по существу. Не утверждай, что новостей или данных нет, если поиск вернул материалы; если они не относятся к запросу или их актуальность не подтверждена, прямо обозначь это, не выдумывая содержание.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function currentDateInPerm() {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Asia/Yekaterinburg",
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(new Date());
}

function isDateQuestion(text) {
  return /какое сегодня число|какое сегодня дата|какая сегодня дата|сегодняшн(ее|яя) дат(а|у)|число сегодня|сегодня какой день/i.test(text);
}

function isNewsQuestion(text) {
  return /новост|что происходит в мире|что случилось в мире|главные события|события в мире|последние события/i.test(text);
}

function aliceResponse(text, endSession = false, history = [], buttons = []) {
  const response = { text: fitAliceText(text), end_session: endSession };
  if (buttons.length) response.buttons = buttons.slice(0, 3);
  return { version: "1.0", response, session_state: { history } };
}

function collectLinks(answer, groundingChunks = []) {
  const links = [];
  const add = (rawUrl, title = "") => {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") return;
      if (url.href.length > 1024 || links.some(item => item.url === url.href)) return;
      const host = url.hostname.replace(/^www\./i, "");
      const cleanTitle = String(title || host).replace(/[<>]/g, "").trim().slice(0, 64);
      links.push({ title: cleanTitle || host, url: url.href, hide: true });
    } catch {}
  };
  const found = String(answer || "").match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const raw of found) add(raw.replace(/[),.;!?\]}>]+$/g, ""));
  for (const chunk of groundingChunks) {
    if (chunk?.web?.uri) add(chunk.web.uri, chunk.web.title || "");
  }
  return links.slice(0, 3);
}

function removeSpokenUrls(answer) {
  return String(answer || "").replace(/https?:\/\/[^\s<>"']+/gi, "ссылка").replace(/\s{2,}/g, " ").trim();
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up|specifications|technical data|availability|manufacturer|company|model)\b|сегодня|последн|новост|погод|курс валют|найди|поищи|проверь в интернете|поищи в интернете|актуальн|сколько стоит|свеж|что происходит|что случилось|события в мире|дай ссылку|найди ссылку|ссылка на|официальн.{0,20}сайт|характеристик|техническ.{0,20}(данн|параметр|описан)|спецификац|производител|модель|наличи|стоимост|цен[аыу]|тариф|компани[яи]|организаци[яи]|действующ.{0,20}(закон|правил|норм)|кто такой|кто такая|что за (компани|модель|организац|человек)|где купить|где находится/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  const recent = history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES);
  const result = [];
  for (const item of recent.reverse()) {
    const candidate = { role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) };
    while (candidate.text && Buffer.byteLength(JSON.stringify([candidate, ...result]), "utf8") > 900) {
      candidate.text = candidate.text.slice(0, -20);
    }
    if (candidate.text) result.unshift(candidate);
  }
  return result;
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  const service = url.includes("serper.dev") ? "SERPER" : url.includes("api.tavily.com") ? "TAVILY" : "GEMINI";
  const requestStartedAt = Date.now();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    console.log("FETCH TIMING:", service, {
      elapsedMs: Date.now() - requestStartedAt,
      timeoutMs,
      httpStatus: response.status
    });
    return { response, data };
  } catch (error) {
    console.error("FETCH ERROR:", service, {
      name: error.name,
      message: error.message,
      elapsedMs: Date.now() - requestStartedAt,
      timeoutMs
    });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) {
    console.warn("Serper search skipped:", !key ? "missing SERPER_API_KEY" : "insufficient time budget");
    return { context: "", links: [] };
  }

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query.slice(0, 400), gl: "ru", hl: "ru", num: 5 })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      return { context: "", links: [] };
    }

    const results = (Array.isArray(data.organic) ? data.organic : []).slice(0, 5);
    const links = [];
    const context = results.map((item, i) => {
      const id = `S${i + 1}`;
      const title = String(item.title || "").slice(0, 160);
      const snippet = String(item.snippet || "").slice(0, 600);
      const url = String(item.link || "").slice(0, 300);
      const publishedDate = item.date || item.datePublished || "дата публикации не определена";
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          const host = parsed.hostname.replace(/^www\./i, "");
          links.push({
            id,
            title: String(item.title || host).replace(/[<>]/g, "").trim().slice(0, 64) || host,
            url: parsed.href,
            hide: true
          });
        }
      } catch {}
      return `[${id}] Заголовок: ${title}. Дата публикации: ${publishedDate}. Содержание: ${snippet}. URL: ${url}`;
    }).join("\n");

    console.log("SERPER SEARCH:", {
      query: query.slice(0, 200),
      results: results.length,
      sources: results.map((item, i) => ({
        id: `S${i + 1}`,
        title: String(item.title || "").slice(0, 100),
        url: String(item.link || "").slice(0, 160),
        publishedDate: item.date || item.datePublished || null
      }))
    });
    return { context, links };
  } catch (error) {
    console.warn("Serper search failed:", error?.message || "unknown error");
    return { context: "", links: [] };
  }
}

async function searchTavily(query, timeoutMs) {
  const key = process.env.TAVILY_API_KEY;
  if (!key || timeoutMs < 150) {
    console.warn("Tavily search skipped:", !key ? "missing TAVILY_API_KEY" : "insufficient time budget");
    return { context: "", links: [] };
  }

  try {
    const isNews = isNewsQuestion(query);
    const isRussianQuery = /[А-Яа-яЁё]/.test(query);
    const searchOptions = {
      query: query.slice(0, 400),
      search_depth: "advanced",
      topic: isNews ? "news" : "general",
      max_results: 5,
      include_answer: false,
      include_raw_content: false,
    };

    // Prefer Russian-language sources for Russian queries without strictly excluding other languages.
    if (isRussianQuery) searchOptions.language = "ru";
    // Tavily's country boost is supported for general searches, not the news topic.
    if (!isNews && isRussianQuery) searchOptions.country = "russia";
    // Restrict publication dates only for explicit news requests. Do not filter evergreen facts/specifications.
    if (isNews) {
      searchOptions.days = 1;
    }

    const { response, data } = await fetchJson(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(searchOptions)
      },
      Math.min(TAVILY_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      console.warn("Tavily request failed with HTTP", response.status);
      return { context: "", links: [] };
    }

    const results = Array.isArray(data.results) ? data.results.slice(0, 5) : [];
    const links = [];
    const context = results.map((item, i) => {
      const id = `S${i + 1}`;
      const title = String(item.title || "").slice(0, 160);
      const content = String(item.content || "").slice(0, 700);
      const url = String(item.url || "").slice(0, 300);
      const publishedDate = item.published_date || item.date || "дата публикации не определена";
      const score = Number.isFinite(item.score) ? item.score : null;
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          const host = parsed.hostname.replace(/^www\./i, "");
          links.push({
            id,
            title: String(item.title || host).replace(/[<>]/g, "").trim().slice(0, 64) || host,
            url: parsed.href,
            hide: true
          });
        }
      } catch {}
      return `[${id}] Заголовок: ${title}. Дата публикации: ${publishedDate}. Оценка релевантности Tavily: ${score ?? "нет данных"}. Содержание: ${content}. URL: ${url}`;
    }).join("\n");

    console.log("TAVILY SEARCH:", {
      query: query.slice(0, 200),
      news: isNews,
      searchDepth: searchOptions.search_depth,
      language: searchOptions.language || null,
      country: searchOptions.country || null,
      timeRange: searchOptions.time_range || null,
      filterByPublishedDate: searchOptions.filter_by_published_date || false,
      results: results.length,
      sources: results.map((item, i) => ({
        id: `S${i + 1}`,
        title: String(item.title || "").slice(0, 100),
        url: String(item.url || "").slice(0, 160),
        publishedDate: item.published_date || item.date || null,
        score: Number.isFinite(item.score) ? item.score : null
      })),
      responseTime: data.response_time ?? null,
      credits: data.usage?.credits ?? null
    });
    return { context, links };
  } catch (error) {
    console.warn("Tavily search failed:", error?.message || "unknown error");
    return { context: "", links: [] };
  }
}
function mergeLinks(...groups) {
  const links = [];
  for (const group of groups) {
    for (const item of group || []) {
      if (item?.url && !links.some(existing => existing.url === item.url)) links.push(item);
    }
  }
  return links.slice(0, 3);
}

async function askGemini(text, history, searchContext, timeoutMs, useGoogleSearch = false) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nПроверь каждый источник на соответствие исходному вопросу. Не используй источники, которые относятся к другой теме, содержат SEO-мусор или не подтверждают утверждение. Учитывай дату публикации, если важна актуальность. Оценивай релевантность каждого источника по содержанию, а не только по совпадению слов в заголовке. После каждого факта, который подтверждается конкретным источником, добавь его маркер в точном виде [[S1]] или [[S2]]. Добавляй маркеры только для реально использованных и подходящих источников. Если подходящих источников нет, прямо скажи, что поиск не дал надёжных результатов; не выдумывай ответ.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const requestBody = {
    systemInstruction: { parts: [{ text: `${SYSTEM_PROMPT} Сегодняшняя дата: ${currentDateInPerm()}. Если спрашивают дату, используй именно её. Не угадывай текущую дату по своим знаниям.` }] },
    contents,
    generationConfig: { temperature: 0.5, maxOutputTokens: 180 }
  };
  if (useGoogleSearch) requestBody.tools = [{ google_search: {} }];

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(requestBody)
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status);
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  const grounding = candidate?.groundingMetadata;
  const groundingChunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
  const grounded = Boolean(grounding?.webSearchQueries?.length || groundingChunks.some(chunk => chunk?.web));
  console.log("GEMINI GROUNDING:", {
    requested: useGoogleSearch,
    used: grounded,
    searchQueries: grounding?.webSearchQueries?.length || 0,
    sources: grounding?.groundingChunks?.filter(chunk => chunk?.web).length || 0
  });
  const usedSourceIds = [...new Set([...answer.matchAll(/\[\[(S[1-5])\]\]/g)].map(match => match[1]))];
  const cleanAnswer = answer.replace(/\s*\[\[(S[1-5])\]\]/g, "").replace(/\s{2,}/g, " ").trim();
  return { answer: cleanAnswer, grounded, usedSourceIds, links: collectLinks(answer, groundingChunks) };
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);
  console.log("ALICE SESSION:", {
    new: body?.session?.new,
    messageId: body?.session?.message_id,
    incomingHistory: Array.isArray(body?.state?.session?.history) ? body.state.session.history.length : 0
  });

  if (text && isDateQuestion(text)) {
    const dateAnswer = `Сегодня ${currentDateInPerm()}.`;
    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: dateAnswer }
    ].slice(-MAX_HISTORY_MESSAGES);
    return res.status(200).json(aliceResponse(dateAnswer, false, history));
  }

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  try {
    const searchIntent = isSearchIntent(text);
    const searchData = searchIntent
      ? await searchWeb(text, Math.min(SERPER_TIMEOUT_MS, Math.max(0, remainingMs() - 3000)))
      : { context: "", links: [] };

    if (searchIntent && !searchData.context) {
      const fallback = "Сейчас не удалось получить результаты интернет-поиска. Попробуй повторить запрос немного позже.";
      return res.status(200).json(aliceResponse(fallback, false, oldHistory));
    }

    const result = await askGemini(
      text,
      isNewsQuestion(text) ? [] : oldHistory,
      searchData.context,
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - 300)),
      false
    );

    // Показываем ссылки только когда поисковик действительно вернул результаты.
    const usedIds = new Set(result.usedSourceIds || []);
    const links = searchData.context
      ? searchData.links.filter(item => usedIds.has(item.id)).slice(0, 3)
      : [];
    const answer = links.length ? removeSpokenUrls(result.answer) : result.answer;
    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history, links));
  } catch (error) {
    const safeError = error?.message === "AbortError" ? "TIME_BUDGET_EXHAUSTED" : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory));
  }
}

export { aliceResponse, fitAliceText, isSearchIntent, safeHistory };
