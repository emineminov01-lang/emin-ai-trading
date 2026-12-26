# EMIN AI TRADING — Sonraki araştırma protokolü (4h + günlük trend)

**Durum:** Yalnızca araştırma planı. Henüz backtest sonucu değildir; canlıya alınacak strateji değildir.

## Neden bu araştırma?

Önceki KM3 V3 bağımsız testinde mevcut 1h motoru 950 işlemde +18.2R, BTC 7 günlük trend filtresi 824 işlemde +25.9R üretti. Ancak iki kat maliyet testleri sırasıyla -36.0R ve -21.4R; %95 güven aralıkları sıfırı içeriyor. Coin dağılımı da eşit değil: mevcut 1h testinde BTC -4.3R, ETH -2.3R, XRP +16.0R, SOL +8.8R. Bu nedenle hiçbir varyant kanıtlanmış değil.

R15 bağımsız testinde 15m varyantlarının hiçbiri karar ölçütlerini geçmedi. 15m araştırması canlı işlem için aday üretmemeli.

## Araştırma soruları

1. Mevcut 1h giriş/çıkış motoruna, yalnızca tamamlanmış 4h mumlardan türetilen yön filtresi eklemek sonuçları iyileştiriyor mu?
2. Aynı motora yalnızca tamamlanmış UTC günlük BTC trendi eklemek fayda sağlıyor mu?
3. 4h trend + günlük BTC trend birlikte kullanıldığında, tek tek filtrelerden daha iyi ve maliyetlere dayanıklı sonuç veriyor mu?
4. Etki BTC, ETH, XRP ve SOL'da ayrı ayrı tekrarlanıyor mu; sonuç tek bir coine mi dayanıyor?

## Önceden sabitlenecek varyantlar

- **A:** KM3 V3 mevcut 1h motoru; değişmemiş kontrol.
- **D4-T1:** Son tamamlanmış 4h kapanış, 7 tamamlanmış 4h mum önceki kapanıştan yüksekse UP, düşükse DOWN.
- **D4-T2:** Son tamamlanmış 4h kapanış, son 6 tamamlanmış 4h kapanışın SMA'sından yüksekse UP, düşükse DOWN.
- **D1-T1:** KM3 V3'teki BTC 7 günlük T1 filtresi; yalnızca tamamlanmış UTC günleri.
- **D4-T1 + D1-T1:** İki filtre de aynı yönde izin veriyorsa giriş.
- **D4-T2 + D1-T1:** Alternatif 4h tanımıyla aynı birleşik test.

4h ve günlük mumlar sadece kapanış zamanından sonra kullanılmalı. Eksik 4h saatleri olan bloklardan 4h mum oluşturulmamalı. Sinyal mumunun kapanışında henüz kapanmamış üst-zaman dilimi mumları kesinlikle kullanılmamalı.

## Veri ve test tasarımı

- Piyasalar: BTCUSDT, ETHUSDT, XRPUSDT, SOLUSDT (Binance USDⓈ-M public market data).
- Ana giriş/çıkış: KM3 V3 A ile birebir aynı 1h sinyal, stop, TP, süre, ters sinyal ve pozisyon kuralları.
- Üst zaman dilimi filtreleri giriş/çıkış motorunu değiştirmeyecek; yalnızca yeni pozisyon açılmasını engelleyecek.
- Dönemler KM3 ile aynı tutulmalı: eğitim 2021-02-11–2024-06-30; bağımsız test 2024-07-01–2026-12-11. Yeni veri eklenirse yeni bir ileri dönem ayrıca raporlanmalı; eski test dönemine göre parametre seçilmemeli.
- Komisyon: işlem başına taraf başına %0,05; kayma taraf başına %0,02; gerçek fonlama olayları dahil.
- Belirsiz 1h mum yolları 1m veriyle çözülecek; ayrıca CONS (önce stop) sonucu raporlanacak.
- Normal maliyet ve 2x maliyet stres testi ayrı raporlanacak.
- Sinyal sayısı, kapalı işlem sayısı, kazanma oranı, ortalama net R, toplam net R, PF, maksimum düşüş, maliyet/fonlama dökümü ve coin bazlı sonuçlar verilecek.

## Karar kapısı

Bir varyant ancak aşağıdakilerin tamamını geçerse sonraki aşamaya aday olabilir:

1. Bağımsız testte toplam en az 200 kapanmış işlem.
2. A'ya karşı aylık getiri farkının %95 blok-bootstrap güven aralığı alt sınırı sıfırın üzerinde ve Holm düzeltmeli p < 0,05.
3. 2x komisyon + kayma + gerçek fonlama sonrası net sonuç pozitif.
4. Maksimum düşüş A'dan kötü değil.
5. En az 3 coin hem eğitim hem bağımsız test döneminde pozitif.
6. M1 ve CONS sonuçlarının ikisi de pozitif.
7. Hiçbir parametre bağımsız test dönemine bakılarak seçilmemiş.

Bir şart bile başarısızsa sonuç **kanıtlanamadı** olarak kalır ve gerçek para/paper sinyali için onaylanmaz.

## Uygulama sınırları

- Bu araştırma `research/` altında yerel Node.js komut satırı çalışması olarak kalacak.
- Netlify `public/`, `netlify/functions/`, canlı motor, shadow runner, Telegram, veritabanı ve Blobs değiştirilmeyecek.
- Borsa API anahtarı, özel endpoint, emir, otomatik işlem veya para çekme kullanılmayacak.
- Araştırma veri dosyaları, kaynak URL'leri, çekim zamanı, SHA-256 ve kullanılan kod/spec hash'i rapora yazılacak.
- Veri eksikse veya 1m belirsizlik verisi bulunmuyorsa çalışma fail-closed duracak; eksik veriyle sessizce sonuç üretilmeyecek.

## Mevcut durum

Bu dosya araştırma kapsamını ve karar ölçütlerini sabitler. Henüz 4h veri seti indirilmedi, simülasyon kodu yazılmadı ve bu varyantlara ait performans sonucu hesaplanmadı.
