(() => {
  'use strict';

  const {
    KEYS, $, esc, money, shortId, uuid, isSaudiPhone, sb, rpc, store, keepStorage, customer,
    orderIds, chatToken, newChatToken, saveChatToken, toast, setBadge, fetchOrders, watchChatBadge
  } = window.BAM;
  const address = window.BAM_ADDRESS;
  const phoneCode = window.BAM_PHONE_CODE;

  const MAX_QTY = 50;
  const MAX_SAVED_ORDERS = 30;
  const ORDER_TIMEOUT_MS = 60000;         // الصور بتاخد وقت على نت الجوال

  const ERRORS = {
    invalid_name: 'اكتب اسمك (حرفين على الأقل)',
    invalid_phone: 'رقم الجوال لازم يكون رقم سعودي زي 05xxxxxxxx',
    invalid_location: 'حدد موقعك تاني من فضلك',
    outside_riyadh: 'التوصيل متاح داخل الرياض فقط — جرب "استلام من البيت"',
    invalid_details: 'اكتب وصف المكان: الحي ورقم المبنى وعلامة تميّزه',
    missing_photos: 'ضيف صورة واحدة على الأقل للمكان',
    bad_photo: 'في صورة ما اتقبلتش. شيلها وصوّرها من جديد',
    invalid_items: 'السلة فيها مشكلة، حدّثها وجرب تاني',
    invalid_product: 'في صنف في سلتك بقى غير متاح أو سعره اتغير — افتح السلة وراجعها',
    invalid_qty: 'في كمية غير صحيحة في السلة',
    invalid_coupon: 'الكوبون غير صالح',
    coupon_exhausted: 'الكوبون ده خلص',
    too_many_orders: 'عملت طلبات كتير في وقت قصير. كلمنا في الشات لو محتاج مساعدة',
    phone_not_verified: 'رقمك لسه محتاج كود. اضغط "تأكيد الطلب" تاني',
    rate_limited: 'في محاولات كتير من شبكتك دلوقتي. استنى شوية، أو كلمنا على الرقم'
  };

  const state = {
    products: [],
    cart: new Map(),        // product id -> qty
    coupon: null,           // { code, discount_type, discount_value }
    orderType: 'delivery',
    submitting: false,
    token: null,            // سر الشات قبل أول طلب
    attempt: null           // { print, id }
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
    phoneCode.close();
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
    address.restore();
    $('checkout-modal').classList.add('open');
    updateTotals();
  }

  function setOrderType(type) {
    state.orderType = type;
    $('ot-delivery').classList.toggle('active', type === 'delivery');
    $('ot-pickup').classList.toggle('active', type === 'pickup');
    $('address-section').hidden = type !== 'delivery';
    $('pickup-note').hidden = type !== 'pickup';
    $('submit-error').textContent = '';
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

  function setSubmitting(busy) {
    state.submitting = busy;
    $('submit-order').disabled = busy;
    $('submit-order').textContent = busy ? 'جاري إرسال الطلب...' : 'تأكيد الطلب';
  }

  // نفس الطلب بالظبط بياخد نفس الرقم، فلو النت قطع والعميل ضغط تاني ما يتكررش
  function attemptId(request) {
    const print = JSON.stringify(request);
    if (state.attempt?.print !== print) state.attempt = { print, id: uuid() };
    return state.attempt.id;
  }

  async function submitOrder(event) {
    event.preventDefault();
    if (state.submitting) return;
    showFormError('', null);
    $('submit-error').textContent = '';

    const name = $('f-name').value.trim();
    const phone = $('f-phone').value.trim();
    if (name.length < 2) { showFormError(ERRORS.invalid_name, 'f-name'); return; }
    if (!isSaudiPhone(phone)) { showFormError(ERRORS.invalid_phone, 'f-phone'); return; }
    const lines = cartLines();
    if (lines.length === 0) { toast('السلة فاضية', true); return; }
    const pickup = state.orderType === 'pickup';
    const place = pickup ? null : address.check();
    if (!pickup && !place) return;

    setSubmitting(true);
    state.token = chatToken() || state.token || newChatToken();
    const verdict = await phoneCode.ensure(phone, state.token, () => {
      // العميل هيسيب الصفحة يقرا الرسالة، والمتصفح ممكن يعيد تحميلها، فبنحفظ اللي كتبه
      store.write(KEYS.customer, { name, phone });
      saveChatToken(state.token);
      if (!pickup) address.remember();
    });
    if (verdict !== 'ok') {
      setSubmitting(false);
      $('submit-error').textContent = verdict.message || '';
      return;
    }

    const request = {
      p_name: name,
      p_phone: phone,
      p_type: state.orderType,
      p_address: pickup ? 'استلام من البيت' : place.address,
      p_notes: $('f-notes').value.trim(),
      p_coupon: state.coupon ? state.coupon.code : '',
      p_items: lines.map((l) => ({ id: l.product.id, qty: l.qty })),
      p_chat: state.token,
      p_details: pickup ? null : place.details,
      p_photos: pickup ? null : place.photos
    };
    const { data: orderId, error, transient } = await rpc(
      'create_order', { ...request, p_client_id: attemptId(request) }, ORDER_TIMEOUT_MS
    );

    setSubmitting(false);

    if (error) {
      phoneCode.close();
      $('submit-error').textContent = transient
        ? 'النت قطع قبل ما نتأكد إن طلبك وصل. اضغط "تأكيد الطلب" تاني، ومش هيتكرر.' : errorMessage(error);
      return;
    }

    store.write(KEYS.customer, { name, phone });
    store.write(KEYS.orders, [orderId, ...orderIds()].slice(0, MAX_SAVED_ORDERS));
    saveChatToken(state.token);
    if (!pickup) address.remember();
    state.attempt = null;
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
        ${pickup ? '<p>موقع الاستلام هيظهر في «طلباتي» بعد ما نأكده.</p>' : ''}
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
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeAll();
    });

    $('cart-btn').addEventListener('click', openDrawer);
    $('go-checkout').addEventListener('click', openCheckout);
    $('ot-delivery').addEventListener('click', () => setOrderType('delivery'));
    $('ot-pickup').addEventListener('click', () => setOrderType('pickup'));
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
