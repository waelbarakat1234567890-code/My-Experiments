# AI ROOM Cloud Gateway

خادم وسيط مستقل لتطبيق AI ROOM / ABK. هذا المستودع منفصل عن مستودع تطبيق Android.

## الوظائف الحالية

- نقطة فحص عامة: `GET /health`.
- قائمة نموذج داخلية: `GET /v1/models` (تتطلب رمز التطبيق).
- واجهة محادثة متوافقة مبدئياً مع OpenAI: `POST /v1/chat/completions`.
- ترتيب المحاولة: Gemini ثم Groq ثم OpenRouter.
- يرجع الرد اسم المزود الفعلي، وما إذا استُخدم الانتقال الاحتياطي.
- يفرض سياسة مجانية مغلقة افتراضياً: لا يستدعي Gemini أو Groq إلا إذا كان النموذج ضمن قائمة مجانية صريحة مع تفعيل تأكيد الاستخدام المجاني فقط.
- يمنع OpenRouter ما لم ينته اسم النموذج حرفياً بـ `:free`؛ لا يوجد مسار OpenRouter مدفوع.
- يوفّر `GET /v1/providers/status` المحمي لعرض أهلية كل مزود دون كشف المفاتيح.
- إذا لم يكن أي مزود مؤهلاً مجانياً، يرجع 503 ولا يحاول أي مسار غير مؤهل.
- لا توجد مفاتيح سرية في ملفات المستودع.

## إعداد Cloudflare

أنشئ Worker من هذا المستودع/ارفع ملف `src/index.js` إلى Cloudflare Workers، ثم اضبط:

### Secrets (لا تضعها في GitHub أو APK)

- `ABK_PROXY_TOKEN`: رمز طويل وعشوائي خاص بتطبيقك.
- `GEMINI_API_KEY`
- `GROQ_API_KEY`
- `OPENROUTER_API_KEY`
- `GITHUB_TOKEN`: Fine-grained GitHub token scoped only to `ABK` and `My-Experiments`, with Contents read/write, Pull requests read/write, Checks read, Commit statuses read, Actions read/write, and Metadata read. Keep it as a Cloudflare Worker secret; never put it in Android or Git.

أضف الأسرار من إعدادات Worker في Cloudflare. لا ترسلها في المحادثات.

### Variables

- `GEMINI_MODEL`: اسم نموذج Gemini المتاح في حسابك.
- `GEMINI_FREE_MODEL_ALLOWLIST`: قائمة مفصولة بفواصل بمعرّفات نماذج Gemini المجانية المسموح بها؛ يجب أن تتضمن `GEMINI_MODEL` حرفياً.
- `GEMINI_FREE_TIER_ONLY`: اضبطها إلى `true` فقط بعد التحقق من إعدادات الحساب وإيقاف الفوترة/الدفع التلقائي لهذا الاستخدام.
- `GROQ_MODEL`: اسم نموذج Groq المتاح في حسابك.
- `GROQ_FREE_MODEL_ALLOWLIST`: قائمة مفصولة بفواصل بمعرّفات نماذج Groq المجانية المسموح بها؛ يجب أن تتضمن `GROQ_MODEL` حرفياً.
- `GROQ_FREE_TIER_ONLY`: اضبطها إلى `true` فقط بعد التحقق من إعدادات الحساب وإيقاف الفوترة/الدفع التلقائي لهذا الاستخدام.
- `OPENROUTER_MODEL`: اسم نموذج OpenRouter مجاني وينتهي حرفياً بـ `:free`.

**الإعداد الافتراضي آمن ومغلق:** إذا لم تُضبط قائمة النماذج المجانية أو لم يكن تأكيد `*_FREE_TIER_ONLY=true` موجوداً، فسيُرفض استدعاء المزود ولن يتم التحويل إلى نموذج آخر غير مؤهل. لا تضع نموذجاً مدفوعاً في قوائم السماح. يجب أيضاً تعطيل الفوترة وإعادة التعبئة التلقائية من لوحة كل مزود؛ الكود لا يستطيع قراءة إعدادات الفوترة الخاصة بحسابك أو إثباتها بنفسه.

## GitHub Workspace Execution (review-first)

The Worker exposes authenticated workspace endpoints:

- `GET /v1/github/tree?repo=<owner/repo>&ref=main`: lists allowlisted source files and blob SHAs for safe planning.
- \`GET /v1/github/file?repo=<owner/repo>&path=<repo-path>&ref=main\`: reads one allowlisted UTF-8 source file and returns its blob SHA and current main SHA.
- \`POST /v1/github/patch\`: applies exact, single-occurrence replacements to existing allowlisted files only, checks the base commit and each file SHA, creates a dedicated \`ai-room/<request-id>\` branch, commits the changes, and opens a pull request.
- \`GET /v1/github/pull-request?repo=<owner/repo>&number=<n>\`: returns pull request state and CI/check results.
- `POST /v1/github/workflow/dispatch`: dispatches only the allowlisted ABK build workflow on `main`, with explicit owner approval and a `publish_release` switch.
- `GET /v1/github/workflow-run?repo=<owner/repo>&run_id=<id>`: returns run/job/step status, artifact names, and verified job outputs.
- `GET /v1/github/workflow-runs?repo=<owner/repo>&since=<ISO timestamp>`: finds a recently dispatched build run.

Safety rules:
- Only the two named repositories and the hard-coded path allowlist are accepted.
- New files, deletes, arbitrary branches, direct writes to \`main\`, and automatic merges are not supported.
- Every patch must include an approved-path list, exact old/new snippets, and expected file blob SHA.
- Ambiguous or stale patches are rejected; no fuzzy replacement is performed.
- The GitHub token remains in the Worker secret and is never returned to the app.
- Pull requests are not merged automatically; owner review/merge remains the final authorization boundary.

Set \`GITHUB_TOKEN\` in Cloudflare Worker Secrets before using these routes. If it is missing, the endpoints fail closed with HTTP 503.

## الربط من التطبيق


- Base URL: عنوان HTTPS الذي يعطيه Cloudflare بعد النشر.
- المسار: `/v1/chat/completions`.
- فحص أهلية المزودين: `GET /v1/providers/status` (بنفس رمز التطبيق).
- Model: `abk-auto`.
- Header: `Authorization: Bearer <ABK_PROXY_TOKEN>`.
- أرسل `messages` بصيغة محادثات OpenAI.

**مهم:** هذا الإصدار لا يدعم البث الحي (streaming) أو استدعاء الأدوات (tool calling) أو الصور/الصوت. يدعم محادثات النص فقط. لا تعتبر الخدمة جاهزة للاستخدام الفعلي قبل نشرها وإضافة الأسرار واختبارها من جهاز التطبيق.

## سياسة الخصوصية والأمان

- لا تسجل مفاتيح المزودين في الردود.
- لا تضع أسراراً في هذا المستودع.
- رمز التطبيق يجب أن يكون سرياً ويُرسل عبر HTTPS.
- CORS مفتوح حالياً لتسهيل الاختبار؛ الحماية الفعلية تعتمد على رمز التطبيق. يفضّل تقييد المصادر لاحقاً عند تثبيت نطاق التطبيق.
