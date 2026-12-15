#!/bin/sh
# Builds a static, server-free preview into demo/dist (game runs in the browser with bot players).
set -e
cd "$(dirname "$0")/.."
rm -rf demo/dist && mkdir -p demo/dist
npx --yes esbuild@0.28.2 demo/fake-io.js --bundle --format=iife --target=es2020 --outfile=demo/dist/fake-io.js --log-level=warning
cp public/table.css public/dealer.css public/shared.js public/table.js public/wallet.js public/profile.js public/dealer.js demo/dist/
sed -e 's#/socket.io/socket.io.js#fake-io.js#' -e 's#"/\([a-z]*\.\(css\|js\)\)"#"\1"#g' public/index.html > demo/dist/index.html
sed -e 's#<script src="/socket.io/socket.io.js"></script>#<script src="dealer-shim.js"></script>#' -e 's#"/\([a-z]*\.\(css\|js\)\)"#"\1"#g' public/dealer.html > demo/dist/dealer.html
cp demo/dealer-shim.js public/studio.jpg demo/dist/
cp public/risk.js demo/dist/
mkdir -p demo/dist/vendor && cp public/vendor/qrcode.js demo/dist/vendor/
sed -i 's#"/vendor/qrcode.js"#"vendor/qrcode.js"#' demo/dist/index.html
sed -e 's#<script type="module">#<script src="admin-shim.js"></script>\n<script type="module">#' -e 's#<h1>Cashier admin</h1>#<h1>Cashier admin <small style="font-size:12px;color:\#ffd166">preview with sample numbers, nothing is real</small></h1>#' public/admin.html > demo/dist/admin.html
cp demo/admin-shim.js demo/dist/
echo "Built demo/dist"
