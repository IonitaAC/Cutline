# luts

Fișiere `.cube` aplicate de FFmpeg prin `lut3d`, ca pas separat după randare.

Fiecare profil din `styles/` referă un LUT prin `grade.lut`. Numele așteptate
acum:

- `warm-cinematic.cube` — `hype-trailer`
- `neutral-corporate.cube` — `corporate-clean`
- `clean-product.cube` — `product-explainer`

`grade.location` este `ffmpeg` sau `shader`, niciodată amândouă (plan §6).
Decizia se ia în Faza 0 și se scrie acolo. `grade.previewApprox` e un filtru CSS
care există doar ca preview-ul din browser să nu fie complet înșelător — nu se
aplică în randarea finală când `location` e `ffmpeg`, altfel imaginea se
gradează de două ori.

Pasul de grade (`src/render/grade.ts`) nu e implementat încă — Faza 1 nu
randează prin FFmpeg.
