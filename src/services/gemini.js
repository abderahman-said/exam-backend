const { recordGemini } = require('../utils/aiUsage');

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
// المراجعة التانية بموديل مختلف وأقوى، علشان مايكررش نفس الغلطة
const FIRST_LOOK = ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-flash-latest'];
const SECOND_LOOK = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-flash-latest'];
const CALL_TIMEOUT_MS = 60 * 1000;
// لو الموديل ماردّش في الوقت ده، بنسأل اللي بعده جنبه وناخد أول رد كامل
const SLOW_AFTER_MS = 15 * 1000;
// الموديل اللي اتأخر أو وقع بيرجع لآخر الصف شوية، علشان كل إجابة ماتستناهوش من الأول
const REST_MS = 10 * 60 * 1000;
const restingUntil = new Map();

const rest = (model) => restingUntil.set(model, Date.now() + REST_MS);
const isResting = (model) => (restingUntil.get(model) || 0) > Date.now();

const isConfigured = () => Boolean(process.env.GEMINI_API_KEY?.trim());

const textPart = (text) => ({ text });
const imagePart = ({ data, mimeType }) => ({
  inlineData: { mimeType, data: Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(data).toString('base64') }
});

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
    rest(model);
    throw new Error(`${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const data = await res.json();
  recordGemini(model, data);
  const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  const answer = JSON.parse(text);
  if (!check(answer)) throw new Error('incomplete answer');
  return answer;
}

// رد JSON على شكل schema بالظبط، أو خطأ. مفيش رد بديل متألّف
// check: يتأكد إن الرد كامل، ولو مش كامل بنجرب الموديل اللي بعده
async function askGemini({ models = FIRST_LOOK, thinkingLevel = 'MEDIUM', deadline = Date.now() + CALL_TIMEOUT_MS, check = () => true, ...request }) {
  if (!isConfigured()) throw new Error('GEMINI_API_KEY is missing');
  const queue = [...models.filter(m => !isResting(m)), ...models.filter(isResting)];
  const finished = new AbortController();

  return new Promise((resolve, reject) => {
    let running = 0;
    let settled = false;
    let slowTimer = null;
    let lastError = new Error('Gemini: no time left');

    const settle = (done, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(slowTimer);
      finished.abort();
      done(value);
    };

    const askNext = () => {
      clearTimeout(slowTimer);
      const timeLeft = Math.min(CALL_TIMEOUT_MS, deadline - Date.now());
      if (queue.length === 0 || timeLeft < 1000) {
        if (running === 0) settle(reject, lastError);
        return;
      }
      const model = queue.shift();
      running += 1;
      slowTimer = setTimeout(() => {
        rest(model);
        console.warn(`Gemini (${model}) slow, asking the next model`);
        askNext();
      }, SLOW_AFTER_MS);

      callModel(model, { ...request, thinkingLevel, check }, AbortSignal.any([finished.signal, AbortSignal.timeout(timeLeft)]))
        .then(answer => settle(resolve, answer))
        .catch(err => {
          running -= 1;
          if (settled) return;
          lastError = new Error(`Gemini (${model}) ${err.message}`);
          console.warn(lastError.message);
          askNext();
        });
    };

    askNext();
  });
}

module.exports = { askGemini, textPart, imagePart, isConfigured, FIRST_LOOK, SECOND_LOOK };
