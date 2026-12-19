#!/usr/bin/env bash
# Seed the wp-env sandbox with a page per tool shortcode and pretty
# permalinks. Idempotent: pages that already exist are left alone.

set -euo pipefail

wp() { npx wp-env run cli wp "$@"; }

wp option update permalink_structure '/%postname%/'

pages=(
  "cashu-nutlock:nostrly_cashu_lock"
  "cashu-witness:nostrly_cashu_witness"
  "cashu-redeem:nostrly_cashu_redeem"
  "cashu-request:nostrly_cashu_request"
  "cashu-gift:nostrly_cashu_gift"
  "cashu-gather:nostrly_cashu_gather"
  "cashu-cache:nostrly_cashu_cache"
  "key-converter:nostrly_key_converter"
  "nip19-decoder:nostrly_nip19_decoder"
  "nip09-deleter:nostrly_nip09_deleter"
  "zap-event:nostrly_zapevent"
)
for entry in "${pages[@]}"; do
  slug="${entry%%:*}"
  shortcode="${entry#*:}"
  if [[ -n "$(wp post list --post_type=page --name="$slug" --field=ID)" ]]; then
    echo "exists: /$slug/"
    continue
  fi
  wp post create --post_type=page --post_status=publish --post_title="$slug" \
    --post_name="$slug" --post_content="[$shortcode]"
done
