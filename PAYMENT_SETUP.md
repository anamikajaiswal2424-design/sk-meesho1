# Payment Setup (Jackie Jacket wala flow)

Cashfree hata diya gaya hai. Ab payment aise chalega:

1. Customer payment page par **PhonePe / Paytm / Scan QR** choose karke Pay dabata hai.
2. Server cart ka amount khud calculate karke ek unique **5-digit note** banata hai.
3. Customer payment app me payment karta hai, note auto chala jata hai.
4. Paytm listener payment ko MongoDB `paytm_db.transactions` me save karta hai.
5. Website har 2 second me check karti hai — **SUCCESS + wahi note + exact amount**
   mila to order paid confirm, success page, aur server se **Meta Purchase**
   automatic fire (customer ke done page par aane ka wait nahi).

## Vercel me Environment Variables dalo

Vercel > Project > Settings > Environment Variables:

| Variable | Value |
|---|---|
| `PAYMENT_ENABLED` | `true` |
| `MONGODB_URI` | Usi MongoDB ka URI jisme Paytm listener likhta hai, database `paytm_db` |
| `PAYTM_UPI_ID` | Jis UPI ID par paisa aana hai |
| `PAYTM_MERCHANT_NAME` | Payment app me dikhne wala naam |
| `PHONEPE_MERCHANT_NAME` | PhonePe me dikhne wala naam |
| `META_PIXEL_ID` | Pixel ID (khali chhoda to site wala pixel use hoga) |
| `META_CAPI_ACCESS_TOKEN` | Events Manager > Settings > Conversions API > Generate access token |
| `CRON_SECRET` | Koi lamba random text (cron protection ke liye) |
| `PUBLIC_BASE_URL` | Site ka address, jaise `https://your-domain.vercel.app` |

Variables dalne ke baad **Redeploy** karo.

## Cron (automatic Meta Purchase backup)

`vercel.json` me har minute wala cron laga hai (`/api/report-purchases`).
Vercel `CRON_SECRET` khud bhejta hai. Note: Vercel Hobby plan par cron
din me sirf 1 baar chalta hai — tab bhi payment verify hote hi Purchase
turant jata hai, cron sirf backup hai jab customer page band kar de.

## Test

1. Pehle chhota amount ka real payment karke dekho.
2. Paytm listener chalu rakho, wahi `paytm_db` hona chahiye.
3. Payment ke baad success page aana chahiye aur Meta Events Manager me
   Purchase dikhna chahiye (event_id = 5-digit note).

## Dhyan do

- Direct shop QR payment (bina website order ke) Meta Purchase nahi banega.
- Ek 5-digit note sirf ek order ke liye hai, dobara use nahi hota.
- Token/URI chat me mat bhejo, seedha Vercel me dalo.
