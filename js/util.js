// دوال صغيرة مشتركة بين الموقع ولوحة التحكم
window.BAM_UTIL = (() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const money = (n) => String(+Number(n).toFixed(2));
  const shortId = (id) => String(id).slice(0, 6);
  const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="/assets/icons.svg#${name}"/></svg>`;

  // كيبورد عربي أو أوردو: ٠٥٠ و۰۵۰ بيبقوا 050
  const latinDigits = (text) => String(text).replace(/[٠-٩۰-۹]/g, (digit) => digit.charCodeAt(0) & 15);

  const randomHex = (bytes) => (
    [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')
  );
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : randomHex(16).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-a$4-$5'));

  // تقويم ميلادي وأرقام إنجليزي على كل الأجهزة (إعداد السعودية بيطلع هجري على بعضها)
  const dateFormat = (options) => new Intl.DateTimeFormat('ar-EG-u-ca-gregory-nu-latn', options);
  const formatTime = dateFormat({ hour: 'numeric', minute: '2-digit' });
  const formatDay = dateFormat({ weekday: 'long', day: 'numeric', month: 'long' });
  const formatDateTime = dateFormat({ day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });

  let toastTimer;
  function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('err', isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  // روابط الاتصال (tel:) مش بتعمل حاجة على الكمبيوتر، فبنعرض الرقم ومعاه نسخ وواتساب
  function showNumber(raw) {
    const digits = raw.replace(/\D/g, '').replace(/^0(?=5)/, '966');
    const pretty = `+${digits.replace(/^(966)(\d{2})(\d{3})(\d{4})$/, '$1 $2 $3 $4')}`;
    const box = document.createElement('dialog');
    box.className = 'call-box';
    box.innerHTML = `<p>اتصل من جوالك على</p><output dir="ltr">${esc(pretty)}</output>
      <div><button type="button" class="copy">انسخ الرقم</button>
      <a href="https://wa.me/${esc(digits)}" target="_blank" rel="noopener noreferrer">واتساب</a>
      <button type="button" class="close">إغلاق</button></div>`;
    box.addEventListener('click', async (e) => {
      if (e.target === box || e.target.closest('.close, a')) { box.close(); return; }
      const copy = e.target.closest('.copy');
      if (!copy) return;
      try { await navigator.clipboard.writeText(`+${digits}`); copy.textContent = 'اتنسخ ✓'; }
      catch { getSelection().selectAllChildren(box.querySelector('output')); copy.textContent = 'اضغط Ctrl+C'; }
    });
    box.addEventListener('close', () => box.remove());
    document.body.append(box);
    box.showModal();
  }
  const isPhone = window.matchMedia('(pointer: coarse)').matches;
  if (!isPhone && 'HTMLDialogElement' in window) {
    document.addEventListener('click', (e) => {
      const link = e.target.closest('a[href^="tel:"]');
      if (!link) return;
      e.preventDefault();
      showNumber(link.getAttribute('href').slice(4));
    });
  }

  return { $, esc, money, shortId, icon, latinDigits, randomHex, uuid, formatTime, formatDay, formatDateTime, toast };
})();
