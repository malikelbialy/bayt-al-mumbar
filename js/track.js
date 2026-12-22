// صفحة طلباتي: حالة الطلبات وأصنافها بس. الكلام مع المحل في صفحة الشات
(() => {
  'use strict';

  const { $, esc, money, icon, shortId, formatDateTime, orderIds, toast, setBadge, fetchOrders, watchChatBadge, cartSize } = window.BAM;

  const POLL_MS = 15000;
  const STEPS = ['وصلنا', 'بيتجهز', 'خلص'];
  const STEP_OF = { pending: 0, accepted: 1, completed: 2, archived: 2 };

  let orders = null;
  let lastHtml = '';

  function headline({ status, order_type: type }) {
    if (status === 'pending') return 'وصلنا طلبك، ومستني المحل يأكده';
    if (status === 'accepted') return type === 'pickup' ? 'بنجهّز طلبك للاستلام' : 'بنجهّز طلبك، وهيوصلك على موقعك';
    if (status === 'rejected') return 'معلش، مش هنقدر ننفذ الطلب ده';
    return 'الطلب خلص، بالهنا والشفا';
  }

  function stepsHtml(status) {
    if (!(status in STEP_OF)) return '';
    const current = STEP_OF[status];
    return `<ol class="steps">${STEPS.map((label, i) => {
      const cls = [i <= current && 'done', i === current && current < 2 && 'now'].filter(Boolean).join(' ');
      return `<li class="${cls}"${i === current ? ' aria-current="step"' : ''}>${label}</li>`;
    }).join('')}</ol>`;
  }

  // السيرفر بيبعت موقع الاستلام لصاحب طلب استلام شغال بس
  function pickupHtml({ order_type: type, status, pickup }) {
    if (type !== 'pickup' || (status !== 'pending' && status !== 'accepted')) return '';
    if (!pickup) {
      return `<p class="place-wait">${status === 'pending'
        ? 'موقع الاستلام هيظهر هنا أول ما المحل يأكد الطلب.' : 'اسألنا في الشات عن موقع الاستلام.'}</p>`;
    }
    const point = `${Number(pickup.lat)},${Number(pickup.lng)}`;
    return `<section class="place">
      <h3>${icon('pin')}موقع الاستلام</h3>
      ${pickup.details ? `<p>${esc(pickup.details)}</p>` : ''}
      <a href="https://www.google.com/maps/dir/?api=1&amp;destination=${point}" target="_blank" rel="noopener noreferrer">افتح الاتجاهات في خرائط جوجل</a>
    </section>`;
  }

  function ticketHtml(o) {
    const items = o.items.map((i) => (
      `<tr><td>${esc(i.name)}</td><td>${esc(money(i.qty))} ${esc(i.unit)}</td><td>${esc(money(i.subtotal))} ريال</td></tr>`
    )).join('');
    const discount = Number(o.discount) > 0
      ? `<tr class="off"><td colspan="2">الخصم</td><td>-${esc(money(o.discount))} ريال</td></tr>` : '';
    const help = o.status === 'rejected' ? 'عايز بديل؟' : 'سؤال عن الطلب ده؟';
    return `<article class="ticket ${esc(o.status)}" id="${esc(o.id)}">
      <div class="ticket-top">
        <span>طلب #${esc(shortId(o.id))}، ${o.order_type === 'pickup' ? 'استلام من البيت' : 'توصيل'}</span>
        <time datetime="${esc(o.created_at)}">${esc(formatDateTime.format(new Date(o.created_at)))}</time>
      </div>
      <h2>${headline(o)}</h2>
      ${stepsHtml(o.status)}
      ${pickupHtml(o)}
      <table class="lines"><tbody>${items}${discount}
        <tr class="sum"><td colspan="2">الإجمالي</td><td>${esc(money(o.total))} ريال</td></tr></tbody></table>
      <p class="ticket-help">${help} <a href="/chat#order=${esc(o.id)}">كلّمنا في الشات</a></p>
    </article>`;
  }

  function render() {
    const root = $('orders');
    root.setAttribute('aria-busy', 'false');
    let html;
    if (orders.length === 0) {
      html = '<div class="no-orders"><p>لسه معملتش طلب من الجهاز ده.<br>أول ما تطلب، هتلاقي حالته هنا خطوة بخطوة.</p><a href="/">شوف المنيو</a></div>';
    } else {
      const active = orders.filter((o) => o.status === 'pending' || o.status === 'accepted');
      const shown = active.length ? active : orders.slice(0, 1);
      const older = orders.filter((o) => !shown.includes(o));
      const open = older.some((o) => o.id === location.hash.slice(1)) || Boolean(root.querySelector('.older[open]'));
      html = shown.map(ticketHtml).join('')
        + (older.length ? `<details class="older"${open ? ' open' : ''}><summary>الطلبات القديمة (${older.length})</summary>${older.map(ticketHtml).join('')}</details>` : '');
    }
    if (html === lastHtml) return;
    lastHtml = html;
    root.innerHTML = html;
  }

  function showFailure() {
    $('orders').setAttribute('aria-busy', 'false');
    $('orders').innerHTML = '<div class="no-orders"><p>مش عارفين نجيب طلباتك دلوقتي. اتأكد من النت وجرب تاني.</p><button type="button" id="retry">جرب تاني</button></div>';
    lastHtml = '';
    $('retry').addEventListener('click', () => refresh());
  }

  async function refresh() {
    const { data, error } = await fetchOrders();
    if (error) { if (!orders) showFailure(); return; }
    const before = new Map((orders || []).map((o) => [o.id, o.status]));
    const changed = data.find((o) => before.has(o.id) && before.get(o.id) !== o.status);
    const first = !orders;
    orders = data;
    render();
    if (changed) toast(`طلب #${shortId(changed.id)}: ${headline(changed)}`);
    if (first && location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'center' });
  }

  setBadge('cart-badge', cartSize(), 'صنف في السلة');
  watchChatBadge();
  refresh();
  setInterval(() => { if (!document.hidden && orderIds().length) refresh(); }, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
