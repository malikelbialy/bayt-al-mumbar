// أدوات مشتركة بين صفحات الموقع: المنيو، طلباتي، الشات
window.BAM = (() => {
  'use strict';

  const util = window.BAM_UTIL;
  const { $, esc, latinDigits, randomHex, toast } = util;
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.BAM_CONFIG;
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const REQUEST_TIMEOUT_MS = 15000;
  const UNREAD_POLL_MS = 30000;
  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const CHAT_TOKEN = /^[0-9a-f]{64}$/;
  const SAUDI_PHONE = /^(00966|966|0)?5\d{8}$/;
  const KEYS = {
    cart: 'bam_cart',           // [[رقم المنتج, الكمية]]
    customer: 'bam_customer',   // { name, phone }
    orders: 'bam_orders',       // أرقام طلبات الجهاز ده
    address: 'bam_address',     // آخر مكان توصيل: { point, details, photos }
    chat: 'bam_chat',           // سر الشات بتاع الجهاز ده
    outbox: 'bam_chat_outbox'   // رسايل لسه ما وصلتش
  };

  const isSaudiPhone = (value) => SAUDI_PHONE.test(latinDigits(value).replace(/\D/g, ''));

  // بيانات العميل على جهازه: بتفضل بعد قفل المتصفح. لو التخزين ممنوع، بتعيش لحد ما الصفحة تتقفل
  const memory = new Map();
  const store = {
    read(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        if (raw !== null) return JSON.parse(raw);
      } catch { /* هنرجع للذاكرة */ }
      return memory.has(key) ? memory.get(key) : fallback;
    },
    write(key, value) {
      memory.set(key, value);
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* محفوظ في الذاكرة */ }
    }
  };
  function keepStorage() {
    try { navigator.storage?.persist?.()?.catch?.(() => {}); } catch { /* مش مدعوم */ }
  }

  const customer = () => {
    const saved = store.read(KEYS.customer, null);
    return saved && typeof saved.name === 'string' && saved.name.trim().length >= 2 ? saved : null;
  };
  const orderIds = () => {
    const ids = store.read(KEYS.orders, []);
    return Array.isArray(ids) ? ids.filter((id) => UUID.test(id)) : [];
  };
  const chatToken = () => {
    const token = store.read(KEYS.chat, null);
    return CHAT_TOKEN.test(token) ? token : null;
  };
  const newChatToken = () => randomHex(32);
  function saveChatToken(token) {
    if (chatToken() === token) return;
    store.write(KEYS.chat, token);
    keepStorage();
  }

  function timeoutSignal(ms) {
    if (AbortSignal.timeout) return AbortSignal.timeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }

  // transient = النت أو السيرفر واقع (نجرب تاني لوحدنا)، غير كده السيرفر رفض الطلب نفسه
  async function rpc(name, args, timeout = REQUEST_TIMEOUT_MS) {
    const { data, error, status } = await sb.rpc(name, args).abortSignal(timeoutSignal(timeout));
    if (!error) return { data };
    const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
    return { error, transient: !rejected };
  }

  // ---------- عدّادات شريط الأقسام ----------
  function setBadge(id, count, label) {
    const el = $(id);
    if (!el) return;
    el.hidden = !count;
    el.innerHTML = count ? `${count > 99 ? '99+' : Number(count)}<span class="sr-only"> ${esc(label)}</span>` : '';
  }

  let lastUnread = null;
  async function refreshChatBadge() {
    const token = chatToken();
    if (!token || document.hidden) return;
    const { data, error } = await rpc('chat_unread', { p_token: token });
    if (error) return;
    setBadge('chat-badge', data, 'رسالة جديدة');
    if (lastUnread !== null && data > lastUnread) toast('وصلك رد من بيت الممبار في الشات');
    lastUnread = data;
  }

  // أرقام الطلبات اللي المحل مسحها بتتشال من الجهاز كمان
  function syncOrders(orders) {
    const known = new Set(orders.map((o) => o.id));
    store.write(KEYS.orders, orderIds().filter((id) => known.has(id)));
    setBadge('orders-badge', orders.filter((o) => o.status === 'pending' || o.status === 'accepted').length, 'طلب شغال');
  }
  async function fetchOrders() {
    const ids = orderIds();
    if (ids.length === 0) return { data: [] };
    const result = await rpc('get_my_orders', { p_ids: ids });
    if (result.data) syncOrders(result.data);
    return result;
  }

  function watchChatBadge() {
    refreshChatBadge();
    setInterval(refreshChatBadge, UNREAD_POLL_MS);
    document.addEventListener('visibilitychange', refreshChatBadge);
  }
  const cartSize = () => { const cart = store.read(KEYS.cart, []); return Array.isArray(cart) ? cart.length : 0; };

  return {
    ...util, KEYS, UUID, isSaudiPhone, sb, rpc, store, keepStorage, customer, orderIds,
    chatToken, newChatToken, saveChatToken, setBadge, fetchOrders, watchChatBadge, cartSize
  };
})();
