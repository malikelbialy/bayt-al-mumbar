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

  return { $, esc, money, shortId, icon, randomHex, uuid, formatTime, formatDay, formatDateTime, toast };
})();
