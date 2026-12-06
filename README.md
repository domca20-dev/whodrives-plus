# WhoDrives

Kdo dnes řídí? Férové střídání aut v partě podle ujetých kilometrů. Kdo nemá auto, dorovná to QR platbou.

Čistě statická webová appka (HTML + JS), žádný build ani závislosti.

## Soubory
| Soubor | Co dělá |
|---|---|
| `index.html`, `styles.css` | vzhled |
| `app.js` | logika, ukládání, synchronizace |
| `qr.js` | generátor QR kódu (běží lokálně, účet ani částka neopouští telefon) |
| `maps.js` | adresy, nejrychlejší pořadí vyzvednutí, odkazy do navigací, automatický zápis jízdy |
| `fun.js` | zvuky a efekty (🔥, ✓), „Jsem tu“ pro čekající, měsíční shrnutí (taxikář a passenger princess měsíce), náhled Wrapped, pozvánka QR kódem, přidání na plochu, upozornění na mobil, reakce na jízdy, odznaky a série, „Jedeš dnes?“, odpočet „za X min u tebe“ |
| `config.js` | adresa a veřejný klíč Supabase (prázdné = jen lokální režim) |
| `sw.js`, `manifest.webmanifest`, ikony | instalace na plochu a offline režim |
| `supabase/schema.sql` | databáze pro sdílení skupin |
| `supabase/plus.sql` | předplatné WhoDrives Plus a poloha řidiče (spustit po `schema.sql`, jde spustit opakovaně) |
| `supabase/push.sql` | upozornění na mobil (spustit po `plus.sql`, jde spustit opakovaně) |
| `supabase/functions/` | serverové funkce: platby přes Stripe (checkout, portál, webhook) a `push-send` pro upozornění |
| `dev/mock-server.mjs` | lokální backend pro vývoj: databáze, serverové funkce i Stripe nanečisto |
| `archive/` | předchozí verze (nenahrává se) |

## Nasazení zdarma
1. **Supabase** (free tier, nic se na něm nedá zaplatit): vytvoř projekt (region Frankfurt), v SQL Editoru spusť `supabase/schema.sql`.
2. V Project Settings → API zkopíruj *Project URL* a *publishable/anon key* do `config.js`.
3. **GitHub Pages**: nahraj složku do repozitáře, zapni Pages z větve `main`. Appka poběží na `https://<uživatel>.github.io/<repo>/`.
4. **Mapy.com** (volitelné, zdarma 250 000 kreditů/měsíc): na developer.mapy.com založ projekt a API klíč, omez ho na doménu appky a vlož do `config.js` jako `mapyKey`. Bez klíče se plánování tras jen schová.
5. Při každém dalším nasazení zvyš verzi na jednom místě: `VERSION` v `sw.js` a `?v=` u souborů v `index.html` (stejné číslo). Telefony si pak stáhnou celou novou sadu najednou.

## Bezpečnost
- Nové skupiny jsou šifrované end-to-end (AES-GCM). Klíč i přihlašovací token se odvozují z tajemství v pozvánce, server dostane jen token a uloží jen šifru. Starší skupiny jde převést tlačítkem ve Skupině.
- Adresy jde ukládat jen v šifrovaných (nebo čistě lokálních) skupinách. Do Mapy.com jde text adresy jen při hledání, při plánování už jen souřadnice.
- Telefon a e-mail člena platí totéž: ukládají se jen v šifrovaných (nebo lokálních) skupinách. Vlastní údaje si telefon pamatuje v `localStorage` (`whodrives-plus.profile`), aby se v další skupině předvyplnily. Smazat je jde v „Moje údaje“.
- Poloha řidiče (od 3.2): během jízdy ji telefon řidiče posílá jako dokument `loc:<id jízdy>`, šifrovaně jako všechno ostatní, a jen když má WhoDrives otevřené (web na pozadí GPS nedostane). Řidič to vypne jedním klepnutím a po skončení jízdy se poloha smaže. Na odhad příjezdu stačí jeden výpočet trasy Mapy.com zhruba za 90 s. Mapu (statický obrázek, 4 kredity) načítá jen ten, kdo otevře „Kde je?“. Pro 3.2 je potřeba v Supabase znovu spustit `supabase/plus.sql`, protože nová verze `wd_push` přijímá i klíče `loc:`.
- Představení (od 3.4): kdo appku na telefonu otevře poprvé, s pozvánkou i bez ní, nejdřív vyplní jméno, telefon, e-mail a adresu (účet je dobrovolný). Okno nejde zavřít. Údaje zůstanou jen v telefonu (`whodrives-plus.profile`) a do každé skupiny se zkopírují. Po pozvánce člověk ještě vybere, kdo ze skupiny je, nebo se přidá jako nový, a appka ho rovnou zařadí do skupiny, do které byl pozvaný. Když Mapy.com zrovna neodpovídají, adresa se nevynutí a appka se na ni zeptá při příštím otevření.
- Poloha (od 3.5): když ji člověk jednou zakáže, webová appka už prohlížeč nepřiměje, aby se zeptal znovu. Jde to jen v nastavení telefonu nebo prohlížeče. Proto je ve Skupině řádek „📍 Poloha“ se stavem a návodem pro iPhone, Android i počítač. Tam, kde se poloha používá (tlačítko u adresy, plánovač, sdílení polohy za jízdy), se místo nefunkčního tlačítka ukáže stejný návod s tlačítkem „Zkusit znovu“.
- Navigace po zastávkách (od 3.3): odkaz do Waze umí jen cíl, žádné zastávky (a v samotném Waze jde ručně přidat jen jedna), totéž Google Maps v mobilu nad 3 zastávky. WhoDrives proto vede řidiče po zastávkách: když se z navigace vrátí do appky, ukáže velké tlačítko na další zastávku. Pokud GPS potvrdí, že je u zastávky, odškrtne ji samo, jinak se zeptá „Je X v autě?“. Bez změny databáze, `legAt` je uvnitř zašifrované jízdy.
- Upozornění na mobil (od 3.7): telefon, který je zapne, dostane pro každou skupinu náhodné ID. Server (`wd_push_subs`) zná jen to ID a adresu push služby (Google/Apple/Mozilla), ne jméno. Které ID patří komu, je uložené uvnitř šifrované karty člena. Text upozornění šifruje appka klíčem skupiny, funkce `push-send` ho jen přepošle (navíc zašifrovaný podle RFC 8291) a rozšifruje ho až service worker příjemce. Klíče VAPID si funkce vygeneruje sama při prvním použití (`wd_push_keys`, jen service role), nikdo je nemusí nikam vkládat. Push jde jen na známé push služby. Na iPhonu fungují upozornění jen z appky přidané na plochu (iOS 16.4+). Nasazení: v SQL Editoru spusť `supabase/push.sql`, nasaď funkci `push-send` a vypni u ní „Verify JWT“.
- Reakce, odznaky a „Jedeš dnes?“ (od 3.7) nepotřebují nic nového v databázi: reakce jsou uvnitř zašifrované jízdy, odznaky se počítají z jízd a odpověď „Jedu / Dnes ne“ je stejný dokument `off:`, jakým se dřív označovalo „dnes nemůže“.
- Časy jízdy appka sama neodesílá. Odkaz `sms:` / `wa.me` jen otevře zprávu s číslem a textem a odeslání potvrdí člověk. Žádná SMS brána, žádné poplatky.
- Skupina = tajný odkaz (192 bitů náhody). Kdo odkaz má, vidí a upravuje skupinu, takže ho posílej jen partě.
- Klíč se drží v části URL za `#`, takže se neposílá na server a neukládá do logů. Po otevření ho appka z adresního řádku smaže.
- Databáze ukládá jen hash klíče. Tabulky nejsou přes API dostupné, appka smí volat jen 3 funkce s limity velikosti.
- Data od ostatních se před zobrazením validují a escapují. Content-Security-Policy zakazuje cizí skripty.
- Free projekt Supabase se po 7 dnech bez provozu uspí. Data zůstanou, jen je potřeba ho v dashboardu probudit.

## Verze
- **`main` / `classic`** – bezplatná verze, která běží na GitHub Pages. Stav před předplatným je i v tagu `classic-2.6.1`.
- **`plus`** – verze s předplatným WhoDrives Plus. Běží na https://domca20-dev.github.io/whodrives-plus/ (repozitář `whodrives-plus`), s vlastním projektem Supabase a odděleným úložištěm v prohlížeči (`whodrives-plus.*`), takže se s bezplatnou verzí na stejné doméně nepletou. Dokud není napojený Stripe, je v `config.js` `plus.checkout: false` a nabídka ukazuje „spouštíme brzy“.

## WhoDrives Plus (větev `plus`)
Jedno předplatné pro celou skupinu: zaplatí jeden, výhody mají všichni. Platí se na stránce Stripe Checkout, předplatné se spravuje v zákaznickém portálu Stripe.

**Co se kam dostane**
- Server ví jen to, do kdy má skupina Plus, a ID zákazníka/předplatného ve Stripe. Obsah skupiny zůstává zašifrovaný a do Stripe nejde tajný odkaz skupiny, jen interní UUID.
- Údaje o kartě vidí jen Stripe. E-mail plátce zůstává ve Stripe.
- Portál (e-mail, karta a faktury plátce) otevře jen telefon, ze kterého se platilo: dostal klíč, jehož otisk je uložený u předplatného.
- Zámek funkcí v appce je „poctivý“. Na serveru se dá vynutit jen to, co běží na serveru (upozornění, pravidelné jízdy).

**Zapnutí v testovacím režimu (zdarma, bez skutečných plateb)**
1. **Supabase**: ideálně samostatný projekt pro vývoj. V SQL Editoru spusť `supabase/schema.sql` a pak `supabase/plus.sql`.
2. **Stripe** (testovací režim):
   - Založ produkt „WhoDrives Plus“ se dvěma opakovanými cenami (např. 49 Kč měsíčně a 349 Kč ročně) a zkopíruj jejich ID (`price_…`).
   - V Settings → Billing → Customer portal povol zrušení a změnu tarifu a ulož.
3. **Serverové funkce**: `supabase functions deploy billing-checkout billing-portal billing-webhook`. Nastavení `verify_jwt = false` je v `supabase/config.toml`.
   - Bez CLI jde nasadit i přes editor v dashboardu (Edge Functions → Deploy a new function → Via Editor).
   - Jednosouborovou verzi funkce vypíše `node dev/bundle-function.mjs <název>`.
   - V nastavení každé funkce pak vypni „Verify JWT with legacy secret“.
4. **Webhook**: ve Stripe v Developers → Webhooks přidej endpoint `https://<projekt>.supabase.co/functions/v1/billing-webhook`. Zvol události:
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.paid`, `invoice.payment_failed`
5. **Secrets** (Supabase → Edge Functions → Secrets, nikdy do repozitáře):
   - `STRIPE_SECRET_KEY`
   - `STRIPE_WEBHOOK_SECRET` (signing secret webhooku)
   - `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_YEARLY`
   - `APP_ORIGINS` (např. `https://domca20-dev.github.io`)
   - volitelně `TRIAL_DAYS`
6. **`config.js`**: adresa a klíč projektu a `plus: { yearly, monthly, trialDays }`. Ceny jsou jen pro zobrazení, musí sedět s cenami ve Stripe.

**Lokální vývoj bez účtů**: `node dev/mock-server.mjs <složka s appkou> 5181 supabase/functions`
- V `config.js` té složky nastav `supabaseUrl: 'http://127.0.0.1:5181'`.
- Spouští skutečný kód serverových funkcí, Stripe nahrazuje testovacími stránkami.
- macOS nedovolí serverům číst plochu, proto appku i funkce zkopíruj jinam.

**Ukázka finální verze**: do stejné složky zkopíruj `dev/fake-mapy.js` (offline náhrada map), `dev/showcase.html` a `dev/showcase-driver.js`.
- V `index.html` té složky přidej `<script src="fake-mapy.js"></script>` hned za `maps.js`.
- Otevři `http://localhost:5181/showcase.html`: šest hlavních obrazovek vedle sebe na ukázkových datech, Plus zapnuté přes simulovaný Stripe.

**Před ostrým spuštěním** (obecný přehled, ověř s účetní):
- živnostenský list,
- obchodní podmínky a zásady ochrany osobních údajů,
- souhlas se zahájením služby před uplynutím 14 dnů,
- faktury,
- DPH/OSS u prodeje do jiných zemí EU.

## Licence

Všechna práva vyhrazena, viz [LICENSE](LICENSE). Kód je veřejný jen k nahlédnutí. Kopírovat, upravovat nebo provozovat ho jde jen se svolením autora. Appku samotnou smí používat kdokoli.

## WhoDrives Tým – kluby a firmy (pilot, 3.9)

Třetí rozhraní nad stejnými daty: skupina s `settings.org = 'club' | 'firm'` (volba „Pro koho“ při zakládání).

- **Akce / svozy** (`e:<id>`): kam a v kolik má být celý tým. **Docházka** (`a:<id akce><id člena>`): jede / nejede, může vzít auto.
- **Rozdělení do aut** (`team.js → teamSplit`): řidiči podle bilance km (kdo odřídil nejmíň, jede první), co nejméně aut,
  spolujezdci tam, kde je nejmenší zajížďka; pořadí a časy vyzvednutí z Mapy.com pozpátku od času srazu.
  Výsledek jsou běžné naplánované jízdy (`t:`), takže navigace, upozornění i zápis do bilance fungují beze změny.
- **Firma**: kolegové si nic neplatí; záložka Vyrovnání ukazuje náhrady řidičům (km × `settings.comp`), měsíce, export CSV.
- Databáze: před nasazením spusť `supabase/team.sql` (wd_push přijme klíče `e:` a `a:`), jinak zápis skončí `bad_key`.
- **Role (3.10)**: skupina může mít klíč správce (`g.admin` v telefonech správců, na serveru jen hash). Server podle něj
  odmítne od ostatních zápis `settings` a `e:` (vrátí je v `denied`, appka si načte původní stav). Cizí docházku a karty
  členů hlídá jen appka (`allowed()` v app.js) – server členy nerozliší. Klub/firma dostane správce při založení,
  další se přidá odkazem pro správce (`#g=…&a=…`), starší skupina přes „Stát se správcem“.
  Před nasazením spusť `supabase/roles.sql` (mění signaturu wd_push, přidává wd_set_admin a has_admin ve wd_pull).
- Zatím chybí: platba za tým, opakované akce, cesta zpět pro víc aut naráz, odebrání správce / výměna klíče.
