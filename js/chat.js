// صفحة الشات: محادثة واحدة بين العميل والمحل، شغالة حتى لو العميل ما طلبش قبل كده
(() => {
  'use strict';

  const {
    KEYS, UUID, $, esc, shortId, uuid, isSaudiPhone, icon, formatTime, formatDay,
    rpc, store, customer, chatToken, newChatToken, saveChatToken, setBadge, fetchOrders, cartSize
  } = window.BAM;

  const POLL_ACTIVE_MS = 4000;
  const POLL_IDLE_MS = 12000;
  const POLL_HIDDEN_MS = 30000;
  const IDLE_AFTER_MS = 2 * 60 * 1000;
  const GROUP_WITHIN_MS = 5 * 60 * 1000;
  const NEAR_BOTTOM_PX = 120;
  const PAGE_TITLE = document.title;

  const STARTERS = ['التوصيل بياخد قد إيه؟', 'عايز أحجز أكل لعزومة', 'إيه الجاهز النهارده؟'];
  const ERRORS = {
    invalid_name: 'اكتب اسمك الأول، حرفين على الأقل',
    invalid_phone: 'رقم الجوال لازم يكون سعودي، زي 05xxxxxxxx',
    message_too_long: 'الرسالة طويلة، قسّمها على رسالتين',
    too_fast: 'رسايل كتير ورا بعض، استنى دقيقة',
    too_many_messages: 'وصلت لحد الرسايل اليومي، كلمنا على الرقم',
    rate_limited: 'محادثات كتير من شبكتك دلوقتي، جرب بعد شوية',
    chat_blocked: 'المحادثة دي مقفولة'
  };
  const RECEIPTS = {
    sending: ['clock', 'لسه بتتبعت'],
    sent: ['check', 'اتبعتت'],
    read: ['checks', 'المحل قراها']
  };

  const state = {
    token: chatToken() || newChatToken(),
    messages: new Map(),                    // id -> رسالة وصلت السيرفر
    outbox: store.read(KEYS.outbox, []),    // رسايل على الجهاز لسه ما وصلتش
    lastId: 0,
    readAt: 0,
    online: null,
    offline: false,
    blocked: false,
    loaded: false,
    aboutOrder: null,
    unseen: 0,
    editing: false,
    sending: false,
    syncing: false,
    lastActivity: Date.now(),
    timer: null
  };
  const nodes = new Map();                  // مفتاح -> عنصر، عشان نعدّل اللي اتغير بس

  // ---------- عرض ----------
  const errorText = (error) => {
    const code = Object.keys(ERRORS).find((key) => String(error?.message).includes(key));
    return { code, text: code ? ERRORS[code] : 'الرسالة ما اتبعتتش' };
  };
  const withLinks = (safeHtml) => safeHtml.replace(/https?:\/\/[^\s<]+[^\s<.,،؟?!)]/g, (url) => (
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
  ));

  function timeline() {
    const sent = [...state.messages.values()].sort((a, b) => a.id - b.id).map((m) => {
      const at = new Date(m.created_at);
      const mine = m.sender === 'customer';
      return {
        key: m.client_id || `m${m.id}`, mine, at, body: m.body, order: m.order_id,
        status: mine ? (state.readAt >= at.getTime() ? 'read' : 'sent') : ''
      };
    });
    const waiting = state.outbox.map((m) => ({
      key: m.id, mine: true, at: new Date(m.at), body: m.body, order: m.order,
      status: m.error ? 'failed' : 'sending', error: m.error
    }));
    return sent.concat(waiting);
  }

  function messageHtml(m) {
    const text = esc(m.body);
    const receipt = RECEIPTS[m.status];
    return `<div class="bubble">
        ${m.order ? `<a class="ref" href="/track#${esc(m.order)}">بخصوص طلب #${esc(shortId(m.order))}</a>` : ''}
        <p dir="auto">${m.mine ? text : withLinks(text)}</p>
        <span class="meta"><time datetime="${m.at.toISOString()}">${esc(formatTime.format(m.at))}</time>${receipt
          ? `${icon(receipt[0])}<span class="sr-only">${receipt[1]}</span>` : ''}</span>
      </div>${m.error ? `<p class="fail">${esc(m.error)}
        <button type="button" data-retry="${esc(m.key)}">ابعتها تاني</button>
        <button type="button" data-drop="${esc(m.key)}">امسحها</button></p>` : ''}`;
  }

  function wantedNodes() {
    const list = timeline();
    const me = customer();
    const wanted = [];
    if (me && !state.editing) {
      const phone = me.phone ? `، <span dir="ltr">${esc(me.phone)}</span>` : '';
      wanted.push({ key: 'identity', cls: 'identity', html: `بتكلمنا باسم ${esc(me.name)}${phone} <button type="button" data-edit>تعديل</button>` });
    }
    if (list.length === 0) {
      if (!state.loaded) return wanted;
      const starters = me && !state.editing && !state.blocked
        ? `<div class="starters">${STARTERS.map((s) => `<button type="button" data-starter="${esc(s)}">${esc(s)}</button>`).join('')}</div>` : '';
      wanted.push({
        key: 'welcome', cls: 'welcome',
        html: `<h2>كلّم المطبخ على طول</h2><p>اسأل عن سعر، احجز لعزومة، أو قول لنا ملاحظة. الردود بتستناك هنا حتى لو قفلت الصفحة ورجعت.</p>${starters}`
      });
      return wanted;
    }
    let previous = null;
    let lastDay = '';
    list.forEach((m) => {
      const day = formatDay.format(m.at);
      const newDay = day !== lastDay;
      if (newDay) { wanted.push({ key: `day-${day}`, cls: 'day', html: esc(day) }); lastDay = day; }
      const lead = newDay || !previous || previous.mine !== m.mine || m.at - previous.at > GROUP_WITHIN_MS;
      wanted.push({ key: m.key, cls: `msg ${m.mine ? 'mine' : 'shop'}${lead ? ' lead' : ''} ${m.status}`.trim(), html: messageHtml(m), message: m });
      previous = m;
    });
    return wanted;
  }

  function render({ toBottom = false } = {}) {
    const thread = $('thread');
    const nearBottom = isNearBottom();
    const firstPaint = nodes.size === 0;
    const wanted = wantedNodes();
    const keep = new Set(wanted.map((w) => w.key));
    nodes.forEach((node, key) => { if (!keep.has(key)) { node.el.remove(); nodes.delete(key); } });

    let arrived = 0;
    wanted.forEach((w, i) => {
      let node = nodes.get(w.key);
      if (!node) {
        node = { el: document.createElement(w.cls === 'welcome' || w.message ? 'div' : 'p'), html: '', cls: '' };
        nodes.set(w.key, node);
        if (w.message && !firstPaint) {
          node.fresh = true;
          if (!w.message.mine) arrived += 1;
        }
      }
      const cls = w.cls + (node.fresh ? ' new' : '');
      if (node.cls !== cls) { node.el.className = cls; node.cls = cls; }
      if (node.html !== w.html) { node.el.innerHTML = w.html; node.html = w.html; }
      if (thread.children[i] !== node.el) thread.insertBefore(node.el, thread.children[i] || null);
    });

    if (toBottom || nearBottom || firstPaint) { thread.scrollTop = thread.scrollHeight; state.unseen = 0; }
    else state.unseen += arrived;
    renderChrome();
  }

  function renderChrome() {
    const known = Boolean(customer());
    const showIntro = !state.blocked && (!known || state.editing);
    $('intro').hidden = !showIntro;
    $('composer').hidden = showIntro || state.blocked;
    $('jump').hidden = state.unseen === 0;

    const presence = $('presence');
    const online = !state.offline && state.online;
    const text = state.online === null && !state.offline ? 'بنوصّلك بالمحل…'
      : online ? 'موجودين دلوقتي' : 'سيب رسالتك، وهنرد عليك هنا';
    if (presence.dataset.text !== text) {
      presence.dataset.text = text;
      presence.innerHTML = `${online ? '<span class="presence-dot"></span>' : ''}${esc(text)}`;
    }

    const notice = $('notice');
    const message = state.blocked ? 'المحل قفل المحادثة دي. لو في مشكلة، كلمنا على <a href="tel:+966546268840" dir="ltr">+966 54 626 8840</a>'
      : state.offline ? 'مفيش نت دلوقتي. رسايلك محفوظة، وهتتبعت لوحدها أول ما يرجع.' : '';
    notice.hidden = !message;
    if (notice.innerHTML !== message) notice.innerHTML = message;

    const about = $('about');
    about.hidden = !state.aboutOrder;
    if (state.aboutOrder) $('about-text').textContent = `بخصوص طلب #${shortId(state.aboutOrder)}`;
  }

  // ---------- إرسال ----------
  const saveOutbox = () => store.write(KEYS.outbox, state.outbox);

  function send(body) {
    const text = body.trim();
    if (!text) return;
    if (!customer()) { renderChrome(); $('i-name').focus(); return; }
    saveChatToken(state.token);
    state.outbox.push({ id: uuid(), body: text, order: state.aboutOrder, at: Date.now() });
    state.aboutOrder = null;
    saveOutbox();
    touch();
    render({ toBottom: true });
    flush();
  }

  // بيبعت الرسايل بالترتيب. لو النت وقع بيستنى ويجرب تاني، والسيرفر بيتجاهل المكرر
  async function flush() {
    if (state.sending) return;
    state.sending = true;
    try {
      for (;;) {
        const item = state.outbox.find((m) => !m.error);
        if (!item) break;
        const me = customer();
        const { data, error, transient } = await rpc('chat_send', {
          p_token: state.token, p_body: item.body, p_client_id: item.id,
          p_name: me?.name ?? '', p_phone: me?.phone ?? '', p_order: item.order ?? null
        });
        if (transient) { state.offline = true; break; }
        state.offline = false;
        if (error) {
          const { code, text } = errorText(error);
          item.error = text;
          if (code === 'chat_blocked') state.blocked = true;
          if (code === 'invalid_name' || code === 'invalid_phone') openIntro(text);
        } else {
          state.outbox = state.outbox.filter((m) => m !== item);
          state.messages.set(data.id, {
            id: data.id, created_at: data.created_at, sender: 'customer', body: item.body, client_id: item.id, order_id: item.order
          });
        }
        saveOutbox();
        render();
      }
    } finally {
      state.sending = false;
      render();
    }
  }

  // ---------- استقبال ----------
  async function sync() {
    if (state.syncing) return;
    state.syncing = true;
    try {
      const seen = !document.hidden;
      const { data, error, transient } = await rpc('chat_sync', { p_token: state.token, p_after: state.lastId, p_seen: seen });
      state.offline = Boolean(transient);
      if (error) { if (!transient) console.error(error); return; }

      if (!data.found) { state.messages.clear(); state.lastId = 0; }
      state.online = data.online;
      state.blocked = Boolean(data.blocked);
      state.readAt = data.read_at ? new Date(data.read_at).getTime() : 0;
      data.messages.forEach((m) => { state.messages.set(m.id, m); state.lastId = Math.max(state.lastId, m.id); });

      const delivered = new Set(data.messages.map((m) => m.client_id));
      if (state.outbox.some((m) => delivered.has(m.id))) {
        state.outbox = state.outbox.filter((m) => !delivered.has(m.id));
        saveOutbox();
      }
      document.title = !seen && data.unread > 0 ? `(${Number(data.unread)}) رد جديد | بيت الممبار` : PAGE_TITLE;
    } finally {
      state.loaded = true;
      state.syncing = false;
      render();
    }
  }

  function touch() { state.lastActivity = Date.now(); }
  function schedule() {
    clearTimeout(state.timer);
    const idle = Date.now() - state.lastActivity > IDLE_AFTER_MS;
    state.timer = setTimeout(tick, document.hidden ? POLL_HIDDEN_MS : idle ? POLL_IDLE_MS : POLL_ACTIVE_MS);
  }
  async function tick() {
    clearTimeout(state.timer);
    await flush();
    await sync();
    schedule();
  }

  // ---------- الاسم والرقم ----------
  function openIntro(message = '') {
    const me = customer();
    state.editing = Boolean(me);
    $('intro-title').textContent = me ? 'بياناتك' : 'نناديك بإيه؟';
    $('intro-submit').textContent = me ? 'حفظ' : 'ابدأ الشات';
    $('i-name').value = me?.name ?? '';
    $('i-phone').value = me?.phone ?? '';
    $('intro-error').textContent = message;
    render();
    $('i-name').focus();
  }

  function saveIntro(event) {
    event.preventDefault();
    const name = $('i-name').value.trim();
    const phone = $('i-phone').value.trim();
    const problem = name.length < 2 ? ['invalid_name', 'i-name'] : phone && !isSaudiPhone(phone) ? ['invalid_phone', 'i-phone'] : null;
    ['i-name', 'i-phone'].forEach((id) => $(id).classList.toggle('invalid', problem?.[1] === id));
    $('intro-error').textContent = problem ? ERRORS[problem[0]] : '';
    if (problem) { $(problem[1]).focus(); return; }
    store.write(KEYS.customer, { name, phone });
    state.editing = false;
    state.outbox.forEach((m) => { delete m.error; });
    saveOutbox();
    render({ toBottom: true });
    $('message').focus();
    flush();
  }

  // ---------- الكتابة ----------
  function fitComposer() {
    const box = $('message');
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 3}px`;
    box.style.overflowY = box.scrollHeight > box.clientHeight ? 'auto' : 'hidden';
    $('send').disabled = !box.value.trim();
  }
  function submitMessage(event) {
    event?.preventDefault();
    const box = $('message');
    const text = box.value;
    if (!text.trim()) return;
    box.value = '';
    fitComposer();
    send(text);
    box.focus();
  }

  // /chat#order=… جاي من صفحة الطلب، و /chat#ask=… جاي من صنف من غير سعر
  function readHash() {
    const params = new URLSearchParams(location.hash.slice(1));
    const order = params.get('order');
    const ask = params.get('ask');
    if (order && UUID.test(order)) state.aboutOrder = order;
    if (ask) $('message').value = `${ask.slice(0, 80)} بكام؟`;
    if (order || ask) history.replaceState(null, '', location.pathname);
    fitComposer();
  }

  const isNearBottom = () => { const t = $('thread'); return t.scrollHeight - t.scrollTop - t.clientHeight < NEAR_BOTTOM_PX; };

  // كيبورد الآيفون بيغطي الصفحة بدل ما يصغّرها، فبنمشي مع المساحة الظاهرة
  function followKeyboard() {
    const view = window.visualViewport;
    if (!view) return;
    const apply = () => {
      if (view.scale > 1.01) return;        // العميل مكبّر الصفحة بإيده
      const stick = isNearBottom();
      const root = document.documentElement.style;
      root.setProperty('--view-h', `${view.height}px`);
      root.setProperty('--view-top', `${view.offsetTop}px`);
      if (stick) $('thread').scrollTop = $('thread').scrollHeight;
    };
    view.addEventListener('resize', apply);
    view.addEventListener('scroll', apply);
    apply();
  }

  function bind() {
    $('composer').addEventListener('submit', submitMessage);
    $('intro').addEventListener('submit', saveIntro);
    $('message').addEventListener('input', () => { touch(); fitComposer(); });
    $('message').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) submitMessage(e);
    });
    $('about-clear').addEventListener('click', () => { state.aboutOrder = null; renderChrome(); $('message').focus(); });
    $('jump').addEventListener('click', () => render({ toBottom: true }));
    $('thread').addEventListener('scroll', () => {
      if (state.unseen && isNearBottom()) { state.unseen = 0; renderChrome(); }
    }, { passive: true });
    $('thread').addEventListener('click', (e) => {
      const button = e.target.closest('button');
      if (!button) return;
      const { retry, drop, starter } = button.dataset;
      if (button.hasAttribute('data-edit')) openIntro();
      else if (starter) send(starter);
      else if (retry) { const item = state.outbox.find((m) => m.id === retry); if (item) { delete item.error; saveOutbox(); render(); flush(); } }
      else if (drop) { state.outbox = state.outbox.filter((m) => m.id !== drop); saveOutbox(); render(); }
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { touch(); tick(); } });
    window.addEventListener('online', tick);
    window.addEventListener('offline', () => { state.offline = true; renderChrome(); });
    window.addEventListener('hashchange', () => { readHash(); renderChrome(); });
    window.addEventListener('focus', touch);
  }

  bind();
  readHash();
  followKeyboard();
  setBadge('cart-badge', cartSize(), 'صنف في السلة');
  render();
  if (customer() && matchMedia('(hover:hover) and (min-width:701px)').matches) $('message').focus();
  tick();
  fetchOrders();
})();
