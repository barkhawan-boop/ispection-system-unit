# Monthly activity app

The app is hosted at `https://ispection-system-unit.utvt.workers.dev`. This deployment has its own D1 database; **Save** and **Sync data** use that deployment's shared record.

The `/api/*` routes are public in this deployment. Anyone with the app link can read or change the shared data, so share the link only with the intended team.

The **پەڕگەکان** file area uses a private R2 bucket through `/storage-api/*`. This path is intentionally public for anyone who can open the app link, as requested; they can list, upload, and download files. The Worker enforces a shared 5 GB quota and streams uploads in 8 MiB multipart chunks. Keep this link with people you trust.

R2 Standard storage currently includes 10 GB-month in Cloudflare's monthly free tier; usage beyond the included storage or request quotas may be billed. The app caps the bucket's file area at 5 GB.

## Deploy

The UTVT D1 database, R2 bucket, and schema migrations are provisioned separately for this deployment. The R2 bucket remains private and is accessed through the Worker binding. The app enforces a 5 GB shared file quota.

Deploy updates from this folder with `wrangler deploy --config .\wrangler.toml`.
