#!/bin/sh
# Builds a static, server-free preview into demo/dist (game runs in the browser with bot players).
set -e
cd "$(dirname "$0")/.."
rm -rf demo/dist && mkdir -p demo/dist
npx --yes esbuild@0.28.2 demo/fake-io.js --bundle --format=iife --target=es2020 --outfile=demo/dist/fake-io.js --log-level=warning
cp public/table.css public/dealer.css public/shared.js public/table.js public/wallet.js public/dealer.js demo/dist/
sed -e 's#/socket.io/socket.io.js#fake-io.js#' -e 's#"/\([a-z]*\.\(css\|js\)\)"#"\1"#g' public/index.html > demo/dist/index.html
sed -e 's#<script src="/socket.io/socket.io.js"></script>#<script src="dealer-shim.js"></script>#' -e 's#"/\([a-z]*\.\(css\|js\)\)"#"\1"#g' public/dealer.html > demo/dist/dealer.html
cp demo/dealer-shim.js public/studio.jpg demo/dist/
echo "Built demo/dist"
