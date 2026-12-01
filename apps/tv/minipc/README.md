# Obrazovka v čakárni s TV programom – mini PC pri televízore (variant odporúčaný v2)

Samsung TV (Tizen) neumožní vlastnej aplikácii zobraziť inú aplikáciu (Antik TV) v okne. Preto obrazovku
kreslí **malý počítač pripojený k TV cez HDMI**; televízor je len monitor (vstup HDMI, zapína sa ovládačom ako doteraz).

```
 Samsung TV ◄── HDMI ── mini PC (Windows, Chrome) ── LAN/Wi-Fi ── server AdNa (PC sestry)
                                 └── internet ── webtv.sk (Antik TV, vaše predplatné)
```

## Čo treba
* Mini PC s Windows 11 (napr. Intel N100, 8 GB RAM, ~150 – 220 €), HDMI kábel, Microsoft Edge (súčasť Windows; alebo Google Chrome bez hlasu).
* Predplatné Antik TV s voľným miestom pre webové zariadenie (Antik uvádza max. 7 zariadení: 2 TV + 5 mobil/web).
* **Súhlas Antiku s verejným premietaním v čakárni a licencie SOZA / LITA / SLOVGRAM** (pozri hlavný súhrn).

## Postup

Najjednoduchšie: dvojklik na `1-NASTAVENIE.cmd` (kroky 3–5), potom `2-SPUSTIT-OBRAZOVKU.cmd`; záloha `3-ZALOHA-DVE-OKNA.cmd`.
`4-AUTOMATICKY-START.cmd` (raz): obrazovka sa spustí sama po zapnutí PC (priečinok Po spustení), PC sa neuspí ani nevypne obraz.
Mini PC beží nonstop, televízor sa zapína a vypína ovládačom. Automatické prihlásenie Windows: Win+R → `netplwiz`.

1. Skopírujte priečinok `minipc` na mini PC, napr. do `C:\AdNa\minipc`.
2. Prvé spustenie (PowerShell): `powershell -ExecutionPolicy Bypass -File C:\AdNa\minipc\spustit-obrazovku.ps1` (predvolene server `https://vyvolavaci.adna.sk`; v LAN `-Server http://IP-SERVERA:8080`)
3. Jednorazovo nainštalujte rozšírenie do profilu obrazovky: spustite skript s prepínačom `-Nastavenie`
   (otvorí `chrome://extensions` v profile obrazovky), zapnite **Režim pre vývojárov** → **Načítať rozbalené** → vyberte
   priečinok `rozsirenie-tv-ramec`. Rozšírenie platí len v tomto profile, bežné prehliadanie neovplyvní.
4. V aplikácii Sestra → Nastavenia → **Obrazovka v čakárni** zadajte *Adresu TV prehrávača* `https://webtv.sk/`.
5. Na mini PC sa raz prihláste do webtv.sk myšou priamo v TV zóne; prihlásenie ostane v profile `%LOCALAPPDATA%\AdNa`.
   Od verzie 1.1 rozšírenie v tomto profile povolí prihlasovacie cookies prehrávača vo vloženom okne (bez neho stránka
   hlási „chybné údaje“, lebo prehliadač cookies vo vloženom okne zahodí). Pri aktualizácii rozšírenia: `1-NASTAVENIE.cmd`
   → pri starom rozšírení AdNa **Odstrániť** → **Načítať rozbalené** → priečinok `rozsirenie-tv-ramec` z nového balíka.
6. Plánovač úloh → Vytvoriť úlohu → Spúšťač „Pri prihlásení“, akcia: rovnaký príkaz ako v bode 2 (bez `-Nastavenie`). Zapnite automatické
   prihlásenie Windows a vypnite uspávanie obrazovky.

## Online aktualizácia
Spúšťač si pri každom spustení stiahne z GitHubu najnovšie súbory podľa `subory.txt` (spúšťač, rozšírenie, návod).
Rozšírenie sa načíta z tohto priečinka, preto nová verzia platí hneď po spustení. Priečinok preto nechajte na stálom mieste
(napr. `C:\AdNa\obrazovka`) a rozšírenie načítajte práve odtiaľ. Bez internetu sa spustí doterajšia verzia.
Vypnutie: prepínač `-BezAktualizacie`. Aplikácie Sestra a obrazovka sú webové stránky, aktualizuje ich server sám.

## Roztiahnutý prehrávač ostane roztiahnutý (rozšírenie 1.3, 2026-12-01)
Tlačidlo roztiahnutia v prehrávači Antik zväčší obraz na celú TV zónu. Rozšírenie si to pamätá a samo obnoví, keď sa
obrazovka alebo prehrávač znova načíta, alebo keď prehrávač obraz zmenší sám. Natrvalo ho zmenší len človek – tým istým
tlačidlom alebo Esc. Obrazovka sa navyše sama obnovuje už len vtedy, keď sa zmenil jej kód (`/api/health` → `tv`),
nie po každom reštarte servera.

## Dva režimy
| Režim | Ako funguje | Kedy |
|---|---|---|
| `-Rezim ramec` (predvolený) | Jedno okno Chrome na celú obrazovku. Prehrávač je vložený v TV zóne. Rozšírenie `rozsirenie-tv-ramec` v **tomto kioskovom profile** povolí vloženie webtv.sk. Výzva s číslom sa pri vyvolaní ukáže aj cez TV obraz. | ak webtv.sk vo vloženom okne prehráva |
| `-Rezim okna` (záloha) | Stránka AdNa na celú obrazovku s čiernou TV zónou + samostatné okno prehrávača presne nad ňou. Výzva s číslom je v ľavom paneli a na dolnej lište (TV obraz nezakrýva). | len ak prehrávač vo vloženom okne nefunguje ani s rozšírením 1.1 (napr. DRM) |

## Neoverené (treba vyskúšať na mieste – nemali sme prístup k webtv.sk)
* či webtv.sk prehráva v Chrome na Windows a či niektoré kanály nevyžadujú DRM, ktoré vo vloženom okne nepôjde;
* či prihlásenie do webtv.sk vydrží (alebo ho treba občas obnoviť); oprava prihlásenia vo vloženom okne (rozšírenie 1.1)
  je overená na napodobnenine webtv.sk (`node apps/tv/test/e2e-ramec-prihlasenie.js`), nie na skutočnom webtv.sk;
* presné súradnice okna v režime `okna` (titulková lišta okna `--app` môže zabrať ~30 px).


## Hlasové hlásenie (v3.1)

Po zvukovom signáli TV povie napr. „Číslo dvadsaťpäť, ambulancia jedna“ alebo „Písmeno bé, ambulancia dva“.
Hlas poskytuje prehliadač na mini PC – preto skript predvolene spúšťa **Microsoft Edge** (`-Prehliadac edge`):

* s internetom použije prirodzený **ženský** hlas **Microsoft Viktória Online (Natural) – slovenčina** (Pali preferuje ženský hlas; mužský Lukáš len ako záloha),
* bez internetu lokálny hlas Windows **Microsoft Filip** – doinštalujte ho: Nastavenia → Čas a jazyk → Jazyk a oblasť →
  Pridať jazyk → Slovenčina (stačí „Rozpoznávanie a syntéza reči“).

Skúška: `spustit-obrazovku.ps1 -Nastavenie` otvorí aj `…/obrazovka/?hlas=test` – po 2,5 s zaznie signál a „Číslo dvadsaťpäť,
ambulancia jedna“. Ak slovenský hlas chýba, v lište TV svieti štítok **„Chýba slovenský hlas“**.
Hlas zapnete/vypnete a nastavíte rýchlosť v aplikácii Sestra → Nastavenia → Obrazovka → Hlasové hlásenie
(bez zvuku sa nehlási ani hlas). Rozšírenie `rozsirenie-tv-ramec` sa v Edge načíta rovnako cez `edge://extensions`
→ Režim pre vývojárov → Načítať rozbalené.

## Mini PC s Linuxom

Na Linuxe (Ubuntu, Mint, Debian…) sa namiesto súborov `.cmd` používa jeden skript `obrazovka-linux.sh`.
Na mini PC beží len obrazovka; Sestra, štatistiky a nastavenia sú na `https://vyvolavaci.adna.sk` ako doteraz.
Odporúčaný prehliadač je Microsoft Edge (slovenský ženský hlas, prehrávanie Antiku), záloha Google Chrome alebo Chromium.

Prvé nastavenie v termináli (Ctrl+Alt+T):

```bash
curl -fsSL https://raw.githubusercontent.com/staskop-boop/vyvolavaci-system/main/apps/tv/minipc/obrazovka-linux.sh | bash -s -- --instalovat
```

Skript stiahne doplnok pre Antik do `~/AdNa-obrazovka`, pridá na plochu ikony **AdNa obrazovka** a **AdNa obrazovka –
nastavenie** a otvorí nastavenie s návodom: Režim pre vývojárov → Načítať rozbalené → `~/AdNa-obrazovka/rozsirenie-tv-ramec`,
potom F5 na karte obrazovky a raz sa prihlásiť do Antiku. Edge a Chrome (od verzie 137) doplnok z príkazového riadku
nenačítajú, preto tento krok raz ručne; Chromium ho načíta sám. Ak doplnok v profile chýba, ikona AdNa obrazovka sama
otvorí nastavenie namiesto obrazovky – bez doplnku Antik hlási „Zadali ste nesprávne údaje“, aj keď sú údaje správne.

* `~/AdNa-obrazovka/obrazovka-linux.sh` – obrazovka na celú obrazovku (Alt+F4 ju zavrie), pri spustení sa sama aktualizuje z GitHubu;
* `~/AdNa-obrazovka/obrazovka-linux.sh --autostart` – spustenie po prihlásení, obraz sa nevypína (ešte zapnúť automatické prihlásenie).
