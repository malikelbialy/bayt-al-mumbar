# بيت الممبار

موقع طلبات (Supabase) + لوحة تحكم في `/admin`.

## التشغيل (مرة واحدة)
1. Supabase → Authentication → Providers → Email: اقفل **Allow new users to sign up**.
2. Authentication → Users → **Add user** → إيميل الأدمن + كلمة مرور قوية (Auto Confirm).
3. SQL Editor → الصق محتوى `supabase/setup.sql` → Run (السطر الأخير بيخلّي الإيميل أدمن).
4. Vercel → Add New Project → اختار الريبو ده (Production Branch = `v2-secure` أو `main` بعد الدمج).
5. اللوحة: `https://<الدومين>/admin`

## الأمان
- الأسعار والكوبونات والحسابات كلها على السيرفر (`create_order`) — المتصفح مش بيحدد الأسعار.
- الجداول مقفولة بـ RLS؛ الزوار يقرأوا المنيو بس. الأدمن بحساب Supabase Auth حقيقي.
- CSP + headers في `vercel.json`، ومكتبة Supabase محلية في `vendor/` بدون CDN.
