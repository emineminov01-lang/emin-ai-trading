# EMIN AI TRADING — Kişisel Veri Saklama ve İmha Politikası (KVKK / GDPR)

| Alan | Değer |
| --- | --- |
| Belge durumu | **TASLAK — hukuki inceleme ve onay bekliyor** |
| Hazırlanma tarihi | 18.12.2026 |
| İncelenen kod | `main` dalı, commit `ca581c9` (PR #33 birleştirmesi) |
| Kapsam | Netlify üzerinde çalışan web paneli, Netlify Functions, Netlify Blobs, Netlify Database (shadow tabloları), Netlify Identity, Telegram botu |
| Dayanak mevzuat | 6698 sayılı KVKK; Kişisel Verilerin Silinmesi, Yok Edilmesi veya Anonim Hale Getirilmesi Hakkında Yönetmelik; (AB) 2016/679 GDPR |

> **Önemli not:** Bu belge bir hukuki görüş değildir. Kodun bugün gerçekte ne yaptığını tespit eder ve bir saklama/imha politikası taslağı önerir. Bölüm 7'deki konular yürürlüğe girmeden önce bir hukukçu tarafından incelenmelidir.

---

## 1. Amaç ve kapsam

Bu politika, EMIN AI TRADING uygulamasının işlediği kişisel verilerin:

- hangi amaçla ve nerede saklandığını,
- ne kadar süre saklanması gerektiğini,
- sürenin sonunda nasıl silineceğini, yok edileceğini veya anonim hale getirileceğini

tanımlar. Uygulama bir **analiz ve bildirim platformudur**: borsaya emir göndermez, para çekmez, ödeme almaz. Kodda `TRADING_ENABLED = false` ve `WITHDRAWALS_ENABLED = false` (`netlify/lib/bitvavo.mts`), `PAYMENTS_ENABLED = false` (`netlify/lib/membership.mts`) sabit olarak tanımlıdır. Bu belge bu değerleri değiştirmez.

### 1.1 Önceki GDPR raporu hakkında

Talepte "daha önce hazırlanan GDPR raporu" kullanılması istenmiştir. Bu rapor `main` dalında, depo geçmişinde (commit mesajları) veya bu çalışmanın erişebildiği başka bir kaynakta **bulunamamıştır**. Bu nedenle aşağıdaki bulgular doğrudan `ca581c9` kodundan çıkarılmıştır. Önceki rapor mevcutsa, bu belgeyle karşılaştırılmalı ve farklılıklar Bölüm 9'daki onay sürecinde giderilmelidir.

## 2. Tanımlar

- **Kişisel veri:** Kimliği belirli veya belirlenebilir gerçek kişiye ilişkin her bilgi (e-posta adresi, Identity kullanıcı kimliği, Telegram sohbet kimliği gibi takma adlı tanımlayıcılar dahil).
- **Silme:** Verinin ilgili kullanıcılar için erişilemez ve tekrar kullanılamaz hale getirilmesi (Blobs anahtarının veya veritabanı satırının silinmesi).
- **Yok etme:** Verinin hiç kimse tarafından erişilemez, geri getirilemez ve tekrar kullanılamaz hale getirilmesi (yedek kopyalar dahil).
- **Anonim hale getirme:** Verinin başka verilerle eşleştirilse dahi kişiyle ilişkilendirilemez hale getirilmesi.
- **Periyodik imha:** Saklama süresi dolan verilerin, politikada belirtilen aralıklarla resen silinmesi.

## 3. Veri envanteri (kodla doğrulanmış)

Aşağıdaki tablo, kodun yazdığı tüm kalıcı verileri listeler. "Kişisel veri" sütunu, verinin bir gerçek kişiyle ilişkilendirilip ilişkilendirilemeyeceğini gösterir.

### 3.1 Kişisel veri içeren kayıtlar

| # | Veri | Konum | İçerik | Amaç | Kaynak kod |
| --- | --- | --- | --- | --- | --- |
| K1 | Üye hesabı | Netlify Identity | E-posta, parola özeti (Netlify tarafında), kullanıcı kimliği, roller/paket (`app_metadata.roles`), oluşturulma ve onay zamanı | Panele giriş, paket (FREE/PRO/PREMIUM) yönetimi | `netlify/lib/auth.mts`, `netlify/lib/membership.mts`, `public/js/auth.js` |
| K2 | Günlük AI kullanım sayacı | Blobs `emin-ai-trading` → `usage/YYYY-MM-DD/<userId>` | `{ ai: n }` (kullanıcı kimliği anahtarın içinde) | Paket başına günlük AI limiti | `netlify/lib/membership.mts` |
| K3 | Küresel hız sınırı sayacı | Blobs → `ratelimit/post-<userId>/<pencereBaşlangıcı>` | `{ n }` (kullanıcı kimliği anahtarın içinde) | Kötüye kullanımı önleme | `netlify/lib/auth.mts`, `netlify/lib/store.mts` |
| K4 | Telegram abonesi | Blobs → `telegram/chats/<chatId>` | Sohbet kimliği, sohbet türü, bildirim tercihleri, abonelik zamanı | Sinyal bildirimleri | `netlify/lib/telegram-bot.mts`, `netlify/lib/telegram-format.mts` |
| K5 | Gönderilen Telegram mesajları | Blobs → `telegram/messages` | Sinyal kimliği başına: sohbet kimliği → mesaj kimliği, teslim edilemeyen sohbetler ve nedeni | Aynı mesajı düzenleme (TP/stop güncellemesi), çift gönderimi önleme | `netlify/lib/telegram-bot.mts` |
| K6 | Telegram bekleme süresi haritası | Blobs → `telegram/state` içindeki `whaleCooldown` | `"<chatId>:<coin>"` → son bildirim zamanı | Balina bildirimlerinde spam önleme | `netlify/lib/whale-alerts.mts` |
| K7 | Oturum çerezleri | Ziyaretçinin tarayıcısı | `nf_jwt`, `nf_refresh` (Identity erişim ve yenileme belirteci) | Oturum | `public/js/auth.js`, `public/shadow.html` |
| K8 | Yapılandırmadaki kişisel tanımlayıcılar | Netlify ortam değişkenleri | `PANEL_ALLOWED_EMAILS` (e-posta listesi), `TELEGRAM_CHAT_ID`, `TELEGRAM_ALLOWED_CHAT_IDS` | Erişim yetkisi | `netlify/lib/auth.mts`, `netlify/lib/telegram-bot.mts` |
| K9 | Fonksiyon günlükleri | Netlify Functions günlükleri (platform) | `console.error` çıktıları; kod e-posta, IP veya sohbet kimliği yazdırmaz, ancak dış servislerden gelen hata metinleri serbest metindir | Hata ayıklama | Tüm `netlify/functions/*` |
| K10 | Hata günlüğü | Blobs → `logs/errors/YYYY-MM-DD` | `{ at, component, message }`, günde en fazla 300 kayıt, gizli anahtarlar maskelenir (`redactText`) | İzleme | `netlify/lib/health.mts` |

### 3.2 Kişisel veri içermeyen kayıtlar (kapsam dışı, bilgi amaçlı)

| Veri | Konum | Not |
| --- | --- | --- |
| Balina emirleri (`whales/YYYY-MM-DD`) | Blobs `emin-ai-trading` | Binance'in herkese açık, anonim toplu işlem verisi (aggTrade kimliği, fiyat, miktar). Gerçek kişiyle ilişkilendirilmez. |
| Balina yedekleri (`whales/YYYY-MM-DD`) | Blobs `emin-ai-trading-backup` | Aynı anonim piyasa verisi; ayrı depo. |
| Eski yedek kopyalar (`backup/whales/...`) | Blobs `emin-ai-trading` | İlk sürümden kalan, yalnızca okunan kopyalar. |
| Spot / vadeli / grafik-AI sinyalleri ve arşivleri (`signals`, `signals/archive/YYYY-MM`, `futures/signals`, `futures/archive/YYYY-MM`, `chart-ai/...`) | Blobs | Piyasa analizi sonuçları. |
| Vision AI geçmişi (`chart-ai/vision-history/SYM-TF/YYYY-MM`) | Blobs | Grafik görüntüsü analiz sonuçları. Gemini'ye yalnızca piyasa grafiği/verisi gönderilir, kullanıcı verisi gönderilmez. |
| AI yorumu (`commentary/latest`), günlük sayaçlar (`commentary-count/DAY`, `chart-ai/vision-count/DAY`), çalışma ölçümleri (`metrics/DAY`) | Blobs | Kullanıcıya bağlı değil. |
| Bitvavo bağlantı testi (`bitvavo/check`) | Blobs | Kod yorumuna göre tutar ve kimlik bilgisi içermez. |
| Telegram bot/panel durumu (`telegram/bot`, `telegram/panel-send`, `telegram/state` içindeki `sentFutures`, `sentWhales`, `pendingNew`, `pendingEdits`) | Blobs | Sinyal kimlikleri ve zaman damgaları. |
| Shadow (gölge) motor tabloları (`shadow_strategy`, `shadow_cursor`, `shadow_signals`, `shadow_trades`, `shadow_funding`, `shadow_runs`, `shadow_be1_trades`) | Netlify Database | Yalnızca strateji ve piyasa verisi; kullanıcı veya kişi sütunu yoktur. |
| Araştırma verileri (`research/km3/...`) ve test fikstürleri (`tests/fixtures/...`) | Git deposu | Piyasa mum verisi. |
| Tarayıcı tercihleri | `localStorage["emin.lang"]`, `sessionStorage["emin.rest"]` | Dil tercihi ve seçilen Binance API sunucusu; tanımlayıcı içermez. |

## 4. Saklama süreleri: mevcut kod ile karşılaştırma

"Mevcut kod davranışı" sütunu `ca581c9` kodunun **bugün gerçekte yaptığı** şeydir. "Önerilen süre" sütunu bir öneridir ve Bölüm 7'deki hukuki incelemeden sonra kesinleşmelidir.

| # | Veri | Koddaki tanım | Mevcut kod davranışı | Otomatik silme | Önerilen süre (taslak) |
| --- | --- | --- | --- | --- | --- |
| K1 | Identity üye hesabı | Tanım yok | Hesap, yönetici Netlify arayüzünden silene kadar kalır. Uygulamada hesap silme veya veri dışa aktarma uç noktası yoktur. Onaylanmamış kayıtlar da kalır (kayıt açık, e-posta onayı zorunlu). | **Hayır** | Üyelik süresince; hesap kapatma talebinden sonra en geç 30 gün içinde silme. Onaylanmamış kayıtlar: 30 gün. |
| K2 | `usage/DAY/<userId>` | Tanım yok | Her gün her aktif kullanıcı için yeni bir kayıt oluşur; hiçbir kod silmez. Identity hesabı silinse bile kalır. | **Hayır** | 90 gün (limit hesabı için yalnızca o günün kaydı gerekir). |
| K3 | `ratelimit/post-<userId>/...` | Günlük temizlik (`cleanupCounters`) | Toplayıcı günde bir kez, 24 saatten eski pencereleri siler. | **Evet** (≈24–48 saat) | Mevcut davranış yeterli. |
| K4 | `telegram/chats/<chatId>` | `MAX_SUBSCRIBERS = 500` (adet sınırı, süre değil) | `/stop` komutunda silinir (sahip sohbeti hariç: sahip için kayıt silinmez, bildirimler kapatılır). Telegram sohbetin artık ulaşılamaz olduğunu bildirirse (`gone`) silinir. Sohbet `TELEGRAM_ALLOWED_CHAT_IDS` listesinden çıkarılırsa bildirim almaz ama **kaydı kalır**. Hiç etkileşim olmayan aboneler için süre sınırı yoktur. | **Kısmen** (yalnızca `/stop` ve `gone`) | Abonelik süresince; yetki listesinden çıkarılan sohbetler için 30 gün; 12 ay etkileşimsiz aboneler için silme. |
| K5 | `telegram/messages` | Kapanıştan 7 gün / oluşturmadan 10 gün | Telegram gönderim adımı, kapanmış sinyaller için 7 günden, tüm sinyaller için 10 günden eski girişleri siler. | **Evet** (7–10 gün) | Mevcut davranış yeterli. |
| K6 | `whaleCooldown` | Bekleme süresi (varsayılan 60 dk; bastırılmış sayım varsa ×24) | `pruneCooldowns` her çalışmada eski girişleri siler. Telegram balina bildirimleri şu an kapalıdır. | **Evet** (≈1–24 saat) | Mevcut davranış yeterli. |
| K7 | `nf_jwt`, `nf_refresh` çerezleri | `Expires` yok (oturum çerezi) | Tarayıcı kapanınca veya çıkışta (`/api/auth/logout`) silinir. Belirteçlerin geçerlilik süresi Netlify Identity tarafından belirlenir. | **Evet** (tarayıcı tarafı) | Mevcut davranış yeterli; çerez bilgilendirmesinde açıklanmalı. |
| K8 | Ortam değişkenlerindeki e-posta / sohbet kimlikleri | Tanım yok | Elle değiştirilene kadar kalır. | **Hayır** | Erişim yetkisi sona erdiğinde elle kaldırma; 6 aylık periyodik gözden geçirme. |
| K9 | Netlify fonksiyon günlükleri | Kodda yok | Saklama süresi Netlify planına bağlıdır, kod tarafından kontrol edilmez. | Platforma bağlı | Platform süresi kabul edilebilir; süre belgelenmeli (Bölüm 7). |
| K10 | `logs/errors/DAY` | Günlük 300 kayıt sınırı (adet, süre değil) | Her gün yeni bir kayıt oluşur; hiçbir kod silmez. | **Hayır** | 90 gün. |

### 4.1 Kişisel veri içermeyen kayıtlar için not

Koddaki tek süre tabanlı saklama sabiti `WHALE_RETENTION_DAYS = 30`'dur (`netlify/lib/store.mts`). Bu sabit yalnızca **canlı** depodaki `whales/YYYY-MM-DD` dosyalarına uygulanır ve bir gün yalnızca yedeği doğrulandıktan sonra silinir (`pruneOldWhales` + `safeToPrune`). `emin-ai-trading-backup` deposundaki yedekler, `backup/whales/...` eski kopyaları, sinyal arşivleri, Vision AI geçmişi, `metrics/DAY`, günlük sayaçlar ve shadow tabloları **hiç silinmez** (kod yorumlarında "never deleted" olarak belirtilmiştir). Bu veriler kişisel veri içermediğinden bu politikanın imha yükümlülüğü kapsamında değildir; ancak depolama maliyeti açısından ayrıca değerlendirilebilir.

## 5. Gerçekte otomatik olarak silinmeyen kişisel veriler

Aşağıdaki kişisel veriler için kodda **hiçbir otomatik silme mekanizması yoktur**. Politikada bir süre yazılması bu verilerin silineceği anlamına gelmez; süre uygulanana kadar bunlar süresiz saklanır.

1. **Netlify Identity hesapları (K1)** — onaylanmış ve onaylanmamış tüm kayıtlar. Kullanıcının kendi hesabını silebileceği veya verisini dışa aktarabileceği bir uç nokta yoktur; silme yalnızca Netlify yönetim arayüzünden elle yapılabilir.
2. **Günlük AI kullanım sayaçları `usage/YYYY-MM-DD/<userId>` (K2)** — her kullanıcı ve gün için birikir. Identity hesabı silindiğinde bu kayıtlar **kalır** ve kullanıcı kimliğiyle ilişkilendirilmeye devam eder.
3. **Telegram abone kayıtları (K4)** — yalnızca `/stop` veya Telegram'ın "ulaşılamaz" yanıtıyla silinir. Şu durumlarda kayıt süresiz kalır:
   - sahip sohbeti (`TELEGRAM_CHAT_ID`) `/stop` yazdığında (kayıt silinmez, bildirimler kapatılır),
   - sohbet `TELEGRAM_ALLOWED_CHAT_IDS` listesinden çıkarıldığında,
   - abone botu engellemeden sessizce kullanmayı bıraktığında.
4. **Hata günlüğü `logs/errors/YYYY-MM-DD` (K10)** — kod kişisel veri yazdırmasa da içerik serbest metindir ve süresiz birikir.
5. **Ortam değişkenlerindeki e-posta ve sohbet kimlikleri (K8)** — elle güncellenene kadar.

Ek olarak, Netlify platformunun kendi tuttuğu veriler (fonksiyon günlükleri, Identity denetim günlüğü, Netlify Analytics, CDN erişim kayıtları) bu kodun kontrolünde değildir; süreleri Netlify tarafından belirlenir.

## 6. İmha yöntemleri ve süreç

### 6.1 Yöntemler

| Veri türü | Yöntem |
| --- | --- |
| Blobs kayıtları (K2, K4, K5, K6, K10) | İlgili anahtarın silinmesi (`store.delete`). Netlify Blobs'ta silinen anahtar geri getirilemez; ayrı bir yedek depoya kopyalanmadığı sürece bu "silme" aynı zamanda "yok etme" niteliğindedir (Bölüm 7'de doğrulanmalı). |
| Identity hesabı (K1) | Netlify yönetim arayüzünden kullanıcının silinmesi; ardından ilgili `usage/*/<userId>` kayıtlarının silinmesi. |
| Ortam değişkenleri (K8) | Değerden ilgili e-posta veya sohbet kimliğinin çıkarılması. |
| İstatistik amaçlı saklama | Gerekirse kullanıcı kimliği kaldırılarak toplu sayıya dönüştürme (anonimleştirme), örneğin günlük toplam AI çağrısı. |

### 6.2 Periyodik imha

- KVKK Yönetmeliği'ne göre periyodik imha aralığı **6 ayı geçemez**. Önerilen aralık: **ayda bir**.
- Periyodik imha şu an **uygulanmamaktadır**. Uygulanması için iki seçenek vardır:
  1. Elle: her ay sorumlu kişi Bölüm 4'teki süreleri aşan kayıtları siler ve imha tutanağı düzenler.
  2. Otomatik: zamanlanmış bir fonksiyonla süresi dolan `usage/`, `logs/errors/` ve yetkisiz `telegram/chats/` kayıtlarının silinmesi. Bu, ayrı ve onaylanmış bir kod değişikliği gerektirir; **bu belge kapsamında hiçbir silme kodu eklenmemiştir.**
- Her imha işlemi için kayıt tutulmalıdır: tarih, veri kategorisi, kayıt sayısı, yöntem, işlemi yapan kişi. Tutanaklar en az 3 yıl saklanmalıdır (KVKK Yönetmeliği).

### 6.3 İlgili kişi talepleri (KVKK md. 11, GDPR md. 15–22)

- Talepler en geç **30 gün** içinde yanıtlanmalıdır (KVKK md. 13; GDPR md. 12(3): bir ay, gerekirse uzatılabilir).
- Silme talebinde: Identity hesabı + `usage/*/<userId>` + varsa kişiye bağlı Telegram kaydı birlikte silinmelidir.
- Şu an uygulamada kullanıcının kendi verisini görebileceği (`/api/account` e-posta, paket ve günlük kullanımı gösterir) ancak **silebileceği veya tamamını dışa aktarabileceği** bir araç yoktur; talepler elle karşılanmalıdır.
- Telegram aboneleri `/stop` ile kendi kayıtlarını silebilir (sahip sohbeti hariç).

## 7. Hukuki inceleme gerektiren konular

Aşağıdaki konular kod incelemesiyle çözülemez ve bir hukukçu tarafından değerlendirilmelidir.

1. **Uygulanacak hukuk ve denetim makamı.** Kod, işletmenin Hollanda'da olduğuna işaret ediyor (NL %21 KDV notu, Amsterdam saati, Mollie/iDEAL ödeme adayları). Bu durumda GDPR ve Hollanda Veri Koruma Kurumu (Autoriteit Persoonsgegevens) esas olabilir. Türkiye'deki kullanıcılar için KVKK'nın uygulanıp uygulanmayacağı ve VERBİS kayıt yükümlülüğü ayrıca değerlendirilmelidir.
2. **Veri sorumlusu kimliği.** Gizlilik bildirimlerinde adı geçecek veri sorumlusu (gerçek kişi veya şirket) ve iletişim adresi belirlenmelidir.
3. **Hukuki sebepler.** Her veri kategorisi için hukuki sebep (sözleşmenin ifası, meşru menfaat, açık rıza) belirlenmelidir. Özellikle Telegram abonelikleri ve günlük kullanım kayıtları.
4. **Aydınlatma metni ve gizlilik bildirimi.** Uygulamada kullanıcıya gösterilen bir aydınlatma metni veya gizlilik politikası yoktur. Kodda bu iş "Kullanım koşulları, gizlilik (GDPR) ve iade metinleri" olarak yapılacaklar listesinde durmaktadır (`PAYMENT_STATUS.todo`).
5. **Yurt dışına aktarım ve alt işleyenler.** Veriler şu hizmetlere aktarılmaktadır:
   - **Netlify** (barındırma, Blobs, Database, Identity, günlükler; bölge us-east-1 / ABD) — veri işleme sözleşmesi (DPA) ve aktarım mekanizması (AB-ABD Veri Gizliliği Çerçevesi veya standart sözleşme maddeleri) doğrulanmalı. KVKK md. 9 kapsamında standart sözleşmenin Kurul'a bildirimi gerekip gerekmediği değerlendirilmeli.
   - **Telegram** — sohbet kimlikleri ve mesaj içeriği Telegram sunucularından geçer. Telegram'ın bağımsız veri sorumlusu mu, işleyen mi sayılacağı değerlendirilmeli.
   - **Google Gemini** (AI yorumu ve Vision AI) — kod yalnızca piyasa verisi ve grafik görüntüsü gönderir; kişisel veri gönderilmediği hukuken teyit edilmeli.
   - **Binance** — panel, ziyaretçinin tarayıcısından doğrudan `api.binance.com` ve `data-api.binance.vision` adreslerine istek gönderir. Bu, ziyaretçinin **IP adresinin ve tarayıcı bilgisinin Binance'e iletilmesi** anlamına gelir ve gizlilik bildiriminde açıklanmalıdır.
   - **Bitvavo** — yalnızca sahibin kendi API anahtarıyla bakiye okuma testi; üçüncü kişi verisi işlenmez.
6. **Çerezler ve tarayıcı depolaması.** `nf_jwt` / `nf_refresh` oturum çerezleri ile `localStorage` dil tercihi ve `sessionStorage` sunucu seçimi büyük olasılıkla "zorunlu/işlevsel" sayılır ve onay gerektirmez (Hollanda Telekomünikasyon Kanunu md. 11.7a, ePrivacy Direktifi md. 5(3)). Bu değerlendirme doğrulanmalı ve çerez bilgilendirmesi eklenmelidir.
7. **Herkese açık kayıt.** Netlify Identity'de kayıt herkese açıktır (e-posta onayı zorunlu). Onaylanmamış hesapların saklanma süresi ve veri minimizasyonu ilkesine uygunluğu değerlendirilmelidir.
8. **Önerilen saklama sürelerinin onayı.** Bölüm 4'teki 30 / 90 gün ve 12 ay önerileri teknik gerekçeyle verilmiştir; hukuki ve vergisel saklama yükümlülükleriyle (ör. ödeme açıldığında fatura kayıtları için Hollanda'da 7 yıl) çelişip çelişmediği kontrol edilmelidir.
9. **Netlify platform saklama süreleri.** Fonksiyon günlükleri, Identity denetim günlüğü, Netlify Analytics ve CDN erişim kayıtlarının süreleri Netlify'ın sözleşme ve dokümanlarından teyit edilmeli ve envantere eklenmelidir. Blobs'ta silinen verinin Netlify altyapısında ne kadar süre kalabileceği (ör. platform yedekleri) teyit edilmelidir.
10. **Silme talebi ile kayıtların kalıcılığı çatışması.** Kodda sinyal arşivleri "asla silinmez" olarak tasarlanmıştır. Bu kayıtlar kişisel veri içermediğinden şu an çatışma yoktur; ancak ileride bu kayıtlara kullanıcı bilgisi eklenirse (ör. "bu sinyali kim istedi") bu ilke silme hakkıyla çelişir.
11. **Finansal tavsiye niteliği.** Kişisel verilerle doğrudan ilgili olmasa da, sinyal ve AI yorumlarının finansal tavsiye sayılıp sayılmayacağı (MiCA / AFM, SPK) ayrıca değerlendirilmelidir.
12. **Veri ihlali bildirimi.** GDPR md. 33 (72 saat) ve KVKK md. 12(5) kapsamında ihlal bildirimi süreci ve sorumlusu belirlenmelidir.

## 8. Bu belge kapsamında yapılmayanlar (güvenlik sınırları)

- Yalnızca bu belge eklenmiştir; başka hiçbir dosya değiştirilmemiştir.
- Üretim veritabanına ve Blobs depolarına erişilmemiş, hiçbir veri okunmamış veya silinmemiştir. Tüm bulgular kaynak kodun salt okunur incelenmesinden elde edilmiştir.
- Hiçbir silme veya imha kodu eklenmemiştir.
- `TRADING_ENABLED = false` ve `WITHDRAWALS_ENABLED = false` değişmeden kalmıştır.
- `BACKUP_ENABLED` adında bir ayar `main` (`ca581c9`) dalında tanımlı değildir; bu çalışmada açılmamış veya eklenmemiştir. (Not: Mevcut kodda balina verilerinin ayrı `emin-ai-trading-backup` deposuna saatlik yedeklenmesi zaten bir bayrağa bağlı olmadan çalışmaktadır; bu belge onu değiştirmez.)
- PR #27, PR #34, PR-1 ve PR-C'ye dokunulmamıştır.

## 9. Gözden geçirme ve onay

| Adım | Sorumlu | Durum |
| --- | --- | --- |
| Kod envanterinin doğrulanması | Geliştirici | Tamamlandı (`ca581c9`) |
| Önceki GDPR raporuyla karşılaştırma | Proje sahibi | Bekliyor (rapor bulunamadı) |
| Bölüm 7 hukuki inceleme | Hukuk danışmanı | Bekliyor |
| Saklama sürelerinin onayı | Veri sorumlusu | Bekliyor |
| Periyodik imhanın uygulanması (elle veya otomatik) | Geliştirici + veri sorumlusu | Bekliyor (ayrı onaylı değişiklik) |
| Politikanın yıllık gözden geçirilmesi | Veri sorumlusu | Her yıl ve her veri modeli değişikliğinde |
