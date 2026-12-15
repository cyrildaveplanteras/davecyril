# GoldenHope Sync — Cryptographic and Key-Management Review Packet

Status: **Prepared for qualified review — not approved**
Prepared: **2026-12-15**
Implementation baseline: **`db603ed89dad529b3a1190a05892bcc115903269`**
Review gate: **no real member or financial data may be exchanged until this review is signed off**
Companions: `PHASE0_DECISION_REGISTER.md`, `PILOT_RUNBOOK_KAT.md`,
`CORRECTION_AND_DELETION_RULES.md`

Audience: an independent reviewer with applied-cryptography and key-management
experience, preferably including Electron/desktop threat models. This packet is
not a substitute for that review, and the tests listed here are functional
checks, not a cryptographic audit.

---

## 1. Purpose and decision requested

GoldenHope synchronizes business data between the Main Office (owner)
installation and branch installations by manually exchanging signed, encrypted
`.ghsync` files. The cryptographic and key-management design was implemented
behind a gate: `sync.enabled` remains `false`, and the current pilot is
test-data only.

This packet asks the reviewer to decide four things:

1. Are the primitives, their composition, and the domain separation sound for
   the stated threat model?
2. Is the key lifecycle complete and operable: generation, protection, public
   exchange, registration, use, rotation, revocation, recovery, retention, and
   retirement?
3. Are the operator procedures sufficient to bootstrap trust and to respond to
   a suspected key compromise?
4. Which findings in section 8 must block real-data exchange, and what
   conditions must be met before the gate can open?

The reviewer is asked to record a decision in section 13. A review that only
checks the code but not the operational procedures is not sufficient for this
gate.

## 2. Scope

### In scope

- `src/js/sync-envelope.js` — `.ghsync` container, key wrapping, signatures.
- `src/js/sync-installation.js` — installation identity, protected key file,
  public identity bundle.
- `src/js/sync-installation-bootstrap.js` — startup provisioning and profile
  checks.
- `src/js/sync-key-registry.js` and `src/js/sync-key-registry-db.js` — trust
  policy and registry persistence.
- `src/js/sync-package.js` — inner package codec, digest, versioning, size
  limits.
- `src/js/sync-import.js` — import planning, sender trust, recipient scope,
  dependency ordering.
- `scripts/sync-exchange.js`, `scripts/sync-bootstrap-owner.js`, and
  `scripts/sync-provision-branch.js` — operator provisioning and exchange.
- The local identity file, public identity bundles, package files, and the
  `sync_key_registry` table as they are used by the above.

### Out of scope

- PostgreSQL authentication, authorization, encryption at rest, backups, and
  host hardening.
- Windows/macOS/Linux account hardening beyond the behavior of Electron
  `safeStorage`.
- Application update signing, installer integrity, and software supply chain.
- Business-rule correctness, calculation correctness, and database schema
  migration safety, except where they affect package trust.
- Network transport: v1 is a manual file exchange, not a network protocol.
- Legal retention obligations, privacy law, and physical security.
- Post-quantum cryptography.

## 3. System context and data flow

```
Owner installation (MO / OWNER-MO-01)
  identity file: Ed25519 signing key + X25519 encryption key
  local database + sync_outbox + sync_key_registry
  sync-exchange export / import / ack
            |
            |  .ghsync file: signed header + AES-256-GCM ciphertext
            |  carried by the operator (removable media, controlled folder)
            v
Branch installation (KAT / BRANCH-KAT-01)
  identity file: Ed25519 signing key + X25519 encryption key
  local database + sync_inbox + sync_key_registry
  sync-exchange export / import / ack
```

The normal flow is:

1. A business write records an outbox event in the same database transaction.
2. `sync-exchange export` packages `PENDING` outbox rows for one recipient,
   signs and encrypts the package, writes the `.ghsync` file, and marks the
   package `SENT`.
3. The operator carries the file to the other installation.
4. `sync-exchange import` unwraps and verifies the envelope, loads the local
   active registry, plans the import, and (only with `--apply`) stages and
   applies it.
5. The receiver builds an acknowledgment package and the operator returns it.
6. The original sender imports the acknowledgment; the original package and
   its outbox rows become `ACKED`.

Trust bootstrapping is out of band:

- Each installation exports a public identity bundle with `sync-exchange
  identity` (public keys only).
- The peer registers that bundle with `sync-exchange register`.
- The owner registry is authoritative for sender trust, key status, validity,
  branch, installation, device, and purpose.
- There is no shared private key, no central key server, and no automatic key
  distribution in v1.

## 4. Assets, adversaries, and assumptions

### Assets

| Asset | Security objective |
|---|---|
| Member and financial data inside packages | Confidentiality, integrity, authenticity |
| Installation private keys and passphrases | Confidentiality, integrity |
| `sync_key_registry` contents | Integrity, authenticity, availability |
| Package and acknowledgment history (5 years) | Integrity, availability, auditability |
| Installation id, branch binding, device id | Authenticity, non-repudiation |
| Operator trust decisions during bootstrap | Correctness |

### Adversaries considered

| Adversary | Capability assumed |
|---|---|
| A1 — Offline file tamperer | Can read, replace, delay, or replay files in transit or on shared media; cannot break Ed25519, X25519, AES-256-GCM, or SHA-256. |
| A2 — Malicious or compromised peer | Holds a valid key that one installation has registered; can send arbitrary packages within its trust scope. |
| A3 — Local unprivileged user / stolen device | Can read files available to the OS user; may attempt offline guessing of a passphrase-protected identity file. |
| A4 — Operator error | Uses the wrong public bundle, wrong recipient file, wrong database, or wrong package. |
| A5 — Replay / restore | Re-delivers an old package, or restores a database to a point before sync bookkeeping. |
| A6 — Supply-chain compromise | Compromised Node/OpenSSL/Electron implementation or update. |
| A7 — Compromised endpoint | Malware or an administrator can read the unlocked user session, the database, and the identity file after decryption. |

### Assumptions

- The OS account, its credential store, and Electron `safeStorage` are not
  compromised while the identity is in use.
- Node's `crypto` and the underlying OpenSSL implementation provide the stated
  primitives and a cryptographically secure random source.
- The owner machine and the owner registry are trusted. A local administrator
  who can alter `sync_key_registry` can alter trust decisions.
- The operator verifies public identity fingerprints through a second channel
  before registration (see KM-01; this is not yet enforced by the runbook).
- Installation clocks are close enough for `validFrom`/`validUntil` checks;
  there is no trusted timestamp authority.
- `installation.id` is unique per database and is never copied between
  installations.
- v1 supports one owner and branch-to-owner/owner-to-branch exchange only; there
  is no branch-to-branch exchange.
- Package files and identity files are handled as sensitive material even
  though package payloads are encrypted.

### Explicit non-goals

- Protecting against a compromised owner endpoint with an unlocked identity.
- Hiding metadata such as file names, package sizes, branch codes, or exchange
  timing.
- Preventing a local administrator from editing the local database or registry.
- Forward secrecy after compromise of a recipient's long-term X25519 private
  key: retained packages encrypted to that key can be decrypted.
- Post-quantum resistance.
- Automatic revocation distribution or an online certificate-status service.

## 5. Cryptographic design

### 5.1 Algorithms and parameters

| Function | Primitive | Parameters | Implementation |
|---|---|---|---|
| Package signing | Ed25519 | 32-byte public key, 64-byte signature | Node `crypto.sign` / `crypto.verify` |
| Key agreement | X25519 | 32-byte keys, fresh ephemeral key per package | Node `crypto.diffieHellman` |
| Key derivation | HKDF-SHA256 | 32-byte output; salt = wrap nonce; info = `GoldenHope package DEK wrap v1\|<packageId>\|<recipientKeyId>` | `crypto.hkdfSync` |
| Payload encryption | AES-256-GCM | 32-byte key, 12-byte random nonce, 16-byte tag | Node `crypto.createCipheriv` |
| Key wrapping | AES-256-GCM | 32-byte KEK, same 12-byte wrap nonce, 16-byte tag | Node `crypto.createCipheriv` |
| Payload digest | SHA-256 | 64 lowercase hex characters | `crypto.createHash` |
| Key identifier | SHA-256, truncated | First 128 bits of the raw public key hash, prefixed `ed25519-` or `x25519-` | `keyIdFromJwk` |
| Compression | gzip | Bounded decompression to the 50 MiB hard cap | `zlib.gzipSync` / `gunzipSync` |
| Identity-file KDF | scrypt | N=32768, r=8, p=1, 16-byte salt, 32-byte key | `crypto.scryptSync` |
| Identity-file encryption | AES-256-GCM | 12-byte IV, 16-byte tag, AAD over format/version/protection/KDF parameters | Node `crypto` |
| OS key protection | Electron `safeStorage` | DPAPI on Windows, Keychain on macOS, libsecret on Linux | `safeStorage.encryptString` / `decryptString` |

No third-party cryptography library is used. The cryptographic code is
deliberately isolated from Electron, the database, and the UI.

### 5.2 Key hierarchy and identity

Each installation owns two independent key pairs:

- an Ed25519 signing key, used only to sign package headers;
- an X25519 encryption key, used only to receive wrapped data-encryption keys.

The public halves are exported in a `goldenhope-public-identity` bundle. The
private halves are written only to the local identity file. There is no
certificate authority and no shared key. The owner registry is the trust anchor;
the owner's own public keys are registered in the owner's registry.

A key id is derived from the raw public key:

```
keyId = ("ed25519-" | "x25519-") + first 32 hex chars of SHA-256(raw public key)
```

The id is a stable 128-bit identifier, not a secret and not a substitute for
comparing the full public key. Registry checks compare the full public key as
well as the id.

### 5.3 `.ghsync` envelope layout

```
offset  size            field
0       6               "GHSYNC" (latin1)
6       1               container version (currently 1)
7       1               flags (must be 0)
8       4               header length, uint32 big-endian
12      headerLength    header JSON, stable UTF-8
12+len  remainder       AES-256-GCM ciphertext with the 16-byte tag appended
```

The header is canonical JSON with exactly these fields:

| Field | Meaning |
|---|---|
| `container` | Literal `ghsync` |
| `containerVersion` | `1` |
| `packageId` | UUID also used as the inner package id |
| `createdAtUtc` | ISO-8601 UTC creation timestamp |
| `compression` | `gzip` or `none` |
| `cipher` | Literal `AES-256-GCM` |
| `keyWrap` | Literal `X25519-HKDF-SHA256-AES-256-GCM` |
| `sender.keyId` | Signing key id |
| `sender.publicKey` | Raw Ed25519 public key, base64 |
| `recipient.keyId` | Recipient X25519 key id |
| `ephemeralPublicKey` | Per-package X25519 public key, base64 |
| `wrapNonce` | 12-byte base64 nonce |
| `wrappedKey` | 32-byte DEK plus 16-byte GCM tag, base64 |
| `payloadNonce` | 12-byte base64 nonce |
| `ciphertextSha256` | SHA-256 of the ciphertext including its tag |
| `signature` | Ed25519 signature over the canonical unsigned header |

The header is limited to 64 KiB. The complete envelope is limited to the
50 MiB package hard cap plus 1 MiB of container overhead.

### 5.4 Seal operation

1. Build the inner package: one canonical JSON manifest line followed by one
   canonical JSON line per event.
2. Compress the inner payload with gzip, unless `compression: "none"` is
   explicitly selected.
3. Generate a fresh random 256-bit DEK and a fresh random 96-bit payload nonce.
4. Encrypt the compressed payload with AES-256-GCM using the DEK, the payload
   nonce, and AAD `GHSYNC1|<packageId>|<recipientKeyId>`. The tag is appended.
5. Generate a fresh ephemeral X25519 key pair.
6. Perform X25519 with the recipient's public key. Derive a 256-bit KEK with
   HKDF-SHA256, using the wrap nonce as salt and the package id plus recipient
   key id as info.
7. Wrap the DEK with AES-256-GCM using the KEK, the wrap nonce, and AAD
   `GHSYNC1|<packageId>|<recipientKeyId>|<ephemeralPublicKey>`.
8. Build the header, sign the canonical unsigned header with Ed25519, and
   serialize the container.
9. Enforce the header, envelope, and inner-payload size limits.

A failure while writing the envelope file occurs inside the packaging
transaction, so the outbox rows stay `PENDING` rather than being marked
`PACKAGED` without a file.

### 5.5 Open operation

1. Parse the magic, version byte, flags, header length, and header JSON.
2. Validate every header field, key id, base64 length, nonce length, tag
   length, signature length, timestamp, and algorithm literal. Unknown fields
   are rejected.
3. Recompute SHA-256 over the ciphertext and compare it with
   `ciphertextSha256`.
4. Verify the Ed25519 signature over the canonical unsigned header using the
   embedded sender public key, and verify that the embedded public key derives
   the claimed key id.
5. Optionally enforce an expected package id and expected sender key id.
6. Require the caller's X25519 private key to derive the header's recipient key
   id, perform X25519 with the ephemeral public key, derive the KEK, and unwrap
   the DEK.
7. Decrypt the payload, verify the GCM tag, and decompress with a hard output
   limit of 50 MiB + 1 byte.
8. Parse the inner package and require its `packageId` and optional `keyId` to
   match the envelope.
9. The caller evaluates registry trust and recipient scope with `planImport`
   before staging or applying anything.

Container parsing and signature verification happen before decryption. The
signature proves possession of the sender's signing key; it does not decide
whether that key is trusted. Trust is a separate registry decision.

### 5.6 AAD and domain separation

| Context | Value |
|---|---|
| Payload AEAD | `GHSYNC1\|<packageId>\|<recipientKeyId>` |
| DEK-wrap AEAD | `GHSYNC1\|<packageId>\|<recipientKeyId>\|<ephemeralPublicKey>` |
| HKDF info | `GoldenHope package DEK wrap v1\|<packageId>\|<recipientKeyId>` |
| Identity-file KDF AAD | JSON of format, version, protection, and the exact scrypt parameters |

The package id and recipient key id bind the ciphertext to the intended
package and recipient. The ephemeral public key binds the wrapped DEK to the
specific key agreement. The identity-file AAD binds the KDF parameters so a
downgrade of N, r, p, or key length fails authentication.

### 5.7 Inner package format and integrity

The inner payload is UTF-8 JSON Lines:

- line 1: the manifest;
- lines 2..N+1: one event per line;
- one trailing newline.

The manifest records `packageId`, package type, source branch/device/
installation, intended recipient, creation time, schema version, minimum
reader version, event count, payload digest, optional key id/signature
fields, and optional acknowledgment fields.

The payload digest is SHA-256 over the event lines joined with `\n` (no
trailing newline). The manifest line itself is not included in that digest.
The envelope's AEAD and signature cover the entire inner payload, including
the manifest, so the production path authenticates the manifest through the
envelope. A future caller that consumes a bare inner package without the
envelope would not authenticate the manifest; see KM-14.

Validation rejects unknown fields, duplicate event ids, event/entity
mismatches, unsupported entity types, non-finite numbers, circular values,
and incompatible schema majors. Dependencies are ordered deterministically;
self-references and cycles are rejected. The hard package cap is 50 MiB; the
chunking target is 20 MiB with a 2 KiB manifest reserve.

### 5.8 Identity file protection

The identity file is `sync/installation.identity` under the Electron userData
directory. It has two protection modes.

**safeStorage mode**

- The identity JSON is passed to `safeStorage.encryptString`.
- The returned opaque buffer is base64-encoded into `payload`.
- No IV, tag, or KDF fields are allowed in this mode.
- Decryption requires the same OS credential-store context (DPAPI user
  profile on Windows, Keychain on macOS, libsecret on Linux).

**Passphrase mode**

- The identity is serialized and encrypted with AES-256-GCM.
- The key is derived with scrypt (N=32768, r=8, p=1, 16-byte salt, 32-byte
  key). The passphrase must be at least 12 characters.
- The 12-byte IV and 16-byte tag are stored separately.
- The AAD binds the format, version, protection mode, and exact scrypt
  parameters.

Writes use a temporary file in the same directory, `wx`/0600 creation, an
`fsync`, and a rename. The directory is created with mode 0700. Existing
identity files are never replaced by the bootstrap; the one-shot
`sync.installation.provision` flag is cleared after creation. The bootstrap
also refuses to start if the identity's installation id or non-secret profile
does not match `app_settings`.

### 5.9 Registry and sender trust

`sync_key_registry` stores one row per public key:

```
key_id, installation_id, branch_id, device_id, purpose, algorithm,
public_key, status, valid_from, valid_until, revoked_at, revoked_reason,
registered_by, created_at, updated_at
```

Keys are `SIGNING`/`Ed25519` or `ENCRYPTION`/`X25519`. Status is `PENDING`,
`ACTIVE`, `EXPIRED`, or `REVOKED`. Registration is idempotent for an identical
key and refuses to rebind a key id to different metadata. Rows are never
deleted.

Sender trust checks, in order:

1. key id exists in the registry;
2. the registered public key equals the header public key;
3. the key purpose is `SIGNING`;
4. the key is not `REVOKED`, `PENDING`, or `EXPIRED`;
5. `validFrom`/`validUntil` include the current time;
6. branch and installation match the expected context, when supplied.

`planImport` additionally requires the manifest source branch, installation,
and device to match the trusted registry entry; the intended recipient to
match the local installation/branch; the event source to match the manifest;
the package type to match the receiver role; and the dependency graph to be
acyclic and resolvable.

`selectRecipientKey` selects an active X25519 key for a branch or
installation and refuses an ambiguous branch match. The registry is also
enforced at packaging time: `createOutboundPackage` and
`createAcknowledgmentPackage` load the recipient installation's rows inside the
packaging transaction and call `evaluateRecipientRegistration`. The recipient
encryption key must be `ACTIVE`, within `validFrom`/`validUntil`, and bound to
the same installation id, branch id, device id, and full public key. An
unknown, pending, revoked, expired, or mismatched key fails closed before any
outbox row is locked or package row is written. This closes the original KM-05
gap; the policy and refusal tests are listed in section 12.

## 6. Key lifecycle and current operational state

| Stage | Current implementation | Operator procedure | Gap |
|---|---|---|---|
| Generate | `createInstallationIdentity` uses `crypto.generateKeyPairSync` for Ed25519 and X25519. | Owner: `sync:bootstrap-owner`. Branch: provision profile + first app start. | None identified in the generation path. |
| Protect | `safeStorage.encryptString`, or scrypt + AES-256-GCM fallback. Existing files are never replaced. | Run on the target machine; keep the identity file off shared media. | No backup or recovery; see KM-02. |
| Export public | `sync-exchange identity` writes a public-only bundle. | Share out of band. | No bundle signature or fingerprint ceremony; see KM-01. |
| Exchange | Manual file copy. | Controlled folder or removable media; record package id and SHA-256. | Metadata is visible; see KM-15. |
| Register | `sync-exchange register` validates the bundle, writes registry rows, records the first active Admin id. | Run on both sides; re-running is idempotent. | No proof of possession or fingerprint check; see KM-01. |
| Use | `export` signs and encrypts; `import` verifies, trusts, stages, applies; `ack` returns a signed acknowledgment. | Plan first; apply with `--apply`; acknowledge only after review. | None for recipient approval; the packager requires an active, registry-bound encryption key (KM-05 closed). |
| Rotate | No command. The registry model supports multiple active keys and `validUntil`, but the identity bootstrap refuses to replace an existing file. | None approved. | Rotation is not operable; see KM-03. |
| Revoke | `revokeKey` updates one registry row; no CLI or UI; no peer notification. | None approved. | Revocation is not operable or distributed; see KM-04. |
| Recover | No identity backup/export/restore command. Passphrase fallback protects the file but does not recover a lost one. | None approved. | Loss of the file or passphrase is unrecoverable; see KM-02. |
| Retire | No procedure. Deleting the identity would make retained packages unreadable. | None approved. | Retention and key destruction are unlinked; see KM-06. |
| Audit | `registered_by`, `created_at`, `updated_at`, `revoked_at`, `revoked_reason`. | Record the registration and exchange in the pilot log. | No append-only key event log and no revoker identity; see KM-07. |
| Retain | Package/ack retention target is 5 years. | Keep package files and acknowledgments. | No key-retention policy for decryptability; see KM-06. |

## 7. Security properties claimed by the implementation

Subject to the assumptions in section 4 and the findings in section 8, the
implementation is designed to provide:

- **Confidentiality of package payloads.** A package can only be decrypted by
  the holder of the recipient X25519 private key. Each package uses a fresh
  DEK and ephemeral key agreement. There is no shared symmetric key.
- **Integrity and authenticity.** Any change to the header, ciphertext, wrapped
  key, nonce, signature, or inner payload fails SHA-256, GCM authentication, or
  Ed25519 verification. The sender's registry entry binds the signing key to a
  branch, installation, device, and purpose.
- **Recipient binding.** The recipient key id is in the payload AAD and the
  wrap AAD; unwrapping requires the matching private key; `planImport` checks
  the intended recipient against the local installation and branch.
- **Recipient approval at packaging time.** The packager consults the local
  registry and refuses an unknown, inactive, not-yet-valid, expired, revoked,
  or metadata-mismatched recipient encryption key before writing a package.
- **Replay resistance while bookkeeping survives.** Package ids are unique,
  staging is idempotent, processed event ids are not applied twice, and package
  status transitions are guarded. There is no time-based expiry; see KM-11 for
  the database-restore case.
- **Downgrade resistance.** The container version, cipher, key-wrap algorithm,
  compression method, schema major, and allowed fields are fixed or checked.
- **Bounded resource use.** Header, envelope, payload, decompression, event
  count, and aggregate-child counts are capped.
- **Fail-closed import.** Signature, digest, trust, recipient, provenance, and
  dependency checks run before business writes. The applier writes one package
  per transaction and one savepoint per event.
- **Key separation.** Signing and encryption keys are distinct and purpose-
  checked. Key ids are derived from public keys and cannot be rebound.
- **Auditability at the package level.** Package id, file SHA-256, sender and
  recipient key ids, event counts, apply results, and acknowledgment ids are
  recorded.

The implementation does **not** claim:

- protection against a compromised endpoint or an unlocked owner session;
- forward secrecy after compromise of a recipient's long-term private key;
- metadata confidentiality;
- automatic revocation distribution;
- hardware-backed key storage or dual control;
- post-quantum resistance;
- that the functional tests in section 12 constitute a security review.

## 8. Self-identified findings and recommendations

Severity is a pre-review assessment, not a reviewer conclusion.

| ID | Severity | Finding | Blocks real data? |
|---|---|---|---|
| KM-01 | High | Public identity bundles are unauthenticated; registration trusts a file. | Yes |
| KM-02 | High | No private-key backup, export, or recovery procedure. | Yes |
| KM-03 | High | Key rotation is not implemented. | Yes |
| KM-04 | High | Revocation is DB-only, not distributed, and historical-package policy is undefined. | Yes |
| KM-05 | Resolved | Export/ack now require the recipient's encryption key to be ACTIVE and registry-bound. | No (fixed in `db603ed`) |
| KM-06 | High | 5-year package retention is not linked to key retention/destruction. | Yes |
| KM-07 | Medium | Key audit trail is not append-only and does not record the revoker. | Yes, before real data |
| KM-08 | Medium | Passphrase policy, scrypt parameters, and env-var handling need review. | Reviewer decision |
| KM-09 | Medium | `safeStorage` backend checks differ between bootstrap and loader. | Yes, before real data |
| KM-10 | Medium | Sender role/package-type binding relies on which keys are registered, not an explicit check. | Yes, before real data |
| KM-11 | Medium | Replay protection depends on sync bookkeeping surviving a database restore. | Procedure |
| KM-12 | Low | No explicit X25519 all-zero shared-secret check. | Harden |
| KM-13 | Low | No secure-memory zeroization. | Accept/document |
| KM-14 | Info | Inner manifest digest excludes the manifest; inner signature fields are unused. | Document/v2 |
| KM-15 | Info | File names, sizes, and timing expose metadata. | Accept/document |
| KM-16 | Medium | Owner key sits on a general-purpose workstation; no HSM or dual control. | Threat-model decision |
| KM-17 | Info | `KEY_REGISTRY` package type is reserved but not implemented. | Document |
| KM-18 | Low | Acknowledgment results are not cross-checked against the original package's events. | Harden |
| KM-19 | Low | Private-key export and identity-overwrite APIs are available to future callers. | Harden/document |
| KM-20 | Info | No published canonical-JSON test vectors for independent implementations. | Document |

KM-05 is retained for traceability and marked resolved at the review baseline.
Every other finding remains open unless the reviewer records a different
disposition in section 13.

### KM-01 — Public identity bundles are unauthenticated

`exportPublicIdentity` emits plain JSON containing public keys and profile
fields. `importPublicIdentity` validates shape and key ids but has no signature
or proof of possession. `sync-exchange register` trusts whatever well-formed
bundle the operator supplies. The runbook currently says to exchange bundles
"out of band" but does not require a fingerprint comparison.

If an attacker replaces a bundle before the first registration, the peer
registers the attacker's key. At the owner, that can cause future branch data
to be encrypted to the attacker; at a branch, it can allow forged owner-style
packages. After registration, a swapped bundle is rejected only if it tries to
rebind an existing key id; a new attacker key id is accepted unless the
operator notices the wrong profile.

Recommendation: make fingerprint verification mandatory. Compare the two key
ids (and the full public keys when reading the JSON) over a second channel,
record the verified values in the pilot log, and only then run `register`.
Consider adding a `fingerprint` command that prints a short, human-checkable
digest, and a signed bundle in a later version. A self-signature alone does not
prove authenticity; the second-channel comparison is the essential control.

### KM-02 — No private-key backup, export, or recovery procedure

The identity file is the only copy of the private keys. `safeStorage` binds the
file to the OS credential context; a new user profile, reinstalled OS, or
different machine may be unable to decrypt it. The passphrase fallback has no
supported export or re-wrap command, and the bootstrap deliberately refuses to
replace an existing file. If the file or passphrase is lost, the installation
cannot sign as its registered identity and cannot decrypt retained packages.

Recommendation: define and test an owner-approved recovery procedure. Options
include an offline, passphrase-protected backup of the identity file created by
an explicit `identity backup` command; escrow under dual control; or a documented
decision to accept permanent loss for branch keys and require re-provisioning.
For the owner key, loss affects the trust anchor and every branch registration.
The procedure must include a restore rehearsal on a disposable machine.

### KM-03 — Key rotation is not implemented

The registry supports `validUntil`, `EXPIRED`, multiple active keys, and
`selectRecipientKey` disambiguates an installation from a branch. However,
there is no command to generate a new key pair, register it, switch the
identity file, overlap old and new keys, or retire the old key. The bootstrap
clears the one-shot provision flag and never overwrites an identity file.

Recommendation: design a dual-key rotation procedure: generate the new pair,
register the new public keys while the old keys remain active, switch signing
and encryption, verify a package in each direction, then set `validUntil` or
`EXPIRED` on the old keys. Retain old private keys for as long as packages
encrypted to them must remain decryptable, or define a re-encryption/export
policy. Test rotation with in-flight packages and with a branch that has not
yet imported the new public bundle.

### KM-04 — Revocation is DB-only and not distributed

`revokeKey` updates one row and is idempotent, but there is no CLI/UI command,
no Admin guard inside the module, no `revoked_by`, and no peer notification.
Each installation has its own registry. Revoking the owner key at the owner
does not update a branch's registry; revoking a branch key at the owner does not
update any other installation. Import trust uses the current active registry,
so a package signed before revocation becomes untrusted after the row is
revoked. It is not documented whether that is the intended historical-verification
policy.

Recommendation: add an explicit owner-only `revoke` operator command with an
Admin check, reason, timestamp, and audit record. Define a revocation bulletin
and a manual distribution step to every peer, with a verification check. Decide
whether historical packages are verified against status-at-signing or current
status, and how retained packages remain auditable. Record a stop condition
for the pilot if a key is suspected compromised.

### KM-05 — Recipient registry enforcement (resolved)

Original finding: `sync-exchange export` built a recipient descriptor directly
from the `--recipient` public identity file. `createOutboundPackage` validated
its shape and encrypted to its X25519 key without consulting
`sync_key_registry`; `sync-exchange ack` followed the same pattern. A wrong or
swapped bundle could therefore cause member or financial data to be encrypted
to a key the owner never approved.

Resolution in `db603ed`: both packaging paths now load the recipient
installation's registry rows inside the packaging transaction and call
`evaluateRecipientRegistration`. The recipient encryption key must be `ACTIVE`,
within its validity window, and match the installation id, branch id, device
id, and full public key. Unknown, pending, revoked, expired, not-yet-valid, or
mismatched keys fail closed before the outbox rows are locked or a
`sync_packages` row is written. The CLI usage text states that the recipient
must be registered first. `scripts/test-sync-key-registry.js` covers the
policy (active, unknown, revoked, expired, validity window, branch, and device
cases), and `scripts/test-sync-outbound.js -- --db` refuses a syntactically
valid but unregistered bundle and verifies that the outbox stays `PENDING`.

A future explicit override, if approved, must be a separate owner decision and
must be audited; none is provided in v1.

### KM-06 — Package retention is not linked to key retention

The retention target for packages and acknowledgments is five years. Key
rotation, revocation, recovery, or decommissioning can destroy the only private
key able to decrypt older packages. There is no key archive, no re-encryption
step, and no rule for when an old private key may be destroyed.

Recommendation: define the decryptability requirement for retained packages.
If retained packages must remain readable, keep old private keys in a protected
archive for the retention period, under the same or stronger controls as the
active key. If they need not remain readable, record that decision and the
destruction date. Link the key lifecycle to the 5-year retention policy in the
decision register.

### KM-07 — Key audit trail is incomplete

The registry row records `registered_by`, `created_at`, `updated_at`,
`revoked_at`, and `revoked_reason`, but not who revoked the key. Status changes
are updates to one row, not an append-only event log. The decision register
says key approvals and revocations are append-only audit records; the current
table does not fully satisfy that statement.

Recommendation: add `revoked_by` or, preferably, an append-only
`sync_key_events` table recording registration, status changes, actor,
timestamp, reason, and old/new values. Keep the registry as the current-state
projection. Verify that no update path can silently reactivate a revoked key.

### KM-08 — Passphrase policy and parameters need review

The fallback uses scrypt N=32768, r=8, p=1 (about 32 MiB of memory), a 12-character
minimum, and no strength or breach check. The CLI and scripts read
`GOLDENHOPE_SYNC_PASSPHRASE` from the environment, which can leak through shell
history, process inspection, or logs. The fallback is only for cases where
`safeStorage` is unavailable, but it may protect the owner key on a machine
without a usable credential store.

Recommendation: the reviewer should set the target (Argon2id with a stated
memory/time cost, or higher scrypt parameters) and the passphrase strength
policy. Avoid long-lived environment variables; prefer a prompt or a protected
operator secret. Document that an exfiltrated passphrase-protected file is
subject to offline guessing.

### KM-09 — `safeStorage` backend checks differ

`sync-installation.safeStorageAvailable` checks only
`isEncryptionAvailable`. `sync-installation-bootstrap.safeStorageUsable` also
rejects the Linux `basic_text` backend. The CLI loads an identity through the
installation module, so a caller could accept a backend that the bootstrap
would reject.

Recommendation: centralize the backend policy in one function and use it for
both create and load paths. Document platform behavior and test the Linux
fallback path. On Windows, note that file mode bits do not enforce ACLs; the
identity file relies on the user profile ACL and `safeStorage`.

### KM-10 — Sender role/package-type binding is implicit

`planImport` checks that the package type matches the receiver's role, but it
does not check that the sender is actually an owner or a branch. A branch key
registered at another branch could sign an `OWNER_TO_BRANCH` package and pass
the type check. In the intended deployment a branch registry contains only the
owner key, so this is a configuration assumption rather than an immediate
exploit. A mis-registered key or a future multi-peer registry would weaken it.

Recommendation: make the sender role explicit. The registry could carry a
`role` column, or `planImport` could take the owner branch id and require
`OWNER_TO_BRANCH` senders to be the owner and `BRANCH_TO_OWNER` senders to be a
branch. Add a negative test with a branch key and an owner-type package.

### KM-11 — Replay protection depends on sync bookkeeping surviving restore

Package ids are unique, staging is idempotent, and processed event ids are not
applied twice. There is no `createdAtUtc` freshness check. If a database is
restored to a point before its sync bookkeeping, an old signed package could be
imported again and its events applied to the restored state.

Recommendation: document that a database restore must restore the sync tables
together with the business tables, or that the operator must reconcile package
ids before importing after a restore. Consider a configurable maximum package
age or an out-of-band package-id ledger for high-risk restores. This is a
procedure and retention issue, not a primitive failure.

### KM-12 — No explicit X25519 all-zero check

The code performs `crypto.diffieHellman` and uses the result without explicitly
rejecting an all-zero shared secret. Node/OpenSSL may reject low-order points,
but the code does not assert it. The recipient public key is owner-registered,
which reduces the attack surface.

Recommendation: assert that the shared secret is not all zeros before HKDF, and
validate registered X25519 public keys at registration. Add a test with a
known low-order point if the runtime allows it.

### KM-13 — No secure-memory zeroization

Private keys, DEKs, and passphrases exist in JavaScript strings and Buffers.
They are not reliably zeroized and may survive in heap memory, crash dumps, or
swap. This is a platform limitation of the current architecture.

Recommendation: accept and document the residual risk, or isolate key
operations in a native helper with secure memory. Do not log key material; the
current code only prints key ids.

### KM-14 — Inner manifest digest and signature semantics

`payloadDigest` covers the event lines only. The manifest is protected in the
production path by the envelope AEAD and signature, but a caller that consumes
a bare inner package would not authenticate it. The inner manifest also has
optional `keyId` and `signature` fields that are validated for shape but not
used for verification; the envelope signature is authoritative.

Recommendation: document that a bare inner package is not independently
authenticated and must not be imported without the envelope. In a future codec
version, include the manifest line in the digest and remove or define the
unused inner signature fields. Publish test vectors for independent readers.

### KM-15 — Metadata exposure

Package file names include the branch code, UTC timestamp, and a package-id
prefix. File sizes, exchange timing, and the presence of an acknowledgment
reveal operational activity even though the payload is encrypted.

Recommendation: accept and document for the pilot, or use generic file names
for real data. Do not put member names, AF numbers, or amounts in file names.

### KM-16 — Owner key on a general-purpose workstation

The owner signing and encryption keys are protected by `safeStorage` on the
owner machine, not by a hardware security module, smart card, or dual-control
approval. Malware in the owner's unlocked session can use the key while the app
is running. This may be an acceptable risk for a small cooperative, but it
should be an explicit decision.

Recommendation: record the threat-model acceptance, or plan a hardware-backed
key or an offline signing step for the owner. At minimum, use a dedicated
owner account, keep the machine patched, and test the recovery procedure.

### KM-17 — `KEY_REGISTRY` package type is reserved but unimplemented

`PACKAGE_TYPES` includes `KEY_REGISTRY`, but `planImport` rejects it for both
owner and branch receivers, and there is no builder. Registry updates are
manual CLI operations. This is not a vulnerability, but it is a misleading
extension point.

Recommendation: document that v1 key distribution is manual, or implement a
signed key-registry package in a later phase with its own review.

### KM-18 — Acknowledgment results are not cross-checked against events

`importAcknowledgment` validates the acknowledgment document, binds the
original package and sender/recipient, and stores summary counts. It does not
verify that each result's `eventId` belongs to the original package's staged
inbox. A trusted peer could return arbitrary result ids and distort the stored
summary.

Recommendation: cross-check result event ids against the original package's
`sync_inbox` before counting them. Keep unknown ids as a rejected
acknowledgment or a review conflict.

### KM-19 — Private-key export and overwrite APIs are available

`exportKeyBundle` returns private JWKs as a JSON string, and
`saveInstallationIdentity` supports `overwrite: true`. No current CLI or IPC
path uses these, and the tests check that `preload.js` does not expose them.
They remain a hazard for future wiring.

Recommendation: keep private-key export strictly in-process, require an
explicit confirmation/audit for overwrite, and never expose either operation
through `preload.js` or the UI. Add a regression test that the preload surface
does not expose key material.

### KM-20 — Canonical JSON test vectors

The signature covers `stableStringify(unsignedHeader)`, which sorts object keys
and uses `JSON.stringify` for values. The header fields are constrained, so the
current implementation is stable, but an independent implementation needs a
written canonicalization rule and test vectors for strings, numbers, Unicode,
and key ordering.

Recommendation: publish a small canonical-JSON specification and cross-language
test vectors as part of the review package.

## 9. Gate assessment: test-data pilot vs. real data

| Finding | Test-data pilot | Real member/financial data |
|---|---|---|
| KM-01 | Acceptable only if the operator performs and records a second-channel key-id comparison before registration. | Must be a mandatory, audited procedure; consider a fingerprint command. |
| KM-02 | Acceptable for test data if the identity file is backed up or the pilot can be re-provisioned. | Blocking; owner and branch recovery must be tested. |
| KM-03 | Acceptable for a short pilot if no rotation or compromise occurs. | Blocking; rotation must be operable and rehearsed. |
| KM-04 | Acceptable only if a stop condition and manual revocation path are written down. | Blocking; revocation must be owner-controlled and distributed. |
| KM-05 | Fixed in `db603ed`; packaging refuses an unregistered recipient. | Fixed; no remaining action. |
| KM-06 | Not critical for disposable test data. | Blocking; retention and key destruction must be decided. |
| KM-07 | Record key ids and registrations in the pilot log. | Should be fixed before real data. |
| KM-08 | Use a dedicated shell and do not reuse a production passphrase. | Reviewer decision; strengthen if needed. |
| KM-09 | Verify the backend on the pilot machines. | Fix before real data. |
| KM-10 | Keep each registry limited to the intended peer. | Fix or document the trust assumption before real data. |
| KM-11 | Restore test databases as a rehearsal. | Document the restore procedure. |
| KM-12 | Low risk in the pilot. | Harden before real data. |
| KM-13 | Accept for test data. | Accept or mitigate explicitly. |
| KM-14 | Document the envelope-only authentication rule. | Document and plan a v2 codec if needed. |
| KM-15 | Accept for test data. | Accept or use generic file names. |
| KM-16 | Accept for test data. | Owner decision; consider hardware-backed keys. |
| KM-17 | Document that key distribution is manual. | Same. |
| KM-18 | Low impact on test data. | Harden before relying on acknowledgment counts. |
| KM-19 | Keep private keys off the preload surface. | Harden and regression-test. |
| KM-20 | Not required for the pilot. | Publish before independent implementations. |

The pilot remains test-data only. Passing the pilot does not open the
real-data gate; the review decision and the blocking findings do.

## 10. Questions for the reviewer

1. Are Ed25519, X25519, HKDF-SHA256, AES-256-GCM, SHA-256, gzip, and scrypt
   used correctly and composed safely for this threat model?
2. Is signing the canonical envelope header (including the ciphertext digest)
   sufficient, or should the inner manifest also be independently signed?
3. Is a fresh 96-bit random GCM nonce per package, with a fresh DEK per
   package, acceptable at the expected volume (thousands of packages over five
   years)? Is a nonce-misuse-resistant construction preferable?
4. Is the X25519 + HKDF + AES-GCM key-wrap construction sound? Is using the
   wrap nonce as both HKDF salt and GCM nonce acceptable given the fresh
   ephemeral key per package?
5. Is scrypt N=32768, r=8, p=1 sufficient for the passphrase fallback, or
   should it move to Argon2id or higher parameters? What passphrase strength
   policy is required?
6. Is Electron `safeStorage` acceptable for the owner and branch keys on
   Windows, macOS, and Linux? What platform-specific tests are required?
7. Is the 128-bit truncated SHA-256 key id acceptable as an identifier, given
   that the full public key is also compared?
8. What should the revocation semantics be: reject all packages from a revoked
   key, or verify packages that were signed before the revocation? How should
   retained packages remain auditable?
9. Is a manual, second-channel fingerprint comparison sufficient to
   authenticate public identity bundles, or is a signed bundle with a
   certificate chain required?
10. What backup, escrow, or recovery model is appropriate for the owner key and
    for branch keys? Who may restore a key, and under what dual control?
11. Should rotation keep the same installation id with new key ids, or create a
    new installation id? How should in-flight packages and peers that have not
    imported the new bundle be handled?
12. Should the owner key be hardware-backed or require an offline signing step?
    If not, what residual risk is accepted?
13. Does the 5-year package retention requirement imply that old private keys
    must remain decryptable for five years? If so, where are they archived?
14. Is the current metadata exposure (file names, sizes, timing) acceptable?
15. Are the proposed operator procedures in section 11 sufficient, or what
    additional controls are required for a two-person or multi-branch rollout?

## 11. Proposed operator procedures for review

These procedures are drafts. Items marked **not yet implemented** require code
or tooling before they can be used.

### 11.1 Initial public identity exchange

1. On each installation, run `npm run sync:exchange -- identity`.
2. Read the `installationId`, `branchId`, `deviceId`, and both `keyId` values
   from the bundle.
3. Compare those values with the other installation over a second channel
   (in person, phone, or a separately authenticated message). Do not rely only
   on the file path or the email that carried it.
4. Record the verified values, date, operator, and bundle SHA-256 in the pilot
   log.
5. On each side, run `npm run sync:exchange -- register --identity <bundle>`.
6. Re-run `register` once to confirm idempotence, and run `status` to confirm
   the installation profile and `syncEnabled: false`.

### 11.2 Package exchange

1. Confirm the recipient's key id is the one verified in 11.1 and is `ACTIVE`
   in the local registry. The packager refuses an unregistered or inactive
   recipient key, so a failure here means the registration step is incomplete.
2. Run `export` with the verified bundle; record the package id, event count,
   file path, and SHA-256.
3. Carry the file through the controlled channel.
4. On the receiver, run `import` without `--apply`; review the plan and sender.
5. Run `import --apply`; record the apply/conflict/rejected counts.
6. Run `ack` only after reviewing the applied result; return the acknowledgment
   package through the controlled channel.
7. Import the acknowledgment on the original sender; confirm the package and
   outbox rows are `ACKED`.

### 11.3 Suspected key compromise

**Not yet implemented as an operator command.**

1. Stop exchanging packages.
2. Record the evidence: key id, installation id, package ids, timestamps, and
   any anomalous files.
3. On the owner, revoke the affected key with a reason and timestamp; record
   who authorized the revocation.
4. Notify every peer through a second channel; each peer must update its local
   registry and verify that the key is no longer `ACTIVE`.
5. Re-provision or rotate the affected installation under the approved
   procedure; exchange and verify new public identities.
6. Decide whether packages signed or encrypted with the compromised key must
   be quarantined, re-imported, or treated as untrusted.
7. Preserve package files and logs for the retention period.

### 11.4 Backup and recovery

**Not yet implemented as an operator command.**

1. Create an offline, encrypted backup of the identity under owner-approved
   custody.
2. Store it separately from the database backup and from the package archive.
3. Rehearse restore on a disposable machine; confirm the installation id and
   key ids match the registry.
4. Record the restore test and the custodian.
5. Define when the backup and the old key may be destroyed after rotation or
   retirement.

### 11.5 Rotation

**Not yet implemented as an operator command.**

1. Generate a new key pair.
2. Register the new public keys while the old keys remain active.
3. Switch the installation to the new keys.
4. Exchange a package in each direction and verify the new key ids.
5. Mark the old keys `EXPIRED` or set `validUntil` after the overlap window.
6. Retain the old private keys for the package-retention period, or complete an
   approved re-encryption/export.
7. Record the rotation in the key audit log.

## 12. Verification evidence

Environment: Windows, Node v26.7.0, npm 12.0.2, Electron 43.7.7, PostgreSQL
17.11. All commands were run on 2026-12-15 against baseline
`db603ed89dad529b3a1190a05892bcc115903269` with `sync.enabled = false`.

| Suite | Checks | Result | Notes |
|---|---:|---|---|
| `npm run test:sync-envelope` | 62 | PASS | Signature, digest, tamper, wrong recipient, size caps, header validation, inner-package binding, no Electron/DB dependency. |
| `npm run test:sync-installation` | 101 | PASS | Key generation, public bundle, safeStorage fake, passphrase round-trip, wrong passphrase, tamper, no-overwrite, file permissions, no Electron/DB dependency. |
| `npm run test:sync-key-registry` | 62 | PASS | Key-id binding, trust reasons, status/validity/branch/installation checks, recipient selection, ambiguity rejection, and recipient-registration policy. |
| `npm run test:sync-key-registry-db` | 39 | PASS | Idempotent registration, conflict rejection, revocation, filters, no private-key column; disposable `goldenhope_sync_key_registry_test`. |
| `npm run test:sync-package` | 65 | PASS | Stable JSON, digest, manifest/event validation, semver, sizes, chunking, duplicates, acknowledgment codec. |
| `npm run test:sync-import` | 41 | PASS | Sender trust, recipient scope, provenance, package types, dependency cycles, unsupported versions. |
| `npm run test:sync-installation-bootstrap` | 60 | PASS | Provision one-shot, existing identity, profile mismatch, passphrase/safeStorage states, no key replacement. |
| `npm run test:sync-outbound -- --db` | 108 | PASS | Two disposable installations, envelope round-trip, wrong recipient, unregistered-recipient refusal with outbox rollback, owner/branch routing, six-event pilot set, acknowledgment closure. |
| `npm run test:electron-smoke` | 36 | PASS | Real IPC handlers on a disposable KAT database; Admin/Encoder permissions, numbering, outbox order; no production database or userData. |
| **Total** | **574** | **PASS** | 538 sync checks + 36 Electron smoke checks. |

These tests demonstrate functional behavior and adversarial cases in the
implemented code. They do not replace an independent review of the
cryptographic composition, the key lifecycle, or the platform storage
behavior.

## 13. Review decision and sign-off

### Reviewer

| Field | Value |
|---|---|
| Name | |
| Credentials / affiliation | |
| Independence statement | |
| Review date | |
| Documents and commits reviewed | |
| Scope limitations | |

### Findings disposition

| Finding | Accepted | Conditional | Rejected | Reviewer note |
|---|---|---|---|---|
| KM-01 | | | | |
| KM-02 | | | | |
| KM-03 | | | | |
| KM-04 | | | | |
| KM-05 | | | | |
| KM-06 | | | | |
| KM-07 | | | | |
| KM-08 | | | | |
| KM-09 | | | | |
| KM-10 | | | | |
| KM-11 | | | | |
| KM-12 | | | | |
| KM-13 | | | | |
| KM-14 | | | | |
| KM-15 | | | | |
| KM-16 | | | | |
| KM-17 | | | | |
| KM-18 | | | | |
| KM-19 | | | | |
| KM-20 | | | | |

### Decision

- [ ] Approved for real member and financial data exchange
- [ ] Approved with conditions (list them below)
- [ ] Rejected; remediation required before re-review

Conditions:

```
```

Reviewer signature: ______________________________  Date: ______________

### Owner acceptance

| Decision | Name | Date | Notes |
|---|---|---|---|
| Test-data pilot may proceed | | | |
| Real-data exchange authorized | | | |
| Residual risks accepted | | | |

## 14. References

### Implementation

- `src/js/sync-envelope.js` — container, key wrapping, signing, verification.
- `src/js/sync-installation.js` — identity, protected storage, public bundles.
- `src/js/sync-installation-bootstrap.js` — startup provisioning and profile
  checks.
- `src/js/sync-key-registry.js` — trust policy and recipient selection.
- `src/js/sync-key-registry-db.js` — registry persistence and revocation.
- `src/js/sync-package.js` — inner package codec and size/version rules.
- `src/js/sync-import.js` — import plan, sender trust, recipient and event
  provenance checks.
- `src/js/sync-staging.js` — inbound bookkeeping and idempotent re-staging.
- `src/js/sync-applier.js` — transactional apply, savepoints, append-only rules.
- `src/js/sync-acknowledgment.js` and `src/js/sync-ack-import.js` —
  acknowledgment construction and return import.
- `scripts/sync-exchange.js` — operator CLI.
- `scripts/sync-bootstrap-owner.js` — owner identity and registry bootstrap.
- `scripts/sync-provision-branch.js` — guarded branch profile provisioning.

### Project documents

- `docs/sync/PHASE0_DECISION_REGISTER.md`
- `docs/sync/PILOT_RUNBOOK_KAT.md`
- `docs/sync/CORRECTION_AND_DELETION_RULES.md`

### Standards and guidance

- RFC 8032 — EdDSA (Ed25519)
- RFC 7748 — X25519 and X448
- RFC 5869 — HKDF
- NIST SP 800-38D — Galois/Counter Mode
- RFC 9106 — Argon2 (for the passphrase-parameter decision)
- Electron `safeStorage` documentation
- Node.js `crypto` documentation

## 15. Document control

| Version | Date | Author | Change |
|---|---|---|---|
| 1.0 | 2026-12-15 | OpenCode | Initial review packet prepared at baseline `2ddc760`; review pending. |
| 1.1 | 2026-12-15 | OpenCode | KM-05 closed in `db603ed`: packaging now requires an `ACTIVE`, registry-bound recipient encryption key. Evidence refreshed to 574 checks. |
