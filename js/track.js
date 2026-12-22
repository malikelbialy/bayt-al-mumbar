(() => {
  'use strict';

  const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.BAM_CONFIG;
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const POLL_MS = 8000;
  const MAX_MSG = 500;
  const STATUS = { pending: 'قيد الانتظار', accepted: 'مقبول', rejected: 'مرفوض', completed: 'مكتمل', archived: 'مؤرشف' };
  const QUICK = ['فين طلبي؟', 'عايز أعدّل الطلب', 'عايز ألغي الطلب', 'شكرًا 🙏'];

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  const state = { orders: [], msgs: {}, active: null, timer: null, sending: false, baseTitle: document.title };

  // ---------- تخزين محلي (بيفضل بعد قفل الجهاز/المتصفح) ----------
  function read(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
  }
  const seen = () => read('bam_seen', {});
  const markSeen = (id, count) => { const s = seen(); s[id] = count; write('bam_seen', s); };

  function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('error', isError);
    el.classList.add('show');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => el.classList.remove('show'), 3000);
  }

  const timeFmt = new Intl.DateTimeFormat('ar-SA', { hour: 'numeric', minute: '2-digit' });
  const dayFmt = new Intl.DateTimeFormat('ar-SA', { weekday: 'long', day: 'numeric', month: 'long' });
  const dateTimeFmt = new Intl.DateTimeFormat('ar-SA', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  // ---------- تحميل البيانات ----------
  async function fetchAll() {
    const ids = read('bam_orders', []);
    if (ids.length === 0) { state.orders = []; return true; }
    const { data: orders, error } = await sb.rpc('get_my_orders', { p_ids: ids });
    if (error || !Array.isArray(orders)) return false;
    state.orders = orders;
    await Promise.all(orders.map(async (o) => {
      const { data } = await sb.rpc('get_order_messages', { p_order: o.id });
      if (Array.isArray(data)) state.msgs[o.id] = data;
    }));
    return true;
  }

  const shopCount = (id) => (state.msgs[id] || []).filter((m) => m.sender === 'admin').length;
  const unreadOf = (id) => (state.active === id ? 0 : Math.max(0, shopCount(id) - (seen()[id] || 0)));

  // ---------- قائمة الطلبات ----------
  function renderList() {
    const list = $('orders-list');
    if (state.orders.length === 0) {
      list.innerHTML = `<div class="empty-state">
        <p>مفيش طلبات على الجهاز ده لسه.</p>
        <a href="/">شوف المنيو واطلب</a></div>`;
      return;
    }
    list.innerHTML = state.orders.map((o) => {
      const status = STATUS[o.status] ? o.status : 'pending';
      const msgs = state.msgs[o.id] || [];
      const last = msgs[msgs.length - 1];
      const unread = unreadOf(o.id);
      return `<button type="button" class="t-order${state.active === o.id ? ' active' : ''}" data-order="${esc(o.id)}">
        <div class="t-order-head">
          <b>طلب #${esc(String(o.id).slice(0, 6))}</b>
          <span class="badge ${status}">${STATUS[status]}</span>
        </div>
        <div class="t-order-meta">${Math.round(o.total)} ريال · ${o.order_type === 'pickup' ? 'استلام من البيت' : 'توصيل'} · ${esc(dateTimeFmt.format(new Date(o.created_at)))}</div>
        <div class="t-order-last">${last ? (last.sender === 'admin' ? 'بيت الممبار: ' : 'أنت: ') + esc(last.message) : 'مفيش رسايل — اضغط للمحادثة'}</div>
        ${unread ? `<span class="unread" aria-label="${unread} رسالة جديدة">${unread}</span>` : ''}
      </button>`;
    }).join('');
    updateTitle();
  }

  function updateTitle() {
    const total = state.orders.reduce((n, o) => n + unreadOf(o.id), 0);
    document.title = (total ? `(${total}) ` : '') + state.baseTitle;
  }

  // ---------- المحادثة ----------
  function timeline(o) {
    if (o.status === 'rejected') {
      return '<div class="tl-step done">تم الاستلام</div><div class="tl-step bad">مرفوض</div>';
    }
    const order = ['pending', 'accepted', 'completed'];
    const idx = Math.max(0, order.indexOf(o.status === 'archived' ? 'completed' : o.status));
    return [['تم الاستلام', 0], ['اتقبل', 1], ['مكتمل', 2]]
      .map(([label, i]) => `<div class="tl-step${i <= idx ? ' done' : ''}">${label}</div>`).join('');
  }

  function renderChat(forceBottom = false) {
    const o = state.orders.find((x) => x.id === state.active);
    if (!o) return;
    const msgs = state.msgs[o.id] || [];
    const box = $('chat-scroll');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

    $('chat-title').textContent = `طلب #${String(o.id).slice(0, 6)}`;
    $('chat-sub').textContent = `${STATUS[o.status] || ''} · ${Math.round(o.total)} ريال`;
    $('chat-timeline').innerHTML = timeline(o);

    let html = '';
    let lastDay = '';
    msgs.forEach((m) => {
      const d = new Date(m.created_at);
      const day = dayFmt.format(d);
      if (day !== lastDay) { html += `<div class="day-sep">${esc(day)}</div>`; lastDay = day; }
      const mine = m.sender !== 'admin';
      const cls = `bubble ${mine ? 'me' : 'shop'}${m.pending ? ' pending-send' : ''}${m.failed ? ' failed' : ''}`;
      const stamp = m.failed ? 'ما اتبعتش — حاول تاني' : m.pending ? 'جاري الإرسال…' : timeFmt.format(d);
      html += `<div class="${cls}">${mine ? '' : '<span class="who">بيت الممبار</span>'}<span class="txt">${esc(m.message)}</span><time>${esc(stamp)}</time></div>`;
    });
    box.innerHTML = html || `<div class="chat-empty">ابدأ المحادثة مع بيت الممبار 👋<br>اسأل عن طلبك أو اطلب تعديل، وهنرد عليك هنا.</div>`;
    if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;

    const closed = o.status === 'archived';
    $('chat-form').hidden = closed;
    $('quick-replies').hidden = closed;
    $('chat-closed').hidden = !closed;
    $('quick-replies').innerHTML = msgs.length < 3 && !closed
      ? QUICK.map((q) => `<button type="button" data-quick="${esc(q)}">${esc(q)}</button>`).join('') : '';

    markSeen(o.id, shopCount(o.id));
  }

  function openOrder(id) {
    state.active = id;
    $('chat-pane').hidden = false;
    try { history.replaceState(null, '', '#' + id); } catch { /* ignore */ }
    renderChat(true);
    renderList();
    if (matchMedia('(min-width:761px)').matches) $('chat-input').focus();
  }

  function closeChat() {
    state.active = null;
    $('chat-pane').hidden = true;
    try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
    renderList();
  }

  async function send(text) {
    text = text.trim().slice(0, MAX_MSG);
    if (!text || !state.active || state.sending) return;
    const id = state.active;
    state.sending = true;
    $('chat-send').disabled = true;
    const temp = { sender: 'customer', message: text, created_at: new Date().toISOString(), pending: true };
    (state.msgs[id] = state.msgs[id] || []).push(temp);
    $('chat-input').value = '';
    renderChat(true);
    const { error } = await sb.rpc('send_customer_message', { p_order: id, p_message: text });
    state.sending = false;
    $('chat-send').disabled = false;
    if (error) {
      temp.pending = false; temp.failed = true;
      toast('الرسالة ما اتبعتش، جرب تاني', true);
      renderChat(true);
      return;
    }
    await refresh();
    renderChat(true);
  }

  // ---------- تحديث دوري ----------
  async function refresh(announce = false) {
    const before = state.orders.map((o) => [o.id, o.status, shopCount(o.id)]);
    if (!(await fetchAll())) return;
    if (announce) {
      state.orders.forEach((o) => {
        const prev = before.find((b) => b[0] === o.id);
        if (!prev) return;
        if (o.status !== prev[1]) toast(`طلب #${String(o.id).slice(0, 6)}: ${STATUS[o.status] || ''}`);
        else if (shopCount(o.id) > prev[2] && state.active !== o.id) toast('📩 وصلتك رسالة من بيت الممبار');
      });
    }
    renderList();
    if (state.active) renderChat();
  }

  function startPolling() {
    clearInterval(state.timer);
    state.timer = setInterval(() => { if (!document.hidden) refresh(true); }, POLL_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(true); });
  }

  // ---------- تشغيل ----------
  function greet() {
    const c = read('bam_customer', null);
    $('greeting').textContent = c && c.name ? `أهلًا ${c.name} 👋` : 'طلباتي';
    $('persist-note').textContent = state.orders.length
      ? 'طلباتك محفوظة على الجهاز ده — حتى لو قفلت المتصفح هتلاقيها زي ما هي.'
      : '';
  }

  document.addEventListener('click', (e) => {
    const card = e.target.closest('[data-order]');
    if (card) { openOrder(card.dataset.order); return; }
    const quick = e.target.closest('[data-quick]');
    if (quick) { send(quick.dataset.quick); return; }
    if (e.target.closest('#chat-back')) closeChat();
  });
  $('chat-form').addEventListener('submit', (e) => { e.preventDefault(); send($('chat-input').value); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.active) closeChat(); });

  (async () => {
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* ignore */ }
    $('orders-list').innerHTML = '<p class="pane-note">جاري تحميل طلباتك…</p>';
    const ok = await fetchAll();
    if (!ok) {
      $('orders-list').innerHTML = '<div class="empty-state"><p>تعذر تحميل الطلبات. افحص الإنترنت وجرب تاني.</p></div>';
      startPolling();
      return;
    }
    greet();
    renderList();
    const hash = decodeURIComponent(location.hash.slice(1));
    const target = state.orders.find((o) => o.id === hash) || (state.orders.length === 1 ? state.orders[0] : null);
    if (target) openOrder(target.id);
    startPolling();
  })();
})();
