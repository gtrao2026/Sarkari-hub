SARKARI HUB – SETUP (5 minute)
1. Naya GitHub repo banao (jaise sarkari-hub) aur is folder ki sabhi files upload karo
   (index.html, data/, scraper/, .github/workflows/update.yml).
2. Repo > Settings > Pages > Branch: main, folder: / (root) > Save.
3. Repo > Settings > Actions > General > Workflow permissions > "Read and write permissions" > Save.
4. Repo > Actions > "update-data" > Run workflow (pehli baar manually). Uske baad ye har 30 minute me khud chalega.
5. Website kholo: https://<username>.github.io/sarkari-hub/

Naya source jodna: scraper/update.mjs me SOURCES list me { name:'Naam', feed:'https://site.com/feed/' } jodo.
Kisi feed ki date ya fee galat aaye to us item ka "Source" link kholkar official notification se milao.
