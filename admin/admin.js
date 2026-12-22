(() => {
  'use strict';

  const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.BAM_CONFIG;
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'bam-admin-auth' }
  });

  const POLL_MS = 20000;
  const STATUS = { pending: 'قيد الانتظار', accepted: 'مقبول', rejected: 'مرفوض', completed: 'مكتمل', archived: 'مؤرشف' };
  const $ = (id) => document.getElementById(id);

  const state = {
    orders: [],
    items: {},            // order_id -> items[]
    filter: 'all',
    knownOrderIds: null,  // null قبل أول تحميل
    expanded: new Set(),
    pollTimer: null,
    products: []
  };

  // ---------- أدوات ----------
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const fmt = (n) => Number(n).toFixed(0);
  const safeStatus = (s) => (STATUS[s] ? s : 'pending');

  // رابط الخريطة لازم يكون من جوجل ماب بس (حماية من روابط خبيثة)
  const mapUrl = (value) => (/^https:\/\/www\.google\.com\/maps\?q=-?[\d.]+,-?[\d.]+$/.test(value || '') ? value : null);

  let toastTimer;
  function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('err', isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
  }

  function beep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.5);
    } catch { /* الصوت مش متاح — مش مشكلة */ }
  }

  // ---------- الدخول ----------
  function showLogin(message = '') {
    $('dashboard').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-error').textContent = message;
    clearInterval(state.pollTimer);
  }

  async function showDashboard(user) {
    const { data: isAdmin, error } = await sb.rpc('is_admin');
    if (error || isAdmin !== true) {
      await sb.auth.signOut();
      showLogin('الحساب ده مش أدمن على لوحة التحكم');
      return;
    }
    $('login-screen').classList.add('hidden');
    $('dashboard').classList.remove('hidden');
    $('who').textContent = user?.email || '';
    await Promise.all([loadOrders(), loadProducts(), loadCoupons()]);
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => loadOrders(true), POLL_MS);
  }

  async function onLogin(e) {
    e.preventDefault();
    const btn = $('login-btn');
    btn.disabled = true;
    $('login-error').textContent = '';
    const { data, error } = await sb.auth.signInWithPassword({
      email: $('email').value.trim(),
      password: $('pw').value
    });
    btn.disabled = false;
    if (error) { $('login-error').textContent = 'البريد أو كلمة المرور غلط'; return; }
    $('pw').value = '';
    await showDashboard(data.user);
  }

  async function logout() {
    await sb.auth.signOut();
    state.knownOrderIds = null;
    showLogin();
  }

  // ---------- الطلبات ----------
  async function loadOrders(isPoll = false) {
    const { data: orders, error } = await sb.from('orders').select('*').order('created_at', { ascending: false });
    if (error) {
      console.error(error);
      if (!isPoll) toast('تعذر تحميل الطلبات', true);
      if (/JWT|expired|401/i.test(error.message || '')) showLogin('انتهت الجلسة، سجّل دخول تاني');
      return;
    }
    const { data: items } = await sb.from('order_items').select('*');
    state.items = {};
    (items || []).forEach((it) => { (state.items[it.order_id] = state.items[it.order_id] || []).push(it); });

    const fresh = new Set();
    if (state.knownOrderIds) orders.forEach((o) => { if (!state.knownOrderIds.has(o.id)) fresh.add(o.id); });
    state.knownOrderIds = new Set(orders.map((o) => o.id));
    state.orders = orders;

    renderStats();
    renderOrders(fresh);
    await checkCustomerMessages();
    if (fresh.size > 0) {
      beep();
      toast(`🔔 وصل ${fresh.size} طلب جديد`);
    }
  }

  // تنبيه لما عميل يبعت رسالة جديدة
  async function checkCustomerMessages() {
    const { data } = await sb.from('order_messages').select('order_id, created_at').eq('sender', 'customer');
    if (!Array.isArray(data)) return;
    const counts = {};
    data.forEach((m) => { counts[m.order_id] = (counts[m.order_id] || 0) + 1; });
    if (state.msgCounts) {
      const hit = Object.keys(counts).find((id) => counts[id] > (state.msgCounts[id] || 0));
      if (hit) {
        const o = state.orders.find((x) => x.id === hit);
        beep();
        toast(`💬 رسالة جديدة من ${o ? o.customer_name : 'عميل'}`);
        state.expanded.add(hit);
        renderOrders(new Set());
      }
    }
    state.msgCounts = counts;
  }

  function statsSince() {
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const resetAt = localStorage.getItem('bam_stats_reset_at');
    if (resetAt) { const d = new Date(resetAt); if (d > todayStart) return d; }
    return todayStart;
  }

  function renderStats() {
    const pending = state.orders.filter((o) => o.status === 'pending').length;
    const since = statsSince();
    const today = state.orders.filter((o) => new Date(o.created_at) >= since);
    const sales = today.reduce((s, o) => s + Number(o.total), 0);
    $('order-stats').innerHTML = `
      <div class="stat"><b>${pending}</b><span>طلبات قيد الانتظار</span></div>
      <div class="stat"><b>${today.length}</b><span>طلبات اليوم</span></div>
      <div class="stat"><b>${fmt(sales)}</b><span>مبيعات اليوم (ريال)</span></div>
      <button class="btn ghost" type="button" style="align-self:center;" data-action="reset-stats">🔄 مسح إحصائيات اليوم</button>`;
    const badge = $('pending-badge');
    badge.textContent = pending;
    badge.classList.toggle('hidden', pending === 0);
    document.title = pending > 0 ? `(${pending}) لوحة تحكم | بيت الممبار` : 'لوحة تحكم | بيت الممبار';
  }

  function renderOrders(fresh = new Set()) {
    const body = $('orders-body');
    const list = state.filter === 'all' ? state.orders : state.orders.filter((o) => o.status === state.filter);
    if (list.length === 0) { body.innerHTML = '<tr><td colspan="7" class="empty">لا توجد طلبات</td></tr>'; return; }

    body.innerHTML = list.map((o) => {
      const status = safeStatus(o.status);
      const id = esc(o.id);
      const items = (state.items[o.id] || [])
        .map((it) => `<li>${esc(it.product_name)} — ${esc(it.quantity)} ${esc(it.unit)} × ${esc(it.price)} ريال</li>`).join('');
      let actions = '—';
      if (status === 'pending') {
        actions = `<button class="btn accept" type="button" data-action="status" data-id="${id}" data-value="accepted">قبول</button>
                   <button class="btn reject" type="button" data-action="status" data-id="${id}" data-value="rejected">رفض</button>`;
      } else if (status === 'accepted') {
        actions = `<button class="btn complete" type="button" data-action="status" data-id="${id}" data-value="completed">إتمام</button>`;
      } else if (status === 'completed' || status === 'rejected') {
        actions = `<button class="btn archive" type="button" data-action="delete" data-id="${id}">أرشفة (حذف)</button>`;
      }
      actions += ` <button class="btn ghost" type="button" data-action="expand" data-id="${id}">التفاصيل</button>`;

      const map = mapUrl(o.customer_address);
      const where = o.order_type === 'pickup'
        ? esc(o.customer_address)
        : (map ? `<a href="${esc(map)}" target="_blank" rel="noopener noreferrer" style="color:var(--maroon);font-weight:700;">فتح الموقع على الخريطة 📍</a>` : '—');
      const open = state.expanded.has(o.id);

      return `
      <tr class="${fresh.has(o.id) ? 'new-order' : ''}">
        <td>${esc(o.customer_name)}</td>
        <td dir="ltr" style="text-align:right;"><a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a></td>
        <td>${o.order_type === 'pickup' ? '🏠 استلام من البيت' : '🚚 توصيل'}</td>
        <td>${fmt(o.total)} ريال</td>
        <td><span class="badge ${status}">${STATUS[status]}</span></td>
        <td>${esc(new Date(o.created_at).toLocaleString('ar-SA'))}</td>
        <td>${actions}</td>
      </tr>
      <tr class="expand-row" id="exp-${id}" style="display:${open ? 'table-row' : 'none'};">
        <td colspan="7">
          <b>الموقع:</b> ${where}<br>
          ${o.notes ? `<b>ملاحظات:</b> ${esc(o.notes)}<br>` : ''}
          ${o.coupon_code ? `<b>كوبون:</b> ${esc(o.coupon_code)} (خصم ${fmt(o.discount)} ريال)<br>` : ''}
          <b>الأصناف:</b>
          <ul class="items-list">${items}</ul>
          <b>المحادثة مع العميل:</b>
          <div class="chat-box" id="chat-${id}"></div>
          <div class="chat-input-row">
            <input type="text" id="chat-input-${id}" maxlength="500" placeholder="اكتب رد للعميل..." aria-label="رد للعميل">
            <button type="button" data-action="send" data-id="${id}">إرسال</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    state.expanded.forEach((id) => loadChat(id));
  }

  async function loadChat(orderId) {
    const box = $('chat-' + orderId);
    if (!box) return;
    const { data: msgs } = await sb.from('order_messages').select('*').eq('order_id', orderId).order('created_at');
    if (!msgs || msgs.length === 0) {
      box.innerHTML = '<p style="color:var(--muted);font-size:12px;">مفيش رسايل لسه</p>';
      return;
    }
    box.innerHTML = msgs.map((m) =>
      `<div class="msg ${m.sender === 'admin' ? 'admin' : 'customer'}"><span>${esc(m.message)}</span><small style="display:block;opacity:.7;font-size:10px;margin-top:2px;">${esc(new Date(m.created_at).toLocaleTimeString('ar-SA', { hour: 'numeric', minute: '2-digit' }))}</small></div>`).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function sendAdminMessage(orderId) {
    const input = $('chat-input-' + orderId);
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    const { error } = await sb.from('order_messages').insert({ order_id: orderId, sender: 'admin', message: text });
    if (error) { toast('تعذر إرسال الرسالة', true); input.value = text; return; }
    loadChat(orderId);
  }

  async function updateStatus(id, status) {
    const { error } = await sb.from('orders').update({ status }).eq('id', id);
    if (error) { toast('حصل خطأ في تحديث الطلب', true); console.error(error); return; }
    toast('تم تحديث الطلب ✓');
    await loadOrders(true);
  }

  async function deleteOrder(id) {
    if (!confirm('هيتمسح الطلب ده نهائيًا من قاعدة البيانات (مع رسايله وأصنافه). متأكد؟')) return;
    const { error } = await sb.from('orders').delete().eq('id', id);
    if (error) { toast('حصل خطأ أثناء الحذف', true); console.error(error); return; }
    await loadOrders(true);
  }

  async function deleteFiltered() {
    const list = state.filter === 'all' ? state.orders : state.orders.filter((o) => o.status === state.filter);
    if (list.length === 0) { toast('مفيش طلبات في الفلتر ده'); return; }
    if (!confirm(`هيتمسح ${list.length} طلب نهائيًا من قاعدة البيانات. متأكد؟`)) return;
    const { error } = await sb.from('orders').delete().in('id', list.map((o) => o.id));
    if (error) { toast('حصل خطأ أثناء الحذف', true); console.error(error); return; }
    await loadOrders(true);
  }

  // ---------- المنتجات والأسعار ----------
  async function loadProducts() {
    const { data, error } = await sb.from('products').select('*').order('category').order('sort_order');
    if (error) { console.error(error); toast('تعذر تحميل المنتجات', true); return; }
    state.products = data;
    renderProducts();
  }

  function renderProducts() {
    let lastCat = null;
    $('products-body').innerHTML = state.products.map((p) => {
      const id = esc(p.id);
      let head = '';
      if (p.category !== lastCat) {
        lastCat = p.category;
        head = `<tr class="cat-row"><td colspan="4">${esc(p.category)}</td></tr>`;
      }
      return `${head}<tr>
        <td>${esc(p.name)}</td>
        <td>
          <input class="price-input" type="number" min="0" max="100000" step="0.5" inputmode="decimal"
                 id="price-${id}" value="${p.price ?? ''}" data-id="${id}" data-original="${p.price ?? ''}"
                 aria-label="سعر ${esc(p.name)}">
          <button class="btn save" type="button" data-action="save-price" data-id="${id}" disabled>حفظ</button>
        </td>
        <td>${esc(p.unit)}</td>
        <td><button class="toggle ${p.available ? 'on' : ''}" type="button" role="switch" aria-checked="${p.available ? 'true' : 'false'}"
                    aria-label="متاح: ${esc(p.name)}" data-action="toggle-available" data-id="${id}" data-value="${!p.available}"></button></td>
      </tr>`;
    }).join('');
  }

  async function savePrice(id) {
    const input = $('price-' + id);
    const raw = input.value.trim();
    let price = null;
    if (raw !== '') {
      price = Number(raw);
      if (!Number.isFinite(price) || price < 0 || price > 100000) { toast('السعر لازم يكون بين 0 و 100000', true); return; }
    }
    const { error } = await sb.from('products').update({ price }).eq('id', id);
    if (error) { toast('تعذر حفظ السعر', true); console.error(error); return; }
    toast('تم حفظ السعر ✓');
    await loadProducts();
  }

  async function toggleAvailable(id, value) {
    const { error } = await sb.from('products').update({ available: value }).eq('id', id);
    if (error) { toast('حصل خطأ', true); console.error(error); return; }
    await loadProducts();
  }

  // ---------- الكوبونات ----------
  async function loadCoupons() {
    const { data, error } = await sb.from('coupons').select('*').order('created_at', { ascending: false });
    if (error) { console.error(error); return; }
    const body = $('coupons-body');
    if (!data.length) { body.innerHTML = '<tr><td colspan="5" class="empty">لا يوجد كوبونات</td></tr>'; return; }
    body.innerHTML = data.map((c) => `
      <tr>
        <td>${esc(c.code)}</td>
        <td>${c.discount_type === 'percent' ? 'نسبة %' : 'مبلغ ثابت'}</td>
        <td>${esc(c.discount_value)}${c.discount_type === 'percent' ? '%' : ' ريال'}</td>
        <td>${esc(c.used_count)}${c.max_uses ? ' / ' + esc(c.max_uses) : ''}</td>
        <td><button class="toggle ${c.active ? 'on' : ''}" type="button" role="switch" aria-checked="${c.active ? 'true' : 'false'}"
                    aria-label="تفعيل ${esc(c.code)}" data-action="toggle-coupon" data-id="${esc(c.id)}" data-value="${!c.active}"></button></td>
      </tr>`).join('');
  }

  async function addCoupon(e) {
    e.preventDefault();
    const code = $('cp-code').value.trim();
    const type = $('cp-type').value;
    const value = parseFloat($('cp-value').value);
    const max = $('cp-max').value ? parseInt($('cp-max').value, 10) : null;
    if (!code || !(value > 0)) { toast('اكتب الكود والقيمة', true); return; }
    if (type === 'percent' && value > 100) { toast('النسبة لازم تكون 100 أو أقل', true); return; }
    const { error } = await sb.from('coupons').insert({ code, discount_type: type, discount_value: value, max_uses: max, active: true });
    if (error) { toast('الكود ده مستخدم قبل كده أو حصل خطأ', true); console.error(error); return; }
    $('coupon-form').reset();
    toast('تمت إضافة الكوبون ✓');
    loadCoupons();
  }

  async function toggleCoupon(id, value) {
    const { error } = await sb.from('coupons').update({ active: value }).eq('id', id);
    if (error) { toast('حصل خطأ', true); console.error(error); return; }
    loadCoupons();
  }

  // ---------- ربط الأحداث ----------
  function showTab(tab) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + tab));
  }

  function bind() {
    $('login-form').addEventListener('submit', onLogin);
    $('logout-btn').addEventListener('click', logout);
    $('coupon-form').addEventListener('submit', addCoupon);
    $('delete-filtered').addEventListener('click', deleteFiltered);

    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

    $('order-filters').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-status]');
      if (!b) return;
      state.filter = b.dataset.status;
      document.querySelectorAll('#order-filters button[data-status]').forEach((x) => x.classList.toggle('active', x === b));
      renderOrders();
    });

    $('products-body').addEventListener('input', (e) => {
      const input = e.target.closest('.price-input');
      if (!input) return;
      const dirty = input.value !== input.dataset.original;
      input.classList.toggle('dirty', dirty);
      input.parentElement.querySelector('.save').disabled = !dirty;
    });
    $('products-body').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.classList.contains('price-input')) savePrice(e.target.dataset.id);
    });

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const { action, id, value } = el.dataset;
      switch (action) {
        case 'status': updateStatus(id, value); break;
        case 'delete': deleteOrder(id); break;
        case 'send': sendAdminMessage(id); break;
        case 'expand': {
          const row = $('exp-' + id);
          const opening = row.style.display === 'none';
          row.style.display = opening ? 'table-row' : 'none';
          if (opening) { state.expanded.add(id); loadChat(id); } else { state.expanded.delete(id); }
          break;
        }
        case 'save-price': savePrice(id); break;
        case 'toggle-available': toggleAvailable(id, value === 'true'); break;
        case 'toggle-coupon': toggleCoupon(id, value === 'true'); break;
        case 'reset-stats':
          if (confirm('هيتصفر عداد "طلبات اليوم" و"مبيعات اليوم" في اللوحة بس — الطلبات نفسها مش هتتمسح. متأكد؟')) {
            localStorage.setItem('bam_stats_reset_at', new Date().toISOString());
            renderStats();
          }
          break;
        default:
      }
    });

    sb.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT' && !$('dashboard').classList.contains('hidden')) showLogin();
    });
  }

  async function boot() {
    bind();
    const { data } = await sb.auth.getSession();
    if (data.session) await showDashboard(data.session.user);
    else showLogin();
  }

  boot();
})();
