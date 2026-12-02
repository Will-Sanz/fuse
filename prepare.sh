#!/bin/sh
set -eu
cd "$(git rev-parse --show-toplevel)"
docker build -t fuse-checkout-verifier:demo verification
image_id=$(docker image inspect --format '{{.Id}}' fuse-checkout-verifier:demo)
fuse() {
  npm exec --yes --package=github:Will-Sanz/fuse#2d0d34bbe61192c50a94f4610969e11f615a86e7 -- fuse "$@"
}
fuse verifier "$image_id" --repo "$PWD"
fuse check add Compile --command tsc --arg=--noEmit --arg=--strict --arg=--target --arg=ES2023 --arg=checkout.ts --timeout 15000 --repo "$PWD"
fuse check add 'Business policy' --command node --arg=--test --arg=policy.test.mjs --timeout 10000 --repo "$PWD"
