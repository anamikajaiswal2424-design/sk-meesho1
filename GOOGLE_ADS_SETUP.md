# Google Ads offline purchase reporting

This change is independent of the Meta Purchase reporter. The Google conversion action receives only orders with a real Google click identifier and a settled server-verified receipt. No email, phone, address, or customer identity is sent. The existing Meta cron/queue, payment links, verification API, and browser success behavior are unchanged.

## Configuration

Enable Google Data Manager API in the Google Cloud project. Grant the dedicated service account Service Usage Consumer in Cloud and Standard access to the Google Ads advertiser account (unless an approved narrower role is available). Keep its JSON key only in the encrypted production environment variable `GOOGLE_ADS_SERVICE_ACCOUNT_JSON`; do not commit or paste it into messages. Rotate and revoke the key when no longer required. A keyless deployment is preferred if workload identity federation is configured.

Production environment variables:
- `GOOGLE_ADS_ENABLED=false` until the API and the deployment have been checked
- `GOOGLE_ADS_CUSTOMER_ID=6168373552`
- `GOOGLE_ADS_CONVERSION_ACTION_ID=7955728045`
- `GOOGLE_ADS_SERVICE_ACCOUNT_JSON` (secret)

For a connection test, set `GOOGLE_ADS_VALIDATE_CONNECTION=true` while reporting is disabled, and redeploy. The cron posts a validation-only request, which Google does not ingest. Turn validation mode off before enabling real reporting. The reporter uses the existing `CRON_SECRET` via the Authorization header. Do not change it. Only the production cron runs reporting. Ensure the store's consent and privacy disclosures cover measurement; the integration does not claim consent or upload personal contact data. EEA, UK and Switzerland checkout attribution is conservatively skipped until a consent integration is available.

## Behavior

The session cookie records Google click attribution at landing. Only newly created checkout orders with that click identifier and actual matching paid receipts are eligible. Existing Meta-only orders are not backfilled. The existing payment verification and Meta cron still settle the order even if the buyer does not visit the success page; the separate Google job reads settled orders and validates the receipt again without altering payment or Meta data.

Google accepts uploads asynchronously. `store_orders.googleAdsPurchase` records queued, retry, submitted, processed, or failed state, request ID and diagnostics. Processed means API processing succeeded, not guaranteed campaign attribution. Google deduplicates using the stable per-order transaction ID. The separate cron retries transient communication issues and checks accepted request status after 30 minutes. Failed identifiers must be investigated before replay. Do not create fake purchase events to test production. Use validation-only requests for payload testing and real attributed payments for end-to-end verification.

After observing successful verified Google conversions, set the obsolete Website Purchase action to Secondary if it is also recording the same purchases. Do not change Meta settings.

Disable `GOOGLE_ADS_ENABLED` and redeploy to stop server-side attribution capture and reporting. The browser session cookie may still record a landing click; it is never stored in MongoDB while disabled. No Meta environment variables need to be changed.
