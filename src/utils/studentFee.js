// اشتراك الطالب الشهري عند المعلم
const MIN_FEE = 10;
const MAX_FEE = 2000; // حد للغلطة في الكتابة بس، مش سقف للسعر

// قاعدة البيانات بتحط 45 لأي معلم جديد من غير ما يختارها، وكانت بتظهر للطلبة «مطلوب»
const UNTOUCHED_FEE = 45;

/**
 * السعر اللي المعلم حدده، أو صفر لو لسه ماحددش.
 * 45 مع حسابات تحويل null معناها إنه ماحفظش حاجة. اللي يختار 45 بنفسه حساباته بتتحفظ '' بدل null
 */
function feeOf({ pricePerStudent, vodafoneCash, instapayHandle }) {
  if (!(pricePerStudent > 0)) return 0;
  return pricePerStudent === UNTOUCHED_FEE && vodafoneCash === null && instapayHandle === null ? 0 : pricePerStudent;
}

module.exports = { MIN_FEE, MAX_FEE, feeOf };
