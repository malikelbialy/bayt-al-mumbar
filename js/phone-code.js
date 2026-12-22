// خطوة كود الـ SMS: بتظهر مكان فورم الطلب مع أول طلب من الرقم بس. القاعدة هي اللي بتقرر محتاج كود ولا لأ
window.BAM_PHONE_CODE = (() => {
  'use strict';

  const { $, rpc, latinDigits, toast } = window.BAM;

  const CODE_LENGTH = 6;
  const CONFIRM = 'أكّد الرقم وابعت الطلب';
  const SEND_CHECKS_MS = [3000, 7000, 12000];   // شركة الرسايل بترد بعد الإرسال بثواني، ولو فشلت بنكمّل من غير كود
  const TRIES_LEFT = { 1: 'فاضلك محاولة واحدة', 2: 'فاضلك محاولتين', 3: 'فاضلك 3 محاولات', 4: 'فاضلك 4 محاولات' };
  const SEND_ERRORS = {
    too_many_codes: 'بعتنا 3 أكواد للرقم ده النهاردة. اتأكد إن الرقم صح، أو كلّمنا في الشات ونساعدك.',
    rate_limited: 'في أكواد كتير اتبعتت من شبكتك. استنى شوية، أو كلّمنا في الشات.'
  };

  let step = null;   // { phone, token, done, checks, countdown, checking } — فاضية وإحنا مش مستنيين كود

  const sendCode = (phone, token, again) => rpc('phone_code_send', { p_phone: phone, p_token: token, p_again: again });
  const sendError = ({ error, transient }) => (transient
    ? 'النت قطع. جرّب تاني.'
    : SEND_ERRORS[Object.keys(SEND_ERRORS).find((code) => error.message.includes(code))] || 'الكود ما اتبعتش. جرّب تاني بعد شوية.');

  function setError(text) {
    $('code-error').textContent = text;
    $('f-code').classList.toggle('invalid', Boolean(text));
  }

  function setButton(text, busy = false) {
    $('code-submit').textContent = text;
    $('code-submit').disabled = busy;
  }
  function showStep(open) {
    $('checkout-title').textContent = open ? 'اكتب الكود اللي وصلك' : 'بيانات الطلب';
    $('checkout-form').hidden = open;
    $('code-form').hidden = !open;
    ['code-back', 'code-extras'].forEach((id) => { $(id).hidden = false; });
    $('f-code').disabled = false;
    setButton(CONFIRM);
    $('checkout-box').scrollTop = 0;
  }

  function finish(result) {
    const { done, checks, countdown } = step;
    step = null;
    checks.forEach((id) => clearTimeout(id));
    clearInterval(countdown);
    done(result);
  }
  // الرقم تمام: الخطوة بتفضل ظاهرة لحد ما الطلب نفسه يتبعت
  function proceed() {
    $('checkout-title').textContent = 'بنبعت طلبك';
    ['code-back', 'code-extras'].forEach((id) => { $(id).hidden = true; });
    $('f-code').disabled = true;
    setButton('جاري إرسال الطلب...', true);
    finish('ok');
  }
  // رجوع لفورم الطلب
  function close() {
    if (!$('code-form') || $('code-form').hidden) return;
    showStep(false);
    if (step) finish('back');
  }

  function startCountdown(seconds) {
    const button = $('code-resend');
    const readyAt = Date.now() + seconds * 1000;
    clearInterval(step.countdown);
    const tick = () => {
      const left = Math.ceil((readyAt - Date.now()) / 1000);
      button.disabled = left > 0;
      button.textContent = left > 0 ? `ابعت كود جديد بعد ${left} ثانية` : 'ابعت كود جديد';
      if (left <= 0) clearInterval(step.countdown);
    };
    step.countdown = setInterval(tick, 1000);
    tick();
  }

  // لو شركة الرسايل رفضت أو ما ردتش، العميل مش لازم يستنى كود مش جاي
  function watchDelivery() {
    const current = step;
    SEND_CHECKS_MS.forEach((ms) => {
      current.checks.push(setTimeout(async () => {
        const { data } = await rpc('phone_code_needed', { p_phone: current.phone, p_token: current.token });
        if (data !== false || step !== current) return;
        toast('رسالة الكود ما اتبعتتش من عندنا، فكمّلنا طلبك من غيرها');
        proceed();
      }, ms));
    });
  }

  async function submitCode() {
    const current = step;
    const input = $('f-code');
    if (!current || current.checking) return;
    if (input.value.length !== CODE_LENGTH) { setError(`الكود ${CODE_LENGTH} أرقام`); input.focus(); return; }
    current.checking = true;
    setError('');
    setButton('بنتأكد من الكود…', true);
    const { data, error } = await rpc('phone_code_check', { p_phone: current.phone, p_token: current.token, p_code: input.value });
    if (step !== current) return;
    current.checking = false;
    if (data?.verified) { proceed(); return; }
    setButton(CONFIRM);
    if (error) { setError('ما قدرناش نتأكد من الكود. اتأكد من النت وجرّب تاني.'); return; }
    input.value = '';
    if (data.expired) setError('الكود عدّى عليه 10 دقايق. ابعت كود جديد.');
    else setError(data.left > 0 ? `الكود مش مظبوط. ${TRIES_LEFT[data.left]}.` : 'الكود ده اتقفل بعد 5 محاولات. ابعت كود جديد.');
    input.focus();
  }

  async function resend() {
    const current = step;
    $('code-resend').disabled = true;
    setError('');
    const sent = await sendCode(current.phone, current.token, true);
    if (step !== current) return;
    if (sent.error) { setError(sendError(sent)); $('code-resend').disabled = !sent.transient; return; }
    if (!sent.data.needed) { proceed(); return; }
    startCountdown(sent.data.wait);
    watchDelivery();
    $('f-code').value = '';
    $('f-code').focus();
  }

  // 'ok' الطلب يكمّل، 'back' العميل رجع للفورم، أو { message } لو الكود ما اتبعتش
  async function ensure(phone, token, onOpen) {
    const sent = await sendCode(phone, token, false);
    if (sent.error) return { message: sendError(sent) };
    if (!sent.data.needed) return 'ok';
    onOpen();
    return new Promise((done) => {
      step = { phone, token, done, checks: [], countdown: null, checking: false };
      setError('');
      $('f-code').value = '';
      $('code-phone').textContent = `0${latinDigits(phone).replace(/\D/g, '').slice(-9)}`;
      showStep(true);
      startCountdown(sent.data.wait);
      watchDelivery();
      $('f-code').focus();
    });
  }

  $('code-form').addEventListener('submit', (e) => { e.preventDefault(); submitCode(); });
  $('code-resend').addEventListener('click', resend);
  $('code-back').addEventListener('click', () => { close(); $('f-phone').focus(); });
  $('f-code').addEventListener('input', (e) => {
    e.target.value = latinDigits(e.target.value).replace(/\D/g, '').slice(0, CODE_LENGTH);
    if (e.target.value.length === CODE_LENGTH) submitCode();
  });

  return { ensure, close };
})();
