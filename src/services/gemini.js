const { recordGemini } = require('../utils/aiUsage');

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
// كل موديل ليه حصة لوحده. موديلات lite حصتها المجانية أكبر بكتير، فالتصحيح الأول عليها،
// والأقوى حصته قليلة فبنسيبه للمراجعة التانية: موديل مختلف علشان مايكررش نفس الغلطة
const FIRST_LOOK = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash'];
const SECOND_LOOK = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
// التحكيم لما أول مراجعتين يختلفوا: أقوى موديل لسه ماشافش الإجابة
const THIRD_LOOK = SECOND_LOOK;
const CALL_TIMEOUT_MS = 60 * 1000; // ممكن يتغيّر للطلب الواحد
// لو الموديل ماردّش في الوقت ده، بنسأل اللي بعده جنبه وناخد أول رد كامل
const SLOW_AFTER_MS = 8 * 1000;
// الموديل اللي وقع أو اتأخر بيرجع لآخر الصف شوية، علشان كل إجابة ماتستناهوش من الأول
const REST_MS = 10 * 60 * 1000;
const SLOW_REST_MS = 3 * 60 * 1000;
// مانستناش حصة هترجع وفاضل أقل من كده على آخر الوقت
const MIN_CALL_MS = 15 * 1000;
const restingUntil = new Map();

const rest = (model, ms = REST_MS) => restingUntil.set(model, Date.now() + ms);
const isResting = (model) => (restingUntil.get(model) || 0) > Date.now();
const isQuick = (model) => model.includes('lite');

const isConfigured = () => Boolean(process.env.GEMINI_API_KEY?.trim());

const textPart = (text) => ({ text });
const imagePart = ({ data, mimeType }) => ({
  inlineData: { mimeType, data: Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(data).toString('base64') }
});

// عدّينا حصة الدقيقة: جوجل بتقول نستنى كام ثانية. حصة اليوم مالهاش انتظار ينفع
function quotaWaitMs(body) {
  if (/PerDay/i.test(body)) return null;
  const seconds = /"retryDelay":\s*"([\d.]+)s"/.exec(body)?.[1];
  return seconds === undefined ? null : Math.max(2000, Math.ceil(Number(seconds) * 1000) + 500);
}

// الموديل رد بس الرد ناقص أو مش مفهوم. غير إن الخدمة تكون واقفة أو الحصة خلصت
const badReply = (message) => Object.assign(new Error(message), { badReply: true });

async function callModel(model, { system, parts, schema, thinkingLevel, check }, signal) {
  const res = await fetch(`${BASE_URL}/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim() },
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [textPart(system)] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: schema,
        thinkingConfig: { thinkingLevel }
      }
    })
  });
  if (!res.ok) {
    const body = await res.text();
    const waitMs = res.status === 429 ? quotaWaitMs(body) : null;
    rest(model, waitMs ?? REST_MS);
    const quota = /"quotaId":\s*"([^"]+)"/.exec(body)?.[1];
    throw Object.assign(new Error(`${res.status}${quota ? ` ${quota}` : ''}: ${body.slice(0, 300)}`), { waitMs });
  }
  const data = await res.json();
  recordGemini(model, data);
  const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  let answer;
  try { answer = JSON.parse(text); } catch { throw badReply('reply is not JSON'); }
  if (!check(answer)) throw badReply('incomplete answer');
  return { answer, model };
}

// رد JSON على شكل schema بالظبط، أو خطأ. مفيش رد بديل متألّف
// بيرجع { answer, model }. check: يتأكد إن الرد كامل، ولو مش كامل بنجرب الموديل اللي بعده.
// stopOnBadReply: اللي بينادي عنده حل أسرع من إننا نستنى موديل تاني
async function askGemini({
  models = FIRST_LOOK, thinkingLevel = 'MEDIUM', callTimeoutMs = CALL_TIMEOUT_MS, slowAfterMs = SLOW_AFTER_MS,
  deadline = Date.now() + callTimeoutMs, check = () => true, stopOnBadReply = false, ...request
}) {
  if (!isConfigured()) throw new Error('GEMINI_API_KEY is missing');
  const queue = [...models.filter(m => !isResting(m)), ...models.filter(isResting)];
  const finished = new AbortController();

  return new Promise((resolve, reject) => {
    let running = 0;
    let settled = false;
    let slowTimer = null;
    let lastError = new Error('Gemini: no time left');
    let gotBadReply = false;
    const waiting = []; // موديلات حصة الدقيقة بتاعتها خلصت: { model, at }

    const settle = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(slowTimer);
      finished.abort();
      done(value);
    };

    const askNext = () => {
      clearTimeout(slowTimer);
      const timeLeft = Math.min(callTimeoutMs, deadline - Date.now());
      if (queue.length === 0 || timeLeft < 1000) {
        if (running > 0) return;
        // كلهم رفضوا: لو فيه وقت، نستنى أقرب موديل حصته هترجع بدل ما الإجابة تروح للمدرس
        const next = waiting.sort((a, b) => a.at - b.at).shift();
        if (next && next.at < deadline - MIN_CALL_MS) {
          queue.push(next.model);
          slowTimer = setTimeout(askNext, Math.max(0, next.at - Date.now()));
          return;
        }
        settle(reject, Object.assign(lastError, { badReply: gotBadReply }));
        return;
      }
      const model = queue.shift();
      running += 1;
      slowTimer = setTimeout(() => {
        rest(model, SLOW_REST_MS);
        console.warn(`Gemini (${model}) slow, asking the next model`);
        // ضاع وقت خلاص: اللي بعده يبقى موديل سريع، مش واحد تقيل تاني نستناه برضه
        const quick = queue.find(m => isQuick(m) && !isResting(m)) || queue.find(isQuick);
        if (quick) queue.unshift(...queue.splice(queue.indexOf(quick), 1));
        askNext();
      }, slowAfterMs);

      callModel(model, { ...request, thinkingLevel, check }, AbortSignal.any([finished.signal, AbortSignal.timeout(timeLeft)]))
        .then(answer => settle(resolve, answer))
        .catch(err => {
          running -= 1;
          if (settled) return;
          gotBadReply ||= Boolean(err.badReply);
          if (err.waitMs) waiting.push({ model, at: Date.now() + err.waitMs });
          lastError = new Error(`Gemini (${model}) ${err.message}`);
          console.warn(lastError.message);
          if (err.badReply && stopOnBadReply) settle(reject, Object.assign(lastError, { badReply: true }));
          else askNext();
        });
    };

    askNext();
  });
}

// أول كلمة لازم توصل في الوقت ده، وبعدها مايسكتش أكتر من كده
const FIRST_TEXT_MS = 20 * 1000;
const SILENCE_MS = 20 * 1000;
const MAX_REPLY_TOKENS = 6000;

async function streamModel(model, { system, contents, thinkingLevel, onText }, signal) {
  const quiet = new AbortController();
  let timer = setTimeout(() => quiet.abort(new Error('no reply in time')), FIRST_TEXT_MS);
  let last = null; // عدد التوكنز بييجي مع كل حتة، وآخر واحدة فيها المجموع
  let text = '';
  try {
    const res = await fetch(`${BASE_URL}/${model}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim() },
      signal: signal ? AbortSignal.any([signal, quiet.signal]) : quiet.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [textPart(system)] },
        contents,
        generationConfig: { maxOutputTokens: MAX_REPLY_TOKENS, thinkingConfig: { thinkingLevel } }
      })
    });
    if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`);

    const decoder = new TextDecoder();
    let pending = '';
    const read = (line) => {
      if (!line.startsWith('data:')) return;
      const data = JSON.parse(line.slice(5));
      if (data.usageMetadata) last = data;
      const piece = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
      if (!piece) return;
      clearTimeout(timer);
      timer = setTimeout(() => quiet.abort(new Error('reply stopped halfway')), SILENCE_MS);
      text += piece;
      onText(piece);
    };
    for await (const chunk of res.body) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
      pending = lines.pop();
      lines.forEach(read);
    }
    read(pending);
    if (!text.trim()) throw new Error('empty reply');
    return { text: text.trim(), model };
  } finally {
    clearTimeout(timer);
    if (last) recordGemini(model, last);
  }
}

/**
 * رد كلام عادي بيوصل حتة حتة: onText(حتة). contents: المحادثة كلها بشكل Gemini.
 * onStart: موديل جديد بدأ، فأي كلام وصل قبله من موديل وقع في النص مالوش لازمة
 */
async function streamGemini({ models = FIRST_LOOK, thinkingLevel = 'LOW', signal, onStart = () => {}, ...request }) {
  if (!isConfigured()) throw new Error('GEMINI_API_KEY is missing');
  let lastError;
  for (const model of [...models.filter(m => !isResting(m)), ...models.filter(isResting)]) {
    onStart();
    try {
      return await streamModel(model, { ...request, thinkingLevel }, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      rest(model, SLOW_REST_MS);
      lastError = new Error(`Gemini (${model}) ${err.message}`);
      console.warn(lastError.message);
    }
  }
  throw lastError;
}

module.exports = { askGemini, streamGemini, textPart, imagePart, isConfigured, FIRST_LOOK, SECOND_LOOK, THIRD_LOOK };
