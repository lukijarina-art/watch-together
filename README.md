# 🍿 Watch Together

Webová appka na spoločné pozeranie filmov na diaľku (ako Teleparty). Obraz a zvuk idú
**priamo medzi vašimi prehliadačmi** cez WebRTC (peer-to-peer), nie cez žiadny server,
preto je oneskorenie typicky len 20 až 150 ms. Nič sa neinštaluje, stačí Chrome alebo Edge.

## Tri spôsoby pozerania

| Režim | Kedy použiť | Kvalita | Oneskorenie |
|---|---|---|---|
| 🔗 **Sync mode** | Obaja máte **ten istý súbor** filmu | Plná (prehráva sa lokálne) | **0**, synchronizuje sa len play/pauza/posun |
| 🎞️ **Play a file** | Film máš len ty, napr. `.mp4` | Veľmi dobrá (do 8 Mb/s, stereo zvuk) | ~0,1 až 0,3 s |
| 🖥️ **Share screen** | Čokoľvek iné: YouTube, web, prehrávač | Dobrá | ~0,1 až 0,3 s |

Popri tom môžete mať **📞 hovor** (kamera a mikrofón v malom okne), chat a reakcie.

> **Netflix, Disney+, HBO Max a pod.:** tieto služby chránia obraz (DRM), takže pri zdieľaní
> obrazovky partner uvidí čiernu plochu. Na ne použite oficiálny Teleparty alebo
> „Watch Party“ priamo v službe a túto appku nechajte bežať popri tom na hovor a chat.

## Ako to spustiť

Stránka musí byť na **https** (kvôli zdieľaniu obrazovky a kamere). Najjednoduchšie:

### A) GitHub Pages (zadarmo, trvalé)
1. Vytvor na GitHube nový repozitár, napr. `watch-together`, a nahraj doň tento priečinok.
2. V repozitári otvor **Settings → Pages → Branch: `main` / root → Save**.
3. O minútu bude appka na `https://<tvoje-meno>.github.io/watch-together/`.

### B) Netlify Drop (za 30 sekúnd)
Otvor <https://app.netlify.com/drop> a pretiahni tam tento priečinok.

### Lokálne (na skúšku na jednom počítači)
```bash
python3 -m http.server 8642
```
Potom otvor <http://localhost:8642> v dvoch kartách.

## Použitie
1. Ty: **Create a room** → **Copy invite link** → pošli odkaz manželke (WhatsApp, SMS…).
2. Ona: otvorí odkaz → **Join**.
3. Keď svieti **Connected ❤**, vyberte režim:
   - **Share screen:** v okne prehliadača vyber **kartu** (Chrome tab) a zaškrtni
     **„Share tab audio“**. Zdieľanie karty dáva najlepší zvuk a partnerov hlas sa doň nedostane.
   - **Play a file:** vyber film. Partner ho môže pauznúť klikom alebo medzerníkom
     a posúvať šípkami ←/→ o 10 s.
   - **Sync mode:** obaja vyberiete ten istý súbor. Play, pauza aj posun u jedného
     sa okamžite prejavia u druhého.
4. Dvojklik na obraz alebo kláves **F** prepne na celú obrazovku.

**Tip:** ak máte zapnutý hovor, použite slúchadlá, inak sa zvuk filmu vracia ako ozvena.

## Súkromie a bezpečnosť
- Odkaz obsahuje tajný 128-bitový kľúč za `#`. Táto časť sa nikdy neposiela na server.
  Obe strany si ho pri pripojení navzájom overia, takže kto má len kód izby, nedostane sa dnu.
- Izba je len pre dvoch. Ak sa partner odpojí, môže sa vrátiť cez ten istý odkaz.
- Film, kamera aj chat tečú priamo medzi vami. Verejný server PeerJS
  (`0.peerjs.com`) slúži len na zoznámenie prehliadačov.
- Knižnica PeerJS je overená hashom (SRI) a stránka má Content-Security-Policy.

## Keď sa neviete spojiť (appka ostáva na „Connecting… (attempt N)“)
Niektoré siete priame spojenie blokujú: mobilné dáta, veľa poskytovateľov
(najmä v Brazílii), ale aj routre, ktoré izolujú zariadenia v jednej Wi-Fi.
Vtedy treba **TURN server**, ktorý video prepošle.

1. Zaregistruj sa zadarmo na [metered.ca](https://www.metered.ca).
2. V nástenke otvor **TURN Server** a skopíruj zoznam `iceServers`.
3. Na GitHube otvor súbor **`ice.js`**, klikni na ceruzku ✏️ (Edit) a nahraď všetko
   medzi `[` a `]` skopírovaným zoznamom. Potom klikni **Commit changes**.
4. Asi o minútu je web aktualizovaný. Vytvorte si novú izbu.

Nezabudni potom v termináli spustiť `git pull`, aby si mal zmenu aj na Macu.

### Cloudflare TURN (odporúčané: 1 000 GB mesačne zadarmo)
Metered má zadarmo len 500 MB, čo na streamovanie filmu nestačí. Cloudflare dáva
1 000 GB mesačne zadarmo, ale jeho tajný kľúč nesmie byť na verejnej stránke. Preto
krátkodobé TURN údaje vydáva malý **Cloudflare Worker** (`worker/turn-worker.js`):

1. Cloudflare → **Realtime → TURN Server → Create** a poznač si **Key ID** a **API token**.
2. Cloudflare → **Workers & Pages → Create → Worker**, vlož obsah `worker/turn-worker.js` → **Deploy**.
3. Vytvor účtový API token len s oprávnením **Account Analytics: Read** (bez expirácie).
4. V nastaveniach Workera (**Settings → Variables and Secrets**) pridaj
   `TURN_KEY_ID` a `ACCOUNT_ID` (Text), `TURN_KEY_API_TOKEN` a `ANALYTICS_API_TOKEN` (Secret).
   Pri vkladaní tokenu daj pozor, aby na konci nebol prázdny riadok.
5. Adresu Workera (`https://….workers.dev`) vlož do `ice.js` do `window.SPOLU_TURN_URL`.

Ochrana pred útratou:
- Worker odpovedá len našej stránke a jednej IP adrese vydá najviac 10 prístupov za hodinu.
- Pred vydaním prístupu zistí spotrebu TURN za posledných 31 dní. Nad 900 GB (z 1 000 GB zadarmo)
  prestane vydávať prístup. Ak spotrebu zistiť nevie, pre istotu tiež odmietne.
- V Cloudflare je nastavené e-mailové upozornenie pri útrate 1 $.

Keď Worker prístup nevydá, appka automaticky použije Metered.

V hornej lište uvidíš `delay ~X ms`. Ak je tam `(via TURN)`, spojenie ide cez relay.

## Súbory
- `index.html`: štruktúra stránky
- `style.css`: vzhľad
- `app.js`: celá logika (spojenie, overenie, zdieľanie, sync, chat)
- `ice.js`: STUN/TURN servery a adresa Cloudflare Workera
- `worker/turn-worker.js`: Cloudflare Worker, ktorý vydáva krátkodobé TURN údaje
