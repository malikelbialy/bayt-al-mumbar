(() => {
  'use strict';

  const { SUPABASE_URL, SUPABASE_ANON_KEY } = window.BAM_CONFIG;
  const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'bam-admin-auth' }
  });

  const { $, esc, money, formatDateTime, toast } = window.BAM_UTIL;
  const PULSE_MS = 5000;
  const PULSE_HIDDEN_MS = 15000;
  const PRESENT_WITHIN_MS = 3 * 60 * 1000;   // بعدها العميل ما يشوفش "موجودين دلوقتي"
  const ORDERS_PAGE = 200;
  const DELETE_BATCH = 100;
  const PAGE_TITLE = 'لوحة تحكم | بيت الممبار';
  const STATUS = { pending: 'قيد الانتظار', accepted: 'مقبول', rejected: 'مرفوض', completed: 'مكتمل', archived: 'مؤرشف' };

  const state = {
    orders: [],
    ordersLimit: ORDERS_PAGE,
    newestOrder: null,    // null قبل أول تحميل
    filter: 'all',
    expanded: new Set(),
    products: [],
    photos: new Map(),    // رقم الطلب -> صور مكان التوصيل
    seen: { orders: null, chats: null },
    unread: 0,
    smsFinished: false,   // الـ 100 كود خلصوا، فعلامات تأكيد الرقم بتختفي
    lastTouch: Date.now(),
    session: 0,
    pulseTimer: null
  };
  let inbox;
  let pickup;
  let sms;

  // ---------- أدوات ----------
  const safeStatus = (s) => (STATUS[s] ? s : 'pending');

  // رابط الخريطة لازم يكون من جوجل ماب بس (حماية من روابط خبيثة)
  const mapUrl = (value) => (/^https:\/\/www\.google\.com\/maps\?q=-?[\d.]+,-?[\d.]+$/.test(value || '') ? value : null);

  // المتصفح بيمنع الصوت لحد أول ضغطة في الصفحة، فبنجهزه معاها ونستخدم نفس القناة كل مرة
  let audio = null;
  function unlockAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!audio && Ctx) audio = new Ctx();
    if (audio?.state === 'suspended') audio.resume();
  }
  function beep() {
    if (!audio || audio.state !== 'running') return;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.5);
    osc.connect(gain); gain.connect(audio.destination);
    osc.start(); osc.stop(audio.currentTime + 0.5);
  }
  function notify(message) { beep(); toast(message); }

  // ---------- الدخول ----------
  function showLogin(message = '') {
    $('dashboard').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    $('login-error').textContent = message;
    state.session += 1;
    clearTimeout(state.pulseTimer);
    Object.assign(state, { orders: [], newestOrder: null, unread: 0, seen: { orders: null, chats: null } });
    state.photos.clear();
    inbox.reset();
    document.title = PAGE_TITLE;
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
    await Promise.all([loadProducts(), loadCoupons(), pickup.load(), sms.load(), pulse()]);
  }

  // طلب صغير كل كام ثانية: لو في جديد في الطلبات أو المحادثات بنحمّله، غير كده ولا حاجة
  async function pulse() {
    clearTimeout(state.pulseTimer);
    const { session } = state;
    const present = !document.hidden && Date.now() - state.lastTouch < PRESENT_WITHIN_MS;
    const { data, error, status } = await sb.rpc('admin_pulse', { p_active: present });
    if (session !== state.session) return;
    if (status === 401 || status === 403) { showLogin('انتهت الجلسة، سجّل دخول تاني'); return; }
    let ok = !error;
    if (ok) {
      try {
        if (data.orders !== state.seen.orders) { await loadOrders(); state.seen.orders = data.orders; }
        if (data.chats !== state.seen.chats) { await inbox.refresh(); state.seen.chats = data.chats; }
        state.unread = data.unread;
      } catch (e) { console.error(e); ok = false; }
    }
    if (session !== state.session) return;
    $('offline').classList.toggle('hidden', ok);
    renderBadges();
    state.pulseTimer = setTimeout(pulse, document.hidden ? PULSE_HIDDEN_MS : PULSE_MS);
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
    showLogin();
  }

  // ---------- الطلبات ----------
  async function loadOrders() {
    const { data, error } = await sb.from('orders').select('*, order_items(*)')
      .order('created_at', { ascending: false }).limit(state.ordersLimit);
    if (error) throw error;
    const newest = state.newestOrder;
    const fresh = new Set(newest === null ? [] : data.filter((o) => new Date(o.created_at).getTime() > newest).map((o) => o.id));
    state.orders = data;
    state.newestOrder = data.length ? new Date(data[0].created_at).getTime() : (newest ?? 0);
    renderStats();
    renderOrders(fresh);
    if (fresh.size > 0) sms.load();
    if (fresh.size > 0) notify(fresh.size === 1 ? '🔔 وصل طلب جديد' : `🔔 وصل ${fresh.size} طلبات جديدة`);
  }
  async function reloadOrders() {
    try { await loadOrders(); } catch (e) { console.error(e); toast('تعذر تحميل الطلبات', true); }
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
      <div class="stat"><b>${money(sales)}</b><span>مبيعات اليوم (ريال)</span></div>
      <button class="btn ghost" type="button" style="align-self:center;" data-action="reset-stats">🔄 مسح إحصائيات اليوم</button>`;
    renderBadges();
  }

  function renderBadges() {
    const pending = state.orders.filter((o) => o.status === 'pending').length;
    [['pending-badge', pending], ['chats-badge', state.unread]].forEach(([id, n]) => {
      $(id).textContent = n;
      $(id).classList.toggle('hidden', n === 0);
    });
    const waiting = pending + state.unread;
    document.title = waiting > 0 ? `(${waiting}) ${PAGE_TITLE}` : PAGE_TITLE;
  }

  function phoneMark(order) {
    if (state.smsFinished || order.phone_verified === null) return '';
    return order.phone_verified ? '<span class="phone-mark ok">رقم متأكد</span>' : '<span class="phone-mark">رقم مش متأكد</span>';
  }

  function renderOrders(fresh = new Set()) {
    const body = $('orders-body');
    const list = state.filter === 'all' ? state.orders : state.orders.filter((o) => o.status === state.filter);
    $('more-orders').classList.toggle('hidden', state.orders.length < state.ordersLimit);
    if (list.length === 0) { body.innerHTML = '<tr><td colspan="7" class="empty">لا توجد طلبات</td></tr>'; return; }

    body.innerHTML = list.map((o) => {
      const status = safeStatus(o.status);
      const id = esc(o.id);
      const items = (o.order_items || [])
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
        <td dir="ltr" style="text-align:right;"><a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a>${phoneMark(o)}</td>
        <td>${o.order_type === 'pickup' ? '🏠 استلام من البيت' : '🚚 توصيل'}</td>
        <td>${money(o.total)} ريال</td>
        <td><span class="badge ${status}">${STATUS[status]}</span></td>
        <td>${esc(formatDateTime.format(new Date(o.created_at)))}</td>
        <td>${actions}</td>
      </tr>
      <tr class="expand-row" id="exp-${id}" style="display:${open ? 'table-row' : 'none'};">
        <td colspan="7">
          ${!state.smsFinished && o.phone_verified === false ? '<b>الرقم مش متأكد:</b> الطلب عدّى من غير كود، فاتصل بالعميل قبل ما تقبل.<br>' : ''}
          <b>الموقع:</b> ${where}<br>
          ${o.address_details ? `<b>وصف المكان:</b> ${esc(o.address_details)}<br>` : ''}
          ${o.order_type === 'delivery' ? `<div class="photos" data-photos="${id}">${photosHtml(o.id)}</div>` : ''}
          ${o.notes ? `<b>ملاحظات:</b> ${esc(o.notes)}<br>` : ''}
          ${o.coupon_code ? `<b>كوبون:</b> ${esc(o.coupon_code)} (خصم ${money(o.discount)} ريال)<br>` : ''}
          <b>الأصناف:</b>
          <ul class="items-list">${items}</ul>
          <div class="contact-row">
            ${o.chat_id ? `<button type="button" class="btn accept" data-action="chat" data-id="${esc(o.chat_id)}">كلّم العميل في الشات</button>` : ''}
            <a class="btn ghost" href="tel:${esc(o.customer_phone)}">اتصل</a>
            <a class="btn ghost" href="https://wa.me/966${esc(String(o.customer_phone).slice(1))}" target="_blank" rel="noopener noreferrer">واتساب</a>
          </div>
        </td>
      </tr>`;
    }).join('');
    state.expanded.forEach(loadPhotos);
  }

  // صور مكان التوصيل: بتتحمّل لما الأدمن يفتح التفاصيل بس
  function photosHtml(id) {
    const photos = state.photos.get(id);
    if (!photos) return '<span class="loading">بنحمّل صور المكان…</span>';
    if (photos.length === 0) return '<span class="loading">صور المكان اتمسحت (بتفضل 30 يوم بس).</span>';
    return photos.map((src, i) => `<button type="button" data-action="photo" data-id="${esc(id)}" data-value="${i}" aria-label="كبّر الصورة ${i + 1}"><img src="${esc(src)}" alt="صورة مكان التوصيل ${i + 1}"></button>`).join('');
  }
  async function loadPhotos(id) {
    const order = state.orders.find((o) => o.id === id);
    if (order?.order_type !== 'delivery' || state.photos.has(id)) return;
    const { data, error } = await sb.rpc('admin_order_photos', { p_order: id });
    const box = document.querySelector(`[data-photos="${CSS.escape(id)}"]`);
    if (error) { console.error(error); if (box) box.textContent = 'الصور ما اتحمّلتش. اقفل التفاصيل وافتحها تاني.'; return; }
    state.photos.set(id, data.map((photo) => `data:image/jpeg;base64,${photo}`));
    if (box) box.innerHTML = photosHtml(id);
  }

  function openOrder(id) {
    if (!state.orders.some((o) => o.id === id)) { toast('الطلب ده مش في القايمة المحمّلة', true); return; }
    showTab('orders');
    state.filter = 'all';
    document.querySelectorAll('#order-filters button[data-status]').forEach((x) => x.classList.toggle('active', x.dataset.status === 'all'));
    state.expanded.add(id);
    renderOrders(new Set([id]));
    $('exp-' + id).scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  async function updateStatus(id, status) {
    const { error } = await sb.from('orders').update({ status }).eq('id', id);
    if (error) { toast('حصل خطأ في تحديث الطلب', true); console.error(error); return; }
    toast('تم تحديث الطلب ✓');
    await reloadOrders();
  }

  async function deleteOrder(id) {
    if (!confirm('هيتمسح الطلب ده نهائيًا من قاعدة البيانات (مع أصنافه، ومحادثة العميل بتفضل). متأكد؟')) return;
    const { error } = await sb.from('orders').delete().eq('id', id);
    if (error) { toast('حصل خطأ أثناء الحذف', true); console.error(error); return; }
    await reloadOrders();
  }

  async function deleteFiltered() {
    const list = state.filter === 'all' ? state.orders : state.orders.filter((o) => o.status === state.filter);
    if (list.length === 0) { toast('مفيش طلبات في الفلتر ده'); return; }
    if (!confirm(`هيتمسح ${list.length} طلب نهائيًا من قاعدة البيانات. متأكد؟`)) return;
    for (let i = 0; i < list.length; i += DELETE_BATCH) {
      const { error } = await sb.from('orders').delete().in('id', list.slice(i, i + DELETE_BATCH).map((o) => o.id));
      if (error) { toast('حصل خطأ أثناء الحذف', true); console.error(error); break; }
    }
    await reloadOrders();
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
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.tab === tab);
      t.setAttribute('aria-selected', String(t.dataset.tab === tab));
    });
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + tab));
    if (tab === 'chats') inbox.markRead();
    if (tab === 'settings') sms.load();
  }

  function bind() {
    $('login-form').addEventListener('submit', onLogin);
    $('logout-btn').addEventListener('click', logout);
    $('coupon-form').addEventListener('submit', addCoupon);
    $('delete-filtered').addEventListener('click', deleteFiltered);
    $('viewer').addEventListener('click', () => $('viewer').close());
    $('more-orders').addEventListener('click', () => { state.ordersLimit += ORDERS_PAGE; reloadOrders(); });
    ['pointerdown', 'keydown'].forEach((type) => document.addEventListener(type, () => { state.lastTouch = Date.now(); unlockAudio(); }, { passive: true }));
    ['pointermove', 'scroll'].forEach((type) => document.addEventListener(type, () => { state.lastTouch = Date.now(); }, { passive: true }));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !$('dashboard').classList.contains('hidden')) { state.lastTouch = Date.now(); pulse(); }
    });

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
        case 'chat': showTab('chats'); inbox.openChat(id); break;
        case 'expand': {
          const row = $('exp-' + id);
          const opening = row.style.display === 'none';
          row.style.display = opening ? 'table-row' : 'none';
          if (opening) { state.expanded.add(id); loadPhotos(id); } else state.expanded.delete(id);
          break;
        }
        case 'photo': $('viewer-img').src = state.photos.get(id)[Number(value)]; $('viewer').showModal(); break;
        case 'settings': showTab('settings'); break;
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
    pickup = window.createPickupSettings({ sb, onChange: (isSet) => $('pickup-missing').classList.toggle('hidden', isSet) });
    sms = window.createSmsSettings({
      sb,
      onFinished: (finished) => {
        if (finished === state.smsFinished) return;
        state.smsFinished = finished;
        renderOrders();
      }
    });
    inbox = window.createInbox({ sb, notify, openOrder, statusLabel: (s) => STATUS[safeStatus(s)] });
    bind();
    const { data } = await sb.auth.getSession();
    if (data.session) await showDashboard(data.session.user);
    else showLogin();
  }

  boot();
})();
