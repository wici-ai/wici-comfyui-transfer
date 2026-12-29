For production, open the editor from Infer. It owns the pinned Box session and closes the receiver when the selected Box changes. The independent SSH setup below is for development and debugging only. Never ship private profiles.

# Paired Windows workspaces

Use the package from `wici-box/system/bootstrap/applications/comfyui`.
The Box service authenticates lifecycle actions. Remove the legacy forced-command
key after migration. Drain pending transfers before changing the service.

Provision a private `~/wici-fusion/transfer/clients/<id>` for each pairing.
Use a random 32-character lowercase hexadecimal ID. Each folder contains
a unique 64-character lowercase hexadecimal `receiver.key` and a 32-character
lowercase hexadecimal public `instance` marker. Use mode 0700 for the directory
and 0600 for files. Never share a receiver key across Windows installations.
Restart the idle service after a change to the list of pairings.

Restrict each SSH key to local forwarding to 127.0.0.1:8189 on the Box.
Deny shell, command execution, remote forwarding and access to the private
worker on 18189. Both services listen only on loopback. Pin the SSH host key.
The private worker trusts local Box services. Do not expose it via a generic
gateway or allow untrusted local accounts.

## Provision the Windows pairing

Windows Infer includes the receiver and a private Node runtime. Leave the standalone installer for legacy deployments. Current deployments still need a provisioned Box and an authorized, per-device profile. In the signed-in account's `%USERPROFILE%\.ssh\wici-comfy\` provision the following files using the verified device scope from Infer.

| File | Purpose |
| --- | --- |
| `<scope>.json` | JSON with host (paired IPv4), caFingerprint, instance, port (editor, e.g. 8189), tunnelPort (e.g. 28189) |
| `<scope>.hosts` | Pinned known-hosts entry |
| `<scope>.tunnel` | Forward-only private key |
| `<scope>.receiver` | Private copy of the receiver key for this pairing |

Allow only the account access to its credentials. Assign distinct editor and tunnel ports for each Box. Drain old queues before upgrading and stop any separate forwarding tasks. On connection or Open, Infer checks the device profile, prepares a private runtime under `%LOCALAPPDATA%\WiCi Infer\ComfyTransfer\managed\<scope>` and ensures the per-user sign-in task. The receiver supervises its SSH tunnel. An occupied editor port causes the receiver to record its new port in the matching profile. The receiver reports status in `<scope>.status.json`.

The Windows library is shared across paired devices on this account. Migration reuses `storage.json` or the old receiver's last reported data path. The default for a new library is `%USERPROFILE%\WiCi\ComfyUI`. Close browser workflows and finish transfers before moving the entire library, including `.wici-workspace`. Click Open ComfyUI or Open ComfyUI folder and select the relocated library. An unrelated folder will be refused. The app uninstaller keeps the data and pairing files. Revoke the device keys on the Box when retiring an account.

## Transfer and recovery

- Use Open ComfyUI in Connected Apps. Verify Ctrl+S and Save As under `workflows`. Keep the automatic backups in `workflows\.history`. Refresh an existing tab after changing devices.
- Native single image uploads through the proxy are limited to a 64 MiB multipart request. WiCi Load Image supports resumable uploads up to 512 MiB. Both use the exact original name plus size and chunk hashes. The local copy lives under `input/<id>`. A prompt restores referenced managed images from this directory before submission. Older filename-only references need one import to acquire an identity.
- The Box assigns a fresh prompt ID and binds it to the authenticated workspace. Untagged bridge tasks and unsigned vendor requests do not enter the delivery queue. The signed-in receiver verifies SHA-256 before acknowledging each original in `output/images`, `output/videos` or `output/audio`. Wait for Connected after a retry. Closing Infer or the browser does not end the receiver.
- The idle collector can expire unchanged files under the private `wici-client/<owner>` output prefix 24 hours after acknowledgement. Other node output paths stay intact. Only locally retained managed inputs are eligible for cleanup after seven days of inactivity. Partial uploads expire after 24 hours. Pending results are never expired by this policy. The collector also recovers complete PNGs in private job directories after a restart. See the policy below.
- To roll back, wait for pending receipts, stop and unregister only `WiCi-ComfyUI-AutoSave-<scope>`, then restore the previous idle user service and its original transfer state. Preserve local data, pairing material and outstanding Box files. Never enable all-output delivery on a shared instance.

## Paired storage policy

Install the matching Box package and Infer receiver. The Box editor adds
a job UUID below each private output prefix. While idle, Transfer scans these
directories at startup, about once a minute and before maintenance. It can
recover complete PNGs after a crash between file creation and registration.
It leaves damaged or unsupported media in place for investigation and
withholds the maintenance acknowledgement. Keep the originals when repairing
a workspace. Legacy paths and arbitrary node outputs require manual review.

The operator can add a private UTF-8 `retention.json` beside a client's
`receiver.key` and restart the idle editor. Omitted fields use these defaults.

```json
{"reserveMiB":2048,"quotaMiB":0,"outputHours":24,"inputHours":168,"partialHours":24,"offlineHours":72}
```

Hours must be integers from 1 to 8760. MiB values must be positive integers
up to 1073741824, except that zero disables the optional quota. Invalid fields
stop initialization. Check the file before restarting.

The editor checks free space and logical usage before accepting work and
upload data. A job already running may exceed the limit. Under pressure an
idle workspace may reclaim verified, unchanged outputs before their normal
expiry. If space is still insufficient, new submissions fail with HTTP 507.
Reconnect the receiver or free disk space before retrying. Cleanup runs
about every ten idle minutes and processes expired outputs in batches.
The offline threshold triggers a warning, never deletion of pending results.

Infer reads `GET /wici/client/storage` from the paired loopback receiver.
The snapshot reports input, output and staging bytes, free disk space, policy,
pending counts, age and recovery warnings. It contains no paths or prompts.
Only the receiver may acknowledge delivery. Compare the saved files and the
pending count before maintenance. A stopped installation without a verified
clean stop needs to start and complete collection before destructive changes.

### Private editor origins

Each Windows receiver reserves its editor port for the device scope and pairing
ID. Reservations in the profile's `editor-origins` directory contain a digest,
never a receiver key. Reconnecting can reuse the port. A new pairing or a port
conflict causes the receiver to save a different port in the selected profile.
Read that profile when opening the editor. Keep old reservations so tabs left
open across a device change cannot acquire another pairing.

Node scripts run in this editor's browser origin. Install only trusted extensions.
Cross-site browser subrequests and service worker registrations are rejected.
Workflows and downloaded assets still belong to the Windows user's library.

## Provision and verify separate pairings

On an idle Box, run `python3 deploy/provision.py "$WICI_TRANSFER_STATE"`
from this checkout once per **new** Windows pairing. Use the actual private
state root of the installed relay. The command prints only the new client
directory name. It does not enroll Windows, create an SSH tunnel, or replace
an existing key. Transfer the receiver key privately to that account, set
the profile instance to the matching marker, and keep the SSH private key
on Windows. Restart the idle relay after provisioning. OTA stages runtime
files separately and must preserve this state. Leave standalone all-output
delivery disabled.

Each pairing has its own workspace. Check that the two loopback
`/wici/transfer/instance` results match their respective profiles and differ
from one another. The receiver validates both the workflow challenge and
the public marker. Older relays supply the marker in a second request.
If verification fails, check the selected device, SSH host pin, key and
instance together. Do not copy a working profile from another PC.

On each idle Windows test PC with Infer running and the Device524 GPU
test node installed on the Box, run `tests/live-receiver.ps1 -Scope <scope>`
in PowerShell. This temporarily stops the matching scheduled task, uses
the checkout with Infer's Node runtime, submits a real image and prints
its SHA-256, then starts the original task again. Compare the hash with
that pairing's delivered record. Using the same Node runtime, run
`node tests/live-pair.cjs <scope> <other-delivered-id> <other-sha256>`
on both machines. Expect HTTP and WebSocket recovery after a marker
mismatch, 404 for foreign files and 409 for foreign acknowledgements.

Before a restart, run `python3 -m deploy.provision --check "$WICI_TRANSFER_STATE"`
from the checkout root. This read-only audit checks private permissions,
keys and markers and prints only the number of pairings. Compare it with
the expected number of enrolled accounts.
