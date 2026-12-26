# Encrypted macOS updater QA (approval-gated proposal)

Do not merge or dispatch until separate review/approval. Existing public repo
signing secret is never read, exported, transferred, regenerated or written to
any artifact. Existing release workflow is not used. Exact source is merged
14d69eedf74ecbdd9415439441743321d39de52f (same runtime tree as 4a9599f). This
proposal stages one universal macOS **updater archive**, not a public release
or a notarized installer. No Windows/Linux proof implied.

The workflow builds without the signing key and manually signs the resulting
archive with the locked Tauri CLI (same original updater key and version
binding). It encrypts the archive, its signature, hashes and provenance together
using pinned age v1.4.0 post-quantum hybrid encryption. Public repo readers may
retrieve ciphertext; this is not private artifact storage. No plaintext
artifact or manifest is uploaded. Retention of one day does not guarantee a
downloaded copy is deleted. Do not put secrets, user data or signing logs in
the encrypted payload. Keep public repo permissions and normal protection.

Owner review required:
- Confirm protected main and create environment nova-encrypted-updater-qa with
  required reviewers and branch policy restricted to protected main. Do not rely
  on environment name alone. Set environment variable
  NOVA_ENCRYPTED_QA_APPROVED=true only after review. After the reviewed workflow
  is merged, set environment-only NOVA_ENCRYPTED_QA_WORKFLOW_SHA to the actual
  full default-branch workflow commit SHA. The guard checks GITHUB_WORKFLOW_SHA
  independently of the pinned application SOURCE_SHA. Verify neither approval
  variable exists at repository or organisation scope, and verify required
  reviewers and protected-branch policy in the actual environment settings.
  Verify which secret scope is selected; no replacing or moving original key.
- The approved disposable account generated a one-use hybrid recipient using
  verified age v1.4.0; a synthetic encryption/decryption check passed. Public
  recipient is pinned in this workflow; fingerprint (SHA256, newline included)
  f4ba5cb1b42f461966f8fae0a636d8308b043962552efed92f664a8d53bdcb6f. The
  mode-600 private identity stays local and is never shared, uploaded or pasted.
  Do not accept arbitrary dispatch recipients or reusable SSH keys.
- Verify pinned action SHA, locked dependency provenance, pinned age release
  checksum, runner log handling and archive layout (compare with official
  0.4.17 updater archive format). This manually signed archive is equivalent
  for updater verification, not proof that a fresh release workflow creates
  identical bytes. No public tag, release or latest pointer operations.
- Manual dispatch needs workflow on default branch. Do not approve merge or
  dispatch merely from this local proposal. Approve exact workflow commit and
  fixed recipient separately. No fork/PR triggers.

After successful run, owner decrypts ciphertext locally on Air; verify exact
source/workflow/run provenance, SHA256SUMS, artifact signature against the
original pinned public key via genuine Tauri updater, and normal Gatekeeper.
Build the QA-only baseline from exact released 0.4.17 SHA
f2c8ec7be351a30c882694e3bcc2c6081388d9f9 with only its updater endpoint list
replaced by a private, trusted HTTPS fixture (remove both production endpoints,
including GitHub fallback). Preserve version and original updater public key.
This is a modified test baseline, not the unmodified stock 0.4.17 release binary.
Do not replace the installed production app. Construct fixture manifest from the
exact staged signature/archive; only private URLs and actual version. A nonempty
signature file is not cryptographic proof. The genuine updater must verify it
against the unchanged pinned public key. Check extracted Info.plist version and
provenance. Do not disable TLS or Gatekeeper. Install, restart, fully quit/relaunch,
confirm theme/settings and exact version. After update the unmodified 0.4.18
contains production endpoints again: block non-loopback egress before relaunch
and do not run a follow-up production check. Stop on signature or Gatekeeper refusal.
A separate reviewed promotion path would have to preserve exact tested signed
archive; existing immediate-publication workflow does not do that.

Sources: Tauri CLI signer sign and environment variable reference
(https://v2.tauri.app/reference/cli/), age v1.4.0 official release
(https://github.com/FiloSottile/age/releases/tag/v1.4.0), GitHub documentation
on Actions workflow dispatch and artifact downloads.
