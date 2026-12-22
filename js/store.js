(() => {
  'use strict';

  const {
    KEYS, $, esc, money, shortId, isSaudiPhone, sb, rpc, store, keepStorage, customer,
    orderIds, chatToken, newChatToken, saveChatToken, toast, setBadge, fetchOrders, watchChatBadge
  } = window.BAM;

  // حدود تقريبية لمدينة الرياض (نفس القيم في الداتابيز)
  const RIYADH = { minLat: 24.35, maxLat: 25.10, minLng: 46.35, maxLng: 47.15 };
  const MAX_QTY = 50;
  const MAX_SAVED_ORDERS = 30;

  const ERRORS = {
    invalid_name: 'اكتب اسمك (حرفين على الأقل)',
    invalid_phone: 'رقم الجوال لازم يكون رقم سعودي زي 05xxxxxxxx',
    invalid_location: 'حدد موقعك تاني من فضلك',
    outside_riyadh: 'التوصيل متاح داخل الرياض فقط — جرب "استلام من البيت"',
    invalid_items: 'السلة فيها مشكلة، حدّثها وجرب تاني',
    invalid_product: 'في صنف في سلتك بقى غير متاح أو سعره اتغير — افتح السلة وراجعها',
    invalid_qty: 'في كمية غير صحيحة في السلة',
    invalid_coupon: 'الكوبون غير صالح',
    coupon_exhausted: 'الكوبون ده خلص',
    too_many_orders: 'عملت طلبات كتير في وقت قصير. كلمنا في الشات لو محتاج مساعدة',
    rate_limited: 'في محاولات كتير من شبكتك دلوقتي. استنى شوية، أو كلمنا على الرقم'
  };

  const state = {
    products: [],
    cart: new Map(),        // product id -> qty
    coupon: null,           // { code, discount_type, discount_value }
    orderType: 'delivery',
    location: null,         // { lat, lng }
    submitting: false
  };

  // ---------- أدوات ----------
  const formatQty = (n) => (Number.isInteger(n) ? String(n) : String(+n.toFixed(2)));

  function errorMessage(error) {
    const text = String(error?.message || '');
    const code = Object.keys(ERRORS).find((k) => text.includes(k));
    return code ? ERRORS[code] : 'حصل خطأ، حاول تاني بعد شوية';
  }

  // ---------- المنيو ----------
  async function loadMenu() {
    const root = $('menu-root');
    const { data, error } = await sb.from('products').select('*').order('category').order('sort_order');
    if (error || !data) {
      console.error(error);
      root.innerHTML = '<div class="menu-state"><p>تعذر تحميل المنيو. تأكد من النت وجرب تاني.</p><button type="button" id="retry-menu">إعادة المحاولة</button></div>';
      return;
    }
    if (data.length === 0) {
      root.innerHTML = '<div class="menu-state"><p>المنيو بيتحدّث دلوقتي، ارجع بعد شوية 🍲</p></div>';
      return;
    }
    state.products = data;
    restoreCart();
    renderMenu();
    renderCart();
  }

  function renderMenu() {
    const groups = new Map();
    state.products.forEach((p) => {
      if (!groups.has(p.category)) groups.set(p.category, []);
      groups.get(p.category).push(p);
    });

    let nav = '';
    let body = '';
    let i = 0;
    groups.forEach((items, category) => {
      nav += `<button type="button" class="cat-pill${i === 0 ? ' active' : ''}" data-cat="cat-${i}">${esc(category)}</button>`;
      body += `<section class="category-block" id="cat-${i}">
        <div class="cat-header"><h2 class="tag">${esc(category)}</h2></div>
        <div class="grid">${items.map(cardHtml).join('')}</div>
      </section>`;
      i += 1;
    });
    $('cat-nav').innerHTML = nav;
    $('menu-root').innerHTML = body;
    setupMotion();
  }

  // ---------- حركة السكرول ----------
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let revealObserver = null;
  let spyObserver = null;

  function setupMotion() {
    if (revealObserver) revealObserver.disconnect();
    if (spyObserver) spyObserver.disconnect();

    const targets = document.querySelectorAll('#menu-root .cat-header, #menu-root .card');
    if (reduceMotion || !('IntersectionObserver' in window)) return;

    revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('in');
        revealObserver.unobserve(entry.target);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });

    document.querySelectorAll('#menu-root .grid').forEach((grid) => {
      [...grid.children].forEach((card, i) => card.style.setProperty('--d', Math.min(i % 4, 3) * 70 + 'ms'));
    });
    targets.forEach((el) => { el.classList.add('reveal'); revealObserver.observe(el); });

    // تمييز القسم الحالي في الشريط أثناء السكرول
    const pills = [...document.querySelectorAll('.cat-pill')];
    spyObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const pill = pills.find((p) => p.dataset.cat === entry.target.id);
        if (!pill) return;
        pills.forEach((p) => p.classList.toggle('active', p === pill));
        pill.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
      });
    }, { rootMargin: '-160px 0px -65% 0px' });
    document.querySelectorAll('.category-block').forEach((b) => spyObserver.observe(b));
  }

  function bindHeaderScroll() {
    const header = document.querySelector('header');
    const nav = $('cat-nav');
    const sync = () => {
      header.classList.toggle('scrolled', window.scrollY > 12);
      nav.style.setProperty('--header-h', header.offsetHeight + 'px');
    };
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', sync);
    sync();
  }

  function cardHtml(p) {
    const hasPrice = p.price !== null && p.price !== undefined;
    const id = esc(p.id);
    const ribbon = p.available ? '' : '<div class="ribbon">غير متوفر</div>';
    const price = hasPrice
      ? `<span class="price">${money(p.price)} ريال</span><span class="unit-badge">${esc(p.unit)}</span>`
      : `<span class="note">${esc(p.price_note || 'تواصل للسعر')}</span>`;
    const extra = hasPrice && p.price_note ? `<div class="note" style="font-size:11.5px;">${esc(p.price_note)}</div>` : '';

    let action;
    if (!p.available) {
      action = '<div class="contact-note">غير متاح حالياً</div>';
    } else if (!hasPrice) {
      action = `<a class="ask-price" href="/chat#ask=${encodeURIComponent(p.name)}">اسأل عن السعر في الشات</a>`;
    } else {
      const step = p.unit === 'كيلو' ? 0.25 : 1;
      action = `<div class="qty-row">
        <div class="stepper">
          <button type="button" data-step="${step}" data-id="${id}" aria-label="زيادة">+</button>
          <input type="text" id="qty-${id}" value="0" readonly aria-label="الكمية">
          <button type="button" data-step="-${step}" data-id="${id}" aria-label="نقصان">−</button>
        </div>
        <button type="button" class="add-btn" data-add="${id}">أضف للسلة</button>
      </div>`;
    }
    return `<article class="card${p.available ? '' : ' unavailable'}">${ribbon}
      <h3 class="card-name" style="margin:0;font-family:'Tajawal',sans-serif;">${esc(p.name)}</h3>
      <div class="card-price-row">${price}</div>${extra}${action}</article>`;
  }

  function findProduct(id) { return state.products.find((p) => String(p.id) === String(id)); }

  function stepQty(id, delta) {
    const input = $('qty-' + id);
    if (!input) return;
    const next = Math.min(MAX_QTY, Math.max(0, +((parseFloat(input.value) || 0) + delta).toFixed(2)));
    input.value = formatQty(next);
  }

  function addToCart(id) {
    const input = $('qty-' + id);
    const qty = parseFloat(input?.value) || 0;
    if (qty <= 0) { toast('اختار الكمية الأول بزرار +'); return; }
    const total = Math.min(MAX_QTY, +((state.cart.get(String(id)) || 0) + qty).toFixed(2));
    state.cart.set(String(id), total);
    input.value = '0';
    persistCart();
    renderCart();
    const badge = $('cart-badge');
    badge.classList.remove('bump');
    void badge.offsetWidth;
    badge.classList.add('bump');
    toast('اتضاف للسلة ✓');
  }

  // ---------- السلة ----------
  function persistCart() { store.write(KEYS.cart, [...state.cart.entries()]); }
  function restoreCart() {
    state.cart.clear();
    store.read(KEYS.cart, []).forEach(([id, qty]) => {
      const p = findProduct(id);
      if (p && p.available && p.price != null && Number(qty) > 0) state.cart.set(String(id), Math.min(MAX_QTY, Number(qty)));
    });
  }

  function cartLines() {
    return [...state.cart.entries()]
      .map(([id, qty]) => ({ product: findProduct(id), qty }))
      .filter((l) => l.product && l.product.price != null);
  }
  const subtotal = () => cartLines().reduce((s, l) => s + l.product.price * l.qty, 0);

  function discountFor(sub) {
    if (!state.coupon) return 0;
    const raw = state.coupon.discount_type === 'percent'
      ? sub * (Number(state.coupon.discount_value) / 100)
      : Number(state.coupon.discount_value);
    return Math.min(raw, sub);
  }

  function renderCart() {
    const lines = cartLines();
    setBadge('cart-badge', lines.length, 'صنف في السلة');
    $('go-checkout').disabled = lines.length === 0;
    $('cart-body').innerHTML = lines.length === 0
      ? '<div class="empty-cart">السلة فاضية لسه 🧺<br><small>أضف أصناف من المنيو</small></div>'
      : lines.map(({ product, qty }) => `
        <div class="cart-item">
          <div>
            <div class="ci-name">${esc(product.name)}</div>
            <div class="ci-meta">${formatQty(qty)} ${esc(product.unit)} × ${money(product.price)} ريال</div>
          </div>
          <div style="text-align:left;">
            <div style="font-weight:700;">${money(qty * product.price)} ريال</div>
            <button type="button" class="ci-remove" data-remove="${esc(product.id)}">حذف</button>
          </div>
        </div>`).join('');
    $('sum-subtotal').textContent = money(subtotal()) + ' ريال';
  }

  // ---------- النوافذ ----------
  function openDrawer() { $('overlay').classList.add('open'); $('drawer').classList.add('open'); }
  function closeAll() {
    $('overlay').classList.remove('open');
    $('drawer').classList.remove('open');
    $('checkout-modal').classList.remove('open');
  }

  // ---------- الطلب ----------
  function openCheckout() {
    closeAll();
    const saved = customer();
    if (saved) {
      if (!$('f-name').value) $('f-name').value = saved.name || '';
      if (!$('f-phone').value) $('f-phone').value = saved.phone || '';
    }
    $('checkout-modal').classList.add('open');
    updateTotals();
  }

  function setOrderType(type) {
    state.orderType = type;
    $('ot-delivery').classList.toggle('active', type === 'delivery');
    $('ot-pickup').classList.toggle('active', type === 'pickup');
    $('address-section').style.display = type === 'delivery' ? 'block' : 'none';
    if (type === 'pickup') state.location = null;
  }

  function detectLocation() {
    const status = $('location-status');
    const btn = $('locate-btn');
    status.className = '';
    if (!navigator.geolocation) {
      status.textContent = 'المتصفح ده مش بيدعم تحديد الموقع';
      status.className = 'err';
      return;
    }
    status.textContent = 'جاري تحديد موقعك...';
    navigator.geolocation.getCurrentPosition((pos) => {
      const { latitude: lat, longitude: lng } = pos.coords;
      const inside = lat >= RIYADH.minLat && lat <= RIYADH.maxLat && lng >= RIYADH.minLng && lng <= RIYADH.maxLng;
      if (!inside) {
        state.location = null;
        btn.classList.remove('located');
        status.textContent = 'التوصيل متاح داخل الرياض بس حاليًا — جرب "استلام من البيت"';
        status.className = 'err';
        return;
      }
      state.location = { lat: +lat.toFixed(6), lng: +lng.toFixed(6) };
      btn.classList.add('located');
      status.textContent = '✅ تم تحديد موقعك بنجاح';
      status.className = 'ok';
    }, () => {
      state.location = null;
      status.textContent = 'تعذر تحديد الموقع، تأكد إنك مفعّل صلاحية الموقع من المتصفح';
      status.className = 'err';
    }, { enableHighAccuracy: true, timeout: 15000 });
  }

  async function applyCoupon() {
    const code = $('f-coupon').value.trim();
    const msg = $('coupon-msg');
    if (!code) return;
    const { data, error } = await rpc('check_coupon', { p_code: code });
    const row = Array.isArray(data) ? data[0] : null;
    if (error || !row) {
      state.coupon = null;
      msg.style.color = '#c0392b';
      msg.textContent = error ? errorMessage(error) : 'الكوبون غير صالح أو منتهي';
    } else {
      state.coupon = { code, discount_type: row.discount_type, discount_value: row.discount_value };
      msg.style.color = 'var(--olive)';
      msg.textContent = 'تم تفعيل الكوبون ✓';
    }
    updateTotals();
  }

  function updateTotals() {
    const sub = subtotal();
    const discount = discountFor(sub);
    $('chk-subtotal').textContent = money(sub) + ' ريال';
    $('chk-total').textContent = money(sub - discount) + ' ريال';
    $('chk-discount-row').style.display = discount > 0 ? 'flex' : 'none';
    $('chk-discount').textContent = '-' + money(discount) + ' ريال';
  }

  function showFormError(text, inputId) {
    $('form-error').textContent = text;
    ['f-name', 'f-phone'].forEach((id) => $(id).classList.toggle('invalid', id === inputId));
    if (inputId) $(inputId).focus();
  }

  async function submitOrder(event) {
    event.preventDefault();
    if (state.submitting) return;
    showFormError('', null);

    const name = $('f-name').value.trim();
    const phone = $('f-phone').value.trim();
    if (name.length < 2) { showFormError(ERRORS.invalid_name, 'f-name'); return; }
    if (!isSaudiPhone(phone)) { showFormError(ERRORS.invalid_phone, 'f-phone'); return; }
    if (state.orderType === 'delivery' && !state.location) { toast('اضغط "حدد موقعي تلقائيًا" الأول (التوصيل داخل الرياض فقط)', true); return; }
    const lines = cartLines();
    if (lines.length === 0) { toast('السلة فاضية', true); return; }

    const address = state.orderType === 'pickup'
      ? 'استلام من البيت'
      : `https://www.google.com/maps?q=${state.location.lat},${state.location.lng}`;

    const btn = $('submit-order');
    state.submitting = true;
    btn.disabled = true;
    btn.textContent = 'جاري إرسال الطلب...';

    const token = chatToken() || newChatToken();
    const { data: orderId, error } = await rpc('create_order', {
      p_name: name,
      p_phone: phone,
      p_type: state.orderType,
      p_address: address,
      p_notes: $('f-notes').value.trim(),
      p_coupon: state.coupon ? state.coupon.code : '',
      p_items: lines.map((l) => ({ id: l.product.id, qty: l.qty })),
      p_chat: token
    });

    state.submitting = false;
    btn.disabled = false;
    btn.textContent = 'تأكيد الطلب';

    if (error || !orderId) {
      console.error(error);
      toast(errorMessage(error), true);
      return;
    }

    store.write(KEYS.customer, { name, phone });
    store.write(KEYS.orders, [orderId, ...orderIds()].slice(0, MAX_SAVED_ORDERS));
    saveChatToken(token);
    keepStorage();
    state.cart.clear();
    state.coupon = null;
    persistCart();
    renderCart();

    $('checkout-box').innerHTML = `
      <div class="success-box">
        <div class="success-seal">✓</div>
        <h2>تم استلام طلبك!</h2>
        <p>هنتواصل معاك على ${esc(phone)} لتأكيد الطلب.</p>
        <p class="order-ref">رقم الطلب: ${esc(shortId(orderId))}</p>
        <a class="checkout-btn" href="/track#${esc(orderId)}">تابع طلبي</a>
        <button class="checkout-btn alt" type="button" id="done-btn">رجوع للمنيو</button>
        <p class="after-order">عايز تغيّر حاجة؟ <a href="/chat#order=${esc(orderId)}">كلّمنا في الشات</a></p>
      </div>`;
  }

  // ---------- ربط الأحداث ----------
  function bind() {
    document.addEventListener('click', (e) => {
      const t = e.target.closest('button, [data-close]');
      if (!t) return;
      if (t.dataset.close !== undefined || t.id === 'done-btn') { if (t.id === 'done-btn') location.reload(); else closeAll(); return; }
      if (t.id === 'retry-menu') { loadMenu(); return; }
      if (t.dataset.step) { stepQty(t.dataset.id, parseFloat(t.dataset.step)); return; }
      if (t.dataset.add) { addToCart(t.dataset.add); return; }
      if (t.dataset.remove) { state.cart.delete(String(t.dataset.remove)); persistCart(); renderCart(); return; }
      if (t.dataset.cat) {
        $(t.dataset.cat).scrollIntoView({ behavior: 'smooth' });
        document.querySelectorAll('.cat-pill').forEach((p) => p.classList.toggle('active', p === t));
      }
    });

    $('overlay').addEventListener('click', closeAll);
    ['checkout-modal'].forEach((id) =>
      $(id).addEventListener('click', (e) => { if (e.target === $(id)) closeAll(); }));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(); });

    $('cart-btn').addEventListener('click', openDrawer);
    $('go-checkout').addEventListener('click', openCheckout);
    $('ot-delivery').addEventListener('click', () => setOrderType('delivery'));
    $('ot-pickup').addEventListener('click', () => setOrderType('pickup'));
    $('locate-btn').addEventListener('click', detectLocation);
    $('coupon-btn').addEventListener('click', applyCoupon);
    $('checkout-form').addEventListener('submit', submitOrder);
  }

  bind();
  bindHeaderScroll();
  renderCart();
  loadMenu();
  fetchOrders();
  watchChatBadge();
  if (location.hash === '#cart') { history.replaceState(null, '', '/'); openDrawer(); }
})();
