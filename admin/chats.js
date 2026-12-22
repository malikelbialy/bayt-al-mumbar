// تبويب المحادثات: صندوق وارد مستقل عن الطلبات
window.createInbox = (deps) => {
  'use strict';

  const { sb, notify, openOrder, statusLabel } = deps;
  const { $, esc, uuid, shortId, money, icon, formatTime, formatDay, formatDateTime, toast } = window.BAM_UTIL;

  const LIST_LIMIT = 100;
  const FIRST_LOAD = 300;
  const REFRESH_LOAD = 40;
  const GROUP_WITHIN_MS = 5 * 60 * 1000;
  const NEAR_BOTTOM_PX = 120;
  const COLUMNS = 'id, customer_name, customer_phone, blocked, last_message, last_sender, last_message_at, admin_unread, customer_read_at, orders!orders_chat_id_fkey(id, status, total, created_at)';
  const QUICK = ['أهلًا بيك، تحت أمرك 🌹', 'طلبك بيتجهّز دلوقتي', 'المندوب في الطريق ليك', 'الصنف ده خلص النهارده، تحب بديل؟'];

  const state = {
    list: [], active: null, messages: new Map(), draftIds: new Map(), drafts: new Map(),
    known: null, query: '', unreadOnly: false, sending: false
  };

  const isOpen = () => $('panel-chats').classList.contains('active') && !document.hidden;

  // ---------- القايمة ----------
  async function loadList() {
    const { data, error } = await sb.from('chats').select(COLUMNS)
      .not('last_message_at', 'is', null).order('last_message_at', { ascending: false }).limit(LIST_LIMIT);
    if (error) throw error;
    announce(data);
    state.list = data;
    state.known = new Map(data.map((c) => [c.id, c.last_message_at]));
    if (state.active) state.active = data.find((c) => c.id === state.active.id) || state.active;
    renderList();
  }

  function announce(list) {
    if (!state.known) return;
    const fresh = list.filter((c) => c.last_sender === 'customer' && c.admin_unread > 0 && !c.blocked
      && c.last_message_at !== state.known.get(c.id) && !(isOpen() && state.active?.id === c.id));
    if (fresh.length) notify(`💬 رسالة جديدة من ${fresh[0].customer_name}${fresh.length > 1 ? ` و${fresh.length - 1} غيره` : ''}`);
  }

  function whenLabel(iso) {
    const at = new Date(iso);
    return at.toDateString() === new Date().toDateString() ? formatTime.format(at) : formatDateTime.format(at);
  }

  function renderList() {
    const query = state.query.trim().toLowerCase();
    const list = state.list.filter((c) => (!state.unreadOnly || c.admin_unread > 0)
      && (!query || c.customer_name.toLowerCase().includes(query) || (c.customer_phone || '').includes(query)));
    $('chat-list').innerHTML = list.map((c) => `
      <button type="button" class="chat-row${c.id === state.active?.id ? ' active' : ''}${c.admin_unread ? ' unread' : ''}" data-chat="${esc(c.id)}">
        <span class="row-line"><b>${esc(c.customer_name)}</b><time>${esc(whenLabel(c.last_message_at))}</time></span>
        <span class="row-line"><span class="preview">${c.last_sender === 'admin' ? 'أنت: ' : ''}${esc(c.last_message)}</span>${
          c.blocked ? '<span class="muted-tag">محظور</span>' : c.admin_unread ? `<span class="count">${Number(c.admin_unread)}</span>` : ''}</span>
      </button>`).join('') || `<p class="empty">${state.list.length ? 'مفيش محادثات بالبحث ده' : 'لسه مفيش محادثات. أول ما عميل يكتب في الشات هتظهر هنا.'}</p>`;
  }

  // ---------- المحادثة ----------
  async function openChat(id) {
    saveDraft();
    let chat = state.list.find((c) => c.id === id);
    if (!chat) {
      const { data, error } = await sb.from('chats').select(COLUMNS).eq('id', id).maybeSingle();
      if (error || !data) { toast('المحادثة دي مش موجودة', true); return; }
      chat = data;
    }
    state.active = chat;
    state.messages.clear();
    $('reply-text').value = state.drafts.get(id) || '';
    fitReply();
    renderList();
    renderThread(true);
    await loadMessages();
    if (matchMedia('(hover:hover)').matches) $('reply-text').focus();
  }

  function closeChat() {
    saveDraft();
    state.active = null;
    state.messages.clear();
    renderList();
    renderThread();
  }

  function saveDraft() {
    if (state.active) state.drafts.set(state.active.id, $('reply-text').value);
  }

  async function loadMessages() {
    const id = state.active.id;
    const first = state.messages.size === 0;
    const { data, error } = await sb.from('chat_messages').select('id, sender, body, order_id, client_id, created_at')
      .eq('chat_id', id).order('id', { ascending: false }).limit(first ? FIRST_LOAD : REFRESH_LOAD);
    if (state.active?.id !== id) return;
    if (error) { toast('تعذر تحميل المحادثة', true); return; }
    data.forEach((m) => state.messages.set(m.id, m));
    renderThread(first);
    await markRead();
  }

  async function markRead() {
    const chat = state.active;
    if (!chat || !chat.admin_unread || !isOpen()) return;
    const { error } = await sb.rpc('admin_read_chat', { p_chat: chat.id, p_last: Math.max(0, ...state.messages.keys()) });
    if (error) return;
    chat.admin_unread = 0;
    renderList();
  }

  function renderThread(toBottom = false) {
    const chat = state.active;
    $('inbox').classList.toggle('reading', Boolean(chat));
    $('thread').hidden = !chat;
    $('thread-empty').hidden = Boolean(chat);
    if (!chat) return;

    const phone = chat.customer_phone;
    const orders = [...(chat.orders || [])].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 5);
    $('thread-head').innerHTML = `
      <button type="button" class="icon-btn back" data-inbox="close" aria-label="رجوع للمحادثات">${icon('back')}</button>
      <div class="who-box"><b>${esc(chat.customer_name)}</b>${phone
        ? `<span><a href="tel:${esc(phone)}" dir="ltr">${esc(phone)}</a> <a href="https://wa.me/966${esc(phone.slice(1))}" target="_blank" rel="noopener noreferrer">واتساب</a></span>`
        : '<span>ما كتبش رقمه</span>'}</div>
      <button type="button" class="btn ghost" data-inbox="block">${chat.blocked ? 'إلغاء الحظر' : 'حظر'}</button>
      <button type="button" class="btn ghost danger" data-inbox="delete">مسح</button>
      ${orders.length ? `<div class="chat-orders">${orders.map((o) => `<button type="button" data-inbox="order" data-id="${esc(o.id)}">طلب #${esc(shortId(o.id))}: ${esc(statusLabel(o.status))}، ${esc(money(o.total))} ريال</button>`).join('')}</div>` : ''}`;

    const body = $('thread-body');
    const stick = toBottom || body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    const readAt = chat.customer_read_at ? new Date(chat.customer_read_at) : 0;
    let previous = null;
    let lastDay = '';
    body.innerHTML = [...state.messages.values()].sort((a, b) => a.id - b.id).map((m) => {
      const at = new Date(m.created_at);
      const mine = m.sender === 'admin';
      const day = formatDay.format(at);
      const newDay = day !== lastDay;
      const lead = newDay || previous?.sender !== m.sender || at - new Date(previous.created_at) > GROUP_WITHIN_MS;
      lastDay = day;
      previous = m;
      const read = mine && readAt >= at;
      return `${newDay ? `<p class="day">${esc(day)}</p>` : ''}
        <div class="msg ${mine ? 'mine' : 'theirs'}${lead ? ' lead' : ''}">
          ${m.order_id ? `<button type="button" class="ref" data-inbox="order" data-id="${esc(m.order_id)}">بخصوص طلب #${esc(shortId(m.order_id))}</button>` : ''}
          <p dir="auto">${esc(m.body)}</p>
          <span class="meta"><time>${esc(formatTime.format(at))}</time>${mine ? `${icon(read ? 'checks' : 'check')}<span class="sr-only">${read ? 'العميل قراها' : 'اتبعتت'}</span>` : ''}</span>
        </div>`;
    }).join('') || '<p class="empty">لسه مفيش كلام بينكم. رسالتك هتوصله في الشات على الموقع.</p>';
    if (stick) body.scrollTop = body.scrollHeight;
  }

  // ---------- الرد ----------
  function fitReply() {
    const box = $('reply-text');
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 3}px`;
    box.style.overflowY = box.scrollHeight > box.clientHeight ? 'auto' : 'hidden';
  }

  async function sendReply(event) {
    event?.preventDefault();
    const box = $('reply-text');
    const chat = state.active;
    const text = box.value.trim();
    if (!chat || !text || state.sending) return;
    // نفس رقم الرسالة لو المحاولة الأولى وصلت والنت قطع قبل الرد، عشان ما تتكررش
    const key = `${chat.id}|${text}`;
    const clientId = state.draftIds.get(key) || uuid();
    state.draftIds.set(key, clientId);
    state.sending = true;
    $('reply-send').disabled = true;
    const { data, error } = await sb.from('chat_messages')
      .insert({ chat_id: chat.id, sender: 'admin', body: text, client_id: clientId })
      .select('id, sender, body, order_id, client_id, created_at').single();
    state.sending = false;
    $('reply-send').disabled = false;
    const alreadySent = error?.code === '23505';
    if (error && !alreadySent) { toast('الرد ما اتبعتش. اتأكد من النت وابعته تاني', true); return; }
    state.draftIds.delete(key);
    state.drafts.delete(chat.id);
    if (state.active?.id !== chat.id) return;
    box.value = '';
    fitReply();
    if (data) state.messages.set(data.id, data);
    renderThread(true);
    refresh();
  }

  async function toggleBlock() {
    const chat = state.active;
    const blocked = !chat.blocked;
    const { error } = await sb.from('chats').update({ blocked }).eq('id', chat.id);
    if (error) { toast('ما اتنفذش، جرب تاني', true); return; }
    chat.blocked = blocked;
    toast(blocked ? 'اتحظر، ومش هيقدر يبعت رسايل' : 'الحظر اتشال');
    renderList();
    renderThread();
  }

  async function deleteChat() {
    const chat = state.active;
    if (!confirm(`محادثة ${chat.customer_name} هتتمسح نهائيًا من عندك ومن عنده. طلباته مش هتتأثر. متأكد؟`)) return;
    const { error } = await sb.from('chats').delete().eq('id', chat.id);
    if (error) { toast('ما اتمسحتش، جرب تاني', true); return; }
    state.list = state.list.filter((c) => c.id !== chat.id);
    closeChat();
    toast('المحادثة اتمسحت');
  }

  async function refresh() {
    await loadList();
    if (state.active) await loadMessages();
  }

  function reset() {
    Object.assign(state, { list: [], active: null, known: null });
    state.messages.clear();
    state.drafts.clear();
    $('reply-text').value = '';
    renderThread();
  }

  function bind() {
    $('quick').innerHTML = QUICK.map((q) => `<button type="button" data-inbox="quick" data-text="${esc(q)}">${esc(q)}</button>`).join('');
    $('chat-list').addEventListener('click', (e) => { const row = e.target.closest('[data-chat]'); if (row) openChat(row.dataset.chat); });
    $('chat-search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });
    $('chat-unread-only').addEventListener('change', (e) => { state.unreadOnly = e.target.checked; renderList(); });
    $('reply').addEventListener('submit', sendReply);
    $('reply-text').addEventListener('input', fitReply);
    $('reply-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) sendReply(e); });
    $('thread').addEventListener('click', (e) => {
      const el = e.target.closest('[data-inbox]');
      if (!el) return;
      switch (el.dataset.inbox) {
        case 'close': closeChat(); break;
        case 'block': toggleBlock(); break;
        case 'delete': deleteChat(); break;
        case 'order': openOrder(el.dataset.id); break;
        case 'quick': $('reply-text').value = el.dataset.text; fitReply(); $('reply-text').focus(); break;
        default:
      }
    });
    document.addEventListener('visibilitychange', markRead);
  }

  bind();
  return { refresh, openChat, markRead, reset };
};
