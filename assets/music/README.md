# music

Paturi muzicale plus câte un `<id>.manifest.json` adnotat manual (plan §7).

Opt până la zece paturi sunt suficiente pentru v1 — aproximativ două ore de
muncă, și mai exact decât aubio sau librosa.

```json
{
  "id": "bed-hype-01",
  "path": "assets/music/bed-hype-01.mp3",
  "durationSec": 62.4,
  "bpm": 124,
  "downbeatOffsetMs": 210,
  "timeSignature": 4,
  "sections": [
    { "name": "intro", "start": 0.0,  "energy": 0.30 },
    { "name": "build", "start": 8.0,  "energy": 0.60 },
    { "name": "drop",  "start": 16.0, "energy": 1.00 },
    { "name": "outro", "start": 40.0, "energy": 0.40 }
  ],
  "hits": [16.0, 24.0, 32.0, 40.0],
  "endBehavior": "resolve",
  "license": "…"
}
```

Grila de beat-uri: `beat(n) = downbeatOffsetMs/1000 + n * 60/bpm`. Jumătatea de
măsură e de obicei ținta corectă de cuantizare pentru tăieturi; beat-urile
întregi devin nervoase peste 120 BPM.

Schema (`src/schema/music.ts`) și cuantizarea sunt livrabile din Faza 2.

## `endBehavior` și de ce niciun pat de aici nu poate fi `"resolve"`

`endBehavior` din manifest spune cum se termină *patul*; `audio.musicEndsWith`
din profil spune cum vrea *montajul* să se termine. Regula `audio.music-tail`
compară cele două și avertizează când nu se potrivesc.

Un `"resolve"` adevărat înseamnă că ultima notă a videoclipului cade pe punctul
de rezoluție al patului. Asta nu e realizabil cu paturile de acum, din două
motive care se adună:

1. **Nu se ajunge niciodată la finalul patului.** Paturile au 60s, videoclipurile
   20-45s. Graful audio taie patul la durata storyboard-ului, deci coada
   compusă de compozitor nu se aude nicăieri.
2. **Punctul de rezoluție nu poate fi mutat la finalul videoclipului.** Ar cere
   un decalaj al patului, iar singurul decalaj care păstrează grila de beat-uri
   față de imagine e un număr întreg de beat-uri — ceea ce funcționează doar dacă
   durata totală e ea însăși un număr întreg de beat-uri. La 124 BPM, 30s = 62.000
   beat-uri, dar 25s = 51.667. Pasul de retime aterizează pe durata țintă, nu pe
   grilă.

De aceea `endBehaviourFilter` din `src/audio/graph.ts` aproximează `resolve` cu
un fade scurt, iar singura adnotare onestă pentru un pat sintetizat, care e o
buclă tăiată oriunde, e `"fade"`. `product-explainer` cerea `"resolve"` peste
`bed-calm-01`, singurul pat calm; profilul a fost corectat la `"fade"`, ca la
`corporate-clean`. Adnotarea inversă — să scrie `"resolve"` pe `bed-calm-01` —
ar fi mutat neconcordanța pe `corporate-clean`, care folosește același pat, și
ar fi pus în manifest o promisiune pe care graful tot n-o poate ține.

Când vin paturi licențiate, cu punct de rezoluție adnotat, se reia discuția: ori
durata totală se cuantizează pe grilă înainte de mixaj, ori `resolve` rămâne un
fade și enum-ul are o valoare de care nimeni nu se folosește.
