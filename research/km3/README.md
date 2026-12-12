# KM3 V3 tarihsel araştırma (yalnızca yerel)

Bu klasör yalnızca araştırma içindir. Netlify'a yayınlanmaz: site `public/`, fonksiyonlar `netlify/functions/` klasöründen gelir. Burada fonksiyon, zamanlanmış görev ya da uç nokta yoktur. Bu kod emir göndermez, borsa anahtarı okumaz, veritabanına veya Blobs'a yazmaz, Telegram'a mesaj göndermez. Canlı motor, Aday V1 gölge motoru ve Telegram kodu değiştirilmez. Canlı motorun saf fonksiyonları (`public/js/engine.js`, `futures.js`, `signal-quality.js`) yalnızca okunur ve olduğu gibi çağrılır.

## Çalıştırma

```bash
node research/km3/run.mjs            # tüm çalışma; sonuçlar results/ klasörüne yazılır
node research/km3/fetch-minutes.mjs  # run.mjs eksik 1m saat bildirirse (çıkış kodu 3)
node --test tests/km3-research.test.mjs
```

## Dosyalar

| Dosya | Görev |
|---|---|
| `spec.mjs` | Dondurulmuş kurallar. Her kuralın kaynağı LIVE, USER veya ASSUMPTION olarak etiketlidir. Kural özeti (hash) burada tutulur. |
| `data.mjs` | Dondurulmuş 1h veri (sha256 kontrollü) ve önbellekteki 1m mumlar. Ağ erişimi yok. |
| `daily-trend.mjs` | Yalnızca kapanmış UTC günlerinden BTC 7 günlük trend (T1, T2, T3). |
| `signals.mjs` | Canlı `evaluateFutures()` ve `assessSignal()` ile sinyal adayları. |
| `simulate.mjs` | A/B (canlı çıkışlar, canlı `trackFutures()`) ve C (%2,5 TP/SL) simülasyonu. |
| `metrics.mjs` | Metrikler, düşüş, blok bootstrap, Holm düzeltmesi. |
| `fetch-minutes.mjs` | Belirsiz saatler için Binance USDⓈ-M 1m mumları. Yalnızca izin listesindeki GET istekleri. |
| `report.mjs` | `results/REPORT.md` dosyasını üretir. |
| `data/minutes.json.gz` | Çekilen 1m mumlar (602 saat). |
| `data/live-1h-2026-12-12.json` | Canlı 1h kayıtlarının salt okunur kopyası (karşılaştırma için). |
| `results/` | `summary.json`, `trades-key.json.gz`, `REPORT.md`. |
