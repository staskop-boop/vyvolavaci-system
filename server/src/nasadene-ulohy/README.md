# Nasadené úlohy z Teams

Sem zapisuje workflow „Úloha z Teams“ (`.github/workflows/ulohy-z-teams.yml`) súbor `<číslo úlohy>.json` spolu so zmenou,
ktorá úlohu rieši (`{ "nazov": …, "zhrnutie": … }`). Server pri štarte načíta všetky súbory – keď beží s kódom, v ktorom je
úloha, vie, že je nasadená, a ohlási to v Teams (`server/src/ulohy.js`). Súbory nemazať ručne.
