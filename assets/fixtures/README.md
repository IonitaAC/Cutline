# fixtures

Zece clipuri reale, pentru testare locală onestă (plan §11).

Stock footage sau clipuri generate o dată pe un trial gratuit. Compunerea peste
mișcare reală și grain real scoate la iveală probleme de layout, contrast și
grading pe care un gradient nu le arată niciodată.

Ce ajută să fie acoperit:

- un clip cu mișcare de cameră rapidă și unul aproape static
- un clip foarte luminos și unul foarte întunecat (testează scrim-ul și contrastul textului)
- un clip cu o față umană, cadrat mediu (testează `talking-head` și `split-focus`)
- un clip cu text deja ars în imagine (testează `text.simultaneous`)
- cel puțin unul mai lung de 10 secunde (testează trimming-ul în `asset_driven`)

Format: MP4 H.264, 1920x1080, 30fps. Fișierele nu se comit în git.
