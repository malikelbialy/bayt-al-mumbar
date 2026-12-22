// تبويب الإعدادات: موقع الاستلام اللي بيظهر لأصحاب طلبات الاستلام
window.createPickupSettings = (deps) => {
  'use strict';

  const { sb, onChange } = deps;
  const { $, toast } = window.BAM_UTIL;

  const GOOD_ACCURACY_M = 15;
  const WEAK_ACCURACY_M = 60;
  const SAMPLE_MS = 12000;
  const RIYADH = { minLat: 24.35, maxLat: 25.10, minLng: 46.35, maxLng: 47.15 };
  const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

  // بيقبل "24.71, 46.67" أو لينك كامل من خرائط جوجل
  function parsePoint(text) {
    const latin = text.replace(/[٠-٩]/g, (d) => ARABIC_DIGITS.indexOf(d)).replace(/٫/g, '.').replace(/،/g, ',');
    const match = latin.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)
      || latin.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
      || latin.match(/(-?\d{1,2}\.\d{3,})\s*(?:,|%2C)\s*(-?\d{1,3}\.\d{3,})/i);
    if (!match) return null;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null;
  }

  // بيستنى كام ثانية وياخد أدق قراءة، مش أول واحدة
  function bestPosition() {
    return new Promise((resolve, reject) => {
      let best = null;
      let watch = null;
      let timer = null;
      const finish = (done, value) => { navigator.geolocation.clearWatch(watch); clearTimeout(timer); done(value); };
      timer = setTimeout(() => (best ? finish(resolve, best) : finish(reject, new Error('timeout'))), SAMPLE_MS);
      watch = navigator.geolocation.watchPosition(({ coords }) => {
        if (!best || coords.accuracy < best.accuracy) best = coords;
        if (best.accuracy <= GOOD_ACCURACY_M) finish(resolve, best);
      }, (error) => { if (!best) finish(reject, error); }, { enableHighAccuracy: true, maximumAge: 0 });
    });
  }

  function setStatus(text, kind = '') {
    $('pickup-status').textContent = text;
    $('pickup-status').className = `pickup-status ${kind}`;
  }

  function showPoint(point) {
    const link = $('pickup-map');
    link.hidden = !point;
    if (point) link.href = `https://www.google.com/maps?q=${point.lat},${point.lng}`;
  }
  const isOutsideRiyadh = (p) => p.lat < RIYADH.minLat || p.lat > RIYADH.maxLat || p.lng < RIYADH.minLng || p.lng > RIYADH.maxLng;

  async function useCurrentPlace() {
    if (!navigator.geolocation) { setStatus('المتصفح ده مش بيدعم تحديد المكان', 'err'); return; }
    const button = $('pickup-here');
    button.disabled = true;
    setStatus('بنحدد مكانك بأدق قراءة، ثواني…');
    try {
      const coords = await bestPosition();
      const point = { lat: +coords.latitude.toFixed(6), lng: +coords.longitude.toFixed(6) };
      const meters = Math.round(coords.accuracy);
      $('pickup-point').value = `${point.lat}, ${point.lng}`;
      showPoint(point);
      if (isOutsideRiyadh(point)) setStatus('المكان ده برّه الرياض. لو إنت في الرياض، جرب من جوالك أو الصق الإحداثيات.', 'err');
      else if (meters > WEAK_ACCURACY_M) setStatus(`القراءة مش دقيقة (غلط لحد ${meters} متر). افتح اللوحة من جوالك وجرب، أو الصق الإحداثيات.`, 'err');
      else setStatus(`اتحدد بدقة ${meters} متر. شوفه على الخريطة، وبعدها احفظ.`, 'ok');
    } catch (error) {
      setStatus(error.code === 1 ? 'المتصفح مانع الموقع. اسمح بيه من إعدادات الصفحة وجرب تاني.' : 'مقدرناش نحدد المكان. جرب من جوالك أو الصق الإحداثيات.', 'err');
    } finally {
      button.disabled = false;
    }
  }

  async function save(event) {
    event.preventDefault();
    const point = parsePoint($('pickup-point').value);
    if (!point) {
      setStatus('مش لاقي إحداثيات. لازم تبقى رقمين زي 24.713600, 46.675300', 'err');
      $('pickup-point').focus();
      return;
    }
    $('pickup-save').disabled = true;
    const { error } = await sb.from('pickup_point').upsert({
      id: true, ...point, details: $('pickup-details').value.trim(),
      before_accept: $('pickup-early').checked, updated_at: new Date().toISOString()
    });
    $('pickup-save').disabled = false;
    if (error) { console.error(error); toast('موقع الاستلام ما اتحفظش، جرب تاني', true); return; }
    $('pickup-point').value = `${point.lat}, ${point.lng}`;
    showPoint(point);
    setStatus('محفوظ، وبيظهر لعملاء الاستلام.', 'ok');
    toast('موقع الاستلام اتحفظ ✓');
    onChange(true);
  }

  async function load() {
    const { data, error } = await sb.from('pickup_point').select('*').maybeSingle();
    if (error) { console.error(error); return; }
    $('pickup-form').reset();
    $('pickup-point').value = data ? `${Number(data.lat)}, ${Number(data.lng)}` : '';
    $('pickup-details').value = data?.details ?? '';
    $('pickup-early').checked = Boolean(data?.before_accept);
    showPoint(data);
    setStatus(data ? 'محفوظ، وبيظهر لعملاء الاستلام.' : 'لسه ما اتحددش.', data ? 'ok' : '');
    onChange(Boolean(data));
  }

  $('pickup-here').addEventListener('click', useCurrentPlace);
  $('pickup-point').addEventListener('input', () => { showPoint(parsePoint($('pickup-point').value)); setStatus('لسه ما اتحفظش.'); });
  $('pickup-form').addEventListener('submit', save);

  return { load };
};
