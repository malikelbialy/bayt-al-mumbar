// مكان التوصيل في صفحة الطلب: الموقع على الخريطة، وصف المكان، وصوره. التلاتة إلزامي
window.BAM_ADDRESS = (() => {
  'use strict';

  const { KEYS, $, store } = window.BAM;

  // حدود تقريبية لمدينة الرياض (نفس القيم في الداتابيز)
  const RIYADH = { minLat: 24.35, maxLat: 25.10, minLng: 46.35, maxLng: 47.15 };
  const KM_PER_DEGREE = { lat: 111, lng: 101 };
  const MOVED_KM = 0.3;
  const MIN_DETAILS = 10;
  const MAX_PHOTOS = 3;
  const MIN_SIDE_PX = 200;
  // الصورة بتتصغّر على جهاز العميل لحوالي 200 كيلوبايت، وده بيشيل منها كمان بيانات الموقع المخفية
  const SHRINK_STEPS = [[1280, 0.72], [1280, 0.55], [1024, 0.5], [800, 0.45]];
  const TARGET_CHARS = 270000;
  const BASE64 = /^[A-Za-z0-9+/]+=*$/;

  const state = { point: null, photos: [], reading: 0, restored: false };

  const inRiyadh = (p) => Boolean(p) && p.lat >= RIYADH.minLat && p.lat <= RIYADH.maxLat && p.lng >= RIYADH.minLng && p.lng <= RIYADH.maxLng;
  const movedKm = (a, b) => Math.hypot((a.lat - b.lat) * KM_PER_DEGREE.lat, (a.lng - b.lng) * KM_PER_DEGREE.lng);
  const setError = (id, text) => { $(id).textContent = text; };

  // ---------- الموقع على الخريطة ----------
  function setStatus(text, kind = '') {
    $('location-status').textContent = text;
    $('location-status').className = kind;
    $('locate-btn').classList.toggle('located', kind === 'ok');
  }

  function locate() {
    if (!navigator.geolocation) { setStatus('المتصفح ده مش بيدعم تحديد الموقع', 'err'); return; }
    setStatus('جاري تحديد موقعك...');
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      const point = { lat: +coords.latitude.toFixed(6), lng: +coords.longitude.toFixed(6) };
      if (!inRiyadh(point)) {
        state.point = null;
        setStatus('التوصيل متاح داخل الرياض بس حاليًا — جرب "استلام من البيت"', 'err');
        return;
      }
      const moved = state.restored && movedKm(point, state.point) > MOVED_KM;
      state.point = point;
      state.restored = false;
      if (moved) {                      // وصف وصور المكان القديم مش هينفعوا هنا
        $('f-details').value = '';
        state.photos = [];
        renderPhotos();
      }
      setStatus(moved ? '✅ تم تحديد موقعك الجديد. اكتب وصفه وضيف صوره.' : '✅ تم تحديد موقعك بنجاح', 'ok');
    }, () => {
      state.point = null;
      setStatus('تعذر تحديد الموقع، تأكد إنك مفعّل صلاحية الموقع من المتصفح', 'err');
    }, { enableHighAccuracy: true, timeout: 15000 });
  }

  // ---------- الصور ----------
  function openImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
      img.src = url;
    });
  }

  async function shrink(file) {
    const img = await openImage(file);
    const { naturalWidth: w, naturalHeight: h } = img;
    if (Math.min(w, h) < MIN_SIDE_PX) throw new Error('too_small');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    let drawnSide = 0;
    let data = '';
    for (const [side, quality] of SHRINK_STEPS) {
      if (side !== drawnSide) {
        const scale = Math.min(1, side / Math.max(w, h));
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        drawnSide = side;
      }
      data = canvas.toDataURL('image/jpeg', quality);
      if (data.length <= TARGET_CHARS) break;
    }
    return data.slice(data.indexOf(',') + 1);
  }

  function renderPhotos() {
    $('photos').innerHTML = state.photos.map((photo, i) => `
      <div class="photo">
        <img src="data:image/jpeg;base64,${photo}" alt="صورة المكان ${i + 1}">
        <button type="button" data-drop-photo="${i}" aria-label="شيل الصورة ${i + 1}">✕</button>
      </div>`).join('') + '<div class="photo skeleton"></div>'.repeat(state.reading);
    $('photo-actions').hidden = state.photos.length + state.reading >= MAX_PHOTOS;
  }

  async function addPhotos(input) {
    const picked = [...input.files];
    input.value = '';
    if (picked.length === 0) return;
    const files = picked.slice(0, MAX_PHOTOS - state.photos.length - state.reading);
    setError('photos-error', '');
    state.reading += files.length;
    renderPhotos();
    let failed = 0;
    for (const file of files) {
      try { state.photos.push(await shrink(file)); } catch { failed += 1; }
      state.reading -= 1;
      renderPhotos();
    }
    if (failed) setError('photos-error', 'في صورة ما عرفناش نفتحها. صوّرها من جديد أو اختار غيرها.');
    else if (picked.length > files.length) setError('photos-error', `أقصى حاجة ${MAX_PHOTOS} صور، أخدنا أول ${MAX_PHOTOS}.`);
  }

  // ---------- للصفحة ----------
  // بيرجّع المكان لو كامل، أو null بعد ما يكتب الناقص جنب كل خانة
  function check() {
    const details = $('f-details').value.trim();
    const missing = [];
    setError('details-error', '');
    setError('photos-error', '');
    if (!state.point) { setStatus('حدد موقعك الأول عشان المندوب يعرف يوصلك', 'err'); missing.push('locate-btn'); }
    if (details.length < MIN_DETAILS) { setError('details-error', 'اكتب الحي ورقم المبنى وعلامة تميّز المكان'); missing.push('f-details'); }
    if (state.reading) { setError('photos-error', 'ثواني، الصور لسه بتتجهّز'); missing.push('f-gallery'); }
    else if (state.photos.length === 0) { setError('photos-error', 'ضيف صورة واحدة على الأقل للمكان'); missing.push('f-gallery'); }
    if (missing.length) {
      $(missing[0]).focus({ preventScroll: true });
      $(missing[0]).closest('label, button, textarea').scrollIntoView({ block: 'center', behavior: 'smooth' });
      return null;
    }
    return { address: `https://www.google.com/maps?q=${state.point.lat},${state.point.lng}`, details, photos: [...state.photos] };
  }

  // آخر مكان محفوظ على جهاز العميل، عشان ما يصوّرش بيته مع كل طلب
  function remember() {
    store.write(KEYS.address, { point: state.point, details: $('f-details').value.trim(), photos: state.photos });
  }
  function restore() {
    const saved = store.read(KEYS.address, null);
    if (!saved || state.point || state.photos.length || $('f-details').value) return;
    if (!inRiyadh(saved.point) || !Array.isArray(saved.photos)) return;
    state.point = { lat: Number(saved.point.lat), lng: Number(saved.point.lng) };
    state.photos = saved.photos.filter((p) => BASE64.test(p)).slice(0, MAX_PHOTOS);
    state.restored = true;
    $('f-details').value = String(saved.details || '');
    setStatus('نفس مكان آخر طلب. لو اتغيّر، حدد موقعك من جديد.', 'ok');
    renderPhotos();
  }

  $('locate-btn').addEventListener('click', locate);
  $('f-details').addEventListener('input', (e) => { if (e.target.value.trim().length >= MIN_DETAILS) setError('details-error', ''); });
  ['f-camera', 'f-gallery'].forEach((id) => $(id).addEventListener('change', (e) => addPhotos(e.target)));
  $('photos').addEventListener('click', (e) => {
    const drop = e.target.closest('[data-drop-photo]');
    if (!drop) return;
    state.photos.splice(Number(drop.dataset.dropPhoto), 1);
    renderPhotos();
  });

  return { check, remember, restore };
})();
