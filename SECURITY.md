# Security notes

- Keep the R2 bucket private. Do not enable `r2.dev` public access.
- Set `RELAY_ADMIN_TOKEN` via the hosting platform's secret store or the standalone process environment. Keep it out of source control. The standalone process requires at least 16 characters.
- Use HTTPS, a private local volume and one server process per SQLite database. Protect backups, including the WAL. The server can infer sizes from the ciphertext.
- Pages maintenance uses an independent secret. Do not forward it across redirects or store it in a client. See [hosting](docs/HOSTING.md).
- The Worker enforces a minimum of 8 characters, but this is only a usability floor. Prefer a password-manager-generated random token of at least 16 characters and copy/paste it; never use a human-chosen short password. The Worker checks length, not randomness.
- The registration route has no application-level attempt throttling. This is another reason to use a randomly generated token rather than an 8-character memorable value.
- Hinge derives an opaque relay device ID from its local device ID and the shared relay encryption key. The original Hinge device ID is not sent to this Worker.
- Every file part and the encrypted metadata manifest use AES-256-GCM. The Worker only sees opaque IDs, encrypted metadata, ciphertext sizes, and multipart ETags.
- A transfer is visible in the receiver inbox only after the multipart upload is committed.
- The receiver acknowledges only after each part's GCM tag and the final plaintext SHA-256 have been verified.
- The Worker deletes the inbox manifest and blob after acknowledgement; expired transfers are cleaned in batches by the Worker trigger, an external Pages scheduler or the standalone timer.
- Treat device tokens and the relay encryption key as secrets. Re-registering a device rotates its device token.
- Cloud Relay does not authenticate a new Hinge relationship. The two devices must already be trusted locally and the user must intentionally share the relay key.
