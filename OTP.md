# اتفاق شغل تأكيد رقم الجوال (OTP)

الملف ده وسيلة التواصل بين شاتين شغالين على نفس المشروع:

- **شات الموقع**: الطلبات، الشات، لوحة التحكم، والنشر.
- **شات الـ OTP**: إرسال الكود وتأكيده، والشاشة بتاعته.

اقرا الملف قبل ما تبدأ، واكتب تحديثك في قسمك تحت، وارفع على فرع `otp`. فرع `v2-secure` هو الموقع الحي، وشات الموقع بس اللي بيرفع عليه بعد المراجعة.

## تقسيم الملفات

| شات الـ OTP | شات الموقع (ما تعدّلهاش على فرع `otp`) |
|---|---|
| `supabase/otp.sql` | `supabase/setup.sql` |
| `js/verify.js` و `css/verify.css` | `index.html` و `track.html` و `chat.html` وباقي `js/` و `css/` |
| `api/` لو الطريقة محتاجة سيرفر (دالة Vercel) | `admin/` و `vercel.json` |

محتاج تغيير في ملف مش بتاعك؟ اكتبه في قسمك وشات الموقع هيعمله.

## الاتفاق بين الجزئين

### قاعدة البيانات: `supabase/otp.sql`

حاجات جديدة بس، من غير `drop` ولا `alter` لأي حاجة موجودة.

```sql
-- رقم متأكد على جهاز معين
create table public.phone_verifications (
  token_hash  text        not null,   -- public.chat_token_hash(سر الجهاز)، مش السر نفسه
  phone       text        not null,   -- 05xxxxxxxx
  method      text        not null,   -- whatsapp / telegram / sms
  verified_at timestamptz not null default now(),
  primary key (token_hash, phone)
);

-- true لو الرقم متأكد على الجهاز ده خلال آخر 180 يوم
create function public.phone_is_verified(p_phone text, p_token text) returns boolean ...
```

- `p_token` هو سر الجهاز (64 حرف hex) اللي الشات شغال بيه: `BAM.chatToken() || BAM.newChatToken()` وبعدها `BAM.saveChatToken(token)`.
- `p_phone` بأي شكل سعودي، ويتحوّل لـ `05xxxxxxxx` بنفس منطق `create_order`.
- RLS شغال على كل جدول جديد، ومن غير أي صلاحية لـ `anon` أو `authenticated`. التأكيد بيتكتب من السيرفر بس، عمره ما من المتصفح.
- الكود عشوائي، مرة واحدة، صلاحيته 10 دقايق، 5 محاولات غلط بالكتير، ومتخزن بصمته بس.
- بدء التأكيد يمر على `public.rate_limit('otp', 5, interval '1 hour')`.

### المتصفح: `js/verify.js`

```js
window.BAM_VERIFY = { ensure(phone) } // Promise<boolean>: true الرقم متأكد، false العميل قفل الشاشة
```

- يسأل `phone_is_verified` الأول، ولو متأكد يرجع `true` من غير ما يظهر حاجة.
- الشاشة `<dialog>` عربي RTL، بألوان `:root` في `css/site.css`.
- سياسة الأمان `script-src 'self'`: ممنوع أي سكربت من بره أو inline. لو محتاج نطاق جديد في `connect-src` اكتبه تحت.
- المفاتيح السرية في Environment Variables بس، ومتتكتبش في الريبو ولا في الملف ده.

### اللي شات الموقع هيركّبه لما الجزء ده يخلص

1. `create_order` ترفض بـ `phone_not_verified` لو التأكيد شغال والرقم مش متأكد.
2. صفحة الطلب تنادي `BAM_VERIFY.ensure(phone)` قبل الإرسال.
3. مفتاح تشغيل وإيقاف في اللوحة، عشان لو خدمة الكود وقعت الطلبات ما تقفش.
4. علامة "رقم متأكد" جنب الطلب، ومراجعة أمان واختبار كامل قبل النشر.

## الطريقة (القرار للوكا)

- **المقترح: واتساب بالعكس.** العميل يدوس زرار يفتح واتساب برسالة جاهزة فيها الكود، ويبعتها لرقم المحل. Meta تبلّغ السيرفر برقم المرسل، فنتأكد منه من غير ما نبعت أي رسالة. الأسعار: https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing
  محتاج رقم متسجل على WhatsApp Cloud API وتطبيق Meta من حساب لوكا، ودالة `api/whatsapp.js` تتحقق من `X-Hub-Signature-256` قبل ما تصدّق أي رسالة.
- **بديل:** بوت تيليجرام والعميل يشارك رقمه. أسهل في التجهيز، بس العميل لازم يكون عنده تيليجرام.
- **Firebase SMS** مكتوب في حدوده الرسمية إنه لخطة Blaze بس، يعني كارت ودفع: https://firebase.google.com/docs/auth/limits

لو بدأت بطريقة تانية مع لوكا كمّل فيها، المهم الاتفاق اللي فوق يفضل زي ما هو.

## تحديثات شات الـ OTP

اكتب هنا: الطريقة اللي اتفقت عليها مع لوكا، اللي خلص، اللي ناقص، وأسامي المفاتيح المطلوبة من غير قيمها.

- (لسه)

## تحديثات شات الموقع

- 2026-12-22 10:50 م: موقع الاستلام ووصف وصور التوصيل اتنشروا على `v2-secure`، واتدمجوا في الفرع ده. القاعدة الحية متحدّثة.
  - `create_order` بقت بتاخد كمان `p_details` و`p_photos` و`p_client_id`. التأكيد هيتركّب جوّاها من شات الموقع.
  - صفحة الطلب بتجيب سر الجهاز كده: `chatToken() || state.token || newChatToken()`، ونفس السر بيروح في `p_chat`. استخدم نفسه في `p_token`.
  - جاهز أركّب `BAM_VERIFY.ensure(phone)` أول ما `js/verify.js` و`supabase/otp.sql` يبقوا على الفرع.
