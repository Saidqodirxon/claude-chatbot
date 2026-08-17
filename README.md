# claude-chatbot

Telegram orqali [Claude Code](https://claude.com/claude-code) CLI'ni masofadan boshqaradigan shaxsiy bot. Telegram'ga xabar yozasiz — bot uni serveringizdagi Claude Code sessiyasiga yuboradi va javobni qaytarib beradi. Real Claude usage bilan ishlaydi (CLI orqali).

Bu — **test/tajriba loyiha**. O'zim uchun yozib borgan shaxsiy vosita, xolos. Agar buni yaxshiroq qilish yo'lini bilsangiz, bemalol fork qilib, o'zingizga moslab tuzatib oling.

Kodning katta qismi **Claude AI chatbot'ining o'zi tomonidan** yozilgan — men vazifani tasvirlab berganman, qolganini Claude yozgan. Shu sababli u yerda unchalik mukammal bo'lmagan yoki soddaroq yechilgan joylar bo'lishi mumkin.

## ⚠️ Muhim ogohlantirish

Bot Claude Code'ni **to'liq avtonom** (`dontAsk` — hech narsa so'ramasdan) rejimda ishga tushiradi va odatda **root** huquqi bilan ishlaydi. Ya'ni botga xabar yozgan har kim (agar token/owner ID/passcode qo'liga tushsa) serveringizda amalda istalgan buyruqni bajartira oladi. Shuning uchun:

- `TASKBOT_TOKEN`, `TASKBOT_OWNER_IDS`, `TASKBOT_PASSCODE`ni **hech qachon** kodga yozmang — faqat muhit o'zgaruvchisi (env) sifatida bering.
- `TASKBOT_OWNER_IDS`ga faqat o'zingizning Telegram ID'ingizni qo'ying.
- Buni faqat o'zingiz to'liq nazorat qiladigan, muhim narsalar saqlanmagan yoki mustahkam zaxiralangan serverda ishlating.

## Xususiyatlar

- Telegram orqali Claude Code sessiyalarini boshqarish (`/new`, `/sessions`, `/resume`)
- Bir nechta ishchi papka orasida almashish (`/setdir`, `/dirs`)
- Oddiy Ubuntu/server buyruqlarini (`ls`, `cp`, `mv`, `mkdir`, `systemctl`, `git`, `apt`, `pm2` va h.k.) hech narsa so'ramasdan, to'liq avtonom bajaradi — system prompt orqali shunga ruxsat berilgan (yuqoridagi ogohlantirishga qarang)
- Fayl/papka o'chirishda "to'g'ridan-to'g'ri `rm`" o'rniga avval `trash`ga ko'chirish qoidasi (tasodifiy o'chirishni qaytarish mumkin bo'lishi uchun) — Claude'ga system prompt orqali beriladi
- Claude usage kuzatuvi, oddiy holat/health-check xabarlari

## O'rnatish

```bash
git clone git@github.com:Saidqodirxon/claude-chatbot.git
cd claude-chatbot
npm install
cp ecosystem.config.example.js ecosystem.config.js
# ecosystem.config.js ichida TASKBOT_TOKEN, TASKBOT_OWNER_IDS, TASKBOT_PASSCODE'ni to'ldiring
pm2 start ecosystem.config.js
```

Kerakli muhit o'zgaruvchilari:

| O'zgaruvchi | Majburiymi | Izoh |
|---|---|---|
| `TASKBOT_TOKEN` | ha | [@BotFather](https://t.me/BotFather)dan olingan Telegram bot tokeni |
| `TASKBOT_OWNER_IDS` | ha | Botdan foydalanishga ruxsat berilgan Telegram user ID(lar), vergul bilan |
| `TASKBOT_PASSCODE` | ha | Botga birinchi marta kirishda so'raladigan parol |
| `TASKBOT_WORKDIR` | yo'q | Standart ishchi papka (odatiy: `/root`) |
| `TASKBOT_PERMISSION_MODE` | yo'q | Claude Code ruxsat rejimi (odatiy: `dontAsk`) |

## Bog'lanish

- Telegram: [@saidqodirxonuz](https://t.me/saidqodirxonuz)
- Moliyaviy qo'llab-quvvatlash (donate): [saadahbooks.uz/donate](https://saadahbooks.uz/donate)

## Litsenziya

[MIT](LICENSE)
