# SHIA app shell

The static Progressive Web App shell of SHIA (Sabbatical Housing Intelligence Agent), version v0.4.0-h1 (Hybrid Acquisition patch on v0.3.0-c2). It is served by GitHub Pages at https://tcjmg8nvyd-jpg.github.io/shia-app/.

This repository contains **no data and no credentials**: only HTML, JavaScript, a service worker, a web manifest and icons.

* All data lives in a separate **private** repository and is read at runtime with a token entered on each device. The token is stored only on that device.
* While the operations repository is in *SYNTHETIC TEST* mode, the app shows a red "SYNTHETIC TEST DEPLOYMENT" banner and accepts only synthetic records.
