# WiCi Transfer for ComfyUI

In Windows Infer, install or open ComfyUI from Creative AI on the connected Box. The native receiver uses the existing verified Infer session and closes when that session ends. Keep Infer open for delivery. The public node runs in the editor worker. The Box service owns authenticated delivery and storage limits. The [manual SSH profile](deploy/paired-windows.md) and standalone instructions below are for development only.

## Use native workflows

Open ComfyUI from Infer or visit `http://127.0.0.1:8189/`. Use ComfyUI's **Workflows** sidebar, **Save** (Ctrl+S), **Save As**, rename and delete. The browser's **Export** command still downloads a file. There is no separate WiCi sidebar.

- The proxy handles the editor's `userdata` requests under `workflows/` locally. It stores visual JSON files, subfolders and the native index in the Windows `workflows` directory beside `transfer`. It skips API prompts, `-api.json`, hidden folders, links and files larger than 16 MiB.
- A save or move succeeds only after the destination can be reopened and its bytes verified. If temporary file removal fails, keep the original and retry after the file lock clears. Listing or opening the workflow finishes an interrupted publish, including after restart. A failed move may leave both names. Confirm the destination before removing either copy.
- Recovery only removes a reserved `.wici-<32 lowercase hex digits>.tmp` entry in the same directory when exactly two regular file names share the same device and file ID. Unknown hard links and symbolic links stay blocked.
- Changed and deleted workflows are backed up under `workflows\.history`. To restore one, copy the earlier JSON to a new name in `workflows` and refresh the list. The native editor can overwrite changes from another tab. Keep one editor open per workflow and retain backups until you no longer need them.
- The proxy verifies the Box pairing for each local request. If verification fails, reconnect the Box and retry. Export a JSON copy before closing an unsaved tab during an outage. Failed local writes never fall back to Box storage.
- Other requests and the WebSocket go to ComfyUI. Running a workflow still sends its execution data and graph metadata to the Box. Graphs reference assets by identifier, so keep the original client files and referenced Box inputs.

## Native previews

Set `--preview-method latent2rgb --preview-size 128` on the Box and leave the editor's preview setting at the default. ComfyUI displays the sampling progress and previews over its normal WebSocket. Models without compatible preview support may show only progress. The Windows receiver saves full-quality outputs independently.

## Load an image

1. Open the editor at `http://127.0.0.1:8189/` and add **WiCi → WiCi Load Image**. Reload an already open editor after installing the node.
2. Click **Choose image** or drop a file on the node. Wait for the preview, then connect IMAGE and optionally MASK as with Load Image. Use the dropdown to select a previously imported file.
3. If the connection drops, the browser retries. After a reload, choose the same file again to resume. Partial imports expire after 24 hours without activity and are removed on the next upload check.

The upload identity includes the **exact filename with extension**, byte count and ordered SHA-256 digests of 1 MiB chunks. Local directories are never sent. Within a dedicated instance, only exact name and content matches skip file transfer. A renamed copy, a case-only change, or a new revision under an old name creates a separate asset. Workflows retain the name and identifier, so the earlier version stays selectable. The original Windows file remains in place.

The node supports single-frame PNG, JPEG, WebP and BMP up to 512 MiB and 89 million pixels. The transfer state and ComfyUI input directory must be on the same filesystem for atomic publication. Verified images are stored under `input/wici/<id>/<original name>`. Completed inputs are retained until removed by the operator. Keep them while workflows reference them. The standard Load Image widget uses its own upload path.

Browser upload requests use the same-origin loopback editor. Anyone with access to this private editor can upload and select images. Do not expose the service on a shared network. The browser receives no Windows receiver credential.

## Use

- Add **WiCi → WiCi Save to Windows** in place of Save Image and connect an IMAGE input. The node uses ComfyUI's original image writer.
- On a private single-user Box, the operator can opt into `WICI_TRANSFER_ALL=1`. This includes ordinary Save Image nodes and other completed media outputs without editing workflows. **Every client of this ComfyUI instance shares that destination.** Do not enable this mode on a shared service.
- Preview and input files, failed jobs, and files outside the ComfyUI output directory are excluded. The list of media extensions is in `outbox.py`. PNG images were verified on real hardware. Other formats require testing with the corresponding nodes.
- Find completed files in the Windows `output` directory beside the `transfer` directory. Subfolders are flattened. Different files with a matching name use a transfer ID suffix. An existing file with the same name and SHA-256 is reused.
- Windows checks the queue every three seconds while connected. Closing the browser or Infer does not stop the receiver. The user must be signed in for the receiver to run.

## Legacy private deployment

1. Use Python 3.11+ and a ComfyUI server bound to loopback. Copy all root Python files and the entire `web` folder into `custom_nodes/ComfyUI-WiCi-Transfer`. On an instance using `--disable-all-custom-nodes`, add `--whitelist-custom-nodes ComfyUI-WiCi-Transfer`. Keep other launch options in place. The extension uses ComfyUI's existing aiohttp and Pillow installations.
2. Set `WICI_TRANSFER_STATE` to a private directory outside ComfyUI's web, input, output, and user directories. Put a unique cryptographically random 32-byte secret encoded as 64 lowercase hexadecimal characters in `receiver.key` there. Deliver the same file over an authenticated private connection to `%LOCALAPPDATA%\WiCi Infer\ComfyTransfer\receiver.key` in the Windows account. Keep both copies private and outside source control. Use a different secret for every pairing.
3. Set `WICI_LOCAL_WORKFLOWS=1` on the Box. After the queue drains, restart only ComfyUI. Check that the node appears and requests without a key to `/wici/transfer/pending` return HTTP 401. Forward Windows `127.0.0.1:28189` to Box `127.0.0.1:8189` using pinned SSH. Reserve Windows port 8189 for the proxy and set the Infer device profile's editor port to 8189. Never open the underlying tunnel port in the browser.
4. Install Node.js 22+ and copy all files under `windows` into a private directory such as `D:\WiCi\ComfyUI\transfer` on NTFS. Use Windows PowerShell 5.1 as the signed-in user to run `.\install.ps1` from that directory. The installer starts the limited, per-user task `WiCi-ComfyUI-AutoSave`. Its sibling `output` directory stores completed files.
5. Open the editor, save a copy using Save As and check the Windows directory. Run a workflow. Verify the finished file on Windows before removing any original. A Windows acknowledgment removes only the delivery record.

Use a trusted single-user editor. The proxy checks the editor host and browser origin and verifies the paired server's HMAC challenge response without exposing the receiver key to the page. Scripts inside the trusted editor can access the library. Keep all listeners on loopback and stop the receiver before changing tunnels.

### Upgrade from the WiCi sidebar

Save open graphs, close the editor and drain both queues. Keep the Windows workflows and history in place. Compare any Box-only workflows and copy those you want to Windows under distinct names. On the Box, replace the package and remove obsolete `web/library.js`, `web/library.css`, `web/preview.js` and `thumbnail.py`. Stop the Windows receiver, change the SSH forward's local port from 8189 to 28189, and restart the tunnel. Replace the files in `transfer` including `proxy.cjs`, restart ComfyUI and start the receiver. Refresh the editor at the original 8189 URL. Port 18189 is no longer used.

## Delivery and recovery

For Infer's optional device check, set `WICI_TRANSFER_INSTANCE` to a different, stable 32-character lowercase hexadecimal identifier per server. Store the same identifier in the local profile for the paired Box. The read-only `GET /wici/transfer/instance` endpoint returns that public value. Use an independent random identifier, never the receiver key. A pinned SSH connection remains required.

- The server checks ComfyUI's completed history every two seconds. Indexed transfers survive a receiver outage and a server restart through SQLite. A job removed from history before indexing may be missed. Keep the output file in place until receipt. Each pending record references the original file. Moving or overwriting that file can prevent recovery.
- The receiver downloads to a private staging filename in the destination directory. After interruption it requests the remaining byte range. It checks length and SHA-256, publishes the completed file with an NTFS hard link, removes the staging name and then acknowledges. Be aware that full disk, unsupported filenames, and permission failures leave deliveries pending. Output files on the server and pending records currently require operator-managed retention.
- Stop or restart the task using `Stop-ScheduledTask` or `Start-ScheduledTask` with `-TaskName WiCi-ComfyUI-AutoSave`. To inspect errors, stop the task, wait for the receiver to exit, and run `node .\receiver.cjs` in the transfer directory. Credentials are read from the user profile.
- To remove, stop and unregister this task only. Disable the extension and remove its environment settings and whitelist entry after all transfers finish. Restart ComfyUI when idle. Preserve user outputs and workflows. The SSH tunnel remains on 28189. Restore the previous local forward or update the Infer profile before opening a direct Box editor.
- With Pillow and aiohttp installed, run `python -B -m unittest discover -s tests` and `node --test --test-concurrency=1 tests/*.cjs tests/*.mjs` from the package root.

## Pull request coverage

PRs targeting `main` or `dev` run the Python and JavaScript tests. The **PR coverage (lines and branches)** check requires at least 80% of changed lines and 80% of changed branches independently. Only `main` requires this check for merging.

The report sums hit and total counts across coverage.py and c8 before calculating percentages. It compares the tested merge commit to the PR base and counts branches whose source line changed. A metric without measurable changes is marked N/A and passes. Full-project totals are informational. Tests, CI helpers and the PowerShell installer are outside the coverage scope.

See the Actions job summary or the updated bot comment on the PR. Fork and Dependabot PRs use the summary only.
